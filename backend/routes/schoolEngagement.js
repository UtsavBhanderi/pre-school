'use strict';

const express = require('express');
const mongoose = require('mongoose');
const ParentAccount = require('../models/ParentAccount');
const Student = require('../models/Student');
const User = require('../models/User');
const HomeworkAssignment = require('../models/HomeworkAssignment');
const ParentComplaint = require('../models/ParentComplaint');
const ParentPoll = require('../models/ParentPoll');
const SchoolMessage = require('../models/SchoolMessage');
const { safelyNotifyAudience, safelyNotifyUsers, safelySuppressNotificationsForSource } = require('../utils/notifications');
const { getLegacyTeacherScope } = require('../utils/legacyTeacherClass');

const router = express.Router();
const COMPLAINT_CATEGORIES = ['general', 'fees', 'classroom', 'transport', 'food', 'health', 'safety', 'staff', 'other'];
const COMPLAINT_STATUSES = ['open', 'in_progress', 'resolved'];

const displayName = (student) => [student?.firstName, student?.middleName, student?.lastName].filter(Boolean).join(' ').trim();
const idIsValid = (value) => mongoose.Types.ObjectId.isValid(String(value || ''));
const validDate = (value) => {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date : null;
};
const isStaff = (req, res) => {
  if (['admin', 'teacher'].includes(req.user?.role)) return true;
  res.status(403).json({ message: 'Only school staff can manage parent communication.' });
  return false;
};

async function getParentChildren(req, res) {
  // Authentication checks the current user status; these endpoints also require
  // the parent role before consulting any family-link records.
  if (req.user?.role !== 'parent') {
    res.status(403).json({ message: 'The family portal is available only to parent accounts.' });
    return null;
  }
  // ParentAccount.status is a legacy mirror and may be stale after restoration;
  // this document is authoritative only for the linked-child allow-list.
  const account = await ParentAccount.findOne({ userId: req.user?._id }).select('studentIds').lean();
  if (!account || !Array.isArray(account.studentIds) || !account.studentIds.length) {
    res.status(403).json({ code: 'PARENT_ACCESS_INACTIVE', message: 'Parent portal access is not active. Contact the preschool office.' });
    return null;
  }
  const children = await Student.find({
    _id: { $in: account.studentIds },
    $or: [{ organizationId: null }, { organizationId: { $exists: false } }],
  }).select('_id firstName middleName lastName stuNo standard status').lean();
  if (!children.length) {
    res.status(403).json({ code: 'PARENT_CHILD_LINK_MISSING', message: 'No active child records are linked to this parent account.' });
    return null;
  }
  return children;
}

const isAdmin = (req, res) => {
  if (req.user?.role === 'admin') return true;
  res.status(403).json({ message: 'Only an administrator can send school-wide messages.' });
  return false;
};

async function resolveStaffClassScope(req, res, requestedStandard = '') {
  if (req.user?.role !== 'teacher') {
    return { allowed: true, isTeacher: false, standard: String(requestedStandard || '').trim() };
  }

  try {
    const requested = String(requestedStandard || '').trim();
    const scope = await getLegacyTeacherScope(req.user, requested === 'all' ? '' : requested);
    if (!scope.allowed) {
      res.status(403).json({ code: scope.code, message: scope.message });
      return null;
    }
    return scope;
  } catch (error) {
    console.error('Unable to resolve teacher classroom scope:', error?.name || 'teacher_scope_error');
    res.status(503).json({ message: 'Your assigned classroom could not be verified.' });
    return null;
  }
}

const isAdministrator = (req, res) => {
  if (req.user?.role === 'admin') return true;
  res.status(403).json({ message: 'This action is restricted to school administrators.' });
  return false;
}

function serializeMessage(message, userId, includeReadCount = false) {
  const receipts = message.readBy || [];
  const result = {
    id: String(message._id),
    title: message.title,
    message: message.message,
    audience: message.audience,
    priority: message.priority || 'normal',
    startsAt: message.startsAt,
    expiresAt: message.expiresAt,
    isActive: message.isActive,
    createdAt: message.createdAt,
    createdByName: message.createdByName || '',
    hasRead: receipts.some((item) => String(item.userId) === String(userId)),
  };
  if (includeReadCount) result.readCount = receipts.length;
  return result;
}

function pollCounts(poll) {
  const counts = (poll.options || []).map(() => 0);
  for (const vote of poll.votes || []) {
    if (Number.isInteger(vote.optionIndex) && counts[vote.optionIndex] !== undefined) counts[vote.optionIndex] += 1;
  }
  return counts;
}

function serializePoll(poll, userId, includeVoterCounts = true, role = 'parent') {
  const counts = pollCounts(poll);
  const voteField = role === 'teacher' ? 'teacherUserId' : 'parentUserId';
  const ownVote = (poll.votes || []).find((vote) => String(vote[voteField] || '') === String(userId));
  const now = new Date();
  const open = Boolean(poll.isActive && poll.startsAt <= now && poll.endsAt > now);
  return {
    id: String(poll._id),
    question: poll.question,
    description: poll.description || '',
    standard: poll.standard,
    audience: poll.audience || 'parents',
    options: poll.options,
    startsAt: poll.startsAt,
    endsAt: poll.endsAt,
    isActive: open,
    status: open ? 'open' : ((!poll.isActive || poll.endsAt <= now) ? 'closed' : 'scheduled'),
    hasVoted: Boolean(ownVote),
    canVote: open && (role === 'teacher'
      ? ['all', 'teachers'].includes(poll.audience)
      : role === 'parent' && ['all', 'parents', null].includes(poll.audience)),
    votedOption: ownVote ? ownVote.optionIndex : null,
    totalVotes: (poll.votes || []).length,
    results: includeVoterCounts ? counts : [],
  };
}

