'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const {
  createDistributedRateLimiter,
  ensureDistributedRateLimitIndexes,
} = require('../middleware/requestSecurity');

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = String(value); return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('MongoDB rate limits remain atomic across independent API instances', {
  skip: !process.env.MONGO_INTEGRATION_URI,
}, async () => {
  await mongoose.connect(process.env.MONGO_INTEGRATION_URI, { serverSelectionTimeoutMS: 10000 });
  const namespace = 'integration.shared-' + crypto.randomUUID();
  const rawIdentity = 'family-' + crypto.randomUUID();
  const keySecret = 'integration-only-rate-limit-secret-at-least-32-characters';
  const collection = await ensureDistributedRateLimitIndexes(mongoose.connection.db);
  const bucketId = crypto.createHmac('sha256', keySecret)
    .update(JSON.stringify([namespace, rawIdentity]))
    .digest('hex');

  const options = {
    namespace,
    windowMs: 60000,
    max: 4,
    keySecret,
    collectionProvider: () => collection,
    keyGenerator: (req) => req.identity,
  };
  const replicaA = createDistributedRateLimiter(options);
  const replicaB = createDistributedRateLimiter(options);

  async function attempt(limiter) {
    const res = response();
    let allowed = false;
    await limiter({ identity: rawIdentity }, res, () => { allowed = true; });
    return { allowed, statusCode: res.statusCode, body: res.body };
  }

  try {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => attempt(index % 2 ? replicaA : replicaB)),
    );
    assert.equal(results.filter((item) => item.allowed).length, 4);
    assert.equal(results.filter((item) => item.statusCode === 429).length, 8);
    const stored = await collection.findOne({ _id: bucketId });
    assert.ok(stored);
    assert.equal(stored.count, 4);
    assert.equal(stored.lastAllowed, false);
    assert.equal(JSON.stringify(stored).includes(rawIdentity), false);
  } finally {
    await collection.deleteOne({ _id: bucketId });
    await mongoose.disconnect();
  }
});
