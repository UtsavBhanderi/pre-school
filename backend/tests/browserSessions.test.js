'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  sessionCookieOptions,
  getRequestSession,
  hasValidCsrfToken,
  issueBrowserSession,
  clearBrowserSession,
} = require('../utils/browserSessions');

test('browser session cookies are HttpOnly and secure in production', () => {
  const writes = [];
  const response = { cookie: (name, value, options) => writes.push({ name, value, options }) };
  const csrf = issueBrowserSession(response, 'signed-session-token', {
    NODE_ENV: 'production',
    SESSION_COOKIE_SAME_SITE: 'none',
  });
  const session = writes.find((item) => item.name === SESSION_COOKIE_NAME);
  const csrfCookie = writes.find((item) => item.name === CSRF_COOKIE_NAME);
  assert.ok(session);
  assert.ok(csrfCookie);
  assert.equal(session.value, 'signed-session-token');
  assert.equal(session.options.httpOnly, true);
  assert.equal(session.options.secure, true);
  assert.equal(session.options.sameSite, 'none');
  assert.equal(session.options.path, '/');
  assert.equal(csrfCookie.options.httpOnly, false);
  assert.equal(csrfCookie.value, csrf);
  assert.equal(csrf.length, 43);
});

test('cookie-authenticated unsafe methods require a matching CSRF cookie and header', () => {
  const cookie = 'preschool_session=session-value; preschool_csrf=csrf-value';
  assert.deepEqual(getRequestSession({ headers: { cookie } }), { token: 'session-value', fromCookie: true });
  assert.equal(hasValidCsrfToken({ method: 'GET', headers: { cookie } }), true);
  assert.equal(hasValidCsrfToken({ method: 'PATCH', headers: { cookie, 'x-csrf-token': 'csrf-value' } }), true);
  assert.equal(hasValidCsrfToken({ method: 'POST', headers: { cookie } }), false);
  assert.equal(hasValidCsrfToken({ method: 'DELETE', headers: { cookie, 'x-csrf-token': 'wrong-value' } }), false);
});

test('legacy API bearer headers remain supported without CSRF tokens', () => {
  const session = getRequestSession({ headers: { 'x-auth-token': 'legacy-api-token', cookie: 'preschool_session=cookie-token' } });
  assert.deepEqual(session, { token: 'legacy-api-token', fromCookie: false });
  assert.equal(sessionCookieOptions({ NODE_ENV: 'development' }).secure, false);
});

test('logout expires session and CSRF cookies with matching path and SameSite', () => {
  const clears = [];
  clearBrowserSession({ clearCookie: (name, options) => clears.push({ name, options }) }, {
    NODE_ENV: 'production',
    SESSION_COOKIE_SAME_SITE: 'lax',
  });
  assert.equal(clears.length, 2);
  assert.equal(clears[0].name, SESSION_COOKIE_NAME);
  assert.equal(clears[0].options.httpOnly, true);
  assert.equal(clears[1].name, CSRF_COOKIE_NAME);
  assert.equal(clears[1].options.httpOnly, false);
  assert.ok(clears.every((item) => item.options.secure && item.options.path === '/' && item.options.sameSite === 'lax'));
});
