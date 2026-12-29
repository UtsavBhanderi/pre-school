'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const configuredUri = String(process.env.MONGO_INTEGRATION_URI || '').trim();

test('student deletion preserves parent, academic and paid-fee history', {
  skip: !configuredUri ? 'Set MONGO_INTEGRATION_URI to a disposable MongoDB replica set.' : false,
}, async (t) => {
  const parsedUri = new URL(configuredUri);
  parsedUri.pathname = '/preschool_student_deletion_' + crypto.randomBytes(6).toString('hex');
  const isolatedUri = parsedUri.toString();

  process.env.JWT_SECRET = process.env.JWT_SECRET || 'integration-only-secret-at-least-32-characters';
  process.env.MONGO_URI = isolatedUri;
  process.env.NODE_ENV = 'test';
  const temporaryStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'school-student-upload-test-'));
  process.env.UPLOAD_STORAGE_ROOT = path.join(temporaryStorageRoot, 'uploads');
  process.env.PRIVATE_DOCUMENT_STORAGE_ROOT = path.join(temporaryStorageRoot, 'private-documents');

  const { app } = require('../server');
  const User = require('../models/User');
  const Student = require('../models/Student');
  const Fees = require('../models/Fee');
  const ReportCard = require('../models/ReportCard');
  const ParentAccount = require('../models/ParentAccount');
  const Attendance = require('../models/Attendance');
  await mongoose.connect(isolatedUri, { serverSelectionTimeoutMS: 10000 });

  const server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const tag = crypto.randomBytes(5).toString('hex');
  const admin = await User.create({
    username: 'Student Admin ' + tag,
    email: 'student-admin-' + tag + '@example.test',
    password: 'StudentAdminPassword123',
    role: 'admin',
  });
  const token = jwt.sign(
    { user: { id: String(admin._id), role: 'admin', authVersion: 0 } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );

  async function api(pathname, { method = 'GET', body } = {}) {
    const multipart = typeof FormData !== 'undefined' && body instanceof FormData;
    const response = await fetch(new URL(pathname, 'http://127.0.0.1:' + server.address().port), {
      method,
      headers: {
        'x-auth-token': token,
        ...(body !== undefined && !multipart ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: multipart ? body : JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: response.status, data };
  }

  t.after(async () => {
    await Promise.allSettled([
      mongoose.connection.dropDatabase(),
      new Promise((resolve) => server.close(resolve)),
    ]);
    await mongoose.disconnect();
  });

  await t.test('invalid student admission removes uploaded photos from the storage volume', async () => {
    const uploadDirectory = path.join(process.env.UPLOAD_STORAGE_ROOT, 'students');
    const filesBefore = await fs.readdir(uploadDirectory);
    const form = new FormData();
    form.set('standard', 'ENG NR.');
    form.set('studentPhoto', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0x00])], { type: 'image/jpeg' }), 'rejected-student.jpg');

    const response = await api('/api/students', { method: 'POST', body: form });
    assert.equal(response.status, 400);
    assert.match(response.data.message, /first name is required/i);
    const filesAfter = await fs.readdir(uploadDirectory);
    assert.deepEqual(filesAfter.sort(), filesBefore.sort(), 'Rejected admission must not leave an orphan photo in storage.');
  });

  await t.test('student profile returns linked academic reports and working attendance history', async () => {
    const student = await Student.create({
      firstName: 'Profile',
      middleName: 'Academic',
      lastName: 'Student',
      standard: 'ENG JR.',
      stuNo: 'PROFILE-' + tag,
    });
    const historicalReport = await ReportCard.create({
      reportName: 'Historical report ' + tag,
      standard: 'ENG JR.',
      description: '100',
      students: [],
    });
    student.marks.push({
      reportId: historicalReport._id,
      subjectData: [
        { subject: 'English', mark: 82, date: '2026-11-19' },
        { subject: 'Maths', mark: 91, date: '2026-11-19' },
      ],
      total: 173,
      percentage: 86.5,
      grade: 'A',
    });
    await student.save();

    await Attendance.create([
      {
        date: new Date('2026-11-20T00:00:00.000Z'),
        standard: 'ENG JR.',
        studentDetails: [{ studentId: student._id, status: 'present', reason: '' }],
      },
      {
        date: new Date('2026-11-19T00:00:00.000Z'),
        standard: 'ENG JR.',
        studentDetails: [{ studentId: student._id, status: 'absent', reason: 'Fever' }],
      },
    ]);

    const response = await api('/api/students/student-profile/' + student._id);
    assert.equal(response.status, 200);
    assert.equal(response.data.reports.length, 1);
    assert.equal(String(response.data.reports[0]._id), String(historicalReport._id));
    assert.equal(response.data.student.marks[0].subjectData.length, 2);
    assert.deepEqual(response.data.attendance.summary, {
      totalDays: 2,
      present: 1,
      absent: 1,
      percentage: 50,
      lastRecordedOn: '2026-11-20',
    });
    assert.deepEqual(response.data.attendance.records.map((record) => record.status), ['present', 'absent']);
    assert.equal(response.data.attendance.records[1].reason, 'Fever');
  });


  await t.test('student profile accepts valid parent email edits and rejects invalid addresses', async () => {
    const student = await Student.create({
      firstName: 'Parent Email',
      standard: 'ENG JR.',
      stuNo: 'PARENT-EMAIL-' + tag,
      parentEmail: 'old.parent@example.test',
    });

    const validUpdate = await api('/api/students/' + student._id, {
      method: 'PUT',
      body: { parentEmail: 'new.parent@example.test' },
    });
    assert.equal(validUpdate.status, 200);
    assert.equal(validUpdate.data.student.parentEmail, 'new.parent@example.test');

    const invalidUpdate = await api('/api/students/' + student._id, {
      method: 'PUT',
      body: { parentEmail: 'not-an-email' },
    });
    assert.equal(invalidUpdate.status, 400);

    const saved = await Student.findById(student._id).lean();
    assert.equal(saved.parentEmail, 'new.parent@example.test');
  });

  await t.test('ordinary profile edits cannot bypass student lifecycle history for class changes', async () => {
    const student = await Student.create({
      firstName: 'Class Change',
      standard: 'ENG NR.',
      batchYear: '2026-2027',
      stuNo: 'DIRECT-CLASS-CHANGE-' + tag,
    });

    const response = await api('/api/students/' + student._id, {
      method: 'PUT',
      body: { standard: 'ENG JR.', batchYear: '2027-2028' },
    });
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'STUDENT_LIFECYCLE_REQUIRED');

    const unchanged = await Student.findById(student._id).lean();
    assert.equal(unchanged.standard, 'ENG NR.');
    assert.equal(unchanged.batchYear, '2026-2027');
    assert.equal(unchanged.academicHistory.length, 0);

    // This temporary student must not affect later class-roster/promotion tests.
    await Promise.all([
      Student.deleteOne({ _id: student._id }),
      Fees.deleteOne({ stuNo: student.stuNo }),
    ]);
  });

  await t.test('promotion, transfer, withdrawal and reactivation preserve student and fee history', async () => {
    const student = await Student.create({ firstName: 'Lifecycle', middleName: 'Test', lastName: 'Student', standard: 'ENG NR.', batchYear: '2026-2027', stuNo: 'LIFECYCLE-' + tag });
    await Fees.updateOne({ stuNo: student.stuNo }, { $set: { totalFeesPaid: 250, paymentDetails: [{ date: '11/21/2026', time: '10:00 AM', amount: 250 }] } });
    const promotion = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'promotion', effectiveDate: '2026-12-01', targetStandard: 'ENG JR.', targetBatchYear: '2027-2028', reason: 'Annual promotion' } });
    assert.equal(promotion.status, 200);
    assert.equal(promotion.data.student.standard, 'ENG JR.');
    assert.equal(promotion.data.student.academicHistory.at(-1).action, 'promotion');
    const feeAfterPromotion = await Fees.findOne({ stuNo: student.stuNo }).lean();
    assert.equal(feeAfterPromotion.standard, 'ENG JR.');
    assert.equal(feeAfterPromotion.batchYear, '2027-2028');
    assert.equal(feeAfterPromotion.totalFeesPaid, 250);
    assert.equal(feeAfterPromotion.paymentDetails.length, 1);
    const transfer = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'transfer', effectiveDate: '2027-01-05', targetStandard: 'GUJ JR.', targetBatchYear: '2027-2028', reason: 'Language section change' } });
    assert.equal(transfer.status, 200);
    assert.equal(transfer.data.student.standard, 'GUJ JR.');
    const withdrawal = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'withdraw', effectiveDate: '2027-02-01', reason: 'Family relocation' } });
    assert.equal(withdrawal.status, 200);
    assert.equal(withdrawal.data.student.status, 'withdrawn');
    assert.ok(await Student.exists({ _id: student._id }));
    const withdrawnRoster = await api('/api/students/GUJ JR.');
    assert.equal(withdrawnRoster.status, 200);
    assert.equal(withdrawnRoster.data.some((item) => String(item._id) === String(student._id)), false);
    const reactivation = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'reactivate', effectiveDate: '2027-03-01', reason: 'Family returned' } });
    assert.equal(reactivation.status, 200);
    assert.equal(reactivation.data.student.status, 'active');
    assert.equal(reactivation.data.student.academicHistory.length, 4);
    const activeRoster = await api('/api/students/GUJ JR.');
    assert.equal(activeRoster.data.some((item) => String(item._id) === String(student._id)), true);
  });

  await t.test('lifecycle endpoint rejects invalid dates, reasons and destination classes', async () => {
    const student = await Student.create({ firstName: 'Invalid', standard: 'ENG NR.', stuNo: 'LIFECYCLE-INVALID-' + tag });
    const invalidDate = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'promotion', effectiveDate: '2026-02-30', targetStandard: 'ENG JR.', reason: 'Promotion' } });
    assert.equal(invalidDate.status, 400);
    const noReason = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'withdraw', effectiveDate: '2026-11-22', reason: '' } });
    assert.equal(noReason.status, 400);
    const sameClass = await api('/api/students/' + student._id + '/lifecycle', { method: 'PATCH', body: { action: 'promotion', effectiveDate: '2026-11-22', targetStandard: 'ENG NR.', reason: 'Promotion' } });
    assert.equal(sameClass.status, 400);
    assert.equal((await Student.findById(student._id).lean()).status, 'active');
  });


  await t.test('bulk class promotion moves only active students and preserves fee payments', async () => {
    const first = await Student.create({ firstName: 'Bulk', standard: 'ENG NR.', batchYear: '2026-2027', stuNo: 'BULK-ONE-' + tag });
    const second = await Student.create({ firstName: 'Bulk', standard: 'ENG NR.', batchYear: '2026-2027', stuNo: 'BULK-TWO-' + tag });
    const withdrawn = await Student.create({ firstName: 'Bulk Withdrawn', standard: 'ENG NR.', batchYear: '2026-2027', stuNo: 'BULK-OUT-' + tag, status: 'withdrawn' });
    await Fees.updateOne({ stuNo: first.stuNo }, { $set: { totalFeesPaid: 125, paymentDetails: [{ date: '11/20/2026', time: '9:00 AM', amount: 125 }] } });
    const response = await api('/api/students/lifecycle/bulk', { method: 'PATCH', body: {
      sourceStandard: 'ENG NR.', sourceBatchYear: '2026-2027',
      targetStandard: 'ENG JR.', targetBatchYear: '2027-2028',
      effectiveDate: '2027-04-01', reason: 'Annual class promotion',
    } });
    assert.equal(response.status, 200);
    assert.equal(response.data.updatedCount, 2);
    const updatedFirst = await Student.findById(first._id).lean();
    const updatedSecond = await Student.findById(second._id).lean();
    const unchangedWithdrawn = await Student.findById(withdrawn._id).lean();
    assert.equal(updatedFirst.standard, 'ENG JR.');
    assert.equal(updatedSecond.standard, 'ENG JR.');
    assert.equal(updatedFirst.academicHistory.at(-1).action, 'promotion');
    assert.equal(unchangedWithdrawn.standard, 'ENG NR.');
    assert.equal(unchangedWithdrawn.status, 'withdrawn');
    const fee = await Fees.findOne({ stuNo: first.stuNo }).lean();
    assert.equal(fee.standard, 'ENG JR.');
    assert.equal(fee.totalFeesPaid, 125);
    assert.equal(fee.paymentDetails.length, 1);
  });

  await t.test('bulk promotion fee labels change only for students whose promotion was actually applied', async () => {
    const first = await Student.create({ firstName: 'Concurrent', standard: 'ENG NR.', batchYear: '2026-2027', stuNo: 'BULK-CONCURRENT-ONE-' + tag });
    const second = await Student.create({ firstName: 'Concurrent', standard: 'ENG NR.', batchYear: '2026-2027', stuNo: 'BULK-CONCURRENT-TWO-' + tag });
    const originalBulkWrite = Student.bulkWrite;

    Student.bulkWrite = async function (operations, options) {
      // Simulate another administrator withdrawing one selected student
      // after selection but immediately before the conditional bulk update.
      await Student.updateOne({ _id: second._id }, { $set: { status: 'withdrawn' } });
      return originalBulkWrite.call(this, operations, options);
    };

    let response;
    try {
      response = await api('/api/students/lifecycle/bulk', {
        method: 'PATCH',
        body: {
          sourceStandard: 'ENG NR.',
          sourceBatchYear: '2026-2027',
          targetStandard: 'ENG JR.',
          targetBatchYear: '2027-2028',
          effectiveDate: '2027-04-01',
          reason: 'Concurrent promotion test',
          notes: 'Fee labels must follow confirmed promotion history.',
        },
      });
    } finally {
      Student.bulkWrite = originalBulkWrite;
    }

    assert.equal(response.status, 200);
    assert.equal(response.data.requestedCount, 2);
    assert.equal(response.data.updatedCount, 1);

    const [firstAfter, secondAfter, firstFee, secondFee] = await Promise.all([
      Student.findById(first._id).lean(),
      Student.findById(second._id).lean(),
      Fees.findOne({ stuNo: first.stuNo }).lean(),
      Fees.findOne({ stuNo: second.stuNo }).lean(),
    ]);
    assert.equal(firstAfter.standard, 'ENG JR.');
    assert.equal(firstFee.standard, 'ENG JR.');
    assert.equal(secondAfter.status, 'withdrawn');
    assert.equal(secondAfter.standard, 'ENG NR.');
    assert.equal(secondFee.standard, 'ENG NR.');
    assert.equal(secondFee.batchYear, '2026-2027');
  });

  await t.test('paid fee history blocks student deletion', async () => {
    const student = await Student.create({
      firstName: 'Paid',
      standard: 'ENG JR.',
      stuNo: 'DEL-PAID-' + tag,
    });
    await Fees.updateOne(
      { stuNo: student.stuNo },
      { $set: { totalFeesPaid: 100, paymentDetails: [{ date: '11/21/2026', time: '10:00 AM', amount: 100 }] } },
    );
    const response = await api('/api/students/' + student._id, { method: 'DELETE' });
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'STUDENT_PAYMENT_HISTORY_PRESERVED');
    assert.ok(await Student.exists({ _id: student._id }));
    assert.ok(await Fees.exists({ stuNo: student.stuNo }));
  });

  await t.test('parent portal access blocks student deletion', async () => {
    const student = await Student.create({
      firstName: 'Linked',
      standard: 'ENG JR.',
      stuNo: 'DEL-PARENT-' + tag,
    });
    const parent = await User.create({
      username: 'Parent ' + tag,
      email: 'student-parent-' + tag + '@example.test',
      password: 'ParentPassword123',
      role: 'parent',
    });
    await ParentAccount.create({ userId: parent._id, studentIds: [student._id], registeredPhone: '9876543210' });
    const response = await api('/api/students/' + student._id, { method: 'DELETE' });
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'STUDENT_PARENT_ACCESS_PRESERVED');
    assert.ok(await Student.exists({ _id: student._id }));
  });

  await t.test('report-card template links block student deletion', async () => {
    const student = await Student.create({
      firstName: 'Report',
      standard: 'ENG JR.',
      stuNo: 'DEL-REPORT-' + tag,
    });
    await ReportCard.create({
      reportName: 'Linked report ' + tag,
      standard: 'ENG JR.',
      description: '100',
      students: [student._id],
    });
    const response = await api('/api/students/' + student._id, { method: 'DELETE' });
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'STUDENT_REPORT_HISTORY_PRESERVED');
    assert.ok(await Student.exists({ _id: student._id }));
  });

  await t.test('a failed student deletion rolls back the unpaid fee schedule removal', async () => {
    const student = await Student.create({
      firstName: 'Atomic delete',
      standard: 'ENG JR.',
      stuNo: 'DEL-ROLLBACK-' + tag,
    });
    // Student post-save middleware creates the single linked legacy fee record.
    const fee = await Fees.findOne({ stuNo: student.stuNo });
    assert.ok(fee, 'New students should already have one initialized fee schedule.');
    fee.totalStandardFees = 4500;
    fee.totalFeesPaid = 0;
    fee.totalFeesRemaining = 4500;
    fee.installments = [{ label: 'Term 1', dueDate: '2027-01-31', amount: 4500 }];
    await fee.save();

    const originalFindOneAndDelete = Student.findOneAndDelete;
    Student.findOneAndDelete = function patchedFindOneAndDelete(filter) {
      if (String(filter?._id) === String(student._id)) {
        const failed = Promise.reject(new Error('Simulated student delete failure.'));
        failed.session = () => failed;
        return failed;
      }
      return originalFindOneAndDelete.apply(this, arguments);
    };

    try {
      const response = await api('/api/students/' + student._id, { method: 'DELETE' });
      assert.equal(response.status, 500);
      assert.ok(await Student.exists({ _id: student._id }), 'Student record must remain after the failed transaction.');
      const preservedFee = await Fees.findById(fee._id).lean();
      assert.ok(preservedFee, 'Unpaid fee schedule must roll back with the student deletion.');
      assert.equal(preservedFee.stuNo, student.stuNo);
      assert.equal(preservedFee.totalFeesRemaining, 4500);
    } finally {
      Student.findOneAndDelete = originalFindOneAndDelete;
    }

    await Promise.all([
      Student.deleteOne({ _id: student._id }),
      Fees.deleteOne({ _id: fee._id }),
    ]);
  });

  await t.test('an unused student and its unpaid fee schedule can be deleted', async () => {
    const student = await Student.create({
      firstName: 'Unused',
      standard: 'ENG JR.',
      stuNo: 'DEL-UNUSED-' + tag,
    });
    // Use the fee schedule initialized by student admission middleware.
    const fee = await Fees.findOne({ stuNo: student.stuNo });
    assert.ok(fee);
    fee.totalStandardFees = 3200;
    fee.totalFeesPaid = 0;
    fee.totalFeesRemaining = 3200;
    fee.installments = [{ label: 'Term 1', dueDate: '2027-01-31', amount: 3200 }];
    await fee.save();

    const response = await api('/api/students/' + student._id, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(await Student.exists({ _id: student._id }), null);
    assert.equal(await Fees.exists({ _id: fee._id }), null);
  });
});
