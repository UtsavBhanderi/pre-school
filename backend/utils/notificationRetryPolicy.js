'use strict';

const MAX_MANUAL_NOTIFICATION_RETRIES = 3;

function manualNotificationRetryLimitFilter() {
  return {
    $or: [
      { manualRetries: { $lt: MAX_MANUAL_NOTIFICATION_RETRIES } },
      // Pre-existing delivery rows predate the manualRetries field.
      { manualRetries: { $exists: false } },
    ],
  };
}

function canManuallyRetryNotificationDelivery(delivery) {
  const retries = Number(delivery?.manualRetries ?? 0);
  return Number.isInteger(retries) && retries >= 0 && retries < MAX_MANUAL_NOTIFICATION_RETRIES;
}

module.exports = {
  MAX_MANUAL_NOTIFICATION_RETRIES,
  manualNotificationRetryLimitFilter,
  canManuallyRetryNotificationDelivery,
};
