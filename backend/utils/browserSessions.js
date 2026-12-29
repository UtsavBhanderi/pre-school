'use strict';
const crypto = require('crypto');
const SESSION_COOKIE_NAME = 'preschool_session';
const CSRF_COOKIE_NAME = 'preschool_csrf';
const SESSION_MAX_AGE_MS = 60 * 60 * 1000;
function sessionCookieOptions(env = process.env) {
  return { path: '/', secure: String(env.NODE_ENV || '').trim() === 'production', sameSite: String(env.SESSION_COOKIE_SAME_SITE || 'lax').trim().toLowerCase() };
}
function readCookie(req, name) {
  const header = String(req?.headers?.cookie || '');
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return ''; }
  }
  return '';
}
function getRequestSession(req) {
  const headerToken = String(req?.headers?.['x-auth-token'] || '').trim();
  if (headerToken) return { token: headerToken, fromCookie: false };
  const cookieToken = readCookie(req, SESSION_COOKIE_NAME);
  return { token: cookieToken, fromCookie: Boolean(cookieToken) };
}
function isSafeMethod(method) { return ['GET', 'HEAD', 'OPTIONS'].includes(String(method || '').toUpperCase()); }
function hasValidCsrfToken(req) {
  if (isSafeMethod(req?.method)) return true;
  const cookieToken = readCookie(req, CSRF_COOKIE_NAME);
  const headerToken = String(req?.headers?.['x-csrf-token'] || '').trim();
  if (!cookieToken || !headerToken || cookieToken.length !== headerToken.length) return false;
  const a = Buffer.from(cookieToken), b = Buffer.from(headerToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function issueBrowserSession(res, token, env = process.env) {
  if (!res || typeof res.cookie !== 'function') throw new TypeError('An Express response is required.');
  const common = sessionCookieOptions(env);
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  res.cookie(SESSION_COOKIE_NAME, token, { ...common, httpOnly: true, maxAge: SESSION_MAX_AGE_MS });
  res.cookie(CSRF_COOKIE_NAME, csrfToken, { ...common, httpOnly: false, maxAge: SESSION_MAX_AGE_MS });
  return csrfToken;
}
function clearBrowserSession(res, env = process.env) {
  if (!res || typeof res.clearCookie !== 'function') throw new TypeError('An Express response is required.');
  const common = sessionCookieOptions(env);
  res.clearCookie(SESSION_COOKIE_NAME, { ...common, httpOnly: true });
  res.clearCookie(CSRF_COOKIE_NAME, { ...common, httpOnly: false });
}
module.exports = { SESSION_COOKIE_NAME, CSRF_COOKIE_NAME, SESSION_MAX_AGE_MS, sessionCookieOptions, readCookie, getRequestSession, isSafeMethod, hasValidCsrfToken, issueBrowserSession, clearBrowserSession };
