'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestSecurityHeaders, createRateLimiter } = require('../middleware/requestSecurity');

function mockResponse() {
  const headers = {};
  return {
    headers,
    statusCode: 200,
    body: undefined,
    setHeader(name, value) { headers[name] = String(value); return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('API security headers disable sniffing, framing, referrers, browser capabilities and caching', () => {
  const oldNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    const req = { headers: {}, secure: false };
    const res = mockResponse();
    let called = false;

    requestSecurityHeaders(req, res, () => { called = true; });

    assert.equal(called, true);
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(res.headers['X-Frame-Options'], 'DENY');
    assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
    assert.equal(res.headers['X-Permitted-Cross-Domain-Policies'], 'none');
    assert.equal(res.headers['Permissions-Policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(res.headers['Content-Security-Policy'], "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Cross-Origin-Opener-Policy'], 'same-origin');
    assert.equal(res.headers['Strict-Transport-Security'], undefined);
  } finally {
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
  }
});

test('an untrusted X-Forwarded-Proto header cannot enable HSTS', () => {
  const oldNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const response = mockResponse();
    requestSecurityHeaders({
      headers: { 'x-forwarded-proto': 'https' },
      secure: false,
    }, response, () => {});
    assert.equal(response.headers['Strict-Transport-Security'], undefined);
  } finally {
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
  }
});

test('HSTS is sent only in production over an HTTPS request', () => {
  const oldNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const secureResponse = mockResponse();
    requestSecurityHeaders({ headers: {}, secure: true }, secureResponse, () => {});
    assert.equal(secureResponse.headers['Strict-Transport-Security'], 'max-age=15552000');

    const insecureResponse = mockResponse();
    requestSecurityHeaders({ headers: {}, secure: false }, insecureResponse, () => {});
    assert.equal(insecureResponse.headers['Strict-Transport-Security'], undefined);
  } finally {
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
  }
});

test('rate limiter allows only the configured number of requests per client window', () => {
  let clock = 10000;
  const limiter = createRateLimiter({
    windowMs: 60000,
    max: 2,
    now: () => clock,
    keyGenerator: (req) => req.clientKey,
  });

  const first = mockResponse();
  let firstNext = 0;
  limiter({ clientKey: 'school-network-a' }, first, () => { firstNext += 1; });
  assert.equal(firstNext, 1);
  assert.equal(first.headers['RateLimit-Limit'], '2');
  assert.equal(first.headers['RateLimit-Remaining'], '1');

  const second = mockResponse();
  let secondNext = 0;
  limiter({ clientKey: 'school-network-a' }, second, () => { secondNext += 1; });
  assert.equal(secondNext, 1);
  assert.equal(second.headers['RateLimit-Remaining'], '0');

  const third = mockResponse();
  let thirdNext = 0;
  limiter({ clientKey: 'school-network-a' }, third, () => { thirdNext += 1; });
  assert.equal(thirdNext, 0);
  assert.equal(third.statusCode, 429);
  assert.equal(third.body.code, 'RATE_LIMITED');
  assert.equal(third.headers['Retry-After'], '60');

  const otherClient = mockResponse();
  let otherNext = 0;
  limiter({ clientKey: 'school-network-b' }, otherClient, () => { otherNext += 1; });
  assert.equal(otherNext, 1);
});

test('rate-limit windows reset at the exact expiry boundary', () => {
  let clock = 5000;
  const limiter = createRateLimiter({
    windowMs: 10000,
    max: 1,
    now: () => clock,
    keyGenerator: (req) => req.clientKey,
  });
  const req = { clientKey: 'client' };

  const allowed = mockResponse();
  let nextCount = 0;
  limiter(req, allowed, () => { nextCount += 1; });
  assert.equal(nextCount, 1);

  const limited = mockResponse();
  limiter(req, limited, () => { nextCount += 1; });
  assert.equal(limited.statusCode, 429);

  clock = 15000;
  const renewed = mockResponse();
  limiter(req, renewed, () => { nextCount += 1; });
  assert.equal(nextCount, 2);
  assert.equal(renewed.statusCode, 200);
  assert.equal(renewed.headers['RateLimit-Remaining'], '0');
});

