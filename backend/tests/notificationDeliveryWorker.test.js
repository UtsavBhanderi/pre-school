'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { retryDelayMs, processOneNotificationEmail } = require('../utils/notificationDeliveryWorker');

test('notification email retries use bounded exponential backoff', () => {
  assert.equal(retryDelayMs(1), 30000);
  assert.equal(retryDelayMs(2), 60000);
  assert.equal(retryDelayMs(3), 120000);
  assert.equal(retryDelayMs(20), 60 * 60 * 1000);
});

function makeWorkerModels(state) {
  return {
    NotificationDelivery: {
      updateMany: async () => ({ matchedCount: 0, modifiedCount: 0 }),
      findOneAndUpdate: async (_filter, update) => {
        Object.assign(state, update.$set);
        state.attempts += update.$inc.attempts;
        return { ...state };
      },
      exists: async (filter) => (
        state._id === filter._id &&
        state.status === filter.status &&
        state.lockToken === filter.lockToken
      ),
      updateOne: async (filter, update) => {
        if (state._id !== filter._id || state.status !== filter.status || state.lockToken !== filter.lockToken) {
          return { matchedCount: 0, modifiedCount: 0 };
        }
        Object.assign(state, update.$set || {});
        if (update.$inc) {
          Object.entries(update.$inc).forEach(([key, amount]) => {
            state[key] = Number(state[key] || 0) + amount;
          });
        }
        return { matchedCount: 1, modifiedCount: 1 };
      },
    },
    NotificationPreference: {
      findOne: () => ({ select() { return this; }, lean: async () => null }),
    },
    User: {
      findById: () => ({ select() { return this; }, lean: async () => ({ email: 'family@example.test', status: 'active' }) }),
    },
    Notification: {
      findById: () => ({ select() { return this; }, lean: async () => ({ availableAt: null, deliverySuppressedAt: null }) }),
    },
  };
}

test('a worker that loses its lease while SMTP is in progress cannot overwrite the new owner', async () => {
  const state = {
    _id: 'delivery-1',
    notificationId: 'notification-1',
    userId: 'user-1',
    channel: 'email',
    status: 'pending',
    attempts: 0,
    retries: 0,
    maxAttempts: 5,
    recipient: 'family@example.test',
    subject: 'School update',
    text: 'A school update is available.',
    html: '',
  };
  const models = makeWorkerModels(state);

  const result = await processOneNotificationEmail({
    now: new Date('2026-12-29T10:00:00.000Z'),
    models,
    createLockToken: () => 'first-worker-token',
    heartbeatIntervalMs: 0,
    emailHelpers: {
      isNotificationEmailEnabled: () => true,
      isValidEmailAddress: () => true,
    },
    sender: async () => {
      // Simulate another process reclaiming the expired job during SMTP.
      state.lockToken = 'second-worker-token';
      state.lockedAt = new Date('2026-12-29T10:02:01.000Z');
      return { sent: true };
    },
  });

  assert.deepEqual(result, {
    processed: true,
    sent: false,
    stale: true,
    id: 'delivery-1',
  });
  assert.equal(state.status, 'processing');
  assert.equal(state.lockToken, 'second-worker-token');
  assert.equal(state.sentAt, undefined);
});

test('a delivery whose lease was replaced before SMTP is not sent', async () => {
  const state = {
    _id: 'delivery-2',
    notificationId: 'notification-2',
    userId: 'user-2',
    channel: 'email',
    status: 'pending',
    attempts: 0,
    retries: 0,
    maxAttempts: 5,
    recipient: 'family@example.test',
    subject: 'School update',
    text: 'A school update is available.',
    html: '',
  };
  const models = makeWorkerModels(state);
  models.Notification.findById = () => ({
    select() { return this; },
    lean: async () => {
      state.lockToken = 'replacement-worker-token';
      return { availableAt: null, deliverySuppressedAt: null };
    },
  });
  let sendCount = 0;

  const result = await processOneNotificationEmail({
    now: new Date('2026-12-29T10:00:00.000Z'),
    models,
    createLockToken: () => 'original-worker-token',
    heartbeatIntervalMs: 0,
    emailHelpers: {
      isNotificationEmailEnabled: () => true,
      isValidEmailAddress: () => true,
    },
    sender: async () => {
      sendCount += 1;
      return { sent: true };
    },
  });

  assert.deepEqual(result, {
    processed: true,
    sent: false,
    stale: true,
    id: 'delivery-2',
  });
  assert.equal(sendCount, 0);
  assert.equal(state.lockToken, 'replacement-worker-token');
});
