'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { signPrivateMediaToken } = require('../utils/privateMedia');

const configuredUri = String(process.env.MONGO_INTEGRATION_URI || '').trim();

test('school administrators manually create teacher logins that can sign in with email and password immediately', {
  skip: !configuredUri ? 'Set MONGO_INTEGRATION_URI to a disposable MongoDB replica set.' : false,
}, async (t) => {
  const parsedUri = new URL(configuredUri);
  parsedUri.pathname = '/preschool_teacher_manual_login_' + crypto.randomBytes(6).toString('hex');
  const isolatedUri = parsedUri.toString();

  process.env.JWT_SECRET = process.env.JWT_SECRET || 'integration-only-secret-at-least-32-characters';
  process.env.MONGO_URI = isolatedUri;
  process.env.NODE_ENV = 'test';

  const { app } = require('../server');
  const User = require('../models/User');
  const DailyWorkReport = require('../models/DailyWorkReport');
  const Teacher = require('../models/Teacher');
  const Student = require('../models/Student');
  const Attendance = require('../models/Attendance');
  const Notification = require('../models/Notification');
  const NotificationDelivery = require('../models/NotificationDelivery');
  const { getTodayInTimeZone } = require('../utils/zonedDate');
  await mongoose.connect(isolatedUri, { serverSelectionTimeoutMS: 10000 });

  const server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const tag = crypto.randomBytes(5).toString('hex');
  const admin = await User.create({
    username: 'School Admin ' + tag,
    email: 'admin-' + tag + '@example.test',
    password: 'TeacherAdminPassword123',
    role: 'admin',
  });
  const adminToken = jwt.sign(
    { user: { id: String(admin._id), role: 'admin', authVersion: 0 } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );
  const parent = await User.create({
    username: 'Parent Account ' + tag,
    email: 'parent-' + tag + '@example.test',
    password: 'ParentAccountPassword123',
    role: 'parent',
  });
  const parentToken = jwt.sign(
    { user: { id: String(parent._id), role: 'parent', authVersion: 0 } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );
  const teacherEmail = 'teacher-' + tag + '@example.test';
  const teacherPassword = 'TeacherInitialPassword123';
  const teacherProfile = await Teacher.create({ firstName: 'Classroom Teacher ' + tag, Email: teacherEmail, standard: 'Nursery', GR_No: 'STAFF-' + tag });
  const unassignedAccount = await User.create({
    username: 'Teacher Without Class ' + tag,
    email: 'unassigned-' + tag + '@example.test',
    password: 'UnassignedTeacherPassword123',
    role: 'teacher',
  });
  const unassignedProfile = await Teacher.create({
    firstName: 'Teacher Without Class ' + tag,
    Email: unassignedAccount.email,
    GR_No: 'STAFF-UNASSIGNED-' + tag,
  });

  async function api(pathname, { token, method = 'GET', body } = {}) {
    const response = await fetch(new URL(pathname, 'http://127.0.0.1:' + server.address().port), {
      method,
      headers: {
        ...(token ? { 'x-auth-token': token } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: response.status, data };
  }

  t.after(async () => {
    await Promise.allSettled([
      User.deleteMany({ _id: { $in: [admin._id, parent._id] } }),
      DailyWorkReport.deleteMany({ user: { $in: [admin._id, parent._id] } }),
      User.deleteMany({ email: teacherEmail }),
      Teacher.deleteMany({ Email: teacherEmail }),
      mongoose.connection.dropDatabase(),
    ]);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  await t.test('administrators can manually retry a failed email only three times', async () => {
    const smtpKeys = ['NOTIFICATION_EMAIL_ENABLED', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'EMAIL_USER', 'EMAIL_PASS', 'EMAIL_FROM'];
    const previousSmtpValues = Object.fromEntries(smtpKeys.map((key) => [key, process.env[key]]));
    process.env.NOTIFICATION_EMAIL_ENABLED = 'true';
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.EMAIL_USER = 'school@example.test';
    process.env.EMAIL_PASS = 'integration-test-password';
    process.env.EMAIL_FROM = 'Blooming Buds <school@example.test>';

    try {
      const notification = await Notification.create({
        userId: admin._id,
        category: 'system',
        title: 'Retry test notification',
        message: 'Testing the manual email retry limit.',
        dedupeKey: 'retry-policy-' + tag,
      });
      const delivery = await NotificationDelivery.create({
        notificationId: notification._id,
        userId: admin._id,
        channel: 'email',
        recipient: admin.email,
        subject: 'Retry test notification',
        text: 'Testing the manual email retry limit.',
        status: 'failed',
        attempts: 5,
        maxAttempts: 5,
        retries: 5,
        dedupeKey: 'retry-policy-delivery-' + tag,
        lastError: 'The SMTP provider was temporarily unavailable.',
      });

      for (let manualRetry = 1; manualRetry <= 3; manualRetry += 1) {
        await NotificationDelivery.updateOne(
          { _id: delivery._id },
          { $set: { status: 'failed', lastError: 'The SMTP provider was temporarily unavailable.' } },
        );
        const response = await api('/api/notifications/deliveries/' + delivery._id + '/retry', {
          token: adminToken,
          method: 'PATCH',
          body: {},
        });
        assert.equal(response.status, 200);
        const saved = await NotificationDelivery.findById(delivery._id).lean();
        assert.equal(saved.status, 'pending');
        assert.equal(saved.manualRetries, manualRetry);
      }

      await NotificationDelivery.updateOne({ _id: delivery._id }, { $set: { status: 'failed' } });
      const exhausted = await api('/api/notifications/deliveries/' + delivery._id + '/retry', {
        token: adminToken,
        method: 'PATCH',
        body: {},
      });
      assert.equal(exhausted.status, 404);
      const saved = await NotificationDelivery.findById(delivery._id).lean();
      assert.equal(saved.status, 'failed');
      assert.equal(saved.manualRetries, 3);
    } finally {
      for (const key of smtpKeys) {
        if (previousSmtpValues[key] === undefined) delete process.env[key];
        else process.env[key] = previousSmtpValues[key];
      }
    }
  });

  await t.test('public liveness and database readiness endpoints report distinct states', async () => {
    const health = await api('/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.data, { status: 'ok' });

    const readiness = await api('/api/ready');
    assert.equal(readiness.status, 200);
    assert.equal(readiness.data.status, 'ready');
    assert.equal(readiness.data.database, 'connected');
    assert.equal(readiness.data.storage.ready, true);
    assert.equal(readiness.data.storage.directories.length, 6);
    assert.ok(readiness.data.storage.directories.every((directory) => directory.writable));
    assert.equal(Object.prototype.hasOwnProperty.call(readiness.data.storage, 'uploadRoot'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(readiness.data.storage, 'privateDocumentRoot'), false);
  });

  await t.test('readiness fails closed while MongoDB is disconnected but liveness remains available', async () => {
    await mongoose.disconnect();
    try {
      const health = await api('/api/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.data, { status: 'ok' });

      const readiness = await api('/api/ready');
      assert.equal(readiness.status, 503);
      assert.equal(readiness.data.status, 'not_ready');
      assert.equal(readiness.data.database, 'disconnected');
      assert.equal(readiness.data.storage.ready, true);
    } finally {
      await mongoose.connect(isolatedUri, { serverSelectionTimeoutMS: 10000 });
    }
  });

  await t.test('API authentication rejects a token signed with a non-application HMAC algorithm', async () => {
    const alternateToken = jwt.sign(
      { user: { id: String(admin._id), role: 'admin', authVersion: 0 } },
      process.env.JWT_SECRET,
      { algorithm: 'HS384', expiresIn: '1h' },
    );
    const response = await api('/api/students', { token: alternateToken });
    assert.equal(response.status, 401);
    assert.match(response.data.message, /invalid or has expired/i);
  });

  await t.test('account registration rejects tokens signed with a non-application HMAC algorithm', async () => {
    const alternateToken = jwt.sign(
      { user: { id: String(admin._id), role: 'admin', authVersion: 0 } },
      process.env.JWT_SECRET,
      { algorithm: 'HS384', expiresIn: '1h' },
    );
    const response = await api('/api/auth/register', {
      token: alternateToken,
      method: 'POST',
      body: {},
    });
    assert.equal(response.status, 401);
    assert.match(response.data.message, /invalid or has expired/i);
  });

  await t.test('login rejects oversized credentials before looking up or comparing a password', async () => {
    const oversizedEmail = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'a'.repeat(255) + '@example.test', password: 'LongPassword123!' },
    });
    assert.equal(oversizedEmail.status, 400);
    const oversizedPassword = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'missing-' + tag + '@example.test', password: 'x'.repeat(129) },
    });
    assert.equal(oversizedPassword.status, 400);
    assert.match(oversizedPassword.data.message, /too long/i);
  });

  await t.test('teacher birthday view returns only the fields required by the birthday screen', async () => {
    await Teacher.updateOne(
      { Email: teacherEmail },
      { $set: { firstName: 'Teacher', middleName: tag, dob: '1990-05-14', address: 'Private home address', EmergencyPhoneNumber: '09876543210', drivingLicence: 'PRIVATE-LICENCE' } },
    );
    const response = await api('/api/teachers/birthdays', { token: adminToken });
    assert.equal(response.status, 200);
    const birthdayTeacher = response.data.find((profile) => profile.dob === '1990-05-14');
    assert.ok(birthdayTeacher, 'The teacher with a saved birthday should be returned.');
    assert.equal(birthdayTeacher.standard, 'Nursery');
    for (const profile of response.data) {
      assert.equal(Object.prototype.hasOwnProperty.call(profile, 'address'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(profile, 'EmergencyPhoneNumber'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(profile, 'drivingLicence'), false);
    }
  });

  await t.test('teacher profile email cannot be assigned to more than one teacher', async () => {
    const response = await api('/api/teachers', {
      token: adminToken,
      method: 'POST',
      body: { firstName: 'Duplicate', Email: teacherEmail.toUpperCase(), standard: 'Nursery' },
    });
    assert.equal(response.status, 409);
    assert.match(response.data.message, /already exists/);
    assert.equal(await Teacher.countDocuments({ Email: teacherEmail }), 1);
  });

  await t.test('teacher accounts cannot be self-registered or created without administrator access', async () => {
    const response = await api('/api/auth/register', {
      method: 'POST',
      body: { username: 'Self Registered', email: teacherEmail, password: teacherPassword, role: 'teacher' },
    });
    assert.equal(response.status, 401);
    assert.equal(await User.countDocuments({ email: teacherEmail }), 0);
  });

  await t.test('administrator creates an active teacher account directly, without invitation or verification', async () => {
    const response = await api('/api/auth/register', {
      token: adminToken,
      method: 'POST',
      body: {
        username: 'Teacher ' + tag, email: teacherEmail.toUpperCase(), password: teacherPassword, role: 'teacher',
        teacherProfileId: String(teacherProfile._id), standard: 'Nursery',
      },
    });
    assert.equal(response.status, 201);
    assert.equal(response.data.user.role, 'teacher');
    assert.equal(response.data.user.status, 'active');
    assert.equal(response.data.token, undefined);
    assert.match(response.data.message, /immediately/);
    assert.equal(await User.countDocuments({ email: teacherEmail }), 1);
    const linkedProfile = await Teacher.findById(teacherProfile._id).lean();
    assert.equal(String(linkedProfile.userId), String(response.data.user.id));
    assert.equal(linkedProfile.standard, 'Nursery');
  });

  await t.test('admin user list and staff options show the linked teacher profile and assigned class', async () => {
    const users = await api('/api/userDetailsself', { token: adminToken });
    assert.equal(users.status, 200);
    const teacherAccount = users.data.find((account) => account.email === teacherEmail);
    assert.equal(teacherAccount.teacherProfile.standard, 'Nursery');
    assert.equal(teacherAccount.teacherProfile.id, String(teacherProfile._id));

    const options = await api('/api/teachers/account-options', { token: adminToken });
    assert.equal(options.status, 200);
    const option = options.data.profiles.find((profile) => profile.id === String(teacherProfile._id));
    assert.equal(option.linkedUserId, teacherAccount._id);
    assert.ok(options.data.standards.includes('Nursery'));
  });

  await t.test('administrator can repair an existing teacher login with no assigned class', async () => {
    const repaired = await api('/api/userDetailsself/' + unassignedAccount._id + '/teacher-assignment', {
      token: adminToken,
      method: 'PATCH',
      body: { teacherProfileId: String(unassignedProfile._id), standard: 'ENG JR.' },
    });
    assert.equal(repaired.status, 200);
    assert.equal(repaired.data.teacherProfile.standard, 'ENG JR.');

    const savedProfile = await Teacher.findById(unassignedProfile._id).lean();
    assert.equal(String(savedProfile.userId), String(unassignedAccount._id));
    assert.equal(savedProfile.standard, 'ENG JR.');

    const repairedToken = jwt.sign(
      { user: { id: String(unassignedAccount._id), role: 'teacher', authVersion: 0 } },
      process.env.JWT_SECRET,
      { expiresIn: '1h' },
    );
    const workspace = await api('/api/teacher-report-cards', { token: repairedToken });
    assert.equal(workspace.status, 200);
    assert.deepEqual(workspace.data, []);
  });

  let teacherToken;
  await t.test('teacher signs in immediately with email ID and password; no email verification token is needed', async () => {
    const response = await api('/api/auth/login', {
      method: 'POST',
      body: { email: teacherEmail, password: teacherPassword },
    });
    assert.equal(response.status, 200);
    assert.ok(response.data.token);
    teacherToken = response.data.token;

    const me = await api('/api/auth/me', { token: teacherToken });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, teacherEmail);
    assert.equal(me.data.user.role, 'teacher');
  });

  await t.test('teacher cannot create another account from the administrator-only endpoint', async () => {
    const response = await api('/api/auth/register', {
      token: teacherToken,
      method: 'POST',
      body: { username: 'Another Teacher', email: 'other-' + tag + '@example.test', password: teacherPassword, role: 'teacher' },
    });
    assert.equal(response.status, 403);
  });

  await t.test('attendance history is scoped to the teacher assigned class before records are loaded', async () => {
    const nurseryStudent = await Student.create({
      firstName: 'Nursery',
      middleName: tag,
      standard: 'Nursery',
      stuNo: 'ATT-N-' + tag,
    });
    const juniorStudent = await Student.create({
      firstName: 'Junior',
      middleName: tag,
      standard: 'ENG JR.',
      stuNo: 'ATT-J-' + tag,
    });
    await Attendance.create({
      date: new Date('2026-11-21T00:00:00.000Z'),
      studentDetails: [
        { studentId: nurseryStudent._id, status: 'present' },
        { studentId: juniorStudent._id, status: 'absent', reason: 'Sick' },
      ],
    });

    const teacherView = await api('/api/attendance/attendances?date=2026-11-21&standard=Nursery', { token: teacherToken });
    assert.equal(teacherView.status, 200);
    assert.equal(teacherView.data.length, 1);
    assert.equal(teacherView.data[0].studentDetails.length, 1);
    assert.equal(String(teacherView.data[0].studentDetails[0].studentId._id), String(nurseryStudent._id));

    const forbiddenClass = await api('/api/attendance/attendances?date=2026-11-21&standard=ENG%20JR.', { token: teacherToken });
    assert.equal(forbiddenClass.status, 403);

    const adminView = await api('/api/attendance/attendances?date=2026-11-21&standard=ENG%20JR.', { token: adminToken });
    assert.equal(adminView.status, 200);
    assert.equal(adminView.data.length, 1);
    assert.equal(adminView.data[0].studentDetails.length, 1);
    assert.equal(String(adminView.data[0].studentDetails[0].studentId._id), String(juniorStudent._id));
  });

  await t.test('only administrators and teachers can use the daily work report API', async () => {
    const parentRead = await api('/api/dailyWorkReport', { token: parentToken });
    const parentCreate = await api('/api/dailyWorkReport', {
      token: parentToken,
      method: 'POST',
      body: {
        TimeIn: '09:00',
        TimeOut: '13:00',
        subject: 'Classroom',
        standard: 'Nursery',
        dailyWorkReport: 'Parent account must not create a staff work report.',
        totalStudents: 10,
      },
    });
    assert.equal(parentRead.status, 403);
    assert.equal(parentCreate.status, 403);
    assert.equal(await DailyWorkReport.countDocuments({ user: parent._id }), 0);

    const teacherCreate = await api('/api/dailyWorkReport', {
      token: teacherToken,
      method: 'POST',
      body: {
        TimeIn: '09:00',
        TimeOut: '13:00',
        subject: 'Language',
        standard: 'Nursery',
        branch: 'Main',
        dailyWorkReport: 'Read a story and practised new words.',
        totalStudents: 12,
      },
    });
    assert.equal(teacherCreate.status, 201);
    const teacherOwnReports = await api('/api/dailyWorkReport', { token: teacherToken });
    assert.equal(teacherOwnReports.status, 200);
    assert.equal(teacherOwnReports.data.length, 1);
    assert.equal(teacherOwnReports.data[0].subject, 'Language');
    assert.equal(teacherOwnReports.data[0].date, getTodayInTimeZone(process.env.SCHOOL_TIME_ZONE || 'Asia/Kolkata'));

    const teacherAllReports = await api('/api/dailyWorkReport/all', { token: teacherToken });
    assert.equal(teacherAllReports.status, 403);
    const adminAllReports = await api('/api/dailyWorkReport/all', { token: adminToken });
    assert.equal(adminAllReports.status, 200);
    assert.equal(adminAllReports.data.length, 1);
  });

  await t.test('deleting a teacher profile also revokes the linked login session', async () => {
    const teacher = await Teacher.findOne({ Email: teacherEmail }).select('_id').lean();
    assert.ok(teacher);
    const response = await api('/api/teachers/' + teacher._id, {
      token: adminToken,
      method: 'DELETE',
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.loginAccessRevoked, true);

    const storedUser = await User.findOne({ email: teacherEmail }).select('status authVersion').lean();
    assert.equal(storedUser.status, 'suspended');
    assert.equal(storedUser.authVersion, 1);

    const oldSession = await api('/api/auth/me', { token: teacherToken });
    assert.equal(oldSession.status, 401);
  });

  await t.test('wrong password is still rejected', async () => {
    const response = await api('/api/auth/login', {
      method: 'POST',
      body: { email: teacherEmail, password: 'IncorrectPassword123' },
    });
    assert.equal(response.status, 401);
  });

  await t.test('legacy private media links stop working after account revocation', async () => {
    const mediaAdmin = await User.create({
      username: 'Media Admin ' + tag,
      email: 'media-admin-' + tag + '@example.test',
      password: 'MediaAdminPassword123',
      role: 'admin',
      status: 'active',
      authVersion: 0,
    });
    const staleToken = signPrivateMediaToken({
      userId: String(mediaAdmin._id),
      type: 'students',
      filename: 'revocation-check.jpg',
      secret: process.env.JWT_SECRET,
      authVersion: 0,
    });

    await User.updateOne({ _id: mediaAdmin._id }, { $inc: { authVersion: 1 } });
    const versionRevoked = await api('/api/media/file?token=' + encodeURIComponent(staleToken));
    assert.equal(versionRevoked.status, 403);

    const currentToken = signPrivateMediaToken({
      userId: String(mediaAdmin._id),
      type: 'students',
      filename: 'revocation-check.jpg',
      secret: process.env.JWT_SECRET,
      authVersion: 1,
    });
    await User.updateOne({ _id: mediaAdmin._id }, { $set: { status: 'suspended' } });
    const suspended = await api('/api/media/file?token=' + encodeURIComponent(currentToken));
    assert.equal(suspended.status, 403);
  });
});
