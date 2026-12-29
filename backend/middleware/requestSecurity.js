'use strict';

const crypto = require('crypto');

const DEFAULT_MAX_KEYS = 10000;
const RATE_LIMIT_COLLECTION = 'rateLimitBuckets';
const DEVELOPMENT_RATE_LIMIT_SECRET = 'local-development-rate-limit-secret-not-for-production';

function requestSecurityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (process.env.NODE_ENV === 'production' && req.secure === true) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  }
  return next();
}

function defaultClientKey(req) {
  const address = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
  return String(address).slice(0, 128);
}

function validateRateLimitOptions({ windowMs, max, keyGenerator, now }) {
  if (!Number.isFinite(windowMs) || windowMs < 1000) {
    throw new TypeError('A rate-limit window of at least 1000 milliseconds is required.');
  }
  if (!Number.isInteger(max) || max < 1) {
    throw new TypeError('A positive integer request limit is required.');
  }
  if (keyGenerator !== undefined && typeof keyGenerator !== 'function') {
    throw new TypeError('Rate-limit key function must be callable.');
  }
  if (now !== undefined && typeof now !== 'function') {
    throw new TypeError('Rate-limit clock function must be callable.');
  }
}

function createRateLimiter({
  windowMs,
  max,
  message = 'Too many attempts. Please wait before trying again.',
  keyGenerator = defaultClientKey,
  now = Date.now,
  maxKeys = DEFAULT_MAX_KEYS,
} = {}) {
  validateRateLimitOptions({ windowMs, max, keyGenerator, now });
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new TypeError('The rate-limit key capacity must be a positive integer.');
  }

  const windows = new Map();
  function pruneExpired(currentTime) {
    for (const [key, value] of windows) {
      if (value.resetAt <= currentTime) windows.delete(key);
    }
  }

  return function rateLimitRequest(req, res, next) {
    const currentTime = now();
    let key;
    try { key = String(keyGenerator(req) || 'unknown').slice(0, 256); } catch { key = 'unknown'; }
    let current = windows.get(key);

    if (!current || current.resetAt <= currentTime) {
      if (windows.size >= maxKeys) pruneExpired(currentTime);
      if (!windows.has(key) && windows.size >= maxKeys) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(windowMs / 1000))));
        return res.status(503).json({
          code: 'RATE_LIMIT_CAPACITY_REACHED',
          message: 'The service is busy. Please retry later.',
        });
      }
      current = { count: 0, resetAt: currentTime + windowMs };
      windows.set(key, current);
    }

    const resetSeconds = Math.max(1, Math.ceil((current.resetAt - currentTime) / 1000));
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - current.count)));
    res.setHeader('RateLimit-Reset', String(resetSeconds));
    if (current.count >= max) {
      res.setHeader('Retry-After', String(resetSeconds));
      return res.status(429).json({
        code: 'RATE_LIMITED',
        message,
        retryAfterSeconds: resetSeconds,
      });
    }
    current.count += 1;
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - current.count)));
    return next();
  };
}

