'use strict';

const User = require('../models/User');
const ParentAccount = require('../models/ParentAccount');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Notification = require('../models/Notification');

function safeInternalHref(value) {
  const href = typeof value === 'string' ? value.trim() : '';
  if (!href || href.length > 300 || !href.startsWith('/') || href.startsWith('//')) return '';
  if (/[\r\n\\]/.test(href)) return '';
  return href;
}

function buildDedupeKey(category, sourceType, sourceId, suffix = '') {
  return [category, sourceType, sourceId, suffix].filter(Boolean).join(':').slice(0, 220);
}

async function resolveNotificationRecipients({ audience = 'all', standard = 'all' } = {}) {
  const normalizedAudience = String(audience || 'all').toLowerCase();
  if (!['all', 'both', 'parents', 'teachers', 'admins'].includes(normalizedAudience)) {
    throw new TypeError('Unsupported notification audience.');
  }

  const targetStandard = String(standard || 'all').trim();
  const includeParents = ['all', 'both', 'parents'].includes(normalizedAudience);
  const includeTeachers = ['all', 'both', 'teachers'].includes(normalizedAudience);
  const includeAdmins = normalizedAudience === 'admins';
  const recipientIds = new Set();

  if (includeAdmins) {
    const admins = await User.find({ role: 'admin', status: { $ne: 'suspended' } }).select('_id').lean();
    admins.forEach((user) => recipientIds.add(String(user._id)));
  }

  if (includeParents) {
    const parents = await User.find({ role: 'parent', status: { $ne: 'suspended' } }).select('_id').lean();
    const parentIds = parents.map((user) => user._id);
    if (parentIds.length) {
      const accounts = await ParentAccount.find({ userId: { $in: parentIds } }).select('userId studentIds').lean();
      const childIds = [...new Set(accounts.flatMap((account) => (account.studentIds || []).map(String)))];
      if (childIds.length) {
        const studentFilter = {
          _id: { $in: childIds },
          status: { $ne: 'withdrawn' },
          $or: [{ organizationId: null }, { organizationId: { $exists: false } }],
        };
        if (targetStandard !== 'all') studentFilter.standard = targetStandard;
        const activeChildren = await Student.find(studentFilter).select('_id').lean();
        const activeChildIds = new Set(activeChildren.map((student) => String(student._id)));
        for (const account of accounts) {
          if ((account.studentIds || []).some((id) => activeChildIds.has(String(id)))) {
            recipientIds.add(String(account.userId));
          }
        }
      }
    }
  }

  if (includeTeachers) {
    const teachers = await User.find({ role: 'teacher', status: { $ne: 'suspended' } }).select('_id email').lean();
    if (targetStandard === 'all') {
      teachers.forEach((user) => recipientIds.add(String(user._id)));
    } else if (teachers.length) {
      const teacherIds = teachers.map((user) => user._id);
      const linkedProfiles = await Teacher.find({
        userId: { $in: teacherIds },
      }).select('userId standard').lean();
      const linkedUserIds = new Set(linkedProfiles.map((profile) => String(profile.userId)));
      linkedProfiles
        .filter((profile) => String(profile.standard || '').trim() === targetStandard)
        .forEach((profile) => recipientIds.add(String(profile.userId)));

      // Only unlinked legacy profiles may use the email fallback. A login that
      // is already linked to another teacher record must never inherit a
      // second profile's classroom by matching the same email address.
      const remainingTeachers = teachers.filter((user) => !linkedUserIds.has(String(user._id)));
      const remainingEmails = new Set(remainingTeachers.map((user) => String(user.email || '').trim().toLowerCase()));
      if (remainingEmails.size) {
        const legacyProfiles = await Teacher.find({
          standard: targetStandard,
          Email: { $in: [...remainingEmails] },
          $or: [{ userId: null }, { userId: { $exists: false } }],
        }).select('Email').lean();
        const matchedEmails = new Set(legacyProfiles.map((profile) => String(profile.Email || '').trim().toLowerCase()));
        teachers.forEach((user) => {
          if (matchedEmails.has(String(user.email || '').trim().toLowerCase())) {
            recipientIds.add(String(user._id));
          }
        });
      }
    }
  }

  return [...recipientIds];
}

async function createNotificationsForUsers({
  userIds = [],
  category,
  title,
  message,
  href = '',
  priority = 'normal',
  sourceType = '',
  sourceId = '',
  dedupeKey,
  availableAt = new Date(),
  metadata = {},
} = {}) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(String).filter(Boolean))];
  if (!ids.length) return { recipientCount: 0, createdCount: 0 };
  if (!category || !title || !message) throw new TypeError('Notification category, title and message are required.');

  const key = String(dedupeKey || buildDedupeKey(category, sourceType, sourceId));
  if (!key) throw new TypeError('A stable notification deduplication key is required.');

  const notification = {
    category,
    title: String(title).trim().slice(0, 120),
    message: String(message).trim().slice(0, 500),
    href: safeInternalHref(href),
    priority: ['normal', 'important', 'urgent'].includes(priority) ? priority : 'normal',
    sourceType: String(sourceType || '').slice(0, 60),
    sourceId: String(sourceId || '').slice(0, 120),
    dedupeKey: key,
    availableAt: availableAt instanceof Date && !Number.isNaN(availableAt.getTime()) ? availableAt : new Date(),
    metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {},
  };

  const operations = ids.map((userId) => ({
    updateOne: {
      filter: { userId, dedupeKey: key },
      update: { $setOnInsert: { userId, ...notification } },
      upsert: true,
    },
  }));

  const result = await Notification.bulkWrite(operations, { ordered: false });
  return {
    recipientCount: ids.length,
    createdCount: Number(result.upsertedCount || 0),
  };
}

async function notifyAudience(options = {}) {
  const userIds = await resolveNotificationRecipients({
    audience: options.audience,
    standard: options.standard,
  });
  return createNotificationsForUsers({ ...options, userIds });
}

async function safelyNotifyAudience(options = {}) {
  try {
    return await notifyAudience(options);
  } catch (error) {
    console.error('Unable to create in-app notifications:', error?.name || 'notification_error');
    return { recipientCount: 0, createdCount: 0, failed: true };
  }
}

async function safelyNotifyUsers(options = {}) {
  try {
    return await createNotificationsForUsers(options);
  } catch (error) {
    console.error('Unable to create in-app notifications:', error?.name || 'notification_error');
    return { recipientCount: 0, createdCount: 0, failed: true };
  }
}

module.exports = {
  safeInternalHref,
  buildDedupeKey,
  resolveNotificationRecipients,
  createNotificationsForUsers,
  notifyAudience,
  safelyNotifyAudience,
  safelyNotifyUsers,
};