// Parent endpoints. Every child identifier is checked against the account's saved child allow-list.
router.get('/parent/homework', async (req, res) => {
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const activeChildren = children.filter((child) => child.status !== 'withdrawn');
    if (!activeChildren.length) return res.json({ homework: [] });
    const standards = [...new Set(activeChildren.map((child) => String(child.standard || '').trim()).filter(Boolean))];
    const now = new Date();
    const assignments = await HomeworkAssignment.find({
      isActive: true,
      publishAt: { $lte: now },
      $or: [{ standard: 'all' }, { standard: { $in: standards } }],
    }).sort({ dueDate: 1, createdAt: -1 }).limit(100).lean();
    const visible = assignments.map((assignment) => ({
      id: String(assignment._id),
      title: assignment.title,
      instructions: assignment.instructions,
      standard: assignment.standard,
      dueDate: assignment.dueDate,
      createdAt: assignment.createdAt,
      children: activeChildren
        .filter((child) => assignment.standard === 'all' || String(child.standard || '').trim() === assignment.standard)
        .map((child) => {
          const submission = (assignment.submissions || []).find((item) =>
            String(item.studentId) === String(child._id) && String(item.parentUserId) === String(req.user._id)
          );
          return {
            id: String(child._id),
            name: displayName(child),
            admissionNumber: child.stuNo || '',
            submitted: Boolean(submission),
            submittedAt: submission?.submittedAt || null,
            responseText: submission?.responseText || '',
          };
        }),
    })).filter((assignment) => assignment.children.length);
    return res.json({ homework: visible });
  } catch (error) {
    console.error('Unable to load parent homework:', error?.name || 'homework_error');
    return res.status(503).json({ message: 'Homework could not be loaded right now.' });
  }
});

router.post('/parent/homework/:id/submissions', async (req, res) => {
  if (!idIsValid(req.params.id)) return res.status(400).json({ message: 'Invalid homework record.' });
  const studentId = String(req.body?.studentId || '');
  const responseText = typeof req.body?.responseText === 'string' ? req.body.responseText.trim() : '';
  if (!idIsValid(studentId) || responseText.length > 1200) return res.status(400).json({ message: 'Check the child and homework response.' });
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const child = children.find((item) => String(item._id) === studentId);
    if (!child) return res.status(403).json({ message: 'This child is not linked to your parent account.' });
    if (child.status === 'withdrawn') return res.status(403).json({ message: 'Homework submissions are closed for a withdrawn student.' });
    const assignment = await HomeworkAssignment.findOne({
      _id: req.params.id,
      isActive: true,
      publishAt: { $lte: new Date() },
      $or: [{ standard: 'all' }, { standard: String(child.standard || '').trim() }],
    });
    if (!assignment) return res.status(404).json({ message: 'This homework is unavailable for the selected child.' });
    const existing = assignment.submissions.find((item) =>
      String(item.studentId) === studentId && String(item.parentUserId) === String(req.user._id)
    );
    const isNewSubmission = !existing;
    const responseChanged = isNewSubmission || String(existing.responseText || '') !== responseText;
    if (existing) {
      existing.responseText = responseText;
      existing.submittedAt = new Date();
    } else {
      assignment.submissions.push({ studentId, parentUserId: req.user._id, responseText, submittedAt: new Date() });
    }
    await assignment.save();

    if (responseChanged) {
      const submissionSourceId = String(assignment._id) + ':' + String(child._id) + ':' + String(req.user._id);
      const updateVersion = isNewSubmission ? '' : ':' + Date.now();
      const title = isNewSubmission ? 'Homework response received' : 'Homework response updated';
      const message = isNewSubmission
        ? displayName(child) + ' submitted a response for ' + assignment.title + '.'
        : displayName(child) + ' updated the homework response for ' + assignment.title + '.';
      await safelyNotifyAudience({
        audience: 'teachers',
        standard: String(child.standard || '').trim() || 'all',
        category: 'homework',
        title,
        message,
        href: '/teacher-dashboard',
        sourceType: isNewSubmission ? 'homework-submission' : 'homework-submission-update',
        sourceId: submissionSourceId + updateVersion,
      });
      await safelyNotifyAudience({
        audience: 'admins',
        category: 'homework',
        title,
        message,
        href: '/dashboard/communications',
        sourceType: isNewSubmission ? 'homework-submission-admin' : 'homework-submission-admin-update',
        sourceId: submissionSourceId + updateVersion,
      });
    }
    return res.json({
      message: isNewSubmission ? 'Homework marked as completed.' : (responseChanged ? 'Homework response updated.' : 'Homework response is already up to date.'),
    });
  } catch (error) {
    console.error('Unable to save parent homework response:', error?.name || 'homework_submission_error');
    return res.status(503).json({ message: 'Your homework response could not be saved.' });
  }
});

