'use strict';

const { createProductionRateLimiter } = require('./requestSecurity');
const userUploadKey = (req) => 'user:' + String(req.user?._id || req.ip || 'unknown');

const profileUploadRateLimit = createProductionRateLimiter({
  namespace: 'uploads.profile-photo',
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: userUploadKey,
  message: 'Too many profile photo uploads. Please wait before trying again.',
});

const resourceUploadRateLimit = createProductionRateLimiter({
  namespace: 'uploads.learning-resource',
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyGenerator: userUploadKey,
  message: 'Too many learning-resource uploads. Please wait before trying again.',
});

const videoUploadRateLimit = createProductionRateLimiter({
  namespace: 'uploads.video',
  windowMs: 60 * 60 * 1000,
  max: 8,
  keyGenerator: userUploadKey,
  message: 'Too many large video uploads. Please wait before trying again.',
});

const privateDocumentUploadRateLimit = createProductionRateLimiter({
  namespace: 'uploads.private-student-document',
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
