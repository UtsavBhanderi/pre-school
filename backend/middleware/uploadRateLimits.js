'use strict';

const { createRateLimiter } = require('./requestSecurity');

const userUploadKey = (req) => 'user:' + String(req.user?._id || req.ip || 'unknown');

const profileUploadRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: userUploadKey,
  message: 'Too many profile photo uploads. Please wait before trying again.',
});

const resourceUploadRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyGenerator: userUploadKey,
  message: 'Too many learning-resource uploads. Please wait before trying again.',
});

const videoUploadRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 8,
  keyGenerator: userUploadKey,
  message: 'Too many large video uploads. Please wait before trying again.',
});

const privateDocumentUploadRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: userUploadKey,
  message: 'Too many private document uploads. Please wait before trying again.',
});

module.exports = {
  profileUploadRateLimit,
  resourceUploadRateLimit,
  videoUploadRateLimit,
  privateDocumentUploadRateLimit,
};