router.get('/parent/complaints', async (req, res) => {
  try {
    await getParentChildren(req, res);
    if (res.headersSent) return;
    const complaints = await ParentComplaint.find({ parentUserId: req.user._id })
      .sort({ createdAt: -1 }).limit(100)
      .populate({ path: 'studentId', select: 'firstName middleName lastName stuNo standard' }).lean();
    return res.json({ complaints: complaints.map((complaint) => ({
      id: String(complaint._id),
      child: {
        id: String(complaint.studentId?._id || ''),
        name: complaint.childName || displayName(complaint.studentId),
        admissionNumber: complaint.studentId?.stuNo || '',
        className: complaint.childStandard || complaint.studentId?.standard || '',
      },
      category: complaint.category,
      subject: complaint.subject,
      message: complaint.message,
      status: complaint.status,
      schoolReply: complaint.schoolReply || '',
      respondedAt: complaint.respondedAt,
      createdAt: complaint.createdAt,
      updatedAt: complaint.updatedAt,
    })) });
  } catch (error) {
    console.error('Unable to load parent complaints:', error?.name || 'complaint_list_error');
    return res.status(503).json({ message: 'Your messages to the school could not be loaded.' });
  }
});

router.post('/parent/complaints', async (req, res) => {
  const studentId = String(req.body?.studentId || '');
  const category = String(req.body?.category || 'general');
  const subject = String(req.body?.subject || '').trim();
  const message = String(req.body?.message || '').trim();
  if (!idIsValid(studentId) || !COMPLAINT_CATEGORIES.includes(category) ||
      subject.length < 3 || subject.length > 120 || message.length < 5 || message.length > 3000) {
    return res.status(400).json({ message: 'Complete the child, category, subject and message fields correctly.' });
  }
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const child = children.find((item) => String(item._id) === studentId);
    if (!child) return res.status(403).json({ message: 'This child is not linked to your parent account.' });
    const parent = await User.findById(req.user._id).select('username').lean();
    const complaint = await ParentComplaint.create({
      studentId: child._id,
      parentUserId: req.user._id,
      parentName: parent?.username || 'Parent',
      childName: displayName(child),
      childStandard: child.standard || '',
      category, subject, message,
    });
    await safelyNotifyAudience({
      audience: 'admins',
      category: 'parent_complaint',
      title: 'New private parent message',
      message: subject + ' · ' + displayName(child),
      href: '/dashboard/communications',
      priority: category === 'safety' || category === 'health' ? 'urgent' : 'important',
      sourceType: 'parent-complaint',
      sourceId: String(complaint._id),
    });
    return res.status(201).json({ message: 'Your message has been sent privately to the school.', complaintId: String(complaint._id) });
  } catch (error) {
    console.error('Unable to create parent complaint:', error?.name || 'complaint_create_error');
    return res.status(503).json({ message: 'Your message could not be sent.' });
  }
});

router.get('/parent/messages', async (req, res) => {
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const now = new Date();
    const messages = await SchoolMessage.find({
      isActive: true,
      startsAt: { $lte: now },
      audience: { $in: ['all', 'parents'] },
      $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
    }).sort({ createdAt: -1 }).limit(100).lean();
    return res.json({ messages: messages.map((item) => serializeMessage(item, req.user._id)) });
  } catch (error) {
    console.error('Unable to load parent school messages:', error?.name || 'parent_message_list_error');
    return res.status(503).json({ message: 'Messages from the preschool could not be loaded.' });
  }
});

router.post('/parent/messages/:id/read', async (req, res) => {
  if (!idIsValid(req.params.id)) return res.status(400).json({ message: 'Invalid school message.' });
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const now = new Date();
    const updated = await SchoolMessage.updateOne({
      _id: req.params.id,
      isActive: true,
      audience: { $in: ['all', 'parents'] },
      startsAt: { $lte: now },
      $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
      readBy: { $not: { $elemMatch: { userId: req.user._id } } },
    }, {
      $push: { readBy: { userId: req.user._id, role: 'parent', readAt: now } },
    });
    if (!updated.matchedCount) {
      const visible = await SchoolMessage.exists({ _id: req.params.id, isActive: true, audience: { $in: ['all', 'parents'] } });
      return res.status(visible ? 200 : 404).json({ message: visible ? 'Message already marked as read.' : 'School message not found.' });
    }
    return res.json({ message: 'Message marked as read.' });
  } catch (error) {
    console.error('Unable to mark parent school message as read:', error?.name || 'parent_message_read_error');
    return res.status(503).json({ message: 'The message could not be updated.' });
  }
});

router.get('/parent/polls', async (req, res) => {
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const activeChildren = children.filter((child) => child.status !== 'withdrawn');
    if (!activeChildren.length) return res.json({ polls: [] });
    const standards = [...new Set(activeChildren.map((child) => String(child.standard || '').trim()).filter(Boolean))];
    const now = new Date();
    const recentCutoff = new Date(now);
    recentCutoff.setDate(recentCutoff.getDate() - 30);
    const polls = await ParentPoll.find({
      startsAt: { $lte: now },
      audience: { $in: ['all', 'parents', null] },
      $or: [{ standard: 'all' }, { standard: { $in: standards } }],
      $and: [{ $or: [{ endsAt: { $gte: now } }, { endsAt: { $gte: recentCutoff } }] }],
    }).sort({ endsAt: -1, createdAt: -1 }).limit(50).lean();
    return res.json({ polls: polls.map((poll) => serializePoll(poll, req.user._id)) });
  } catch (error) {
    console.error('Unable to load parent polls:', error?.name || 'poll_list_error');
    return res.status(503).json({ message: 'School polls could not be loaded.' });
  }
});

