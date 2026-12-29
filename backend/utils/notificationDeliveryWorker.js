'use strict';

const NotificationDelivery = require('../models/NotificationDelivery');
const Notification = require('../models/Notification');
const NotificationPreference = require('../models/NotificationPreference');
const User = require('../models/User');
const { isNotificationEmailEnabled, isValidEmailAddress, sendNotificationEmail } = require('./notificationEmail');

const LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

function retryDelayMs(attempts) {
  return Math.min(MAX_BACKOFF_MS, 30 * 1000 * (2 ** Math.max(0, attempts - 1)));
}

async function processOneNotificationEmail(options = {}) {
  const now = options.now || new Date();
  const staleLock = new Date(now.getTime() - LOCK_TIMEOUT_MS);
  const eligibleDeliveryStates = {
    $or: [
      { status: 'pending', nextAttemptAt: { $lte: now } },
      { status: 'processing', lockedAt: { $lte: staleLock } },
    ],
  };
  const attemptsExhausted = {
    $expr: {
      $gte: ['$attempts', { $ifNull: ['$maxAttempts', 5] }],
    },
  };

  // A process can stop after claiming the final permitted attempt but before
  // recording the SMTP result. Finalize that stale claim instead of allowing
  // another worker to send attempt maxAttempts + 1.
  await NotificationDelivery.updateMany({
    channel: 'email',
    $and: [eligibleDeliveryStates, attemptsExhausted],
  }, {
    $set: {
      status: 'failed',
      lockedAt: null,
      lastError: 'Automatic email delivery attempt limit was reached.',
    },
  });

  const delivery = await NotificationDelivery.findOneAndUpdate({
    channel: 'email',
    $and: [
      eligibleDeliveryStates,
      {
        $expr: {
          $lt: ['$attempts', { $ifNull: ['$maxAttempts', 5] }],
        },
      },
    ],
  }, {
    $set: { status: 'processing', lockedAt: now, lastError: '' },
    $inc: { attempts: 1 },
  }, {
    new: true,
    sort: { nextAttemptAt: 1, createdAt: 1 },
  });

  if (!delivery) return { processed: false };

  // Re-check the account and school preferences immediately before sending.
  // This makes opting out effective even for email already waiting in the queue.
  const [preference, user, notification] = await Promise.all([
    NotificationPreference.findOne({ userId: delivery.userId }).select('emailEnabled').lean(),
    User.findById(delivery.userId).select('email status').lean(),
    Notification.findById(delivery.notificationId).select('availableAt deliverySuppressedAt deliverySuppressionReason').lean(),
  ]);
  let skipReason = '';
  if (!notification) {
    skipReason = 'The in-app notification no longer exists.';
  } else if (notification.deliverySuppressedAt) {
    skipReason = notification.deliverySuppressionReason || 'This school update is no longer active.';
  } else if (notification.availableAt && new Date(notification.availableAt) > now) {
    skipReason = 'The notification is not available for delivery yet.';
  } else if (!user) {
    skipReason = 'Recipient account no longer exists.';
  } else if (user.status === 'suspended') {
    skipReason = 'Recipient account has been suspended.';
  } else if (!isNotificationEmailEnabled()) {
    skipReason = 'School email notifications are disabled.';
  } else if (preference?.emailEnabled === false) {
    skipReason = 'This user has disabled email notifications.';
  } else if (!isValidEmailAddress(user?.email)) {
    skipReason = 'This account does not have a valid email address.';
  }

  if (skipReason) {
    await NotificationDelivery.updateOne({ _id: delivery._id, status: 'processing' }, {
      $set: { status: 'skipped', lockedAt: null, lastError: skipReason },
    });
    return { processed: true, sent: false, skipped: true, id: String(delivery._id) };
  }

  const currentEmail = String(user.email).trim().toLowerCase();
  if (currentEmail !== String(delivery.recipient || '').trim().toLowerCase()) {
    delivery.recipient = currentEmail;
    await NotificationDelivery.updateOne({ _id: delivery._id, status: 'processing' }, {
      $set: { recipient: currentEmail },
    });
  }

  // A status change may suppress this delivery while the worker is checking
  // the recipient. Do not send unless this worker still owns the processing lock.
  const stillProcessing = await NotificationDelivery.exists({ _id: delivery._id, status: 'processing' });
  if (!stillProcessing) return { processed: true, sent: false, skipped: true, id: String(delivery._id) };

  const result = await (options.sender || sendNotificationEmail)(delivery, options.senderOptions || {});
  if (result?.sent) {
    await NotificationDelivery.updateOne({ _id: delivery._id, status: 'processing' }, {
      $set: { status: 'sent', sentAt: new Date(), lockedAt: null, lastError: '' },
    });
    return { processed: true, sent: true, id: String(delivery._id) };
  }

  const permanent = Boolean(result?.permanent);
  const exhausted = delivery.attempts >= delivery.maxAttempts;
  if (permanent || exhausted) {
    await NotificationDelivery.updateOne({ _id: delivery._id, status: 'processing' }, {
      $set: { status: 'failed', lockedAt: null, lastError: String(result?.reason || 'Email delivery failed').slice(0, 500) },
    });
    return { processed: true, sent: false, failed: true, id: String(delivery._id) };
  }

  await NotificationDelivery.updateOne({ _id: delivery._id, status: 'processing' }, {
    $set: {
      status: 'pending',
      lockedAt: null,
      lastError: String(result?.reason || 'Email delivery failed').slice(0, 500),
      nextAttemptAt: new Date(now.getTime() + retryDelayMs(delivery.attempts)),
    },
    $inc: { retries: 1 },
  });
  return { processed: true, sent: false, retrying: true, id: String(delivery._id) };
}

async function processNotificationEmailBatch({ batchSize = 10, ...options } = {}) {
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
  processOneNotificationEmail,
  processNotificationEmailBatch,
  startNotificationDeliveryWorker,
};
