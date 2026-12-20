'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { retryDelayMs } = require('../utils/notificationDeliveryWorker');

test('notification email retries use bounded exponential backoff', () => {
  assert.equal(retryDelayMs(1), 30000);
  assert.equal(retryDelayMs(2), 60000);
  assert.equal(retryDelayMs(3), 120000);
  assert.equal(retryDelayMs(20), 60 * 60 * 1000);
});
