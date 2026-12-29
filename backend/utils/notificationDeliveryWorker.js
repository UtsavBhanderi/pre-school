'use strict';

const crypto = require('crypto');
const NotificationDelivery = require('../models/NotificationDelivery');
const Notification = require('../models/Notification');
const NotificationPreference = require('../models/NotificationPreference');
const User = require('../models/User');
const {
  isNotificationEmailEnabled,
  isValidEmailAddress,
  getSmtpConfiguration,
  buildNotificationEmail,
  sendNotificationEmail,
} = require('./notificationEmail');

const LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

function retryDelayMs(attempts) {
  return Math.min(MAX_BACKOFF_MS, 30 * 1000 * (2 ** Math.max(0, attempts - 1)));
}

function createLockToken() {
  return crypto.randomBytes(24).toString('hex');
}

function updateWasMatched(result) {
  if (typeof result?.matchedCount === 'number') return result.matchedCount > 0;
  if (typeof result?.n === 'number') return result.n > 0;
  return Number(result?.modifiedCount || 0) > 0;
}

async function updateOwnedDelivery(DeliveryModel, deliveryId, lockToken, update) {
  const result = await DeliveryModel.updateOne({
    _id: deliveryId,
    status: 'processing',
    lockToken,
  }, update);
  return updateWasMatched(result);
}