test('rate limiter bounds its in-memory client table without evicting live limits', () => {
  let clock = 1000;
  const limiter = createRateLimiter({
    windowMs: 30000,
    max: 3,
    maxKeys: 1,
    now: () => clock,
    keyGenerator: (req) => req.clientKey,
  });
  const first = mockResponse();
  limiter({ clientKey: 'client-a' }, first, () => {});

  const overflow = mockResponse();
  let called = false;
  limiter({ clientKey: 'client-b' }, overflow, () => { called = true; });
  assert.equal(called, false);
  assert.equal(overflow.statusCode, 503);
  assert.equal(overflow.body.code, 'RATE_LIMIT_CAPACITY_REACHED');

  clock = 31000;
  const afterExpiry = mockResponse();
  limiter({ clientKey: 'client-b' }, afterExpiry, () => { called = true; });
  assert.equal(called, true);
  assert.equal(afterExpiry.statusCode, 200);
});

test('rate limiter rejects invalid configuration', () => {
  assert.throws(() => createRateLimiter({ windowMs: 0, max: 2 }), /window/);
  assert.throws(() => createRateLimiter({ windowMs: 5000, max: 0 }), /limit/);
  assert.throws(() => createRateLimiter({ windowMs: 5000, max: 2, maxKeys: 0 }), /capacity/);
});

function evaluateMongoExpression(expression, document) {
  if (typeof expression === 'string' && expression.startsWith('$')) return document[expression.slice(1)];
  if (Array.isArray(expression)) return expression.map((item) => evaluateMongoExpression(item, document));
  if (!expression || typeof expression !== 'object' || expression instanceof Date) return expression;
  if (Object.prototype.hasOwnProperty.call(expression, '$ifNull')) {
    const [candidate, fallback] = evaluateMongoExpression(expression.$ifNull, document);
    return candidate === null || candidate === undefined ? fallback : candidate;
  }
  if (Object.prototype.hasOwnProperty.call(expression, '$lte')) {
    const [left, right] = evaluateMongoExpression(expression.$lte, document);
    return new Date(left).getTime() <= new Date(right).getTime();
  }
  if (Object.prototype.hasOwnProperty.call(expression, '$lt')) {
    const [left, right] = evaluateMongoExpression(expression.$lt, document);
    return left < right;
  }
  if (Object.prototype.hasOwnProperty.call(expression, '$add')) {
    return evaluateMongoExpression(expression.$add, document).reduce((sum, value) => sum + value, 0);
  }
  if (Object.prototype.hasOwnProperty.call(expression, '$cond')) {
    const [condition, yes, no] = expression.$cond;
    return evaluateMongoExpression(condition, document)
      ? evaluateMongoExpression(yes, document)
      : evaluateMongoExpression(no, document);
  }
  const result = {};
  for (const [key, value] of Object.entries(expression)) result[key] = evaluateMongoExpression(value, document);
  return result;
}

function createFakeRateLimitCollection() {
  const buckets = new Map();
  return {
    buckets,
    async findOneAndUpdate(filter, pipeline, options) {
      assert.match(filter._id, /^[a-f0-9]{64}$/);
      assert.equal(options.upsert, true);
      assert.equal(options.returnDocument, 'after');
      assert.equal(options.includeResultMetadata, false);
      const previous = buckets.get(filter._id) || { _id: filter._id };
      const updated = { ...previous };
      for (const [field, expression] of Object.entries(pipeline[0].$set)) {
        updated[field] = evaluateMongoExpression(expression, previous);
      }
      buckets.set(filter._id, updated);
      return { ...updated };
    },
  };
}

