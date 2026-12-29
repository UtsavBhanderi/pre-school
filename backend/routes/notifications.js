'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const NotificationDelivery = require('../models/NotificationDelivery');
const NotificationPreference = require('../models/NotificationPreference');
const { isNotificationEmailEnabled, getSmtpConfiguration, isValidEmailAddress, buildNotificationEmail, sendNotificationEmail } = require('../utils/notificationEmail');
const { notificationTestEmailRateLimit, notificationDeliveryRetryRateLimit } = require('../middleware/notificationRateLimits');
const { manualNotificationRetryLimitFilter } = require('../utils/notificationRetryPolicy');

const router = express.Router();

function maskEmail(value) {
  const email = String(value || '').trim();
  const separator = email.indexOf('@');
  if (separator < 1) return email ? 'Hidden email address' : '';
  const local = email.slice(0, separator);
  const domain = email.slice(separator + 1);
  return (local.length > 1 ? local[0] + '***' : '*') + '@' + domain;
}

function serializeNotification(item) {
  return {
    id: String(item._id),
    category: item.category,
    title: item.title,
    message: item.message,
    href: item.href || '',
    priority: item.priority || 'normal',
    sourceType: item.sourceType || '',
    sourceId: item.sourceId || '',
    createdAt: item.createdAt,
    readAt: item.readAt || null,
  };
}


router.get('/preferences', async (req, res) => {
  try {
    const preference = await NotificationPreference.findOne({ userId: req.user._id }).lean();
    return res.json({
      emailEnabled: preference?.emailEnabled !== false,
      emailAvailable: isNotificationEmailEnabled() && getSmtpConfiguration().configured,
    });
  } catch (error) {
    console.error('Unable to load notification preferences:', error?.name || 'notification_preferences_error');
    return res.status(503).json({ message: 'Notification preferences could not be loaded.' });
  }
});

router.patch('/preferences', async (req, res) => {
  if (typeof req.body?.emailEnabled !== 'boolean') {
    return res.status(400).json({ message: 'Choose whether email notifications should be enabled.' });
  }
  try {
    const preference = await NotificationPreference.findOneAndUpdate(
      { userId: req.user._id },
      { $set: { emailEnabled: req.body.emailEnabled }, $setOnInsert: { userId: req.user._id } },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
    ).lean();
    return res.json({
      message: 'Notification preferences saved.',
      emailEnabled: preference.emailEnabled !== false,
      emailAvailable: isNotificationEmailEnabled() && getSmtpConfiguration().configured,
    });
  } catch (error) {
    console.error('Unable to save notification preferences:', error?.name || 'notification_preferences_save_error');
    return res.status(503).json({ message: 'Notification preferences could not be saved.' });
  }
});

router.post('/test-email', notificationTestEmailRateLimit, async (req, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ message: 'Only administrators can test the school email connection.' });
  const recipient = String(req.user.email || '').trim().toLowerCase();
  if (!isValidEmailAddress(recipient)) {
    return res.status(400).json({ message: 'Add a valid email address to this administrator account before testing email.' });
  }
  if (!getSmtpConfiguration().configured) {
    return res.status(409).json({ message: 'SMTP is not fully configured. Add the SMTP host, port, username, password and sender address first.' });
  }
  try {
    const email = buildNotificationEmail({
      title: 'Your school email connection is working',
      message: 'This is a test email requested from the school administrator dashboard. Automatic school notifications remain controlled by NOTIFICATION_EMAIL_ENABLED.',
      href: '/dashboard/notification-delivery',
    });
    const result = await sendNotificationEmail({
      recipient,
      subject: 'Preschool email configuration test',
      text: email.text,
      html: email.html,
    });
    if (!result.sent) {
      return res.status(result.permanent ? 409 : 503).json({
        message: 'The SMTP provider did not accept the test email. Check the SMTP settings and try again.',
        code: result.reason || 'SMTP_TEST_FAILED',
      });
    }
    return res.json({ message: 'The SMTP provider accepted the test email for ' + maskEmail(recipient) + '.', messageId: result.messageId || '' });
  } catch (error) {
    console.error('School email configuration test failed:', error?.name || 'smtp_test_error');
    return res.status(503).json({ message: 'The test email could not be sent. Check the SMTP settings and try again.' });
  }
});

router.get('/deliveries', async (req, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ message: 'Only administrators can view delivery status.' });
  try {
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 50;
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [counts, deliveries] = await Promise.all([
      NotificationDelivery.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      NotificationDelivery.find({ createdAt: { $gte: since } })
        .sort({ createdAt: -1 }).limit(limit)
        .populate({ path: 'userId', select: 'username email' }).lean(),
    ]);
    const summary = { pending: 0, processing: 0, sent: 0, failed: 0, skipped: 0 };
    counts.forEach((item) => { if (Object.prototype.hasOwnProperty.call(summary, item._id)) summary[item._id] = item.count; });
    return res.json({
      summary,
      emailNotificationsEnabled: isNotificationEmailEnabled(),
      smtpConfigured: getSmtpConfiguration().configured,
      deliveries: deliveries.map((item) => ({
        id: String(item._id),
        channel: item.channel,
        status: item.status,
        subject: item.subject,
        recipient: maskEmail(item.recipient),
        username: item.userId?.username || 'User account',
        attempts: item.attempts,
        retries: item.retries,
        sentAt: item.sentAt,
        createdAt: item.createdAt,
        lastError: item.lastError || '',
      })),
    });
  } catch (error) {
    console.error('Unable to load notification delivery status:', error?.name || 'notification_delivery_list_error');
    return res.status(503).json({ message: 'Notification delivery status could not be loaded.' });
  }
});

