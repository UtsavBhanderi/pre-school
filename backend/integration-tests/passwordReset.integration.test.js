'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { createPasswordResetToken, passwordResetExpiry } = require('../utils/passwordResetTokens');

const integrationUri = String(process.env.MONGO_INTEGRATION_URI || '').trim();

test('password reset is one-time and invalidates prior JWT sessions', {
  skip: !integrationUri ? 'Set MONGO_INTEGRATION_URI to a disposable MongoDB replica set.' : false,
}, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'integration-only-secret-at-least-32-characters';
  process.env.MONGO_URI = integrationUri;
  process.env.NODE_ENV = 'test';
  process.env.FRONTEND_ORIGIN = 'http://127.0.0.1:5173';
  delete process.env.SMTP_HOST;
  delete process.env.EMAIL_USER;
  delete process.env.EMAIL_PASS;

  const { app } = require('../server');
  const User = require('../models/User');
  await mongoose.connect(integrationUri, { serverSelectionTimeoutMS: 10000 });

  const server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const tag = crypto.randomBytes(6).toString('hex');
  const email = 'password-reset-' + tag + '@example.test';
  let user;

  async function api(path, { token, cookie, csrf, origin, method = 'GET', body } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method,
      headers: {
        ...(token ? { 'x-auth-token': token } : {}),
        ...(cookie ? { cookie } : {}),
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
        ...(origin ? { origin } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    const rawSetCookie = response.headers.get('set-cookie') || '';
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : rawSetCookie.split(/,(?=\s*preschool_(?:session|csrf)=)/);
    return { status: response.status, data, setCookies };
  }

  t.after(async () => {
    if (user?._id) await User.deleteOne({ _id: user._id }).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  user = await User.create({
    username: 'Password reset integration ' + tag,
    email,
    password: 'old-integration-password-' + tag,
    role: 'admin',
  });

  const oldToken = jwt.sign(
    { user: { id: String(user._id), role: user.role, authVersion: user.authVersion || 0 } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );
  assert.equal((await api('/api/auth/me', { token: oldToken })).status, 200);

  const { token: rawResetToken, tokenHash } = createPasswordResetToken();
  await User.updateOne(
    { _id: user._id },
    { $set: { passwordResetTokenHash: tokenHash, passwordResetExpiresAt: passwordResetExpiry() } },
  );

  const nextPassword = 'new-integration-password-' + tag;
  const reset = await api('/api/auth/reset-password', {
    method: 'POST',
    body: { token: rawResetToken, password: nextPassword },
  });
  assert.equal(reset.status, 200);
  assert.match(reset.data.message, /sign in again/i);

  const persisted = await User.findById(user._id).select('+passwordResetTokenHash +passwordResetExpiresAt');
  assert.equal(persisted.passwordResetTokenHash, null);
  assert.equal(persisted.passwordResetExpiresAt, null);
  assert.equal(persisted.authVersion, 1);
  assert.equal(await persisted.matchPassword(nextPassword), true);

  const oldSession = await api('/api/auth/me', { token: oldToken });
  assert.equal(oldSession.status, 401);

  const reused = await api('/api/auth/reset-password', {
    method: 'POST',
    body: { token: rawResetToken, password: 'another-integration-password-' + tag },
  });
  assert.equal(reused.status, 410);

  const oldPasswordLogin = await api('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'old-integration-password-' + tag },
  });
  assert.equal(oldPasswordLogin.status, 401);

  const newPasswordLogin = await api('/api/auth/login', {
    method: 'POST',
    body: { email, password: nextPassword },
  });
  assert.equal(newPasswordLogin.status, 200);
  const newSession = await api('/api/auth/me', { token: newPasswordLogin.data.token });
  assert.equal(newSession.status, 200);

  const browserLogin = await api('/api/auth/login', {
    method: 'POST',
    origin: 'http://127.0.0.1:5173',
    body: { email, password: nextPassword },
  });
  assert.equal(browserLogin.status, 200);
  assert.equal(browserLogin.data.token, undefined);
  assert.equal(browserLogin.data.authenticated, true);
  assert.ok(browserLogin.setCookies.some((value) => /preschool_session=.*HttpOnly/i.test(value)));
  assert.ok(browserLogin.setCookies.some((value) => /preschool_csrf=/.test(value)));

  const browserCookie = browserLogin.setCookies.map((value) => value.split(';')[0]).join('; ');
  const sessionContext = await api('/api/auth/me', { cookie: browserCookie });
  assert.equal(sessionContext.status, 200);
  assert.ok(sessionContext.data.csrfToken);
  const csrfToken = sessionContext.data.csrfToken;

  const rejectedWithoutCsrf = await api('/api/notifications/read-all', {
    method: 'PATCH',
    origin: 'http://127.0.0.1:5173',
    cookie: browserCookie,
  });
  assert.equal(rejectedWithoutCsrf.status, 403);
  assert.equal(rejectedWithoutCsrf.data.code, 'CSRF_VALIDATION_FAILED');

  const acceptedWithCsrf = await api('/api/notifications/read-all', {
    method: 'PATCH',
    origin: 'http://127.0.0.1:5173',
    cookie: browserCookie,
    csrf: csrfToken,
  });
  assert.equal(acceptedWithCsrf.status, 200);

  const logout = await api('/api/auth/logout', {
    method: 'POST',
    origin: 'http://127.0.0.1:5173',
    cookie: browserCookie,
    csrf: csrfToken,
  });
  assert.equal(logout.status, 200);
  assert.ok(logout.setCookies.some((value) => /preschool_session=;.*Expires=/i.test(value)));
});
