'use strict';

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const Attendance = require('../models/Attendance');
const Student = require('../models/Student');
const { getLegacyTeacherScope } = require('../utils/legacyTeacherClass');
const { reconcileAttendanceEntries } = require('../utils/attendanceReconciliation');
const { parseDateOnly: parseDateOnlyShared, parseDateInput: parseDateInputShared, getUtcDayBounds: getUtcDayBoundsShared } = require('../utils/dateOnly');
const { safelyNotifyStudentParents, safelySuppressNotificationsForSource } = require('../utils/notifications');

const VALID_STATUSES = new Set(['present', 'absent']);

async function getRequestClassScope(req, res, requestedStandard) {
  try {
    const scope = await getLegacyTeacherScope(req.user, requestedStandard);
    if (!scope.allowed) {
      res.status(403).json({ code: scope.code, message: scope.message });
      return null;
    }
    return scope;
  } catch (error) {
    console.error('Unable to verify teacher class access:', error?.name || 'profile_lookup_error');
    res.status(503).json({ message: 'Your classroom access could not be verified. Please try again.' });
    return null;
  }
}


const getUtcDayBounds = (value) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
};

const parseDateOnly = (value) => {
  const text = String(value || '').trim();
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text
    ? date
    : null;
};
 
const parseDateInput = (value) => {
  const text = String(value || '').trim();
  if (!text) return null;
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return parseDateOnly(text);
  return toDate(text);
};
const toDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

router.get('/teacher-class', async (req, res) => {
  if (req.user?.role !== 'teacher') return res.status(403).json({ message: 'This endpoint is only for teacher accounts.' });
  const scope = await getRequestClassScope(req, res);
  if (!scope) return;
  return res.json({ standard: scope.standard });
});
router.get('/students', async (req, res) => {
  const requestedStandard = String(req.query.standard || '').trim();
  const dateText = String(req.query.date || '').trim();
  if (!requestedStandard) return res.status(400).json({ message: 'A standard is required.' });
  const scope = await getRequestClassScope(req, res, requestedStandard);
  if (!scope) return;
  const standard = scope.standard || requestedStandard;

  const attendanceDate = dateText ? parseDateOnlyShared(dateText) : null;
  if (dateText && !attendanceDate) {
    return res.status(400).json({ message: 'Choose a valid attendance date.' });
  }

  try {
    const students = await Student.find({ standard })
      .select('stuNo firstName middleName lastName standard')
      .sort({ middleName: 1 })
      .lean();

    const attendanceByStudent = new Map();
    if (attendanceDate && students.length) {
      const { start, end } = getUtcDayBoundsShared(attendanceDate);
      const studentIds = students.map((student) => student._id);
      const records = await Attendance.find({
        date: { $gte: start, $lt: end },
        'studentDetails.studentId': { $in: studentIds },
      })
        .sort({ updatedAt: -1, createdAt: -1 })
        .select('studentDetails')
        .lean();

      // If older data already contains duplicate records, prefer the most
      // recently updated status and avoid creating additional duplicates.
      for (const record of records) {
        for (const detail of record.studentDetails || []) {
          const studentId = String(detail.studentId);
          if (!attendanceByStudent.has(studentId)) {
            attendanceByStudent.set(studentId, {
              status: detail.status,
              reason: detail.reason || '',
              attendanceRecordId: String(record._id),
            });
          }
        }
      }
    }

    return res.json(students.map((student) => {
      const saved = attendanceByStudent.get(String(student._id));
      return {
        ...student,
        attendanceStatus: saved?.status || '',
        attendanceReason: saved?.reason || '',
        attendanceRecordId: saved?.attendanceRecordId || '',
      };
    }));
  } catch (error) {
    console.error('Unable to load attendance students:', error);
    return res.status(500).json({ message: 'Unable to load students.' });
  }
});