function asyncResponse() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    setHeader(name, value) { this.headers[name] = String(value); return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('distributed rate limits are shared across limiter instances and do not store raw identifiers', async () => {
  const { createDistributedRateLimiter } = require('../middleware/requestSecurity');
  const collection = createFakeRateLimitCollection();
  const common = {
    namespace: 'test.parent-login',
    windowMs: 60000,
    max: 2,
    now: () => 10000,
    keySecret: 'unit-test-rate-limit-secret-at-least-32-characters',
    collectionProvider: () => collection,
    keyGenerator: (req) => req.identity,
  };
  const firstLimiter = createDistributedRateLimiter(common);
  const secondLimiter = createDistributedRateLimiter(common);
  const invoke = async (limiter) => {
    const response = asyncResponse();
    let called = false;
    await limiter({ identity: 'GR-1001:9876543210' }, response, () => { called = true; });
    return { response, called };
  };
  assert.equal((await invoke(firstLimiter)).called, true);
  assert.equal((await invoke(secondLimiter)).called, true);
  const blocked = await invoke(firstLimiter);
  assert.equal(blocked.called, false);
  assert.equal(blocked.response.statusCode, 429);
  assert.equal(blocked.response.body.code, 'RATE_LIMITED');
  assert.equal(blocked.response.headers['RateLimit-Remaining'], '0');
  const bucket = [...collection.buckets.values()][0];
  assert.equal(bucket.count, 2);
  assert.equal(bucket.lastAllowed, false);
  assert.equal(bucket._id.includes('GR-1001'), false);
  assert.equal(bucket._id.includes('9876543210'), false);

  const isolated = createDistributedRateLimiter({ ...common, namespace: 'test.upload' });
  assert.equal((await invoke(isolated)).called, true);
  assert.equal(collection.buckets.size, 2);
});

test('distributed rate windows reset at the exact expiry boundary', async () => {
  const { createDistributedRateLimiter } = require('../middleware/requestSecurity');
  const collection = createFakeRateLimitCollection();
  let clock = 5000;
  const limiter = createDistributedRateLimiter({
    namespace: 'test.expiry',
    windowMs: 10000,
    max: 1,
    now: () => clock,
    keySecret: 'unit-test-rate-limit-secret-at-least-32-characters',
    collectionProvider: () => collection,
    keyGenerator: (req) => req.clientKey,
  });
  const invoke = async () => {
    const response = asyncResponse();
    let called = false;
    await limiter({ clientKey: 'same-client' }, response, () => { called = true; });
    return { response, called };
  };
  assert.equal((await invoke()).called, true);
  const limited = await invoke();
  assert.equal(limited.called, false);
  assert.equal(limited.response.statusCode, 429);
  clock = 15000;
  assert.equal((await invoke()).called, true);
  const bucket = [...collection.buckets.values()][0];
  assert.equal(bucket.count, 1);
  assert.equal(bucket.resetAt.getTime(), 25000);
});

test('distributed rate limits fail closed when MongoDB is unavailable', async () => {
  const { createDistributedRateLimiter } = require('../middleware/requestSecurity');
  const limiter = createDistributedRateLimiter({
    namespace: 'test.mongo-down',
    windowMs: 10000,
    max: 1,
    keySecret: 'unit-test-rate-limit-secret-at-least-32-characters',
    collectionProvider: async () => { throw new Error('offline'); },
  });
  const response = asyncResponse();
  let called = false;
  await limiter({ ip: '127.0.0.1' }, response, () => { called = true; });
  assert.equal(called, false);
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.code, 'RATE_LIMIT_STORE_UNAVAILABLE');
});

test('production-aware rate limiter switches to shared storage only in production', async () => {
  const { createProductionRateLimiter } = require('../middleware/requestSecurity');
  const collection = createFakeRateLimitCollection();
  let production = false;
  const limiter = createProductionRateLimiter({
    namespace: 'test.mode-switch',
    windowMs: 10000,
    max: 1,
    keySecret: 'unit-test-rate-limit-secret-at-least-32-characters',
    keyGenerator: (req) => req.clientKey,
    collectionProvider: () => collection,
    isProduction: () => production,
  });
  const call = async () => {
    const response = asyncResponse();
    let called = false;
    await limiter({ clientKey: 'same' }, response, () => { called = true; });
    return { response, called };
  };
  assert.equal((await call()).called, true);
  assert.equal(collection.buckets.size, 0);
  production = true;
  assert.equal((await call()).called, true);
  const blocked = await call();
  assert.equal(blocked.called, false);
  assert.equal(blocked.response.statusCode, 429);
  assert.equal(collection.buckets.size, 1);
});

test('distributed rate-limit TTL index is created in the shared bucket collection', async () => {
  const { ensureDistributedRateLimitIndexes } = require('../middleware/requestSecurity');
  const created = [];
  await ensureDistributedRateLimitIndexes({
    collection(name) {
      assert.equal(name, 'rateLimitBuckets');
      return {
        createIndex: async (keys, options) => {
          created.push({ keys, options });
          return 'rate_limit_bucket_expiry_ttl';
        },
      };
    },
  });
  assert.deepEqual(created, [{
    keys: { expiresAt: 1 },
    options: { expireAfterSeconds: 0, name: 'rate_limit_bucket_expiry_ttl' },
  }]);
});
