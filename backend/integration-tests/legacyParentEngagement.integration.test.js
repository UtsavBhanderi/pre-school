'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const configuredUri = String(process.env.MONGO_INTEGRATION_URI || '').trim();

test('single-school parent engagement supports homework, private messages and polls', {
  skip: !configuredUri ? 'Set MONGO_INTEGRATION_URI to a disposable MongoDB replica set.' : false,
}, async (t) => {
  const parsedUri = new URL(configuredUri);
  parsedUri.pathname = '/preschool_parent_engagement_' + crypto.randomBytes(6).toString('hex');
  const isolatedUri = parsedUri.toString();
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'integration-only-secret-at-least-32-characters';
  process.env.MONGO_URI = isolatedUri;
  process.env.NODE_ENV = 'test';
  process.env.SINGLE_SCHOOL_NAME = 'Engagement Test School';
  process.env.NOTIFICATION_EMAIL_ENABLED = 'false';

  const { app } = require('../server');
  const User = require('../models/User');
  const Student = require('../models/Student');
  const Teacher = require('../models/Teacher');
  const ParentAccount = require('../models/ParentAccount');
  const HomeworkAssignment = require('../models/HomeworkAssignment');
  const ParentComplaint = require('../models/ParentComplaint');
  const ParentPoll = require('../models/ParentPoll');
  const SchoolMessage = require('../models/SchoolMessage');
  const Announcement = require('../models/Announcement');
  const Notification = require('../models/Notification');
  const NotificationDelivery = require('../models/NotificationDelivery');
  const NotificationPreference = require('../models/NotificationPreference');
  const Attendance = require('../models/Attendance');
  const { getTodayInTimeZone } = require('../utils/zonedDate');
  const { processOneNotificationEmail } = require('../utils/notificationDeliveryWorker');
  const { parseDateOnly } = require('../utils/dateOnly');

  await mongoose.connect(isolatedUri, { serverSelectionTimeoutMS: 10000 });
  const server = app.listen(0);
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const tag = crypto.randomBytes(5).toString('hex');
  const admin = await User.create({ username: 'School Admin ' + tag, email: 'admin-' + tag + '@example.test', password: 'admin-test-password-123', role: 'admin' });
  const parent = await User.create({ username: 'Family Parent ' + tag, email: 'parent-' + tag + '@example.test', password: 'parent-test-password-123', role: 'parent' });
  const outsider = await User.create({ username: 'Other Parent ' + tag, email: 'other-' + tag + '@example.test', password: 'other-test-password-123', role: 'parent' });
  const teacher = await User.create({ username: 'Class Teacher ' + tag, email: 'teacher-' + tag + '@example.test', password: 'teacher-test-password-123', role: 'teacher' });
  const unassignedTeacher = await User.create({ username: 'Unassigned Teacher ' + tag, email: 'unassigned-teacher-' + tag + '@example.test', password: 'unassigned-teacher-password-123', role: 'teacher' });
  const withdrawnParent = await User.create({ username: 'Former Family ' + tag, email: 'former-parent-' + tag + '@example.test', password: 'former-parent-password-123', role: 'parent' });
  const teacherProfile = await Teacher.create({ Email: teacher.email, standard: 'Nursery', GR_No: 'ENG-TEACHER-' + tag });
  const student = await Student.create({
    stuNo: 'GR-' + tag, firstName: 'Aarav', middleName: 'Family', lastName: 'Child',
    standard: 'Nursery', batchYear: '2026-2027', parentEmail: parent.email,
    FatherName: parent.username, FatherMobileNumber: 9876543210,
  });
  const withdrawnStudent = await Student.create({
    stuNo: 'GR-WITHDRAWN-' + tag, firstName: 'Former', lastName: 'Child',
    standard: 'Nursery', batchYear: '2026-2027', status: 'withdrawn',
  });
  const otherStudent = await Student.create({
    stuNo: 'GR-OTHER-' + tag, firstName: 'Other', lastName: 'Child',
    standard: 'Nursery', batchYear: '2026-2027', parentEmail: outsider.email,
    FatherName: outsider.username, FatherMobileNumber: 9123456789,
  });
  const differentClassStudent = await Student.create({
    stuNo: 'GR-PRIMARY-' + tag, firstName: 'Primary', lastName: 'Only Child',
    standard: 'Primary', batchYear: '2026-2027', parentEmail: outsider.email,
  });
  await ParentAccount.create({ userId: parent._id, studentIds: [student._id], registeredPhone: '9876543210' });
  await ParentAccount.create({ userId: outsider._id, studentIds: [otherStudent._id], registeredPhone: '9123456789' });
  // Regression fixture: a non-parent role must not gain parent portal access
  // even if a legacy family-link document is accidentally attached to it.
  await ParentAccount.create({ userId: teacher._id, studentIds: [student._id], registeredPhone: '9876543210' });
  await ParentAccount.create({ userId: withdrawnParent._id, studentIds: [withdrawnStudent._id], registeredPhone: '9000000000' });

  const tokenFor = (user) => jwt.sign({ user: { id: String(user._id), role: user.role, authVersion: 0 } }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const adminToken = tokenFor(admin);
  const parentToken = tokenFor(parent);
  const outsiderToken = tokenFor(outsider);
  const teacherToken = tokenFor(teacher);
  const unassignedTeacherToken = tokenFor(unassignedTeacher);
  const withdrawnParentToken = tokenFor(withdrawnParent);
  async function api(path, { token, method = 'GET', body } = {}) {
    const url = new URL(path, 'http://127.0.0.1:' + server.address().port);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: { ...(token ? { 'x-auth-token': token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      throw new Error('Integration API request failed for ' + url.pathname + ': ' + error.message);
    }
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null };
  }

  t.after(async () => {
    await Promise.allSettled([
      HomeworkAssignment.deleteMany({}), ParentComplaint.deleteMany({}), ParentPoll.deleteMany({}), SchoolMessage.deleteMany({}), Announcement.deleteMany({}), Notification.deleteMany({}), NotificationDelivery.deleteMany({}), NotificationPreference.deleteMany({}),
      ParentAccount.deleteMany({}), Teacher.deleteOne({ _id: teacherProfile._id }), Student.deleteMany({ _id: { $in: [student._id, otherStudent._id, withdrawnStudent._id, differentClassStudent._id] } }),
      User.deleteMany({ _id: { $in: [admin._id, parent._id, outsider._id, teacher._id, unassignedTeacher._id, withdrawnParent._id] } }),
      mongoose.connection.dropDatabase(),
    ]);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  await t.test('archiving an unread notification also marks it read', async () => {
    const notification = await Notification.create({
      userId: parent._id,
      category: 'system',
      title: 'Archive read-state regression',
      message: 'This unread notification is being archived.',
      href: '/parent-portal',
      dedupeKey: 'archive-read-state:' + tag,
    });
    const pendingDelivery = await NotificationDelivery.create({
      notificationId: notification._id,
      userId: parent._id,
      channel: 'email',
      recipient: parent.email,
      subject: 'Archive cancellation test',
      text: 'This queued email should be cancelled.',
      status: 'pending',
      dedupeKey: 'archive-read-state-email:' + tag,
    });
    assert.equal(notification.readAt, null);

    const archivedResponse = await api('/api/notifications/' + notification._id + '/archive', {
      token: parentToken,
      method: 'PATCH',
    });
    assert.equal(archivedResponse.status, 200);

    const archivedInbox = await api('/api/notifications?archived=true', { token: parentToken });
    assert.equal(archivedInbox.status, 200);
    const archivedItem = archivedInbox.data.notifications.find((item) => item.id === String(notification._id));
    assert.ok(archivedItem);
    assert.ok(archivedItem.readAt, 'Archived notification must no longer be unread.');

    const persisted = await Notification.findById(notification._id).lean();
    assert.ok(persisted.archivedAt);
    assert.ok(persisted.readAt);
    const cancelledDelivery = await NotificationDelivery.findById(pendingDelivery._id).lean();
    assert.equal(cancelledDelivery.status, 'skipped');
    assert.equal(cancelledDelivery.lockToken, '');
    assert.match(cancelledDelivery.lastError, /archived before email delivery/i);
  });

  let homeworkId;
  await t.test('a teacher role cannot use a linked parent account to access family data', async () => {
    const legacySummary = await api('/api/parent-portal/summary', { token: teacherToken });
    assert.equal(legacySummary.status, 403);

    const engagementHomework = await api('/api/school-engagement/parent/homework', { token: teacherToken });
    assert.equal(engagementHomework.status, 403);
    assert.match(engagementHomework.data.message, /parent accounts/i);
  });

  await t.test('parent attendance summaries use the school date and show only the newest status once per child and day', async () => {
    const today = getTodayInTimeZone(process.env.SCHOOL_TIME_ZONE || 'Asia/Kolkata');
    const attendanceDate = parseDateOnly(today);
    assert.ok(attendanceDate);

    await Attendance.create({
      date: attendanceDate,
      standard: 'Nursery',
      studentDetails: [{ studentId: student._id, status: 'absent', reason: 'Older duplicate entry' }],
    });
    await Attendance.create({
      date: attendanceDate,
      standard: 'Nursery',
      studentDetails: [{ studentId: student._id, status: 'present' }],
    });

    const summary = await api('/api/parent-portal/summary', { token: parentToken });
    assert.equal(summary.status, 200);
    assert.equal(summary.data.date, today);
    assert.equal(summary.data.attendanceToday.present, 1);
    assert.equal(summary.data.attendanceToday.absent, 0);

    const history = await api('/api/parent-portal/attendance?from=' + today + '&to=' + today, { token: parentToken });
    assert.equal(history.status, 200);
    const childHistory = history.data.children.find((item) => item.child.id === String(student._id));
    assert.ok(childHistory);
    assert.equal(childHistory.records.length, 1);
    assert.equal(childHistory.records[0].status, 'present');
  });

  await t.test('new absence entries notify only the family linked to that child', async () => {
    const today = getTodayInTimeZone(process.env.SCHOOL_TIME_ZONE || 'Asia/Kolkata');
    const saved = await api('/api/attendance/attendance', {
      token: adminToken,
      method: 'POST',
      body: {
        date: today,
        studentDetails: [{ studentId: String(student._id), status: 'absent', reason: 'Private test reason' }],
      },
    });
    assert.ok([200, 201].includes(saved.status));
    const [parentInbox, outsiderInbox] = await Promise.all([
      api('/api/notifications', { token: parentToken }),
      api('/api/notifications', { token: outsiderToken }),
    ]);
    const alert = parentInbox.data.notifications.find((item) => item.category === 'attendance' && item.sourceType === 'attendance-absence');
    assert.ok(alert);
    assert.match(alert.message, /marked absent/);
    assert.doesNotMatch(alert.message, /Private test reason/);
    assert.ok(!outsiderInbox.data.notifications.some((item) => item.sourceType === 'attendance-absence'));

    const corrected = await api('/api/attendance/attendance', {
      token: adminToken,
      method: 'POST',
      body: {
        date: today,
        studentDetails: [{ studentId: String(student._id), status: 'present', reason: '' }],
      },
    });
    assert.ok([200, 201].includes(corrected.status));
    const [activeInbox, archivedInbox] = await Promise.all([
      api('/api/notifications', { token: parentToken }),
      api('/api/notifications?archived=true', { token: parentToken }),
    ]);
    assert.ok(activeInbox.data.notifications.some((item) =>
      item.category === 'attendance'
      && item.sourceType === 'attendance-correction'
      && /corrected to present/i.test(item.message)
    ), 'Parents should receive a correction alert when an absence is changed to present.');
    assert.ok(!activeInbox.data.notifications.some((item) => item.id === alert.id),
      'The obsolete absence alert should leave the active inbox.');
    assert.ok(archivedInbox.data.notifications.some((item) => item.id === alert.id),
      'The obsolete absence alert should remain available in archived history.');
  });

  await t.test('teacher daily work report submissions notify school administrators', async () => {
    const submitted = await api('/api/dailyWorkReport', {
      token: teacherToken,
      method: 'POST',
      body: {
        TimeIn: '08:00',
        TimeOut: '12:00',
        subject: 'Story Time',
        standard: 'Nursery',
        dailyWorkReport: 'Completed story reading and classroom activities.',
        totalStudents: 12,
      },
    });
    assert.equal(submitted.status, 201);
    const adminInbox = await api('/api/notifications', { token: adminToken });
    assert.ok(adminInbox.data.notifications.some((item) =>
      item.category === 'daily_work_report'
      && item.sourceType === 'daily-work-report'
      && item.sourceId === String(submitted.data.report._id)
      && item.message.includes('Nursery')
    ));
  });

  await t.test('staff publishes class homework and parents see only linked children', async () => {
    const published = await api('/api/school-engagement/staff/homework', {
      token: adminToken, method: 'POST',
      body: { title: 'Practice colours', instructions: 'Name three colours at home.', standard: 'Nursery', dueDate: new Date(Date.now() + 86400000).toISOString() },
    });
    assert.equal(published.status, 201);
    homeworkId = published.data.homeworkId;
    const [parentInboxAfterHomework, teacherInboxAfterHomework] = await Promise.all([
      api('/api/notifications', { token: parentToken }),
      api('/api/notifications', { token: teacherToken }),
    ]);
    assert.ok(parentInboxAfterHomework.data.notifications.some((item) => item.sourceType === 'homework-assignment' && item.sourceId === homeworkId));
    assert.ok(teacherInboxAfterHomework.data.notifications.some((item) => item.sourceType === 'homework-assignment-staff' && item.sourceId === homeworkId));
    const emailQueue = await NotificationDelivery.find({
      userId: { $in: [parent._id, teacher._id] },
      dedupeKey: { $regex: '^email:' },
    }).lean();
    assert.ok(emailQueue.some((item) => String(item.userId) === String(parent._id) && item.status === 'skipped' && /disabled/i.test(item.lastError)));
    assert.ok(emailQueue.some((item) => String(item.userId) === String(teacher._id) && item.status === 'skipped'));
    const list = await api('/api/school-engagement/parent/homework', { token: parentToken });
    assert.equal(list.status, 200);
    assert.equal(list.data.homework.length, 1);
    assert.equal(list.data.homework[0].children.length, 1);
    assert.equal(list.data.homework[0].children[0].name, 'Aarav Family Child');
    const outsiderList = await api('/api/school-engagement/parent/homework', { token: outsiderToken });
    assert.equal(outsiderList.data.homework[0].children[0].name, 'Other Child');
    const completed = await api('/api/school-engagement/parent/homework/' + homeworkId + '/submissions', {
      token: parentToken, method: 'POST', body: { studentId: String(student._id), responseText: 'We practised red, blue and green.' },
    });
    assert.equal(completed.status, 200);
    const [teacherInboxAfterSubmission, adminInboxAfterSubmission] = await Promise.all([
      api('/api/notifications', { token: teacherToken }),
      api('/api/notifications', { token: adminToken }),
    ]);
    assert.ok(teacherInboxAfterSubmission.data.notifications.some((item) => item.sourceType === 'homework-submission'));
    assert.ok(adminInboxAfterSubmission.data.notifications.some((item) => item.sourceType === 'homework-submission-admin'));

    const identicalResubmission = await api('/api/school-engagement/parent/homework/' + homeworkId + '/submissions', {
      token: parentToken,
      method: 'POST',
      body: { studentId: String(student._id), responseText: 'We practised red, blue and green.' },
    });
    assert.equal(identicalResubmission.status, 200);
    const [teacherInboxAfterIdentical, adminInboxAfterIdentical] = await Promise.all([
      api('/api/notifications', { token: teacherToken }),
      api('/api/notifications', { token: adminToken }),
    ]);
    assert.equal(teacherInboxAfterIdentical.data.notifications.some((item) => item.sourceType === 'homework-submission-update'), false);
    assert.equal(adminInboxAfterIdentical.data.notifications.some((item) => item.sourceType === 'homework-submission-admin-update'), false);

    const revisedResponse = 'We practised red, blue and green, and named yellow.';
    const updatedSubmission = await api('/api/school-engagement/parent/homework/' + homeworkId + '/submissions', {
      token: parentToken,
      method: 'POST',
      body: { studentId: String(student._id), responseText: revisedResponse },
    });
    assert.equal(updatedSubmission.status, 200);
    const [teacherInboxAfterUpdate, adminInboxAfterUpdate] = await Promise.all([
      api('/api/notifications', { token: teacherToken }),
      api('/api/notifications', { token: adminToken }),
    ]);
    assert.ok(teacherInboxAfterUpdate.data.notifications.some((item) => item.sourceType === 'homework-submission-update' && item.sourceId.startsWith(homeworkId + ':' + String(student._id) + ':')));
    assert.ok(adminInboxAfterUpdate.data.notifications.some((item) => item.sourceType === 'homework-submission-admin-update' && item.sourceId.startsWith(homeworkId + ':' + String(student._id) + ':')));

    const after = await api('/api/school-engagement/parent/homework', { token: parentToken });
    assert.equal(after.data.homework[0].children[0].submitted, true);
    assert.equal(after.data.homework[0].children[0].responseText, revisedResponse);

    // Close the cross-role loop: the assigned class teacher must be able to
    // review the parent's latest response, while class scoping remains enforced
    // by the staff endpoint and its populated child allow-list.
    const teacherReview = await api('/api/school-engagement/staff/homework', { token: teacherToken });
    assert.equal(teacherReview.status, 200);
    const reviewedAssignment = teacherReview.data.homework.find((item) => item.id === homeworkId);
    assert.ok(reviewedAssignment, 'The assigned teacher should receive the published class homework.');
    assert.equal(reviewedAssignment.submissionCount, 1);
    assert.deepEqual(reviewedAssignment.submissions[0], {
      child: 'Aarav Family Child',
      admissionNumber: student.stuNo,
      parent: parent.username,
      responseText: revisedResponse,
      submittedAt: reviewedAssignment.submissions[0].submittedAt,
    });
    assert.ok(reviewedAssignment.submissions[0].submittedAt, 'The teacher review should include the submission time.');
  });

  let complaintId;
  await t.test('parents can create private child-linked complaints and staff can respond', async () => {
    const created = await api('/api/school-engagement/parent/complaints', {
      token: parentToken, method: 'POST',
      body: { studentId: String(student._id), category: 'classroom', subject: 'Classroom concern', message: 'Please call me about the classroom activity.' },
    });
    assert.equal(created.status, 201);
    complaintId = created.data.complaintId;
    const adminInboxAfterComplaint = await api('/api/notifications', { token: adminToken });
    const complaintAlert = adminInboxAfterComplaint.data.notifications.find((item) => item.category === 'parent_complaint' && item.sourceId === complaintId);
    assert.ok(complaintAlert, 'A new private parent message should alert administrators.');
    const parentList = await api('/api/school-engagement/parent/complaints', { token: parentToken });
    assert.equal(parentList.data.complaints.length, 1);
    const outsiderList = await api('/api/school-engagement/parent/complaints', { token: outsiderToken });
    assert.equal(outsiderList.data.complaints.length, 0);
    const staffList = await api('/api/school-engagement/staff/complaints', { token: adminToken });
    assert.equal(staffList.data.complaints.length, 1);
    const reply = await api('/api/school-engagement/staff/complaints/' + complaintId, {
      token: adminToken, method: 'PATCH',
      body: { status: 'resolved', schoolReply: 'Thank you. The class teacher will call you today.' },
    });
    assert.equal(reply.status, 200);
    const [updated, parentInboxAfterReply] = await Promise.all([
      api('/api/school-engagement/parent/complaints', { token: parentToken }),
      api('/api/notifications', { token: parentToken }),
    ]);
    assert.ok(parentInboxAfterReply.data.notifications.some((item) => item.category === 'complaint_reply' && item.sourceId === complaintId), 'A school reply should notify the linked parent account.');
    assert.equal(updated.data.complaints[0].status, 'resolved');
    assert.match(updated.data.complaints[0].schoolReply, /class teacher/);
  });

  let pollId;
  await t.test('parents can vote once and only aggregate poll results are returned', async () => {
    const created = await api('/api/school-engagement/staff/polls', {
      token: adminToken, method: 'POST',
      body: { question: 'Which day suits the family picnic?', options: ['Saturday', 'Sunday'], standard: 'all', endsAt: new Date(Date.now() + 86400000).toISOString() },
    });
    assert.equal(created.status, 201);
    pollId = created.data.pollId;
    const list = await api('/api/school-engagement/parent/polls', { token: parentToken });
    assert.equal(list.status, 200);
    assert.equal(list.data.polls.length, 1);
    const vote = await api('/api/school-engagement/parent/polls/' + pollId + '/votes', { token: parentToken, method: 'POST', body: { optionIndex: 1 } });
    assert.equal(vote.status, 200);
    assert.equal(vote.data.poll.results[1], 1);
    const secondVote = await api('/api/school-engagement/parent/polls/' + pollId + '/votes', { token: parentToken, method: 'POST', body: { optionIndex: 0 } });
    assert.equal(secondVote.status, 409);
    const staffPolls = await api('/api/school-engagement/staff/polls', { token: adminToken });
    assert.equal(staffPolls.data.polls[0].totalVotes, 1);
    assert.equal(JSON.stringify(staffPolls.data.polls[0]).includes(String(parent._id)), false);
  });

  await t.test('school notices are available to parents and teachers according to audience', async () => {
    const everyoneNotice = await api('/api/announcements', {
      token: adminToken, method: 'POST',
      body: { title: 'Everyone welcome', message: 'The school picnic is on Friday.', audience: 'all' },
    });
    assert.equal(everyoneNotice.status, 201);
    const parentNotices = await api('/api/announcements', { token: parentToken });
    const teacherNotices = await api('/api/announcements', { token: teacherToken });
    assert.equal(parentNotices.status, 200);
    assert.equal(teacherNotices.status, 200);
    assert.ok(parentNotices.data.some((item) => item._id === everyoneNotice.data.announcement._id));
    assert.ok(teacherNotices.data.some((item) => item._id === everyoneNotice.data.announcement._id));
    const [parentNoticeInbox, teacherNoticeInbox] = await Promise.all([
      api('/api/notifications', { token: parentToken }),
      api('/api/notifications', { token: teacherToken }),
    ]);
    assert.ok(parentNoticeInbox.data.notifications.some((item) => item.category === 'announcement' && item.sourceId === everyoneNotice.data.announcement._id));
    assert.ok(teacherNoticeInbox.data.notifications.some((item) => item.category === 'announcement' && item.sourceId === everyoneNotice.data.announcement._id));

    const editedNotice = await api('/api/announcements/' + everyoneNotice.data.announcement._id, {
      token: adminToken,
      method: 'PUT',
      body: { message: 'The school picnic has moved to Saturday.' },
    });
    assert.equal(editedNotice.status, 200);
    const [parentAfterNoticeEdit, teacherAfterNoticeEdit] = await Promise.all([
      api('/api/notifications', { token: parentToken }),
      api('/api/notifications', { token: teacherToken }),
    ]);
    assert.ok(parentAfterNoticeEdit.data.notifications.some((item) =>
      item.sourceType === 'announcement-update' && item.sourceId.startsWith(everyoneNotice.data.announcement._id + ':')
    ));
    assert.ok(teacherAfterNoticeEdit.data.notifications.some((item) =>
      item.sourceType === 'announcement-update' && item.sourceId.startsWith(everyoneNotice.data.announcement._id + ':')
    ));
    const noticeArchive = await api('/api/announcements/' + everyoneNotice.data.announcement._id + '/status', {
      token: adminToken,
      method: 'PATCH',
      body: { isActive: false },
    });
    assert.equal(noticeArchive.status, 200);
    const parentAfterNoticeArchive = await api('/api/notifications', { token: parentToken });
    assert.ok(parentAfterNoticeArchive.data.notifications.some((item) =>
      item.sourceType === 'announcement-status' && item.sourceId.startsWith(everyoneNotice.data.announcement._id + ':')
    ));

    const scheduledStartsAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const scheduledNotice = await api('/api/announcements', {
      token: adminToken,
      method: 'POST',
      body: {
        title: 'Scheduled notice cancellation',
        message: 'This notice should never be delivered.',
        audience: 'parents',
        startsAt: scheduledStartsAt.toISOString(),
      },
    });
    assert.equal(scheduledNotice.status, 201);
    const scheduledNotification = await Notification.findOne({
      sourceType: 'announcement',
      sourceId: String(scheduledNotice.data.announcement._id),
      userId: parent._id,
    }).lean();
    assert.ok(scheduledNotification);
    assert.ok(scheduledNotification.availableAt > new Date());
    const scheduledDelivery = await NotificationDelivery.findOne({ notificationId: scheduledNotification._id }).lean();
    assert.ok(scheduledDelivery);
    const cancelScheduledNotice = await api('/api/announcements/' + scheduledNotice.data.announcement._id + '/status', {
      token: adminToken,
      method: 'PATCH',
      body: { isActive: false },
    });
    assert.equal(cancelScheduledNotice.status, 200);
    const cancelledNotification = await Notification.findById(scheduledNotification._id).lean();
    const cancelledDelivery = await NotificationDelivery.findOne({ notificationId: scheduledNotification._id }).lean();
    assert.ok(cancelledNotification.archivedAt);
    assert.ok(cancelledNotification.deliverySuppressedAt);
    assert.equal(cancelledDelivery.status, 'skipped');
    assert.match(cancelledDelivery.lastError, /archived before delivery/i);

    const teachersOnly = await api('/api/announcements', {
      token: adminToken, method: 'POST',
      body: { title: 'Staff reminder', message: 'Please meet in the staff room.', audience: 'teachers' },
    });
    assert.equal(teachersOnly.status, 201);
    const refreshedParents = await api('/api/announcements', { token: parentToken });
    const refreshedTeachers = await api('/api/announcements', { token: teacherToken });
    assert.ok(refreshedParents.data.every((item) => item._id !== teachersOnly.data.announcement._id));
    assert.ok(refreshedTeachers.data.some((item) => item._id === teachersOnly.data.announcement._id));

    const parentsOnly = await api('/api/announcements', {
      token: adminToken, method: 'POST',
      body: { title: 'Family reminder', message: 'Please update your contact details.', audience: 'parents' },
    });
    assert.equal(parentsOnly.status, 201);
    const finalParents = await api('/api/announcements', { token: parentToken });
    const finalTeachers = await api('/api/announcements', { token: teacherToken });
    assert.ok(finalParents.data.some((item) => item._id === parentsOnly.data.announcement._id));
    assert.ok(finalTeachers.data.every((item) => item._id !== parentsOnly.data.announcement._id));
    const parentManageDenied = await api('/api/announcements/manage', { token: parentToken });
    assert.equal(parentManageDenied.status, 403);
  });
  await t.test('archived school messages disappear from teacher feeds but remain visible to administrators', async () => {
    const created = await api('/api/school-engagement/staff/messages', {
      token: adminToken,
      method: 'POST',
      body: { title: 'Temporary teacher update', message: 'This message will be archived for the visibility test.', audience: 'teachers' },
    });
    assert.equal(created.status, 201);
    const messageId = created.data.item.id;

    const archived = await api('/api/school-engagement/staff/messages/' + messageId + '/status', {
      token: adminToken, method: 'PATCH', body: { isActive: false },
    });
    assert.equal(archived.status, 200);

    const [teacherFeed, adminFeed] = await Promise.all([
      api('/api/school-engagement/staff/messages', { token: teacherToken }),
      api('/api/school-engagement/staff/messages', { token: adminToken }),
    ]);
    assert.equal(teacherFeed.status, 200);
    assert.ok(teacherFeed.data.messages.every((item) => item.id !== messageId));
    const archivedForAdmin = adminFeed.data.messages.find((item) => item.id === messageId);
    assert.ok(archivedForAdmin);
    assert.equal(archivedForAdmin.isActive, false);
    const teacherInboxAfterArchive = await api('/api/notifications', { token: teacherToken });
    assert.ok(teacherInboxAfterArchive.data.notifications.some((item) =>
      item.category === 'school_message'
      && item.sourceType === 'school-message-status'
      && item.sourceId.startsWith(messageId + ':')
    ), 'Teachers should be alerted when a school message is withdrawn.');
  });

  await t.test('admin messages and teacher polls are delivered only to their selected audiences', async () => {
    const teachersOnly = await api('/api/school-engagement/staff/messages', {
      token: adminToken, method: 'POST',
      body: { title: 'Teacher briefing', message: 'Staff meeting at 8:30 AM.', audience: 'teachers', priority: 'important' },
    });
    assert.equal(teachersOnly.status, 201);
    const teacherList = await api('/api/school-engagement/staff/messages', { token: teacherToken });
    assert.equal(teacherList.status, 200);
    assert.ok(teacherList.data.messages.some((item) => item.id === teachersOnly.data.item.id));
    const parentList = await api('/api/school-engagement/parent/messages', { token: parentToken });
    assert.equal(parentList.status, 200);
    assert.ok(parentList.data.messages.every((item) => item.id !== teachersOnly.data.item.id));

    const read = await api('/api/school-engagement/staff/messages/' + teachersOnly.data.item.id + '/read', {
      token: teacherToken, method: 'POST',
    });
    assert.equal(read.status, 200);
    const teacherAfterRead = await api('/api/school-engagement/staff/messages', { token: teacherToken });
    assert.equal(teacherAfterRead.data.messages.find((item) => item.id === teachersOnly.data.item.id).hasRead, true);

    const everyone = await api('/api/school-engagement/staff/messages', {
      token: adminToken, method: 'POST',
      body: { title: 'School holiday update', message: 'The school will remain closed tomorrow.', audience: 'all' },
    });
    assert.equal(everyone.status, 201);
    const parentUpdates = await api('/api/school-engagement/parent/messages', { token: parentToken });
    const teacherUpdates = await api('/api/school-engagement/staff/messages', { token: teacherToken });
    assert.ok(parentUpdates.data.messages.some((item) => item.id === everyone.data.item.id));
    assert.ok(teacherUpdates.data.messages.some((item) => item.id === everyone.data.item.id));

    const teacherBroadcastDenied = await api('/api/school-engagement/staff/messages', {
      token: teacherToken, method: 'POST',
      body: { title: 'Not permitted', message: 'Teachers cannot send school-wide notices.', audience: 'all' },
    });
    assert.equal(teacherBroadcastDenied.status, 403);

    const teacherPoll = await api('/api/school-engagement/staff/polls', {
      token: adminToken, method: 'POST',
      body: {
        question: 'Which staff training time works best?',
        options: ['Before school', 'After school'],
        standard: 'all',
        audience: 'teachers',
        endsAt: new Date(Date.now() + 86400000).toISOString(),
      },
    });
    assert.equal(teacherPoll.status, 201);
    const teacherPolls = await api('/api/school-engagement/staff/polls', { token: teacherToken });
    assert.ok(teacherPolls.data.polls.some((item) => item.id === teacherPoll.data.pollId));
    const parentPolls = await api('/api/school-engagement/parent/polls', { token: parentToken });
    assert.ok(parentPolls.data.polls.every((item) => item.id !== teacherPoll.data.pollId));

    const teacherVote = await api('/api/school-engagement/staff/polls/' + teacherPoll.data.pollId + '/votes', {
      token: teacherToken, method: 'POST', body: { optionIndex: 1 },
    });
    assert.equal(teacherVote.status, 200);
    const repeatTeacherVote = await api('/api/school-engagement/staff/polls/' + teacherPoll.data.pollId + '/votes', {
      token: teacherToken, method: 'POST', body: { optionIndex: 0 },
    });
    assert.equal(repeatTeacherVote.status, 409);
    const parentCannotVote = await api('/api/school-engagement/parent/polls/' + teacherPoll.data.pollId + '/votes', {
      token: parentToken, method: 'POST', body: { optionIndex: 0 },
    });
    assert.equal(parentCannotVote.status, 404);
  });

  await t.test('administrator can publish one poll to parents and teachers with independent private votes', async () => {
    const created = await api('/api/school-engagement/staff/polls', {
      token: adminToken,
      method: 'POST',
      body: {
        question: 'Which school celebration activity should we plan?',
        description: 'Please select one option.',
        options: ['Sports day', 'Family picnic'],
        standard: 'all',
        audience: 'all',
        endsAt: new Date(Date.now() + 86400000).toISOString(),
      },
    });
    assert.equal(created.status, 201);
    assert.match(created.data.message, /parents and teachers/i);

    const [parentPolls, teacherPolls] = await Promise.all([
      api('/api/school-engagement/parent/polls', { token: parentToken }),
      api('/api/school-engagement/staff/polls', { token: teacherToken }),
    ]);
    const parentPoll = parentPolls.data.polls.find((item) => item.id === created.data.pollId);
    const teacherPoll = teacherPolls.data.polls.find((item) => item.id === created.data.pollId);
    assert.ok(parentPoll, 'The parent portal should receive the shared poll.');
    assert.ok(teacherPoll, 'The teacher workspace should receive the same poll.');
    assert.equal(parentPoll.audience, 'all');
    assert.equal(teacherPoll.audience, 'all');

    const parentVote = await api('/api/school-engagement/parent/polls/' + created.data.pollId + '/votes', {
      token: parentToken,
      method: 'POST',
      body: { optionIndex: 0 },
    });
    const teacherVote = await api('/api/school-engagement/staff/polls/' + created.data.pollId + '/votes', {
      token: teacherToken,
      method: 'POST',
      body: { optionIndex: 1 },
    });
    assert.equal(parentVote.status, 200);
    assert.equal(teacherVote.status, 200);

    const duplicateParentVote = await api('/api/school-engagement/parent/polls/' + created.data.pollId + '/votes', {
      token: parentToken,
      method: 'POST',
      body: { optionIndex: 1 },
    });
    const duplicateTeacherVote = await api('/api/school-engagement/staff/polls/' + created.data.pollId + '/votes', {
      token: teacherToken,
      method: 'POST',
      body: { optionIndex: 0 },
    });
    assert.equal(duplicateParentVote.status, 409);
    assert.equal(duplicateTeacherVote.status, 409);

    const adminPolls = await api('/api/school-engagement/staff/polls', { token: adminToken });
    const aggregate = adminPolls.data.polls.find((item) => item.id === created.data.pollId);
    assert.equal(aggregate.totalVotes, 2);
    assert.deepEqual(aggregate.results, [1, 1]);
    assert.equal(JSON.stringify(parentVote.data).includes(String(parent._id)), false);
    assert.equal(JSON.stringify(teacherVote.data).includes(String(teacher._id)), false);
    assert.equal(JSON.stringify(parentPolls.data).includes(String(teacher._id)), false);
    assert.equal(JSON.stringify(teacherPolls.data).includes(String(parent._id)), false);
  });


  await t.test('teachers are restricted to their assigned class and cannot access private parent complaints', async () => {
    const classes = await api('/api/school-engagement/staff/classes', { token: teacherToken });
    assert.equal(classes.status, 200);
    assert.deepEqual(classes.data.classes, ['Nursery']);

    const primaryHomework = await HomeworkAssignment.create({
      title: 'Primary only activity',
      instructions: 'This is not a Nursery activity.',
      standard: 'Primary',
      dueDate: new Date(Date.now() + 86400000),
      createdBy: admin._id,
    });
    const allClassHomework = await HomeworkAssignment.create({
      title: 'School activity',
      instructions: 'All classes may participate.',
      standard: 'all',
      dueDate: new Date(Date.now() + 86400000),
      createdBy: admin._id,
      submissions: [
        { studentId: student._id, parentUserId: parent._id, responseText: 'Nursery response' },
        { studentId: differentClassStudent._id, parentUserId: outsider._id, responseText: 'Primary response' },
      ],
    });

    const homeworkList = await api('/api/school-engagement/staff/homework', { token: teacherToken });
    assert.equal(homeworkList.status, 200);
    assert.equal(homeworkList.data.homework.some((item) => item.id === String(primaryHomework._id)), false);
    const schoolAssignment = homeworkList.data.homework.find((item) => item.id === String(allClassHomework._id));
    assert.ok(schoolAssignment);
    assert.equal(schoolAssignment.submissionCount, 1);
    assert.equal(schoolAssignment.submissions[0].child, 'Aarav Family Child');
    assert.equal(JSON.stringify(homeworkList.data).includes('Primary Only Child'), false);

    const crossClassHomework = await api('/api/school-engagement/staff/homework', {
      token: teacherToken,
      method: 'POST',
      body: {
        title: 'Unauthorised Primary activity',
        instructions: 'Must not be created by the Nursery teacher.',
        standard: 'Primary',
        dueDate: new Date(Date.now() + 86400000).toISOString(),
      },
    });
    assert.equal(crossClassHomework.status, 403);

    const assignedHomework = await api('/api/school-engagement/staff/homework', {
      token: teacherToken,
      method: 'POST',
      body: {
        title: 'Nursery class activity',
        instructions: 'Practise shapes together.',
        standard: 'all',
        dueDate: new Date(Date.now() + 86400000).toISOString(),
      },
    });
    assert.equal(assignedHomework.status, 201);
    const savedAssignment = await HomeworkAssignment.findById(assignedHomework.data.homeworkId).lean();
    assert.equal(savedAssignment.standard, 'Nursery');

    const manageOwn = await api('/api/school-engagement/staff/homework/' + assignedHomework.data.homeworkId + '/status', {
      token: teacherToken, method: 'PATCH', body: { isActive: false },
    });
    assert.equal(manageOwn.status, 200);
    const parentInboxAfterHomeworkArchive = await api('/api/notifications', { token: parentToken });
    assert.ok(parentInboxAfterHomeworkArchive.data.notifications.some((item) =>
      item.category === 'homework'
      && item.sourceType === 'homework-assignment-status'
      && item.sourceId.startsWith(assignedHomework.data.homeworkId + ':archived:')
    ), 'Parents should be alerted when a published homework assignment is archived.');
    const manageAdminHomework = await api('/api/school-engagement/staff/homework/' + homeworkId + '/status', {
      token: teacherToken, method: 'PATCH', body: { isActive: false },
    });
    assert.equal(manageAdminHomework.status, 404);

    const complaintList = await api('/api/school-engagement/staff/complaints', { token: teacherToken });
    assert.equal(complaintList.status, 403);
    const complaintReply = await api('/api/school-engagement/staff/complaints/' + complaintId, {
      token: teacherToken, method: 'PATCH',
      body: { status: 'resolved', schoolReply: 'Unauthorised response.' },
    });
    assert.equal(complaintReply.status, 403);
  });

  await t.test('teachers can publish parent polls only for their assigned class and manage only their own polls', async () => {
    const crossClassPoll = await api('/api/school-engagement/staff/polls', {
      token: teacherToken, method: 'POST',
      body: {
        question: 'Which activity suits Primary families?',
        options: ['Art', 'Music'],
        standard: 'Primary',
        audience: 'parents',
        endsAt: new Date(Date.now() + 86400000).toISOString(),
      },
    });
    assert.equal(crossClassPoll.status, 403);

    const assignedPoll = await api('/api/school-engagement/staff/polls', {
      token: teacherToken, method: 'POST',
      body: {
        question: 'Which Nursery activity should we plan?',
        options: ['Art', 'Music'],
        standard: 'all',
        audience: 'parents',
        endsAt: new Date(Date.now() + 86400000).toISOString(),
      },
    });
    assert.equal(assignedPoll.status, 201);
    const savedPoll = await ParentPoll.findById(assignedPoll.data.pollId).lean();
    assert.equal(savedPoll.standard, 'Nursery');

    const parentPollList = await api('/api/school-engagement/parent/polls', { token: parentToken });
    const familyPoll = parentPollList.data.polls.find((item) => item.id === assignedPoll.data.pollId);
    assert.ok(familyPoll, 'Parents in the assigned class receive the teacher poll.');
    assert.equal(familyPoll.canVote, true);

    const list = await api('/api/school-engagement/staff/polls', { token: teacherToken });
    assert.equal(list.status, 200);
    const ownPoll = list.data.polls.find((item) => item.id === assignedPoll.data.pollId);
    assert.ok(ownPoll);
    assert.equal(ownPoll.canManage, true);
    assert.equal(ownPoll.canVote, false);
    const cannotVoteInParentPoll = await api('/api/school-engagement/staff/polls/' + assignedPoll.data.pollId + '/votes', {
      token: teacherToken, method: 'POST', body: { optionIndex: 0 },
    });
    assert.equal(cannotVoteInParentPoll.status, 404);
    assert.equal(list.data.polls.some((item) => item.id === pollId), false);

    const manageOwn = await api('/api/school-engagement/staff/polls/' + assignedPoll.data.pollId + '/status', {
      token: teacherToken, method: 'PATCH', body: { isActive: false },
    });
    assert.equal(manageOwn.status, 200);
    const parentInboxAfterPollClose = await api('/api/notifications', { token: parentToken });
    assert.ok(parentInboxAfterPollClose.data.notifications.some((item) =>
      item.category === 'poll'
      && item.sourceType === 'school-poll-status'
      && item.sourceId.startsWith(assignedPoll.data.pollId + ':closed:')
    ), 'Parents should be alerted when their poll is closed.');
    const manageAdminPoll = await api('/api/school-engagement/staff/polls/' + pollId + '/status', {
      token: teacherToken, method: 'PATCH', body: { isActive: false },
    });
    assert.equal(manageAdminPoll.status, 404);
  });

  await t.test('teachers without an assigned class can still read staff polls but never class-targeted parent polls', async () => {
    const classes = await api('/api/school-engagement/staff/classes', { token: unassignedTeacherToken });
    assert.equal(classes.status, 403);
    const homework = await api('/api/school-engagement/staff/homework', { token: unassignedTeacherToken });
    assert.equal(homework.status, 403);

    const polls = await api('/api/school-engagement/staff/polls', { token: unassignedTeacherToken });
    assert.equal(polls.status, 200);
    assert.ok(polls.data.polls.length > 0, 'Staff-wide polls should remain visible to unassigned teachers.');
    assert.ok(polls.data.polls.every((poll) => ['all', 'teachers'].includes(poll.audience)));
  });

  await t.test('withdrawn families retain private school contact but cannot receive new homework or vote in new polls', async () => {
    const homework = await api('/api/school-engagement/parent/homework', { token: withdrawnParentToken });
    assert.equal(homework.status, 200);
    assert.deepEqual(homework.data.homework, []);
    const polls = await api('/api/school-engagement/parent/polls', { token: withdrawnParentToken });
    assert.equal(polls.status, 200);
    assert.deepEqual(polls.data.polls, []);
    const homeworkSubmit = await api('/api/school-engagement/parent/homework/' + homeworkId + '/submissions', {
      token: withdrawnParentToken, method: 'POST',
      body: { studentId: String(withdrawnStudent._id), responseText: 'Late response' },
    });
    assert.equal(homeworkSubmit.status, 403);
    const pollVote = await api('/api/school-engagement/parent/polls/' + pollId + '/votes', {
      token: withdrawnParentToken, method: 'POST', body: { optionIndex: 0 },
    });
    assert.equal(pollVote.status, 404);
    const complaint = await api('/api/school-engagement/parent/complaints', {
      token: withdrawnParentToken, method: 'POST',
      body: { studentId: String(withdrawnStudent._id), category: 'general', subject: 'Leaving documents', message: 'Please share the leaving certificate process.' },
    });
    assert.equal(complaint.status, 201);
  });

  await t.test('notification inbox is private, supports read-all and refuses cross-account reads', async () => {
    const [parentInbox, adminInbox] = await Promise.all([
      api('/api/notifications', { token: parentToken }),
      api('/api/notifications', { token: adminToken }),
    ]);
    assert.equal(parentInbox.status, 200);
    assert.ok(parentInbox.data.unreadCount > 0);
    const initialPreferences = await api('/api/notifications/preferences', { token: parentToken });
    assert.equal(initialPreferences.status, 200);
    assert.equal(initialPreferences.data.emailEnabled, true);
    assert.equal(initialPreferences.data.emailAvailable, false);
    const savedPreferences = await api('/api/notifications/preferences', { token: parentToken, method: 'PATCH', body: { emailEnabled: false } });
    assert.equal(savedPreferences.status, 200);
    const refreshedPreferences = await api('/api/notifications/preferences', { token: parentToken });
    assert.equal(refreshedPreferences.data.emailEnabled, false);
    const deliveryAdminView = await api('/api/notifications/deliveries', { token: adminToken });
    assert.equal(deliveryAdminView.status, 200);
    assert.ok(deliveryAdminView.data.summary.skipped > 0);
    const parentDeliveryDenied = await api('/api/notifications/deliveries', { token: parentToken });
    assert.equal(parentDeliveryDenied.status, 403);
    const smtpEnvKeys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'EMAIL_USER', 'EMAIL_PASS', 'EMAIL_FROM'];
    const previousSmtpEnv = Object.fromEntries(smtpEnvKeys.map((key) => [key, process.env[key]]));
    smtpEnvKeys.forEach((key) => { process.env[key] = ''; });
    const adminSmtpTest = await api('/api/notifications/test-email', { token: adminToken, method: 'POST' });
    assert.equal(adminSmtpTest.status, 409);
    const parentSmtpTest = await api('/api/notifications/test-email', { token: parentToken, method: 'POST' });
    assert.equal(parentSmtpTest.status, 403);
    smtpEnvKeys.forEach((key) => {
      if (previousSmtpEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousSmtpEnv[key];
    });
    const homeworkAlert = parentInbox.data.notifications.find((item) => item.sourceId === homeworkId && item.category === 'homework');
    assert.ok(homeworkAlert);
    const crossAccountRead = await api('/api/notifications/' + adminInbox.data.notifications[0].id + '/read', { token: parentToken, method: 'PATCH' });
    assert.equal(crossAccountRead.status, 404);
    const readOne = await api('/api/notifications/' + homeworkAlert.id + '/read', { token: parentToken, method: 'PATCH' });
    assert.equal(readOne.status, 200);
    const readAll = await api('/api/notifications/read-all', { token: parentToken, method: 'PATCH' });
    assert.equal(readAll.status, 200);
    const afterReadAll = await api('/api/notifications', { token: parentToken });
    assert.equal(afterReadAll.data.unreadCount, 0);
    const archive = await api('/api/notifications/' + homeworkAlert.id + '/archive', { token: parentToken, method: 'PATCH' });
    assert.equal(archive.status, 200);
    const paged = await api('/api/notifications?limit=1&page=2', { token: parentToken });
    assert.equal(paged.status, 200);
    assert.equal(paged.data.page, 2);
    assert.ok(paged.data.notifications.length <= 1);
    const homeworkCategory = await api('/api/notifications?category=homework', { token: parentToken });
    assert.ok(homeworkCategory.data.notifications.every((item) => item.category === 'homework'));
    const archived = await api('/api/notifications?archived=true', { token: parentToken });
    assert.ok(archived.data.notifications.some((item) => item.id === homeworkAlert.id));
  });

  await t.test('admin can retry an email skipped while school-wide delivery was disabled', async () => {
    const smtpKeys = [
      'NOTIFICATION_EMAIL_ENABLED', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE',
      'EMAIL_USER', 'EMAIL_PASS', 'EMAIL_FROM',
    ];
    const previousValues = Object.fromEntries(smtpKeys.map((key) => [key, process.env[key]]));
    process.env.NOTIFICATION_EMAIL_ENABLED = 'true';
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.EMAIL_USER = 'school@example.test';
    process.env.EMAIL_PASS = 'integration-test-password';
    process.env.EMAIL_FROM = 'Blooming Buds <school@example.test>';

    try {
      const notification = await Notification.create({
        userId: admin._id,
        category: 'system',
        title: 'Previously disabled email',
        message: 'School email notifications were enabled after this alert was created.',
        href: '/dashboard/notification-delivery',
        dedupeKey: 'school-email-disabled-retry:' + tag,
      });
      const delivery = await NotificationDelivery.create({
        notificationId: notification._id,
        userId: admin._id,
        channel: 'email',
        recipient: admin.email,
        subject: 'Previously disabled email',
        text: 'This notification is eligible for an administrator retry.',
        status: 'skipped',
        lastError: 'School email notifications are disabled.',
        dedupeKey: 'school-email-disabled-retry-email:' + tag,
      });
      const retry = await api('/api/notifications/deliveries/' + delivery._id + '/retry', {
        token: adminToken,
        method: 'PATCH',
        body: {},
      });
      assert.equal(retry.status, 200);
      const saved = await NotificationDelivery.findById(delivery._id).lean();
      assert.equal(saved.status, 'pending');
      assert.equal(saved.manualRetries, 1);
      assert.equal(saved.lastError, '');
    } finally {
      for (const key of smtpKeys) {
        if (previousValues[key] === undefined) delete process.env[key];
        else process.env[key] = previousValues[key];
      }
    }
  });

  await t.test('email delivery rechecks opt-outs immediately before sending and records success', async () => {
    const sourceNotification = await Notification.findOne({ userId: parent._id, archivedAt: null, deliverySuppressedAt: null }).lean();
    assert.ok(sourceNotification, 'A parent notification should exist for the delivery fixture.');

    await NotificationPreference.findOneAndUpdate(
      { userId: parent._id },
      { $set: { emailEnabled: false }, $setOnInsert: { userId: parent._id } },
      { upsert: true, new: true, runValidators: true },
    );
    const optedOutDelivery = await NotificationDelivery.create({
      notificationId: sourceNotification._id,
      userId: parent._id,
      channel: 'email',
      recipient: parent.email,
      subject: 'Opt-out test',
      text: 'This should not be sent.',
      status: 'pending',
      nextAttemptAt: new Date(0),
      dedupeKey: 'worker-opt-out:' + tag,
    });
    let sendAttempts = 0;
    const skipped = await processOneNotificationEmail({
      sender: async () => { sendAttempts += 1; return { sent: true }; },
    });
    assert.equal(skipped.skipped, true);
    assert.equal(sendAttempts, 0);
    const skippedRecord = await NotificationDelivery.findById(optedOutDelivery._id).lean();
    assert.equal(skippedRecord.status, 'skipped');
    assert.match(skippedRecord.lastError, /disabled/i);

    await NotificationPreference.updateOne({ userId: parent._id }, { $set: { emailEnabled: true } });
    process.env.NOTIFICATION_EMAIL_ENABLED = 'true';
    const readyDelivery = await NotificationDelivery.create({
      notificationId: sourceNotification._id,
      userId: parent._id,
      channel: 'email',
      recipient: parent.email,
      subject: 'Delivery success test',
      text: 'This should be delivered by the test transport.',
      status: 'pending',
      nextAttemptAt: new Date(0),
      dedupeKey: 'worker-success:' + tag,
    });
    const sent = await processOneNotificationEmail({
      sender: async () => ({ sent: true, messageId: 'integration-test-message' }),
    });
    assert.equal(sent.sent, true);
    const sentRecord = await NotificationDelivery.findById(readyDelivery._id).lean();
    assert.equal(sentRecord.status, 'sent');
    assert.ok(sentRecord.sentAt);
    process.env.NOTIFICATION_EMAIL_ENABLED = 'false';
  });

  await t.test('the email worker never reclaims a delivery after its final allowed attempt', async () => {
    const sourceNotification = await Notification.findOne({
      userId: parent._id,
      archivedAt: null,
      deliverySuppressedAt: null,
    }).select('_id').lean();
    assert.ok(sourceNotification);

    // This worker call is intentionally focused on the two exhausted records
    // created below; earlier notifications in this integration scenario must
    // not compete for the same queue slot.
    await NotificationDelivery.updateMany({
      channel: 'email',
      status: { $in: ['pending', 'processing'] },
    }, {
      $set: {
        status: 'skipped',
        lockedAt: null,
        lockToken: '',
        lastError: 'Unrelated notification delivery isolated by the integration test.',
      },
    });
    const oldLock = new Date(Date.now() - 5 * 60 * 1000);
    const staleProcessing = await NotificationDelivery.create({
      notificationId: sourceNotification._id,
      userId: parent._id,
      channel: 'email',
      recipient: parent.email,
      subject: 'Final attempt already claimed',
      text: 'This must not be sent again.',
      status: 'processing',
      attempts: 1,
      maxAttempts: 1,
      lockedAt: oldLock,
      nextAttemptAt: oldLock,
      dedupeKey: 'worker-exhausted-processing:' + tag,
    });
    const exhaustedPending = await NotificationDelivery.create({
      notificationId: sourceNotification._id,
      userId: parent._id,
      channel: 'email',
      recipient: parent.email,
      subject: 'Final attempt already used',
      text: 'This must not be sent again.',
      status: 'pending',
      attempts: 1,
      maxAttempts: 1,
      nextAttemptAt: oldLock,
      dedupeKey: 'worker-exhausted-pending:' + tag,
    });
    let sendAttempts = 0;
    const result = await processOneNotificationEmail({
      sender: async () => { sendAttempts += 1; return { sent: true }; },
    });
    assert.equal(result.processed, false);
    assert.equal(sendAttempts, 0);
    const [processingRecord, pendingRecord] = await Promise.all([
      NotificationDelivery.findById(staleProcessing._id).lean(),
      NotificationDelivery.findById(exhaustedPending._id).lean(),
    ]);
    assert.equal(processingRecord.status, 'failed');
    assert.equal(pendingRecord.status, 'failed');
    assert.equal(processingRecord.attempts, 1);
    assert.equal(pendingRecord.attempts, 1);
  });

  await t.test('parent cannot submit homework for a child outside its saved allow-list', async () => {
    const response = await api('/api/school-engagement/parent/homework/' + homeworkId + '/submissions', {
      token: parentToken, method: 'POST', body: { studentId: String(otherStudent._id), responseText: 'Not my child' },
    });
    assert.equal(response.status, 403);
  });
});