router.post('/parent/polls/:id/votes', async (req, res) => {
  if (!idIsValid(req.params.id)) return res.status(400).json({ message: 'Invalid poll.' });
  const optionIndex = Number(req.body?.optionIndex);
  if (!Number.isInteger(optionIndex) || optionIndex < 0) return res.status(400).json({ message: 'Choose one poll option.' });
  try {
    const children = await getParentChildren(req, res);
    if (!children) return;
    const activeChildren = children.filter((child) => child.status !== 'withdrawn');
    if (!activeChildren.length) return res.status(404).json({ message: 'This poll is unavailable because no active students are linked to your family.' });
    const standards = [...new Set(activeChildren.map((child) => String(child.standard || '').trim()).filter(Boolean))];
    const now = new Date();
    const poll = await ParentPoll.findOne({
      _id: req.params.id,
      isActive: true,
      startsAt: { $lte: now },
      endsAt: { $gt: now },
      audience: { $in: ['all', 'parents', null] },
      $or: [{ standard: 'all' }, { standard: { $in: standards } }],
    });
    if (!poll) return res.status(404).json({ message: 'This poll is closed or unavailable for your family.' });
    if (optionIndex >= poll.options.length) return res.status(400).json({ message: 'Choose a valid poll option.' });
    const updated = await ParentPoll.findOneAndUpdate({
      _id: poll._id,
      isActive: true,
      endsAt: { $gt: now },
      votes: { $not: { $elemMatch: { parentUserId: req.user._id } } },
    }, {
      $push: { votes: { parentUserId: req.user._id, optionIndex, votedAt: now } },
    }, { new: true });
    if (!updated) return res.status(409).json({ message: 'Your family has already voted in this poll.' });
    return res.json({ message: 'Your vote has been recorded.', poll: serializePoll(updated.toObject(), req.user._id) });
  } catch (error) {
    console.error('Unable to save parent poll vote:', error?.name || 'poll_vote_error');
    return res.status(503).json({ message: 'Your vote could not be saved.' });
  }
});

// Staff endpoints. Administrators manage school-wide records; teachers are restricted to their assigned class.
router.get('/staff/classes', async (req, res) => {
  if (!isStaff(req, res)) return;
  const scope = await resolveStaffClassScope(req, res);
  if (!scope) return;
  try {
    if (scope.isTeacher) return res.json({ classes: [scope.standard] });
    const classes = await Student.distinct('standard', { $or: [{ organizationId: null }, { organizationId: { $exists: false } }] });
    return res.json({ classes: classes.map((item) => String(item || '').trim()).filter(Boolean).sort((a, b) => a.localeCompare(b)) });
  } catch (error) {
    return res.status(503).json({ message: 'Class list could not be loaded.' });
  }
});

router.get('/staff/homework', async (req, res) => {
  if (!isStaff(req, res)) return;
  const scope = await resolveStaffClassScope(req, res);
  if (!scope) return;
  try {
    const homeworkFilter = scope.isTeacher
      ? { standard: { $in: [scope.standard, 'all'] } }
      : {};
    const query = HomeworkAssignment.find(homeworkFilter).sort({ createdAt: -1 }).limit(150);
    query.populate({
      path: 'submissions.studentId',
      ...(scope.isTeacher ? { match: { standard: scope.standard } } : {}),
      select: 'firstName middleName lastName stuNo standard',
    });
    query.populate({ path: 'submissions.parentUserId', select: 'username email' });
    const homework = await query.lean();
    return res.json({ homework: homework.map((assignment) => {
      const visibleSubmissions = (assignment.submissions || []).filter((submission) => {
        if (!scope.isTeacher) return Boolean(submission.studentId);
        return Boolean(submission.studentId && submission.studentId.standard === scope.standard);
      });
      return {
        id: String(assignment._id),
        title: assignment.title,
        instructions: assignment.instructions,
        standard: assignment.standard,
        dueDate: assignment.dueDate,
        isActive: assignment.isActive,
        createdAt: assignment.createdAt,
        canManage: !scope.isTeacher || String(assignment.createdBy) === String(req.user._id),
        submissionCount: visibleSubmissions.length,
        submissions: visibleSubmissions.map((submission) => ({
          child: displayName(submission.studentId),
          admissionNumber: submission.studentId?.stuNo || '',
          parent: submission.parentUserId?.username || 'Parent',
          responseText: submission.responseText || '',
          submittedAt: submission.submittedAt,
        })),
      };
    }) });
  } catch (error) {
    return res.status(503).json({ message: 'Homework list could not be loaded.' });
  }
});

