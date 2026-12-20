'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_MANUAL_NOTIFICATION_RETRIES,
  manualNotificationRetryLimitFilter,
  canManuallyRetryNotificationDelivery,
} = require('../utils/notificationRetryPolicy');

test('manual notification retry budget is finite and respects legacy delivery records', () => {
  assert.equal(MAX_MANUAL_NOTIFICATION_RETRIES, 3);
  assert.deepEqual(manualNotificationRetryLimitFilter(), {
    $or: [
      { manualRetries: { $lt: 3 } },
      { manualRetries: { $exists: false } },
    ],
  });
  assert.equal(canManuallyRetryNotificationDelivery({ manualRetries: 0 }), true);
  assert.equal(canManuallyRetryNotificationDelivery({ manualRetries: 2 }), true);
  assert.equal(canManuallyRetryNotificationDelivery({}), true);
  assert.equal(canManuallyRetryNotificationDelivery({ manualRetries: 3 }), false);
  assert.equal(canManuallyRetryNotificationDelivery({ manualRetries: 4 }), false);
  assert.equal(canManuallyRetryNotificationDelivery({ manualRetries: -1 }), false);
});
