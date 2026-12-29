'use strict';

const { createProductionRateLimiter } = require('./requestSecurity');
const userKey = (req) => 'user:' + String(req.user?._id || req.ip || 'unknown');

const notificationTestEmailRateLimit = createProductionRateLimiter({
  namespace: 'notification.test-email',
  windowMs: 60 * 60 * 1000,
  max: 3,
  keyGenerator: userKey,
  message: 'Too many SMTP test emails. Please wait before trying again.',
});

const notificationDeliveryRetryRateLimit = createProductionRateLimiter({
  namespace: 'notification.delivery-retry',
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: userKey,
  message: 'Too many notification delivery retries. Please wait before trying again.',
});

module.exports = { notificationTestEmailRateLimit, notificationDeliveryRetryRateLimit };