router.post('/staff/homework', async (req, res) => {
  if (!isStaff(req, res)) return;
  const title = String(req.body?.title || '').trim();
  const instructions = String(req.body?.instructions || '').trim();
  const requestedStandard = String(req.body?.standard || 'all').trim();
  const dueDate = validDate(req.body?.dueDate);
  if (title.length < 3 || title.length > 120 || !instructions || instructions.length > 3000 || !dueDate || requestedStandard.length > 80) {
    return res.status(400).json({ message: 'Enter a title, instructions, class and valid due date.' });
  }

  const scope = await resolveStaffClassScope(req, res, requestedStandard);
  if (!scope) return;
  const standard = scope.isTeacher ? scope.standard : (requestedStandard || 'all');
  try {
    if (standard !== 'all') {
      const classes = await Student.distinct('standard', { $or: [{ organizationId: null }, { organizationId: { $exists: false } }] });
      if (!classes.map((item) => String(item).trim()).includes(standard)) {
        return res.status(400).json({ message: 'Choose a class that exists in the student records.' });
      }
    }
    const assignment = await HomeworkAssignment.create({
      title, instructions, standard, dueDate, createdBy: req.user._id,
      createdByName: req.user.username || '',
    });
    await safelyNotifyAudience({
      audience: 'parents',
      standard,
      category: 'homework',
      title: 'New homework: ' + title,
      message: instructions.slice(0, 450),
      href: '/parent-portal',
      priority: 'important',
      sourceType: 'homework-assignment',
      sourceId: String(assignment._id),
    });
    if (req.user.role === 'admin') {
      await safelyNotifyAudience({
        audience: 'teachers',
        standard,
        category: 'homework',
        title: 'New homework for ' + (standard === 'all' ? 'all classes' : standard),
        message: title,
        href: '/teacher-dashboard',
        priority: 'normal',
        sourceType: 'homework-assignment-staff',
        sourceId: String(assignment._id),
      });
    }
    return res.status(201).json({
      message: 'Homework published to ' + (standard === 'all' ? 'all classes.' : standard + '.'),
      homeworkId: String(assignment._id),
    });
  } catch (error) {
    return res.status(503).json({ message: 'Homework could not be published.' });
  }
});

router.patch('/staff/homework/:id/status', async (req, res) => {
  if (!isStaff(req, res)) return;
  if (!idIsValid(req.params.id) || typeof req.body?.isActive !== 'boolean') return res.status(400).json({ message: 'Choose a valid homework record and status.' });
  const scope = await resolveStaffClassScope(req, res);
  if (!scope) return;
  try {
    const filter = { _id: req.params.id };
    if (scope.isTeacher) {
      filter.createdBy = req.user._id;
      filter.standard = scope.standard;
    }
    const existingAssignment = await HomeworkAssignment.findOne(filter).select('isActive');
    if (!existingAssignment) return res.status(404).json({ message: 'Homework record not found or you do not manage this assignment.' });
    const previousActive = existingAssignment.isActive !== false;
    const assignment = await HomeworkAssignment.findOneAndUpdate(
      filter,
      { $set: { isActive: req.body.isActive } },
      { new: true, runValidators: true },
    );
    if (!assignment) return res.status(404).json({ message: 'Homework record not found or you do not manage this assignment.' });
    if (previousActive !== assignment.isActive) {
      if (!assignment.isActive) {
        await safelySuppressNotificationsForSource({
          sourceType: 'homework-assignment',
          sourceId: String(assignment._id),
          reason: 'This homework assignment was archived before delivery.',
        });
      }
      const statusChangedAt = Date.now();
      await safelyNotifyAudience({
        audience: 'parents',
        standard: assignment.standard || 'all',
        category: 'homework',
        title: assignment.isActive ? 'Homework is available again' : 'Homework withdrawn',
        message: assignment.isActive
          ? 'The homework assignment "' + assignment.title + '" is available again.'
          : 'The homework assignment "' + assignment.title + '" has been archived by the school.',
        href: '/parent-portal',
        priority: 'important',
        sourceType: 'homework-assignment-status',
        sourceId: String(assignment._id) + ':' + (assignment.isActive ? 'active:' : 'archived:') + statusChangedAt,
      });
    }
    return res.json({ message: assignment.isActive ? 'Homework published.' : 'Homework archived.' });
  } catch (error) {
    return res.status(503).json({ message: 'Homework status could not be updated.' });
  }
});

router.get('/staff/complaints', async (req, res) => {
  if (!isAdministrator(req, res)) return;
  try {
    const complaints = await ParentComplaint.find().sort({ createdAt: -1 }).limit(250)
      .populate({ path: 'studentId', select: 'firstName middleName lastName stuNo standard' })
      .populate({ path: 'parentUserId', select: 'username email' }).lean();
    return res.json({ complaints: complaints.map((item) => ({
      id: String(item._id),
      child: item.childName || displayName(item.studentId),
      admissionNumber: item.studentId?.stuNo || '',
      className: item.childStandard || item.studentId?.standard || '',
      parent: item.parentName || item.parentUserId?.username || 'Parent',
      parentEmail: item.parentUserId?.email || '',
      category: item.category,
      subject: item.subject,
      message: item.message,
      status: item.status,
      schoolReply: item.schoolReply || '',
      createdAt: item.createdAt,
      respondedAt: item.respondedAt,
    })) });
  } catch (error) {
    return res.status(503).json({ message: 'Parent messages could not be loaded.' });
  }
});

