'use strict';

const User = require('../models/User');
const ParentAccount = require('../models/ParentAccount');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Notification = require('../models/Notification');
const NotificationDelivery = require('../models/NotificationDelivery');
const NotificationPreference = require('../models/NotificationPreference');
const { isNotificationEmailEnabled, isValidEmailAddress, getSmtpConfiguration, buildNotificationEmail } = require('./notificationEmail');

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
  emailDelivery = true,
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
  let emailQueuedCount = 0;
  try {
    const insertedIndexes = Object.keys(result.upsertedIds || {}).map(Number);
    const insertedUserIds = insertedIndexes
      .filter((index) => Number.isInteger(index) && ids[index])
      .map((index) => ids[index]);
    if (emailDelivery && insertedUserIds.length) {
      const [createdNotifications, users, preferences] = await Promise.all([
        Notification.find({ userId: { $in: insertedUserIds }, dedupeKey: key }).select('_id userId').lean(),
        User.find({ _id: { $in: insertedUserIds } }).select('_id email').lean(),
        NotificationPreference.find({ userId: { $in: insertedUserIds } }).select('userId emailEnabled').lean(),
      ]);
      const userById = new Map(users.map((user) => [String(user._id), user]));
      const preferenceByUser = new Map(preferences.map((item) => [String(item.userId), item]));
      const emailEnabled = isNotificationEmailEnabled();
      const smtpConfigured = getSmtpConfiguration().configured;
      const deliveryOperations = createdNotifications.map((created) => {
        const user = userById.get(String(created.userId));
        const preference = preferenceByUser.get(String(created.userId));
        const email = String(user?.email || '').trim().toLowerCase();
        const emailValid = isValidEmailAddress(email);
        const emailCopy = buildNotificationEmail(notification);
        let status = 'pending';
        let reason = '';
        if (!emailEnabled) {
          status = 'skipped';
          reason = 'School email notifications are disabled.';
        } else if (preference?.emailEnabled === false) {
          status = 'skipped';
          reason = 'This user has disabled email notifications.';
        } else if (!emailValid) {
          status = 'skipped';
          reason = 'This account does not have a valid email address.';
        } else if (!smtpConfigured) {
          status = 'skipped';
          reason = 'SMTP is not fully configured.';
        }
        const delivery = {
          notificationId: created._id,
          userId: created.userId,
          channel: 'email',
          recipient: emailValid ? email : '',
          subject: emailCopy.subject,
          text: emailCopy.text,
          html: emailCopy.html,
          status,
          nextAttemptAt: notification.availableAt,
          lastError: reason,
          dedupeKey: 'email:' + String(created._id),
        };
        return {
          updateOne: {
            filter: { dedupeKey: delivery.dedupeKey },
            update: { $setOnInsert: delivery },
            upsert: true,
          },
        };
      });
      if (deliveryOperations.length) {
        const deliveryResult = await NotificationDelivery.bulkWrite(deliveryOperations, { ordered: false });
        emailQueuedCount = Number(deliveryResult.upsertedCount || 0);
      }
    }
  } catch (error) {
    // The in-app event is already durable. Delivery queue failures are logged
    // separately and never turn a successful school workflow into a failure.
    console.error('Unable to enqueue notification emails:', error?.name || 'notification_email_queue_error');
  }

  return {
    recipientCount: ids.length,
    createdCount: Number(result.upsertedCount || 0),
    emailQueuedCount,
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

async function resolveParentUserIdsForStudent(studentId) {
  const student = await Student.findOne({
    _id: studentId,
    status: { $ne: 'withdrawn' },
    $or: [{ organizationId: null }, { organizationId: { $exists: false } }],
  }).select('_id').lean();
  if (!student) return [];
  const accounts = await ParentAccount.find({ studentIds: student._id }).select('userId').lean();
  const accountIds = [...new Set(accounts.map((account) => String(account.userId)).filter(Boolean))];
  if (!accountIds.length) return [];
  const parents = await User.find({
    _id: { $in: accountIds },
    role: 'parent',
    status: { $ne: 'suspended' },
  }).select('_id').lean();
  return parents.map((parent) => String(parent._id));
}

async function safelySuppressNotificationsForSource({
  sourceType,
  sourceTypes,
  sourceId,
  sourceIdPrefix = false,
  reason = 'This school update is no longer active.',
} = {}) {
  const types = [...new Set((Array.isArray(sourceTypes) ? sourceTypes : [sourceType])
    .map((value) => String(value || '').trim()).filter(Boolean))];
  const id = String(sourceId || '').trim();
  const safeReason = String(reason || 'This school update is no longer active.').trim().slice(0, 300);
  if (!types.length || !id) return { suppressedCount: 0, emailSuppressedCount: 0 };
  const sourceIdFilter = sourceIdPrefix
    ? { $regex: '^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\async function safelySuppressNotificationsForSource({ sourceType, sourceId, reason = 'This school update is no longer active.' } = {}) {
  const type = String(sourceType || '').trim();
  const id = String(sourceId || '').trim();
  const safeReason = String(reason || 'This school update is no longer active.').trim().slice(0, 300);
  if (!type || !id) return { suppressedCount: 0, emailSuppressedCount: 0 };

  try {
    const matching = await Notification.find({
      sourceType: type,
      sourceId: id,
      archivedAt: null,
    }).select('_id').lean();') + '(?::|$)' }
    : id;

  try {
    const matching = await Notification.find({
      sourceType: { $in: types },
      sourceId: sourceIdFilter,
      archivedAt: null,
    }).select('_id').lean();
    const notificationIds = matching.map((item) => item._id);
    if (!notificationIds.length) return { suppressedCount: 0, emailSuppressedCount: 0 };

    const now = new Date();
    const [notificationResult, deliveryResult] = await Promise.all([
      Notification.updateMany(
        { _id: { $in: notificationIds }, archivedAt: null },
        { $set: { archivedAt: now, deliverySuppressedAt: now, deliverySuppressionReason: safeReason } },
      ),
      NotificationDelivery.updateMany(
        { notificationId: { $in: notificationIds }, status: { $in: ['pending', 'processing', 'failed', 'skipped'] } },
        { $set: { status: 'skipped', lockedAt: null, lastError: safeReason } },
      ),
    ]);
    return {
      suppressedCount: Number(notificationResult.modifiedCount || 0),
      emailSuppressedCount: Number(deliveryResult.modifiedCount || 0),
    };
  } catch (error) {
    // Never fail the underlying school workflow because a notification was
    // already queued; the worker also checks this suppression marker at send time.
    console.error('Unable to suppress stale notifications:', error?.name || 'notification_suppression_error');
    return { suppressedCount: 0, emailSuppressedCount: 0, failed: true };
  }
}

async function safelyNotifyStudentParents(studentId, options = {}) {
  try {
    const userIds = await resolveParentUserIdsForStudent(studentId);
    if (!userIds.length) return { recipientCount: 0, createdCount: 0, emailQueuedCount: 0 };
    return await createNotificationsForUsers({ ...options, userIds });
  } catch (error) {
    console.error('Unable to notify linked parent accounts:', error?.name || 'notification_parent_lookup_error');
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
  resolveParentUserIdsForStudent,
  safelyNotifyStudentParents,
  safelySuppressNotificationsForSource,
};
