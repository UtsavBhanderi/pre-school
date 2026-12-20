'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  profileUploadRateLimit,
  resourceUploadRateLimit,
  videoUploadRateLimit,
  privateDocumentUploadRateLimit,
} = require('../middleware/uploadRateLimits');

function invoke(middleware, userId) {
  let nextCalled = false;
  let statusCode = 200;
  let body = null;
  const response = {
    setHeader() {},
    status(code) { statusCode = code; return this; },
    json(value) { body = value; return this; },
  };
  middleware({ user: { _id: userId }, ip: '127.0.0.1' }, response, () => { nextCalled = true; });
  return { nextCalled, statusCode, body };
}

test('profile image uploads are throttled per authenticated user', () => {
  const firstUser = 'profile-' + crypto.randomUUID();
  for (let i = 0; i < 60; i += 1) {
    assert.equal(invoke(profileUploadRateLimit, firstUser).nextCalled, true);
  }
  const blocked = invoke(profileUploadRateLimit, firstUser);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
  assert.equal(invoke(profileUploadRateLimit, 'another-' + firstUser).nextCalled, true);
});

test('learning-resource uploads have a separate per-user limit', () => {
  const userId = 'resource-' + crypto.randomUUID();
  for (let i = 0; i < 30; i += 1) assert.equal(invoke(resourceUploadRateLimit, userId).nextCalled, true);
  assert.equal(invoke(resourceUploadRateLimit, userId).statusCode, 429);
});

test('large video uploads have a stricter per-user limit', () => {
  const userId = 'video-' + crypto.randomUUID();
  for (let i = 0; i < 8; i += 1) assert.equal(invoke(videoUploadRateLimit, userId).nextCalled, true);
  assert.equal(invoke(videoUploadRateLimit, userId).statusCode, 429);
});

test('private student document uploads have a dedicated per-user limit', () => {
  const userId = 'document-' + crypto.randomUUID();
  for (let i = 0; i < 20; i += 1) assert.equal(invoke(privateDocumentUploadRateLimit, userId).nextCalled, true);
  assert.equal(invoke(privateDocumentUploadRateLimit, userId).statusCode, 429);
});