router.get('/attendances', async (req, res) => {
  try {
    const { date, standard: requestedStandard, middleName, stuNo, status } = req.query;
    const scope = await getRequestClassScope(req, res, requestedStandard);
    if (!scope) return;
    const standard = scope.standard || String(requestedStandard || '').trim();
    if (!standard) return res.status(400).json({ message: 'Choose a class to view attendance records.' });
    if (!date) return res.status(400).json({ message: 'Choose a date to view attendance records.' });
    const parsedDate = parseDateInputShared(date);
    if (!parsedDate) return res.status(400).json({ message: 'Choose a valid attendance date.' });
    if (status && !VALID_STATUSES.has(String(status))) return res.status(400).json({ message: 'Choose a valid attendance status.' });
    const dayStart = new Date(parsedDate);
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart);
    dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
    // Restrict the database query to students in the requested class. The
    // post-population filter below remains as a second boundary for legacy rows.
    const classStudents = await Student.find({ standard })
      .select('_id')
      .lean();
    if (!classStudents.length) return res.json([]);
    const classStudentIds = classStudents.map((student) => student._id);

    const attendances = await Attendance.find({
      date: { $gte: dayStart, $lt: dayEnd },
      'studentDetails.studentId': { $in: classStudentIds },
    })
      .sort({ date: -1, updatedAt: -1, _id: -1 })
      .populate({ path: 'studentDetails.studentId', model: 'Student', select: 'stuNo firstName middleName lastName standard' });
    const searchName = String(middleName || '').trim().toLowerCase();
    const searchStuNo = String(stuNo || '').trim().toLowerCase();
    const results = attendances.map((attendance) => {
      const studentDetails = attendance.studentDetails.filter((detail) => {
        const student = detail.studentId;
        if (!student) return false;
        if (standard && student.standard !== String(standard).trim()) return false;
        const fullName = [student.firstName, student.middleName, student.lastName].filter(Boolean).join(' ').toLowerCase();
        if (searchName && !fullName.includes(searchName)) return false;
        if (searchStuNo && !String(student.stuNo || '').toLowerCase().includes(searchStuNo)) return false;
        if (status && detail.status !== status) return false;
        return true;
      });
      return { ...attendance.toObject(), studentDetails };
    }).filter((attendance) => attendance.studentDetails.length > 0);
    return res.json(results);
  } catch (error) {
    console.error('Unable to fetch attendance records:', error?.name || 'query_error');
    return res.status(500).json({ message: 'Unable to fetch attendance records. Please try again.' });
  }
});

router.post('/attendance', async (req, res) => {
  try {
    const scope = await getRequestClassScope(req, res);
    if (!scope) return;
    const inputDate = parseDateInputShared(req.body.date);
    const studentDetails = req.body.studentDetails;

    if (!inputDate) return res.status(400).json({ message: 'A valid attendance date is required.' });
    if (!Array.isArray(studentDetails) || studentDetails.length === 0) {
      return res.status(400).json({ message: 'At least one student is required.' });
    }

    const day = getUtcDayBoundsShared(inputDate);
    const date = day.start;
    const uniqueStudentIds = new Set();

    for (const detail of studentDetails) {
      if (!detail || !mongoose.Types.ObjectId.isValid(detail.studentId)) {
        return res.status(400).json({ message: 'An attendance entry contains an invalid student ID.' });
      }
      const studentId = String(detail.studentId);
      if (uniqueStudentIds.has(studentId)) {
        return res.status(400).json({ message: 'A student can appear only once in an attendance entry.' });
      }
      uniqueStudentIds.add(studentId);

      if (!VALID_STATUSES.has(detail.status)) {
        return res.status(400).json({ message: 'Each student must be marked present or absent.' });
      }
      if (detail.status === 'absent' && !String(detail.reason || '').trim()) {
        return res.status(400).json({ message: 'An absence reason is required for every absent student.' });
      }
    }

    const existingStudents = await Student.find({ _id: { $in: [...uniqueStudentIds] } })
      .select('_id standard firstName middleName lastName')
      .lean();
    if (existingStudents.length !== uniqueStudentIds.size) {
      return res.status(400).json({ message: 'One or more students do not exist.' });
    }
    if (scope.isTeacher && existingStudents.some((student) => String(student.standard || '').trim() !== scope.standard)) {
      return res.status(403).json({ code: 'TEACHER_CLASS_FORBIDDEN', message: 'Attendance can only be saved for students in your assigned class (' + scope.standard + ').' });
    }

    // Reconcile with records already saved for this day. Re-submitting a class
    // updates its saved statuses instead of creating duplicate student entries.
    const records = await Attendance.find({
      date: { $gte: day.start, $lt: day.end },
      'studentDetails.studentId': { $in: [...uniqueStudentIds] },
    }).sort({ updatedAt: -1, createdAt: -1 });

    const { recordsToSave, newEntries, statusChanges, updatedCount } =
      reconcileAttendanceEntries(studentDetails, records);

    // Validate everything before writing, then save each existing attendance
    // document once even when multiple children belong to it.
    const updatedRecords = await Promise.all(recordsToSave.map((record) => record.save()));

    let createdRecord = null;
    if (newEntries.length) {
      createdRecord = await Attendance.create({
        date,
        studentDetails: newEntries,
      });
    }

    const dateKey = date.toISOString().slice(0, 10);
    const studentById = new Map(existingStudents.map((student) => [String(student._id), student]));
    const attendanceTransitions = [
      ...newEntries.map((entry) => ({ ...entry, previousStatus: null })),
      ...statusChanges,
    ];
    await Promise.all(attendanceTransitions.map(async (transition) => {
      const studentId = String(transition.studentId);
      const student = studentById.get(studentId);
      const studentName = [student?.firstName, student?.middleName, student?.lastName].filter(Boolean).join(' ').trim() || 'Your child';
      const sourcePrefix = studentId + ':' + dateKey;
      if (transition.status === 'absent') {
        await safelySuppressNotificationsForSource({
          sourceType: 'attendance-correction',
          sourceId: sourcePrefix,
          sourceIdPrefix: true,
          reason: 'The attendance status was changed again.',
        });
        await safelyNotifyStudentParents(studentId, {
          category: 'attendance',
          title: 'Attendance update',
          message: studentName + ' was marked absent on ' + dateKey + '.',
          href: '/parent-portal',
          priority: 'important',
          sourceType: 'attendance-absence',
          sourceId: sourcePrefix + ':' + Date.now(),
        });
      } else if (transition.previousStatus === 'absent' && transition.status === 'present') {
        await safelySuppressNotificationsForSource({
          sourceType: 'attendance-absence',
          sourceId: sourcePrefix,
          sourceIdPrefix: true,
          reason: 'Attendance was corrected to present.',
        });
        await safelyNotifyStudentParents(studentId, {
          category: 'attendance',
          title: 'Attendance corrected',
          message: studentName + '’s attendance for ' + dateKey + ' has been corrected to present.',
          href: '/parent-portal',
          priority: 'important',
          sourceType: 'attendance-correction',
          sourceId: sourcePrefix + ':' + Date.now(),
        });
      }
    }));

    const message = updatedCount && newEntries.length
      ? `Attendance saved. ${updatedCount} existing entries updated and ${newEntries.length} new entries added.`
      : updatedCount
        ? `Attendance saved. ${updatedCount} existing entries updated; no duplicate records were created.`
        : `Attendance saved for ${newEntries.length} students.`;

    return res.status(createdRecord ? 201 : 200).json({
      message,
      attendance: createdRecord || updatedRecords[0] || null,
      createdCount: newEntries.length,
      updatedCount,
    });
  } catch (error) {
    console.error('Unable to save attendance:', error);
    return res.status(500).json({ message: 'Unable to save attendance.' });
  }
});

