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

function makeQueueRecoveryModels(notifications, users, preferences) {
  const state = { operations: [], updatedNotificationIds: [] };
  const query = (items) => ({
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    lean: async () => items,
  });
  return {
    state,
    models: {
      Notification: {
        find: (filter) => {
          assert.equal(filter.emailDeliveryRequested, true);
          assert.equal(filter.emailDeliveryQueuedAt, null);
          assert.equal(filter.archivedAt, null);
          assert.equal(filter.deliverySuppressedAt, null);
          return query(notifications);
        },
        updateMany: async (filter, update) => {
          state.updatedNotificationIds = filter._id.$in;
          state.markerUpdate = update.$set.emailDeliveryQueuedAt;
          return { modifiedCount: state.updatedNotificationIds.length };
        },
      },
      NotificationDelivery: {
        bulkWrite: async (operations) => {
          state.operations = operations;
          return { upsertedCount: operations.length };
        },
        find: () => query(state.operations.map((operation) => ({
          notificationId: operation.updateOne.update.$setOnInsert.notificationId,
        }))),
      },
      User: { find: () => query(users) },
      NotificationPreference: { find: () => query(preferences) },
    },
  };
}

test('notification email queue recovery reconstructs missing jobs without overriding opt-outs', async () => {
  const { reconcileMissingNotificationEmailDeliveries } = require('../utils/notificationDeliveryWorker');
  const now = new Date('2026-12-29T10:00:00.000Z');
  const candidates = [
    {
      _id: 'notification-ready',
      userId: 'user-ready',
      title: 'School update',
      message: 'A new school update is available.',
      href: '/parent-portal',
      availableAt: now,
    },
    {
      _id: 'notification-opted-out',
      userId: 'user-opted-out',
      title: 'School update',
      message: 'A second update is available.',
      href: '/parent-portal',
      availableAt: now,
    },
  ];
  const { models, state } = makeQueueRecoveryModels(candidates, [
    { _id: 'user-ready', email: 'parent@example.test', status: 'active' },
    { _id: 'user-opted-out', email: 'opted-out@example.test', status: 'active' },
  ], [
    { userId: 'user-opted-out', emailEnabled: false },
  ]);

  const result = await reconcileMissingNotificationEmailDeliveries({
    now,
    models,
    emailHelpers: {
      isNotificationEmailEnabled: () => true,
      getSmtpConfiguration: () => ({ configured: true }),
      isValidEmailAddress: (email) => email.includes('@'),
      buildNotificationEmail: ({ title, message }) => ({
        subject: 'School update: ' + title,
        text: message,
        html: '<p>' + message + '</p>',
      }),
    },
  });

  assert.deepEqual(result, { examinedCount: 2, queuedCount: 2, skippedCount: 1 });
  const deliveries = state.operations.map((operation) => operation.updateOne.update.$setOnInsert);
  const ready = deliveries.find((item) => item.notificationId === 'notification-ready');
  const optedOut = deliveries.find((item) => item.notificationId === 'notification-opted-out');
  assert.equal(ready.status, 'pending');
  assert.equal(ready.recipient, 'parent@example.test');
  assert.equal(optedOut.status, 'skipped');
  assert.equal(optedOut.lastError, 'This user has disabled email notifications.');
  assert.equal(state.updatedNotificationIds.length, 2);
  assert.equal(state.markerUpdate.getTime(), now.getTime());
});

test('archived in-app notifications are never recovered into the email queue', async () => {
  const { reconcileMissingNotificationEmailDeliveries } = require('../utils/notificationDeliveryWorker');
  let capturedFilter;
  const models = {
    Notification: {
      find: (filter) => {
        capturedFilter = filter;
        return {
          sort() { return this; },
          limit() { return this; },
          lean: async () => [],
        };
      },
    },
    NotificationDelivery: {},
    User: {},
    NotificationPreference: {},
  };
  const result = await reconcileMissingNotificationEmailDeliveries({ models });
  assert.deepEqual(result, { examinedCount: 0, queuedCount: 0, skippedCount: 0 });
  assert.equal(capturedFilter.archivedAt, null);
  assert.equal(capturedFilter.deliverySuppressedAt, null);
});

test('the email worker skips an alert archived before the delivery attempt', async () => {
  const state = {
    _id: 'delivery-archived',
    notificationId: 'notification-archived',
    userId: 'user-archived',
    channel: 'email',
    status: 'pending',
    attempts: 0,
    retries: 0,
    maxAttempts: 5,
    recipient: 'family@example.test',
    subject: 'School update',
    text: 'This archived alert must not be emailed.',
    html: '',
  };
  const models = makeWorkerModels(state);
  models.Notification.findById = () => ({
    select() { return this; },
    lean: async () => ({ archivedAt: new Date(), availableAt: null, deliverySuppressedAt: null }),
  });
  let sendCount = 0;
  const result = await processOneNotificationEmail({
    now: new Date('2026-12-29T10:00:00.000Z'),
    models,
    createLockToken: () => 'archived-alert-token',
    emailHelpers: {
      isNotificationEmailEnabled: () => true,
      isValidEmailAddress: () => true,
    },
    sender: async () => { sendCount += 1; return { sent: true }; },
  });
  assert.deepEqual(result, {
    processed: true,
    sent: false,
    skipped: true,
    id: 'delivery-archived',
  });
  assert.equal(sendCount, 0);
  assert.equal(state.status, 'skipped');
  assert.match(state.lastError, /archived before email delivery/i);
});

test('notification email queue recovery does not recreate records already marked as email opt-out', async () => {
  const { reconcileMissingNotificationEmailDeliveries } = require('../utils/notificationDeliveryWorker');
  let queryFilter;
  const models = {
    Notification: {
      find: (filter) => {
        queryFilter = filter;
        return {
          sort() { return this; },
          limit() { return this; },
          lean: async () => [],
        };
      },
    },
    NotificationDelivery: {},
    User: {},
    NotificationPreference: {},
  };
  const result = await reconcileMissingNotificationEmailDeliveries({ models });
  assert.deepEqual(result, { examinedCount: 0, queuedCount: 0, skippedCount: 0 });
  assert.equal(queryFilter.emailDeliveryRequested, true);
  assert.equal(queryFilter.archivedAt, null);
});