function startLeaseHeartbeat(DeliveryModel, deliveryId, lockToken, intervalMs) {
  if (!intervalMs || intervalMs < 1000) return () => {};
  let heartbeatInFlight = false;
  const timer = setInterval(async () => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;
    try {
      await DeliveryModel.updateOne({
        _id: deliveryId,
        status: 'processing',
        lockToken,
      }, { $set: { lockedAt: new Date() } });
    } catch (error) {
      // Final writes still require the original token, so a worker that loses
      // its lease cannot overwrite the worker that takes over the delivery.
    } finally {
      heartbeatInFlight = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function reconcileMissingNotificationEmailDeliveries(options = {}) {
  const models = options.models || {};
  const NotificationModel = models.Notification || Notification;
  const DeliveryModel = models.NotificationDelivery || NotificationDelivery;
  const UserModel = models.User || User;
  const PreferenceModel = models.NotificationPreference || NotificationPreference;
  const emailHelpers = options.emailHelpers || {};
  const emailEnabled = emailHelpers.isNotificationEmailEnabled || isNotificationEmailEnabled;
  const validEmail = emailHelpers.isValidEmailAddress || isValidEmailAddress;
  const smtpConfiguration = emailHelpers.getSmtpConfiguration || getSmtpConfiguration;
  const buildEmail = emailHelpers.buildNotificationEmail || buildNotificationEmail;
  const logger = options.logger || console;
  const now = options.now instanceof Date ? options.now : new Date();
  const batchSize = Math.max(1, Math.min(200, Number(options.batchSize) || 50));

  try {
    // Only records created with the explicit email-delivery marker are
    // considered. Older in-app notifications are never retroactively emailed.
    const notifications = await NotificationModel.find({
      emailDeliveryRequested: true,
      emailDeliveryQueuedAt: null,
      archivedAt: null,
      deliverySuppressedAt: null,
    }).sort({ createdAt: 1, _id: 1 }).limit(batchSize).lean();

    if (!notifications.length) {
      return { examinedCount: 0, queuedCount: 0, skippedCount: 0 };
    }

    const userIds = [...new Set(notifications.map((item) => String(item.userId)))];
    const [users, preferences] = await Promise.all([
      UserModel.find({ _id: { $in: userIds } }).select('_id email status').lean(),
      PreferenceModel.find({ userId: { $in: userIds } }).select('userId emailEnabled').lean(),
    ]);
    const userById = new Map(users.map((item) => [String(item._id), item]));
    const preferenceByUser = new Map(preferences.map((item) => [String(item.userId), item]));
    const schoolEmailEnabled = emailEnabled();
    const smtpConfigured = Boolean(smtpConfiguration().configured);

    const deliveryOperations = notifications.map((notification) => {
      const user = userById.get(String(notification.userId));
      const preference = preferenceByUser.get(String(notification.userId));
      const email = String(user?.email || '').trim().toLowerCase();
      const emailValid = validEmail(email);
      const emailCopy = buildEmail({
        title: notification.title,
        message: notification.message,
        href: notification.href || '',
      });
      let status = 'pending';
      let reason = '';

      if (!user) {
        status = 'skipped';
        reason = 'Recipient account no longer exists.';
      } else if (user.status === 'suspended') {
        status = 'skipped';
        reason = 'Recipient account has been suspended.';
      } else if (!schoolEmailEnabled) {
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
        notificationId: notification._id,
        userId: notification.userId,
        channel: 'email',
        recipient: emailValid ? email : '',
        subject: emailCopy.subject,
        text: emailCopy.text,
        html: emailCopy.html,
        status,
        nextAttemptAt: notification.availableAt || now,
        lastError: reason,
        dedupeKey: 'email:' + String(notification._id),
      };
      return {
        updateOne: {
          filter: { dedupeKey: delivery.dedupeKey },
          update: { $setOnInsert: delivery },
          upsert: true,
        },
      };
    });

    await DeliveryModel.bulkWrite(deliveryOperations, { ordered: false });
    const deliveryRows = await DeliveryModel.find({
      notificationId: { $in: notifications.map((item) => item._id) },
      channel: 'email',
    }).select('notificationId').lean();
    const queuedNotificationIds = [...new Set(deliveryRows.map((item) => String(item.notificationId)))];

    if (queuedNotificationIds.length) {
      await NotificationModel.updateMany({
        _id: { $in: queuedNotificationIds },
        emailDeliveryQueuedAt: null,
      }, { $set: { emailDeliveryQueuedAt: now } });
    }

    return {
      examinedCount: notifications.length,
      queuedCount: queuedNotificationIds.length,
      skippedCount: deliveryOperations.filter((operation) =>
        operation.updateOne.update.$setOnInsert.status === 'skipped'
      ).length,
    };
  } catch (error) {
    logger.error('Unable to recover missing notification email deliveries:', error?.name || 'notification_email_recovery_error');
    return { examinedCount: 0, queuedCount: 0, skippedCount: 0, failed: true };
  }
}

async function processOneNotificationEmail(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const lockTimeoutMs = Number(options.lockTimeoutMs) > 0 ? Number(options.lockTimeoutMs) : LOCK_TIMEOUT_MS;
  const staleLock = new Date(now.getTime() - lockTimeoutMs);
  const models = options.models || {};
  const DeliveryModel = models.NotificationDelivery || NotificationDelivery;
  const NotificationModel = models.Notification || Notification;
  const PreferenceModel = models.NotificationPreference || NotificationPreference;
  const UserModel = models.User || User;
  const emailHelpers = options.emailHelpers || {};
  const emailEnabled = emailHelpers.isNotificationEmailEnabled || isNotificationEmailEnabled;
  const validEmail = emailHelpers.isValidEmailAddress || isValidEmailAddress;
  const sender = options.sender || emailHelpers.sendNotificationEmail || sendNotificationEmail;
  const eligibleDeliveryStates = {
    $or: [
      { status: 'pending', nextAttemptAt: { $lte: now } },
      { status: 'processing', lockedAt: { $lte: staleLock } },
    ],
  };
  const attemptsExhausted = {
    $expr: { $gte: ['$attempts', { $ifNull: ['$maxAttempts', 5] }] },
  };

  // Finalize a stale claim that already consumed the final permitted attempt.
  await DeliveryModel.updateMany({
    channel: 'email',
    $and: [eligibleDeliveryStates, attemptsExhausted],
  }, {
    $set: {
      status: 'failed',
      lockedAt: null,
      lockToken: '',
      lastError: 'Automatic email delivery attempt limit was reached.',
    },
  });

  // A fresh lease token prevents an older worker from writing after takeover.
  const lockToken = (options.createLockToken || createLockToken)();
  const delivery = await DeliveryModel.findOneAndUpdate({
    channel: 'email',
    $and: [
      eligibleDeliveryStates,
      { $expr: { $lt: ['$attempts', { $ifNull: ['$maxAttempts', 5] }] } },
    ],
  }, {
    $set: { status: 'processing', lockedAt: now, lastError: '', lockToken },
    $inc: { attempts: 1 },
  }, {
    new: true,
    sort: { nextAttemptAt: 1, createdAt: 1 },
  });

  if (!delivery) return { processed: false };

  const ownership = { _id: delivery._id, status: 'processing', lockToken };
  const [preference, user, notification] = await Promise.all([
    PreferenceModel.findOne({ userId: delivery.userId }).select('emailEnabled').lean(),
    UserModel.findById(delivery.userId).select('email status').lean(),
    NotificationModel.findById(delivery.notificationId).select('availableAt archivedAt deliverySuppressedAt deliverySuppressionReason').lean(),
  ]);
  let skipReason = '';
  if (!notification) {
    skipReason = 'The in-app notification no longer exists.';
  } else if (notification.archivedAt) {
    skipReason = 'The in-app notification was archived before email delivery.';
  } else if (notification.deliverySuppressedAt) {
    skipReason = notification.deliverySuppressionReason || 'This school update is no longer active.';
  } else if (notification.availableAt && new Date(notification.availableAt) > now) {
    skipReason = 'The notification is not available for delivery yet.';
  } else if (!user) {
    skipReason = 'Recipient account no longer exists.';
  } else if (user.status === 'suspended') {
    skipReason = 'Recipient account has been suspended.';
  } else if (!emailEnabled()) {
    skipReason = 'School email notifications are disabled.';
  } else if (preference?.emailEnabled === false) {
    skipReason = 'This user has disabled email notifications.';
  } else if (!validEmail(user?.email)) {
    skipReason = 'This account does not have a valid email address.';
  }

  if (skipReason) {
    const finalized = await updateOwnedDelivery(DeliveryModel, delivery._id, lockToken, {
      $set: { status: 'skipped', lockedAt: null, lockToken: '', lastError: skipReason },
    });
    if (!finalized) return { processed: true, sent: false, stale: true, id: String(delivery._id) };
    return { processed: true, sent: false, skipped: true, id: String(delivery._id) };
  }

  const currentEmail = String(user.email).trim().toLowerCase();
  if (currentEmail !== String(delivery.recipient || '').trim().toLowerCase()) {
    const recipientUpdated = await updateOwnedDelivery(DeliveryModel, delivery._id, lockToken, {
      $set: { recipient: currentEmail },
    });
    if (!recipientUpdated) return { processed: true, sent: false, stale: true, id: String(delivery._id) };
    delivery.recipient = currentEmail;
  }

  // A suppression or replacement may happen while preferences are checked.
  const stillProcessing = await DeliveryModel.exists(ownership);
  if (!stillProcessing) return { processed: true, sent: false, stale: true, id: String(delivery._id) };

  const defaultHeartbeat = Math.max(1000, Math.floor(lockTimeoutMs / 3));
  const heartbeatIntervalMs = options.heartbeatIntervalMs === 0
    ? 0
    : (Number(options.heartbeatIntervalMs) > 0 ? Number(options.heartbeatIntervalMs) : defaultHeartbeat);
  const stopHeartbeat = startLeaseHeartbeat(DeliveryModel, delivery._id, lockToken, heartbeatIntervalMs);
  let result;
  try {
    result = await sender(delivery, options.senderOptions || {});
  } catch (error) {
    result = {
      sent: false,
      permanent: false,
      reason: String(error?.code || error?.name || 'mail_error').slice(0, 200),
    };
  } finally {
    stopHeartbeat();
  }

  if (result?.sent) {
    const finalized = await updateOwnedDelivery(DeliveryModel, delivery._id, lockToken, {
      $set: { status: 'sent', sentAt: new Date(), lockedAt: null, lockToken: '', lastError: '' },
    });
    if (!finalized) return { processed: true, sent: false, stale: true, id: String(delivery._id) };
    return { processed: true, sent: true, id: String(delivery._id) };
  }

  const permanent = Boolean(result?.permanent);
  const exhausted = delivery.attempts >= delivery.maxAttempts;
  if (permanent || exhausted) {
    const finalized = await updateOwnedDelivery(DeliveryModel, delivery._id, lockToken, {
      $set: {
        status: 'failed',
        lockedAt: null,
        lockToken: '',
        lastError: String(result?.reason || 'Email delivery failed').slice(0, 500),
      },
    });
    if (!finalized) return { processed: true, sent: false, stale: true, id: String(delivery._id) };
    return { processed: true, sent: false, failed: true, id: String(delivery._id) };
  }

  const requeued = await updateOwnedDelivery(DeliveryModel, delivery._id, lockToken, {
    $set: {
      status: 'pending',
      lockedAt: null,
      lockToken: '',
      lastError: String(result?.reason || 'Email delivery failed').slice(0, 500),
      nextAttemptAt: new Date(now.getTime() + retryDelayMs(delivery.attempts)),
    },
    $inc: { retries: 1 },
  });
  if (!requeued) return { processed: true, sent: false, stale: true, id: String(delivery._id) };
  return { processed: true, sent: false, retrying: true, id: String(delivery._id) };
}

async function processNotificationEmailBatch({ batchSize = 10, ...options } = {}) {
  if (options.reconcileMissing !== false) {
    await reconcileMissingNotificationEmailDeliveries({
      models: options.models,
      emailHelpers: options.emailHelpers,
      batchSize: options.reconcileBatchSize || 50,
      now: options.now,
      logger: options.logger,
    });
  }
  const results = [];
  for (let index = 0; index < Math.max(1, Math.min(50, Number(batchSize) || 10)); index += 1) {
    const result = await processOneNotificationEmail(options);
    if (!result.processed) break;
    results.push(result);
  }
  return results;
}

function startNotificationDeliveryWorker({ intervalMs = 15000, logger = console } = {}) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processNotificationEmailBatch();
    } catch (error) {
      logger.error('Notification email worker failed:', error?.name || 'notification_worker_error');
    } finally {
      running = false;
    }
  }, Math.max(5000, Number(intervalMs) || 15000));
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = {
  retryDelayMs,
  reconcileMissingNotificationEmailDeliveries,
  processOneNotificationEmail,
  processNotificationEmailBatch,
  startNotificationDeliveryWorker,
};
