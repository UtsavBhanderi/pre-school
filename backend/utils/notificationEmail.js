'use strict';

const nodemailer = require('nodemailer');

const escapeHtml = (value) => String(value || '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

function isValidEmailAddress(value) {
  const email = String(value || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isNotificationEmailEnabled(env = process.env) {
  return String(env.NOTIFICATION_EMAIL_ENABLED || '').trim().toLowerCase() === 'true';
}

function getSmtpConfiguration(env = process.env) {
  const host = String(env.SMTP_HOST || '').trim();
  const user = String(env.EMAIL_USER || '').trim();
  const pass = String(env.EMAIL_PASS || '');
  const port = Number.parseInt(env.SMTP_PORT, 10) || 587;
  const secure = String(env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const from = String(env.EMAIL_FROM || user).trim();
  return { host, user, pass, port, secure, from, configured: Boolean(host && user && pass && from) };
}

function buildNotificationEmail({ title, message, href = '' }, env = process.env) {
  const base = String(env.FRONTEND_URL || env.FRONTEND_ORIGIN || '').split(',')[0].trim().replace(/\/+$/, '');
  const safePath = typeof href === 'string' && href.startsWith('/') && !href.startsWith('//') ? href : '';
  const link = base && safePath ? base + safePath : '';
  const safeTitle = String(title || 'School notification').trim().slice(0, 120);
  const safeMessage = String(message || '').trim().slice(0, 500);
  const text = [
    safeTitle,
    '',
    safeMessage,
    '',
    link ? 'Open your school portal: ' + link : 'Sign in to your school portal to view this update.',
    '',
    'This email was sent by your preschool notification system.',
  ].join('\n');
  const html = '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#26354b;line-height:1.6">' +
    '<h2 style="color:#2f4fbd">' + escapeHtml(safeTitle) + '</h2>' +
    '<p>' + escapeHtml(safeMessage).replace(/\n/g, '<br>') + '</p>' +
    (link ? '<p><a href="' + escapeHtml(link) + '" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#3655ce;color:white;text-decoration:none">Open school portal</a></p>' : '<p>Sign in to your school portal to view this update.</p>') +
    '<hr style="border:0;border-top:1px solid #e8edf5;margin:24px 0">' +
    '<small style="color:#7a8798">This email was sent by your preschool notification system.</small></div>';
  return { subject: 'School update: ' + safeTitle, text, html };
}

function createNotificationTransport(env = process.env) {
  const config = getSmtpConfiguration(env);
  if (!config.configured) return null;
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
  });
}

async function sendNotificationEmail(delivery, options = {}) {
  const env = options.env || process.env;
  const config = getSmtpConfiguration(env);
  if (!config.configured) return { sent: false, permanent: true, reason: 'SMTP is not fully configured.' };
  const transport = options.transport || createNotificationTransport(env);
  if (!transport) return { sent: false, permanent: true, reason: 'SMTP is not fully configured.' };

  try {
    const result = await transport.sendMail({
      from: config.from,
      to: delivery.recipient,
      subject: delivery.subject,
      text: delivery.text,
      html: delivery.html || undefined,
    });
    return { sent: true, messageId: result.messageId || '' };
  } catch (error) {
    return {
      sent: false,
      permanent: false,
      reason: String(error?.responseCode || error?.code || error?.name || 'mail_error').slice(0, 200),
    };
  }
}

module.exports = {
  isValidEmailAddress,
  isNotificationEmailEnabled,
  getSmtpConfiguration,
  buildNotificationEmail,
  createNotificationTransport,
  sendNotificationEmail,
};