router.patch('/deliveries/:id/retry', notificationDeliveryRetryRateLimit, async (req, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ message: 'Only administrators can retry email deliveries.' });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid delivery record.' });
  try {
    if (!isNotificationEmailEnabled() || !getSmtpConfiguration().configured) {
      return res.status(409).json({ message: 'Enable notification emails and configure SMTP before retrying a delivery.' });
    }
    const delivery = await NotificationDelivery.findOneAndUpdate({
      _id: req.params.id,
      channel: 'email',
      $or: [
        { status: 'failed' },
        {
          status: 'skipped',
          lastError: { $in: [
            'SMTP is not fully configured.',
            'School email notifications are disabled.',
          ] },
        },
      ],
      $and: [manualNotificationRetryLimitFilter()],
    }, {
      $set: {
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
        lockedAt: null,
        lockToken: '',
        lastError: '',
      },
      $inc: { retries: 1, manualRetries: 1 },
    }, { new: true, runValidators: true });
    if (!delivery) return res.status(404).json({ message: 'No retryable email delivery was found. User opt-outs and invalid email addresses are not retried.' });
    return res.json({ message: 'Email delivery queued for retry.' });
  } catch (error) {
    console.error('Unable to retry notification delivery:', error?.name || 'notification_delivery_retry_error');
    return res.status(503).json({ message: 'Email delivery could not be retried.' });
  }
});

router.get('/', async (req, res) => {
  try {
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20;
    const parsedPage = Number.parseInt(req.query.page, 10);
    const page = Number.isInteger(parsedPage) ? Math.min(1000, Math.max(1, parsedPage)) : 1;
    const now = new Date();
    const filter = {
      userId: req.user._id,
      archivedAt: req.query.archived === 'true' ? { $ne: null } : null,
      availableAt: { $lte: now },
    };
    const categories = new Set([
      'announcement', 'school_message', 'homework', 'poll', 'parent_complaint',
      'complaint_reply', 'attendance', 'fee_payment', 'report_card',
      'calendar_event', 'daily_work_report', 'system',
    ]);
    if (typeof req.query.category === 'string' && categories.has(req.query.category)) {
      filter.category = req.query.category;
    }
    if (req.query.unreadOnly === 'true') filter.readAt = null;

    const [items, totalCount, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Notification.countDocuments(filter),
      Notification.countDocuments({
        userId: req.user._id,
        archivedAt: null,
        availableAt: { $lte: now },
        readAt: null,
      }),
    ]);
    return res.json({
      notifications: items.map(serializeNotification),
      unreadCount,
      page,
      limit,
      totalCount,
      hasMore: page * limit < totalCount,
    });
  } catch (error) {
    console.error('Unable to load notifications:', error?.name || 'notification_list_error');
    return res.status(503).json({ message: 'Notifications could not be loaded right now.' });
  }
});

router.patch('/read-all', async (req, res) => {
  try {
    const result = await Notification.updateMany({
      userId: req.user._id,
      archivedAt: null,
      readAt: null,
      availableAt: { $lte: new Date() },
    }, { $set: { readAt: new Date() } });
    return res.json({ message: 'All notifications marked as read.', updatedCount: result.modifiedCount || 0 });
  } catch (error) {
    console.error('Unable to mark all notifications as read:', error?.name || 'notification_read_all_error');
    return res.status(503).json({ message: 'Notifications could not be updated.' });
  }
});

router.patch('/:id/read', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid notification.' });
  try {
    const item = await Notification.findOneAndUpdate({
      _id: req.params.id,
      userId: req.user._id,
      archivedAt: null,
      availableAt: { $lte: new Date() },
    }, { $set: { readAt: new Date() } }, { new: true }).lean();
    if (!item) return res.status(404).json({ message: 'Notification not found.' });
    return res.json({ message: 'Notification marked as read.', notification: serializeNotification(item) });
  } catch (error) {
    console.error('Unable to mark notification as read:', error?.name || 'notification_read_error');
    return res.status(503).json({ message: 'Notification could not be updated.' });
  }
});

router.patch('/:id/archive', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid notification.' });
  try {
    const archivedAt = new Date();
    const baseFilter = {
      _id: req.params.id,
      userId: req.user._id,
      archivedAt: null,
    };

    // Use ordinary atomic updates for compatibility with the repository's
    // current Mongoose release. An unread item is archived and marked read in
    // the same write; an already-read item keeps its original read timestamp.
    let item = await Notification.findOneAndUpdate({
      ...baseFilter,
      $or: [{ readAt: null }, { readAt: { $exists: false } }],
    }, {
      $set: { archivedAt, readAt: archivedAt },
    }, { new: true }).lean();

    if (!item) {
      item = await Notification.findOneAndUpdate({
        ...baseFilter,
        readAt: { $ne: null },
      }, {
        $set: { archivedAt },
      }, { new: true }).lean();
    }
    if (!item) return res.status(404).json({ message: 'Notification not found.' });
    try {
      await NotificationDelivery.updateMany({
        notificationId: item._id,
        channel: 'email',
        status: { $in: ['pending', 'processing', 'failed', 'skipped'] },
      }, {
        $set: {
          status: 'skipped',
          lockedAt: null,
          lockToken: '',
          lastError: 'The in-app notification was archived before email delivery.',
        },
      });
    } catch (deliveryError) {
      // The notification is already archived. Queue recovery excludes archived
      // records and the sender checks archivedAt before sending, so a transient
      // delivery-status write failure must not report the successful archive as failed.
      console.error('Unable to cancel archived notification email:', deliveryError?.name || 'notification_delivery_cancel_error');
    }
    return res.json({ message: 'Notification archived.' });
  } catch (error) {
    console.error('Unable to archive notification:', error?.name || 'notification_archive_error');
    return res.status(503).json({ message: 'Notification could not be archived.' });
  }
});

module.exports = router;