router.patch('/staff/complaints/:id', async (req, res) => {
  if (!isAdministrator(req, res)) return;
  if (!idIsValid(req.params.id)) return res.status(400).json({ message: 'Invalid parent message.' });
  const status = String(req.body?.status || 'in_progress');
  const schoolReply = typeof req.body?.schoolReply === 'string' ? req.body.schoolReply.trim() : '';
  if (!COMPLAINT_STATUSES.includes(status) || schoolReply.length > 3000) return res.status(400).json({ message: 'Choose a valid status and response.' });
  try {
    const complaint = await ParentComplaint.findById(req.params.id);
    if (!complaint) return res.status(404).json({ message: 'Parent message not found.' });
    const previousStatus = complaint.status;
    const previousReply = complaint.schoolReply || '';
    complaint.status = status;
    if (schoolReply) {
      complaint.schoolReply = schoolReply;
      complaint.respondedBy = req.user._id;
      complaint.respondedByName = req.user.username || '';
      complaint.respondedAt = new Date();
    }
    await complaint.save();
    if (complaint.status !== previousStatus || complaint.schoolReply !== previousReply) {
      await safelyNotifyUsers({
        userIds: [complaint.parentUserId],
        category: 'complaint_reply',
        title: 'Your message from school has an update',
        message: schoolReply || 'The school updated the status of your message to ' + status.replace('_', ' ') + '.',
        href: '/parent-portal',
        priority: status === 'resolved' ? 'normal' : 'important',
        sourceType: 'parent-complaint-update',
        sourceId: String(complaint._id),
        dedupeKey: 'parent-complaint-update:' + String(complaint._id) + ':' + String(complaint.updatedAt.getTime()),
      });
    }
    return res.json({ message: 'Parent message updated.' });
  } catch (error) {
    return res.status(503).json({ message: 'Parent message could not be updated.' });
  }
});

router.get('/staff/polls', async (req, res) => {
  if (!isStaff(req, res)) return;
  try {
    let audienceFilter = {};
    if (req.user.role === 'teacher') {
      // Teachers without a currently assigned classroom can still read staff
      // polls and school-wide polls, but cannot see class-targeted parent polls.
      let assignedStandard = '';
      try {
        const scope = await getLegacyTeacherScope(req.user, '');
        if (scope.allowed) assignedStandard = scope.standard;
      } catch (error) {
        console.error('Unable to resolve teacher poll visibility:', error?.name || 'teacher_scope_error');
        return res.status(503).json({ message: 'Teacher poll access could not be verified.' });
      }

      const visiblePolls = [{ audience: { $in: ['all', 'teachers'] } }];
      if (assignedStandard) {
        visiblePolls.push({
          audience: 'parents',
          createdBy: req.user._id,
          standard: assignedStandard,
        });
      }
      audienceFilter = { $or: visiblePolls };
    }
    const polls = await ParentPoll.find(audienceFilter).sort({ createdAt: -1 }).limit(150).lean();
    return res.json({ polls: polls.map((poll) => ({
      ...serializePoll(poll, req.user._id, true, req.user.role),
      canManage: req.user.role === 'admin' ||
        (String(poll.createdBy) === String(req.user._id) && poll.audience === 'parents'),
      createdAt: poll.createdAt,
    })) });
  } catch (error) {
    return res.status(503).json({ message: 'Poll list could not be loaded.' });
  }
});

router.post('/staff/polls', async (req, res) => {
  if (!isStaff(req, res)) return;
  const question = String(req.body?.question || '').trim();
  const description = String(req.body?.description || '').trim();
  const requestedStandard = String(req.body?.standard || 'all').trim();
  const audience = String(req.body?.audience || 'parents');
  const options = Array.isArray(req.body?.options) ? req.body.options.map((option) => String(option || '').trim()).filter(Boolean) : [];
  const startsAt = req.body?.startsAt ? validDate(req.body.startsAt) : new Date();
  const endsAt = validDate(req.body?.endsAt);
  const normalizedOptions = [...new Set(options)];
  if (!['parents', 'teachers', 'all'].includes(audience)) return res.status(400).json({ message: 'Choose Parents, Teachers or Both as the poll audience.' });
  if (req.user.role !== 'admin' && audience !== 'parents') return res.status(403).json({ message: 'Teachers can create parent polls only.' });

  const scope = await resolveStaffClassScope(req, res, requestedStandard);
  if (!scope) return;
  const standard = scope.isTeacher ? scope.standard : requestedStandard;
  if (audience !== 'parents' && standard !== 'all') return res.status(400).json({ message: 'Class targeting is available for parent polls only.' });
  if (question.length < 5 || question.length > 240 || description.length > 1200 || standard.length > 80 ||
      normalizedOptions.length < 2 || normalizedOptions.length > 6 || normalizedOptions.some((option) => option.length > 80) ||
      !startsAt || !endsAt || endsAt <= startsAt) {
    return res.status(400).json({ message: 'Enter a question, 2–6 unique options, a class and a valid closing date.' });
  }
  try {
    if (standard !== 'all') {
      const classes = await Student.distinct('standard', { $or: [{ organizationId: null }, { organizationId: { $exists: false } }] });
      if (!classes.map((item) => String(item).trim()).includes(standard)) return res.status(400).json({ message: 'Choose a class that exists in the student records.' });
    }
    const poll = await ParentPoll.create({
      question, description, options: normalizedOptions, standard, audience, startsAt, endsAt,
      createdBy: req.user._id, createdByName: req.user.username || '',
    });
    if (audience === 'all' || audience === 'parents') {
      await safelyNotifyAudience({
        audience: 'parents',
        standard,
        category: 'poll',
        title: 'New school poll',
        message: question,
        href: '/parent-portal',
        priority: 'normal',
        sourceType: 'school-poll',
        sourceId: String(poll._id),
        availableAt: startsAt,
      });
    }
    if (audience === 'all' || audience === 'teachers') {
      await safelyNotifyAudience({
        audience: 'teachers',
        standard,
        category: 'poll',
        title: 'New school poll',
        message: question,
        href: '/teacher-dashboard',
        priority: 'normal',
        sourceType: 'school-poll',
        sourceId: String(poll._id),
        availableAt: startsAt,
      });
    }
    return res.status(201).json({
      message: audience === 'all' ? 'Poll published to parents and teachers.' :
        'Poll published to ' + audience + (standard === 'all' ? '.' : ' in ' + standard + '.'),
      pollId: String(poll._id),
    });
  } catch (error) {
    return res.status(503).json({ message: 'Poll could not be published.' });
  }
});

