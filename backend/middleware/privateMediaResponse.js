'use strict';

const {
  rewritePrivateMediaFields,
  mediaPublicBaseUrl,
  privateMediaSigningSecret,
} = require('../utils/privateMedia');

function privateMediaResponse(req, res, next) {
  const originalJson = res.json.bind(res);

  res.json = function protectLegacyPhotoResponses(body) {
    const signingSecret = privateMediaSigningSecret();
    if (!req.user?._id || !signingSecret || !body || typeof body !== 'object') {
      return originalJson(body);
    }

    const rewritten = rewritePrivateMediaFields(body, {
      userId: req.user._id,
      authVersion: Number.isInteger(req.user.authVersion) ? req.user.authVersion : 0,
      secret: signingSecret,
      publicBaseUrl: mediaPublicBaseUrl(req),
    });
    return originalJson(rewritten);
  };

  return next();
}

module.exports = privateMediaResponse;
