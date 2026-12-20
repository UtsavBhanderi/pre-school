'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidEmailAddress,
  isNotificationEmailEnabled,
  getSmtpConfiguration,
  buildNotificationEmail,
  sendNotificationEmail,
} = require('../utils/notificationEmail');

test('notification recipient validation accepts real addresses and rejects malformed values', () => {
  assert.equal(isValidEmailAddress('parent@example.com'), true);
  assert.equal(isValidEmailAddress(' family.name+school@example.co.in '), true);
  assert.equal(isValidEmailAddress('missing-at-sign.example.com'), false);
  assert.equal(isValidEmailAddress('missing-domain@'), false);
  assert.equal(isValidEmailAddress('missing-dot@example'), false);
  assert.equal(isValidEmailAddress(''), false);
});

test('notification email is explicitly disabled unless the school enables it', () => {
  assert.equal(isNotificationEmailEnabled({}), false);
  assert.equal(isNotificationEmailEnabled({ NOTIFICATION_EMAIL_ENABLED: 'true' }), true);
  assert.equal(isNotificationEmailEnabled({ NOTIFICATION_EMAIL_ENABLED: 'TRUE' }), true);
  assert.equal(isNotificationEmailEnabled({ NOTIFICATION_EMAIL_ENABLED: '1' }), false);
});

test('SMTP readiness requires host, credentials and a sender address', () => {
  const fallbackSender = getSmtpConfiguration({ SMTP_HOST: 'smtp.example.test', EMAIL_USER: 'school@example.test', EMAIL_PASS: 'secret' });
  assert.equal(fallbackSender.configured, true);
  assert.equal(fallbackSender.from, 'school@example.test');
  const config = getSmtpConfiguration({
    SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', EMAIL_USER: 'school@example.test',
    EMAIL_PASS: 'secret', EMAIL_FROM: 'Preschool <school@example.test>',
  });
  assert.equal(config.configured, true);
  assert.equal(config.secure, true);
  assert.equal(config.from, 'Preschool <school@example.test>');
});

test('notification email safely escapes user-controlled content and builds same-origin portal links', () => {
  const result = buildNotificationEmail({
    title: '<Important & update>',
    message: 'Please read <the notice> & reply.',
    href: '/parent-portal',
  }, { FRONTEND_URL: 'https://school.example.test/' });
  assert.equal(result.subject, 'School update: <Important & update>');
  assert.match(result.html, /&lt;Important &amp; update&gt;/);
  assert.match(result.html, /https:\/\/school\.example\.test\/parent-portal/);
  assert.doesNotMatch(result.html, /href="javascript:/);
  assert.match(result.text, /https:\/\/school\.example\.test\/parent-portal/);
});

test('email delivery uses the supplied transport and reports provider errors safely', async () => {
  const env = { SMTP_HOST: 'smtp.example.test', EMAIL_USER: 'school@example.test', EMAIL_PASS: 'secret' };
  const delivery = { recipient: 'parent@example.test', subject: 'School update', text: 'Read the notice.' };
  const sent = await sendNotificationEmail(delivery, {
    env,
    transport: { sendMail: async () => ({ messageId: 'test-message-id' }) },
  });
  assert.deepEqual(sent, { sent: true, messageId: 'test-message-id' });

  const failed = await sendNotificationEmail(delivery, {
    env,
    transport: { sendMail: async () => { const error = new Error('mailbox unavailable'); error.code = 'ECONNECTION'; throw error; } },
  });
  assert.equal(failed.sent, false);
  assert.equal(failed.permanent, false);
  assert.equal(failed.reason, 'ECONNECTION');
});

test('missing SMTP is a permanent configuration failure rather than a retryable mail outage', async () => {
  const result = await sendNotificationEmail({ recipient: 'parent@example.test' }, { env: {} });
  assert.equal(result.sent, false);
  assert.equal(result.permanent, true);
});