router.post('/staff/polls/:id/votes', async (req, res) => {
  if (req.user?.role !== 'teacher') return res.status(403).json({ message: 'Only teachers can vote in staff polls.' });
  if (!idIsValid(req.params.id)) return res.status(400).json({ message: 'Invalid poll.' });
  const optionIndex = Number(req.body?.optionIndex);
  if (!Number.isInteger(optionIndex) || optionIndex < 0) return res.status(400).json({ message: 'Choose one poll option.' });
  try {
    const now = new Date();
    const poll = await ParentPoll.findOne({
      _id: req.params.id,
      audience: { $in: ['all', 'teachers'] },
      isActive: true,
      startsAt: { $lte: now },
      endsAt: { $gt: now },
    });
    if (!poll) return res.status(404).json({ message: 'This poll is closed or unavailable for teachers.' });
    if (optionIndex >= poll.options.length) return res.status(400).json({ message: 'Choose a valid poll option.' });
    const updated = await ParentPoll.findOneAndUpdate({
      _id: poll._id,
      isActive: true,
      endsAt: { $gt: now },
      votes: { $not: { $elemMatch: { teacherUserId: req.user._id } } },
    }, {
      $push: { votes: { teacherUserId: req.user._id, optionIndex, votedAt: now } },
    }, { new: true });
    if (!updated) return res.status(409).json({ message: 'You have already voted in this poll.' });
    return res.json({ message: 'Your vote has been recorded.', poll: serializePoll(updated.toObject(), req.user._id, true, 'teacher') });
  } catch (error) {
    console.error('Unable to save teacher poll vote:', error?.name || 'teacher_poll_vote_error');
    return res.status(503).json({ message: 'Your vote could not be saved.' });
  }
});

router.get('/staff/messages', async (req, res) => {
  if (!isStaff(req, res)) return;
  try {
    const now = new Date();
    const audienceFilter = req.user.role === 'admin' ? {} : {
      audience: { $in: ['all', 'teachers'] },
      isActive: true,
    };
    const messages = await SchoolMessage.find({
      ...audienceFilter,
      startsAt: { $lte: now },
      $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
    }).sort({ createdAt: -1 }).limit(150).lean();
    return res.json({ messages: messages.map((item) => serializeMessage(item, req.user._id, req.user.role === 'admin')) });
  } catch (error) {
    return res.status(503).json({ message: 'School messages could not be loaded.' });
  }
});

router.post('/staff/messages', async (req, res) => {
  if (!isAdmin(req, res)) return;
  const title = String(req.body?.title || '').trim();
  const message = String(req.body?.message || '').trim();
  const audience = String(req.body?.audience || 'all');
  const priority = String(req.body?.priority || 'normal');
  const startsAt = req.body?.startsAt ? validDate(req.body.startsAt) : new Date();
  const expiresAt = req.body?.expiresAt ? validDate(req.body.expiresAt) : null;
  if (title.length < 3 || title.length > 120 || !message || message.length > 3000 ||
      !['all', 'parents', 'teachers'].includes(audience) || !['normal', 'important', 'urgent'].includes(priority) ||
      !startsAt || (req.body?.expiresAt && !expiresAt) || (expiresAt && expiresAt <= startsAt)) {
    return res.status(400).json({ message: 'Enter a title, message, audience, priority and valid dates.' });
  }
  try {
    const created = await SchoolMessage.create({
      title, message, audience, priority, startsAt, expiresAt,
      createdBy: req.user._id, createdByName: req.user.username || '',
    });
    if (audience === 'all' || audience === 'parents') {
      await safelyNotifyAudience({
        audience: 'parents',
        category: 'school_message',
        title,
        message: message.slice(0, 450),
        href: '/parent-portal',
        priority,
        sourceType: 'school-message',
        sourceId: String(created._id),
        availableAt: startsAt,
      });
    }
    if (audience === 'all' || audience === 'teachers') {
      await safelyNotifyAudience({
        audience: 'teachers',
        category: 'school_message',
        title,
        message: message.slice(0, 450),
        href: '/teacher-dashboard',
        priority,
        sourceType: 'school-message',
        sourceId: String(created._id),
        availableAt: startsAt,
      });
    }
    return res.status(201).json({ message: 'School message sent to the selected audience.', item: serializeMessage(created, req.user._id, true) });
  } catch (error) {
    return res.status(503).json({ message: 'School message could not be sent.' });
  }
});