router.put('/attendances/:attendanceId/student/:studentId', async (req, res) => {
  try {
    const scope = await getRequestClassScope(req, res);
    if (!scope) return;
    const { attendanceId, studentId } = req.params;
    const status = String(req.body.status || '').trim();
    const reason = String(req.body.reason || '').trim();

    if (!mongoose.Types.ObjectId.isValid(attendanceId) || !mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid attendance or student ID.' });
    }
    if (!VALID_STATUSES.has(status)) {
      return res.status(400).json({ message: 'Status must be present or absent.' });
    }
    if (status === 'absent' && !reason) {
      return res.status(400).json({ message: 'An absence reason is required.' });
    }

    const attendance = await Attendance.findById(attendanceId);
    if (!attendance) return res.status(404).json({ message: 'Attendance record not found.' });

    const detail = attendance.studentDetails.find((entry) => String(entry.studentId) === studentId);
    if (!detail) return res.status(404).json({ message: 'Student is not part of this attendance record.' });
    const previousStatus = detail.status;
    if (scope.isTeacher) {
      const student = await Student.findById(studentId).select('standard').lean();
      if (!student || String(student.standard || '').trim() !== scope.standard) {
        return res.status(403).json({ code: 'TEACHER_CLASS_FORBIDDEN', message: 'You can only change attendance for your assigned class (' + scope.standard + ').' });
      }
    }

    detail.status = status;
    detail.reason = status === 'absent' ? reason : '';
    await attendance.save();
    if (previousStatus !== status) {
      const student = await Student.findById(studentId).select('firstName middleName lastName').lean();
      const studentName = [student?.firstName, student?.middleName, student?.lastName].filter(Boolean).join(' ').trim() || 'Your child';
      const dateKey = new Date(attendance.date).toISOString().slice(0, 10);
      const sourcePrefix = String(studentId) + ':' + dateKey;
      if (status === 'absent') {
        await safelySuppressNotificationsForSource({
          sourceType: 'attendance-correction',
          sourceId: sourcePrefix,
          sourceIdPrefix: true,
          reason: 'The attendance status was changed again.',
        });
        await safelyNotifyStudentParents(studentId, {
          category: 'attendance',
          title: 'Attendance update',
          message: studentName + ' was marked absent on ' + dateKey + '.',
          href: '/parent-portal',
          priority: 'important',
          sourceType: 'attendance-absence',
          sourceId: sourcePrefix + ':' + Date.now(),
        });
      } else if (previousStatus === 'absent' && status === 'present') {
        await safelySuppressNotificationsForSource({
          sourceType: 'attendance-absence',
          sourceId: sourcePrefix,
          sourceIdPrefix: true,
          reason: 'Attendance was corrected to present.',
        });
        await safelyNotifyStudentParents(studentId, {
          category: 'attendance',
          title: 'Attendance corrected',
          message: studentName + '’s attendance for ' + dateKey + ' has been corrected to present.',
          href: '/parent-portal',
          priority: 'important',
          sourceType: 'attendance-correction',
          sourceId: sourcePrefix + ':' + Date.now(),
        });
      }
    }

    return res.json({ message: 'Attendance status updated successfully.' });
  } catch (error) {
    console.error('Unable to update attendance:', error);
    return res.status(500).json({ message: 'Unable to update attendance.' });
  }
});

module.exports = router;
