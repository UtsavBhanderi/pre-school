'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  notificationTestEmailRateLimit,
  notificationDeliveryRetryRateLimit,
} = require('../middleware/notificationRateLimits');

function run(middleware, userId) {
  let nextCalled = false;
  let statusCode = 200;
  let body;
  const response = {
    setHeader() {},
    status(code) { statusCode = code; return this; },
    json(value) { body = value; return this; },
  };
  middleware({ user: { _id: userId }, ip: '127.0.0.1' }, response, () => { nextCalled = true; });
  return { nextCalled, statusCode, body };
}

test('SMTP test emails are limited per administrator account', () => {
  const userId = 'smtp-test-' + crypto.randomUUID();
  for (let index = 0; index < 3; index += 1) {
    assert.equal(run(notificationTestEmailRateLimit, userId).nextCalled, true);
  }
  const blocked = run(notificationTestEmailRateLimit, userId);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
  assert.equal(run(notificationTestEmailRateLimit, userId + '-other').nextCalled, true);
});

test('delivery retries are limited per administrator account', () => {
  const userId = 'smtp-retry-' + crypto.randomUUID();
  for (let index = 0; index < 20; index += 1) {
    assert.equal(run(notificationDeliveryRetryRateLimit, userId).nextCalled, true);
  }
  const blocked = run(notificationDeliveryRetryRateLimit, userId);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
});