router.post('/staff/messages/:id/read', async (req, res) => {
  if (req.user?.role !== 'teacher') return res.status(403).json({ message: 'Only teachers can mark school messages as read.' });
  if (!idIsValid(req.params.id)) return res.status(400).json({ message: 'Invalid school message.' });
  try {
    const now = new Date();
    const updated = await SchoolMessage.updateOne({
      _id: req.params.id,
      isActive: true,
      audience: { $in: ['all', 'teachers'] },
      startsAt: { $lte: now },
      $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
      readBy: { $not: { $elemMatch: { userId: req.user._id } } },
    }, {
      $push: { readBy: { userId: req.user._id, role: 'teacher', readAt: now } },
    });
    if (!updated.matchedCount) {
      const visible = await SchoolMessage.exists({ _id: req.params.id, isActive: true, audience: { $in: ['all', 'teachers'] } });
      return res.status(visible ? 200 : 404).json({ message: visible ? 'Message already marked as read.' : 'School message not found.' });
    }
    return res.json({ message: 'Message marked as read.' });
  } catch (error) {
    return res.status(503).json({ message: 'The message could not be updated.' });
  }
});

router.patch('/staff/messages/:id/status', async (req, res) => {
  if (!isAdmin(req, res)) return;
  if (!idIsValid(req.params.id) || typeof req.body?.isActive !== 'boolean') return res.status(400).json({ message: 'Choose a valid message and status.' });
  try {
    const existing = await SchoolMessage.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'School message not found.' });
    const previousActive = existing.isActive !== false;
    existing.isActive = req.body.isActive;
    await existing.save();
    if (previousActive !== existing.isActive) {
      if (!existing.isActive) {
        await safelySuppressNotificationsForSource({
          sourceType: 'school-message',
          sourceId: String(existing._id),
          reason: 'This school message was archived before delivery.',
        });
      }
      const audience = ['all', 'parents', 'teachers'].includes(existing.audience) ? existing.audience : 'all';
      const targets = audience === 'all' ? ['parents', 'teachers'] : [audience];
      for (const target of targets) {
        await safelyNotifyAudience({
          audience: target,
          category: 'school_message',
          title: existing.isActive ? 'School message restored' : 'School message withdrawn',
          message: existing.isActive
            ? '"' + existing.title + '" is available again.'
            : '"' + existing.title + '" has been withdrawn by the school.',
          href: target === 'parents' ? '/parent-portal' : '/teacher-dashboard',
          priority: 'important',
          sourceType: 'school-message-status',
          sourceId: String(existing._id) + ':' + (existing.isActive ? 'active:' : 'archived:') + Date.now(),
        });
      }
    }
    return res.json({ message: existing.isActive ? 'School message reactivated.' : 'School message archived.' });
  } catch (error) {
    return res.status(503).json({ message: 'School message status could not be updated.' });
  }
});

router.patch('/staff/polls/:id/status', async (req, res) => {
  if (!isStaff(req, res)) return;
  if (!idIsValid(req.params.id) || typeof req.body?.isActive !== 'boolean') return res.status(400).json({ message: 'Choose a valid poll and status.' });
  const scope = await resolveStaffClassScope(req, res);
  if (!scope) return;
  try {
    const filter = { _id: req.params.id };
    if (scope.isTeacher) {
      filter.createdBy = req.user._id;
      filter.audience = 'parents';
      filter.standard = scope.standard;
    }
    const poll = await ParentPoll.findOne(filter);
    if (!poll) return res.status(404).json({ message: 'Poll not found or you do not manage this poll.' });
    const previousActive = poll.isActive !== false;
    poll.isActive = req.body.isActive;
    await poll.save();
    if (previousActive !== poll.isActive) {
      if (!poll.isActive) {
        await safelySuppressNotificationsForSource({
          sourceType: 'school-poll',
          sourceId: String(poll._id),
          reason: 'This poll was closed before delivery.',
        });
      }
      const audience = ['all', 'parents', 'teachers'].includes(poll.audience) ? poll.audience : 'parents';
      const targets = audience === 'all' ? ['parents', 'teachers'] : [audience];
      for (const target of targets) {
        await safelyNotifyAudience({
          audience: target,
          standard: poll.standard || 'all',
          category: 'poll',
          title: poll.isActive ? 'School poll reopened' : 'School poll closed',
          message: '"' + poll.question + '" ' + (poll.isActive ? 'is open for responses again.' : 'has been closed by the school.'),
          href: target === 'parents' ? '/parent-portal' : '/teacher-dashboard',
          priority: 'normal',
          sourceType: 'school-poll-status',
          sourceId: String(poll._id) + ':' + (poll.isActive ? 'active:' : 'closed:') + Date.now(),
        });
      }
    }
    return res.json({ message: poll.isActive ? 'Poll reopened.' : 'Poll closed.' });
  } catch (error) {
    return res.status(503).json({ message: 'Poll status could not be updated.' });
  }
});

module.exports = router;