function createDistributedRateLimiter({
  windowMs,
  max,
  namespace,
  message = 'Too many attempts. Please wait before trying again.',
  keyGenerator = defaultClientKey,
  now = Date.now,
  collectionProvider,
  keySecret = process.env.JWT_SECRET || DEVELOPMENT_RATE_LIMIT_SECRET,
} = {}) {
  validateRateLimitOptions({ windowMs, max, keyGenerator, now });
  if (typeof namespace !== 'string' || !/^[a-z0-9._-]{1,80}$/i.test(namespace)) {
    throw new TypeError('A stable rate-limit namespace is required.');
  }
  if (typeof collectionProvider !== 'function') {
    throw new TypeError('A MongoDB rate-limit collection provider is required.');
  }
  if (typeof keySecret !== 'string' || keySecret.length < 32) {
    throw new TypeError('A rate-limit key secret of at least 32 characters is required.');
  }

  return async function distributedRateLimitRequest(req, res, next) {
    const currentTime = Number(now());
    const nowDate = new Date(currentTime);
    let rawKey;
    try { rawKey = String(keyGenerator(req) || 'unknown').slice(0, 256); } catch { rawKey = 'unknown'; }

    // HMAC keeps raw user IDs, IP addresses and family identifiers out of MongoDB.
    const bucketId = crypto.createHmac('sha256', keySecret)
      .update(JSON.stringify([namespace, rawKey]))
      .digest('hex');
    const resetAt = new Date(currentTime + windowMs);
    const expiresAt = new Date(currentTime + (2 * windowMs));
    const expired = { $lte: [{ $ifNull: ['$resetAt', new Date(0)] }, nowDate] };
    const updatePipeline = [{
      $set: {
        count: {
          $cond: [
            expired,
            1,
            {
              $cond: [
                { $lt: [{ $ifNull: ['$count', 0] }, max] },
                { $add: [{ $ifNull: ['$count', 0] }, 1] },
                max,
              ],
            },
          ],
        },
        lastAllowed: {
          $cond: [
            expired,
            true,
            { $lt: [{ $ifNull: ['$count', 0] }, max] },
          ],
        },
        resetAt: { $cond: [expired, resetAt, '$resetAt'] },
        expiresAt: { $cond: [expired, expiresAt, '$expiresAt'] },
      },
    }];

    try {
      const collection = await collectionProvider();
      if (!collection || typeof collection.findOneAndUpdate !== 'function') {
        throw new Error('Rate-limit storage is unavailable.');
      }

      let result;
      try {
        result = await collection.findOneAndUpdate(
          { _id: bucketId },
          updatePipeline,
          { upsert: true, returnDocument: 'after', includeResultMetadata: false },
        );
      } catch (error) {
        // Concurrent first requests can race to create the same _id. If one
        // wins the upsert, retry against the now-existing bucket without upsert.
        if (error?.code !== 11000) throw error;
        result = await collection.findOneAndUpdate(
          { _id: bucketId },
          updatePipeline,
          { upsert: false, returnDocument: 'after', includeResultMetadata: false },
        );
      }

      const bucket = result?.value && !result?._id ? result.value : result;
      if (!bucket || !Number.isInteger(bucket.count)
        || !(bucket.resetAt instanceof Date) || typeof bucket.lastAllowed !== 'boolean') {
        throw new Error('Rate-limit storage returned an invalid counter.');
      }

      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt.getTime() - currentTime) / 1000));
      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
      res.setHeader('RateLimit-Reset', String(retryAfterSeconds));
      if (!bucket.lastAllowed) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          code: 'RATE_LIMITED',
          message,
          retryAfterSeconds,
        });
      }
      return next();
    } catch {
      // Never revert to process-local counters in production; that would let
      // separate replicas enforce different limits during a storage failure.
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(windowMs / 1000))));
      return res.status(503).json({
        code: 'RATE_LIMIT_STORE_UNAVAILABLE',
        message: 'Request protection is temporarily unavailable. Please retry shortly.',
      });
    }
  };
}

function createProductionRateLimiter(options = {}) {
  const inMemoryLimiter = createRateLimiter(options);
  const sharedLimiter = createDistributedRateLimiter({
    ...options,
    collectionProvider: options.collectionProvider || (() => {
      const mongoose = require('mongoose');
      if (!mongoose.connection.db) throw new Error('MongoDB is not connected.');
      return mongoose.connection.db.collection(RATE_LIMIT_COLLECTION);
    }),
  });
  const isProduction = options.isProduction || (() => process.env.NODE_ENV === 'production');
  return function productionAwareRateLimitRequest(req, res, next) {
    return isProduction() ? sharedLimiter(req, res, next) : inMemoryLimiter(req, res, next);
  };
}

async function ensureDistributedRateLimitIndexes(database) {
  if (!database || typeof database.collection !== 'function') {
    throw new TypeError('A connected MongoDB database is required for distributed rate limits.');
  }
  const collection = database.collection(RATE_LIMIT_COLLECTION);
  await collection.createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0, name: 'rate_limit_bucket_expiry_ttl' },
  );
  return collection;
}

module.exports = {
  requestSecurityHeaders,
  createRateLimiter,
  createDistributedRateLimiter,
  createProductionRateLimiter,
  ensureDistributedRateLimitIndexes,
  defaultClientKey,
};
