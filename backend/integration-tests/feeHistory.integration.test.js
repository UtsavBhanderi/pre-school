'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const configuredUri = String(process.env.MONGO_INTEGRATION_URI || '').trim();

test('fee history is append-only and legacy paid balances remain intact', {
  skip: !configuredUri ? 'Set MONGO_INTEGRATION_URI to a disposable MongoDB replica set.' : false,
}, async (t) => {
  const parsedUri = new URL(configuredUri);
  parsedUri.pathname = '/preschool_fee_history_' + crypto.randomBytes(6).toString('hex');
  const isolatedUri = parsedUri.toString();

  process.env.JWT_SECRET = process.env.JWT_SECRET || 'integration-only-secret-at-least-32-characters';
  process.env.MONGO_URI = isolatedUri;
  process.env.NODE_ENV = 'test';

  const { app } = require('../server');
  const User = require('../models/User');
  const Fees = require('../models/Fee');
  const Student = require('../models/Student');
  const ParentAccount = require('../models/ParentAccount');
  await mongoose.connect(isolatedUri, { serverSelectionTimeoutMS: 10000 });

  const server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const tag = crypto.randomBytes(5).toString('hex');
  const admin = await User.create({
    username: 'Fee Admin ' + tag,
    email: 'fee-admin-' + tag + '@example.test',
    password: 'FeeAdminPassword123',
    role: 'admin',
  });
  const adminToken = jwt.sign(
    { user: { id: String(admin._id), role: 'admin', authVersion: 0 } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );

  const parent = await User.create({ username: 'Fee Parent ' + tag, email: 'fee-parent-' + tag + '@example.test', password: 'FeeParentPassword123', role: 'parent' });
  const parentToken = jwt.sign(
    { user: { id: String(parent._id), role: 'parent', authVersion: 0 } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );

  async function api(pathname, { method = 'GET', body, token = adminToken } = {}) {
    const response = await fetch(new URL(pathname, 'http://127.0.0.1:' + server.address().port), {
      method,
      headers: {
        'x-auth-token': token,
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
      mongoose.connection.dropDatabase(),
      new Promise((resolve) => server.close(resolve)),
    ]);
    await mongoose.disconnect();
  });

  const linkedStudent = await Student.create({
    firstName: 'Fee',
    lastName: 'Family ' + tag,
    standard: 'Nursery',
    batchYear: '2026-2027',
    stuNo: 'FEE-' + tag,
    parentEmail: parent.email,
  });
  await ParentAccount.create({
    userId: parent._id,
    studentIds: [linkedStudent._id],
    registeredPhone: '9876543210',
  });
  // Replace the student-creation fee initializer with the explicit legacy
  // balance fixture used throughout this append-only history test.
  await Fees.deleteMany({ stuNo: linkedStudent.stuNo });
  const paid = await Fees.create({
    studentName: 'Legacy Family ' + tag,
    standard: 'Nursery',
    batchYear: '2026-2027',
    stuNo: linkedStudent.stuNo,
    totalStandardFees: 1000,
    totalFeesPaid: 100,
    totalFeesRemaining: 900,
    paymentDetails: [],
  });

  await t.test('fee records keep student and parent phone numbers in separate fields', async () => {
    const response = await api('/api/fees/create', {
      method: 'POST',
      body: {
        studentName: 'Phone Mapping ' + tag,
        studentPhoneNumber: '9000000001',
        ParentsMobileNumber: '9000000002',
        standard: 'Nursery',
        batchYear: '2026-2027',
        totalStandardFees: 1000,
      },
    });
    assert.equal(response.status, 201);
    assert.equal(response.data.studentPhoneNumber, '9000000001');
    assert.equal(response.data.ParentsMobileNumber, '9000000002');
  });

  await t.test('a text-only edit cannot erase an existing paid balance', async () => {
    const response = await api('/api/fees/update/' + paid._id, {
      method: 'PUT',
      body: { studentName: 'Updated Family ' + tag },
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.totalFeesPaid, 100);
    assert.deepEqual(response.data.paymentDetails, []);
  });

  await t.test('a new payment is appended while the legacy opening balance remains', async () => {
    const response = await api('/api/fees/update/' + paid._id, {
      method: 'PUT',
      body: {
        paymentDetails: [{ date: '11/21/2026', time: '10:00 AM', amount: 50 }],
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.openingBalancePaid, 100);
    assert.equal(response.data.totalFeesPaid, 150);
    assert.equal(response.data.paymentDetails.length, 1);
    assert.match(response.data.paymentDetails[0].receiptNumber, /^RCPT-\d{4}-\d{6}$/);
    const parentInbox = await api('/api/notifications', { token: parentToken });
    assert.ok(parentInbox.data.notifications.some((item) => item.category === 'fee_payment' && item.sourceType === 'fee-payment' && item.message.includes('₹50')));
  });

  await t.test('ordinary profile edits preserve saved receipt identifiers', async () => {
    const before = await Fees.findById(paid._id).lean();
    const originalPaymentId = String(before.paymentDetails[0]._id);
    const response = await api('/api/fees/update/' + paid._id, {
      method: 'PUT',
      body: { studentName: 'Receipt Preserved Family ' + tag },
    });
    assert.equal(response.status, 200);
    assert.equal(String(response.data.paymentDetails[0]._id), originalPaymentId);
    assert.equal(response.data.paymentDetails[0].amount, 50);
    assert.equal(response.data.totalFeesPaid, 150);
  });

  await t.test('a recorded payment cannot be edited or removed', async () => {
    const changed = await api('/api/fees/update/' + paid._id, {
      method: 'PUT',
      body: { paymentDetails: [{ date: '11/21/2026', time: '10:00 AM', amount: 40 }] },
    });
    assert.equal(changed.status, 409);
    assert.equal(changed.data.code, 'PAYMENT_HISTORY_IMMUTABLE');

    const removed = await api('/api/fees/update/' + paid._id, {
      method: 'PUT',
      body: { paymentDetails: [] },
    });
    assert.equal(removed.status, 409);
    assert.equal(removed.data.code, 'PAYMENT_HISTORY_IMMUTABLE');

    const deleteRecord = await api('/api/fees/delete/' + paid._id, { method: 'DELETE' });
    assert.equal(deleteRecord.status, 409);
    assert.equal(deleteRecord.data.code, 'FEE_PAYMENT_HISTORY_PRESERVED');
  });

  await t.test('additional payments append and preserve all previous receipts', async () => {
    const response = await api('/api/fees/update/' + paid._id, {
      method: 'PUT',
      body: {
        paymentDetails: [
          { date: '11/21/2026', time: '10:00 AM', amount: 50 },
          { date: '11/21/2026', time: '01:00 PM', amount: 25 },
        ],
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.totalFeesPaid, 175);
    assert.equal(response.data.paymentDetails.length, 2);
    assert.equal(response.data.paymentDetails[0].amount, 50);
    assert.notEqual(response.data.paymentDetails[0].receiptNumber, response.data.paymentDetails[1].receiptNumber);
  });

  await t.test('parallel payment submissions cannot silently overwrite one another', async () => {
    const concurrent = await Fees.create({
      studentName: 'Concurrent Family ' + tag,
      standard: 'Nursery',
      batchYear: '2026-2027',
      stuNo: 'CONCURRENT-' + tag,
      totalStandardFees: 1000,
      totalFeesPaid: 0,
      totalFeesRemaining: 1000,
      paymentDetails: [],
    });

    const responses = await Promise.all([100, 200].map((amount, index) => api('/api/fees/update/' + concurrent._id, {
      method: 'PUT',
      body: {
        paymentDetails: [{
          date: '11/22/2026',
          time: index === 0 ? '10:00 AM' : '10:01 AM',
          amount,
        }],
      },
    })));

    assert.equal(responses.filter((response) => response.status === 200).length, 1);
    assert.equal(responses.filter((response) => response.status === 409).length, 1);
    const saved = await Fees.findById(concurrent._id);
    assert.equal(saved.paymentDetails.length, 1);
    assert.equal(saved.totalFeesPaid, saved.paymentDetails[0].amount);
    assert.equal(saved.__v, 1);
  });

  await t.test('a legacy opening balance prevents deletion even without itemized receipts', async () => {
    const legacy = await Fees.create({
      studentName: 'Opening Balance Family ' + tag,
      standard: 'Nursery',
      batchYear: '2026-2027',
      stuNo: 'OPENING-' + tag,
      totalStandardFees: 1000,
      totalFeesPaid: 0,
      openingBalancePaid: 50,
      totalFeesRemaining: 950,
      paymentDetails: [],
    });
    const response = await api('/api/fees/delete/' + legacy._id, { method: 'DELETE' });
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'FEE_PAYMENT_HISTORY_PRESERVED');
    assert.ok(await Fees.exists({ _id: legacy._id }));
  });


  await t.test('installment schedule validates totals and reports paid/overdue status', async () => {
    // Keep upcoming installments in the future regardless of when CI runs.
    const dateOnly = (offsetDays) => {
      const date = new Date();
      date.setUTCDate(date.getUTCDate() + offsetDays);
      return date.toISOString().slice(0, 10);
    };
    const today = new Date();
    const paymentDate = [
      today.getUTCMonth() + 1,
      today.getUTCDate(),
      today.getUTCFullYear(),
    ].join('/');
    const created = await api('/api/fees/create', { method: 'POST', body: {
      studentName: 'Installment Family ' + tag, standard: 'Nursery', batchYear: '2026-2027',
      totalStandardFees: 900, discount: 0,
      paymentDetails: [{ date: paymentDate, time: '10:00 AM', amount: 300 }],
      installments: [
        { label: 'Admission', dueDate: dateOnly(-7), amount: 300 },
        { label: 'Term 1', dueDate: dateOnly(30), amount: 300 },
        { label: 'Term 2', dueDate: dateOnly(60), amount: 300 },
      ],
    }});
    assert.equal(created.status, 201);
    assert.equal(created.data.installments.length, 3);
    const invalid = await api('/api/fees/update/' + created.data._id, { method: 'PUT', body: {
      installments: [{ label: 'Only one', dueDate: '2026-12-01', amount: 800 }],
    }});
    assert.equal(invalid.status, 400);
    assert.match(invalid.data.message, /must total the fee after discount/);
    const overview = await api('/api/fees/installments/overview');
    assert.equal(overview.status, 200);
    const rows = overview.data.installments.filter((item) => item.feeRecordId === created.data._id);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].paidAmount, 300);
    assert.equal(rows[0].status, 'paid');
    assert.equal(rows[1].status, 'upcoming');
    assert.equal(rows[2].status, 'upcoming');
  });

  await t.test('collection report groups recorded payments by date and method', async () => {
    await Fees.create({ studentName: 'Report Family ' + tag, standard: 'Nursery', batchYear: '2026-2027', stuNo: 'REPORT-' + tag, totalStandardFees: 1000, totalFeesPaid: 175, totalFeesRemaining: 825, paymentDetails: [
      { date: '11/24/2026', time: '09:00 AM', amount: 100, method: 'cash' },
      { date: '11/24/2026', time: '10:00 AM', amount: 75, method: 'upi', reference: 'UPI-REPORT' },
      { date: '11/23/2026', time: '09:00 AM', amount: 25, method: 'card' },
    ] });
    const response = await api('/api/fees/collection-report?startDate=2026-11-24&endDate=2026-11-24');
    assert.equal(response.status, 200);
    assert.equal(response.data.total, 175);
    assert.equal(response.data.paymentCount, 2);
    assert.deepEqual(response.data.byMethod.map((item) => [item.method, item.total]), [['cash', 100], ['upi', 75]]);
    assert.equal(response.data.entries.find((entry) => entry.method === 'upi').reference, 'UPI-REPORT');

    const byDate = await api('/api/fees/fees-by-date?date=11%2F24%2F2026');
    assert.equal(byDate.status, 200);
    const matchingStudentPayments = byDate.data.filter((entry) => entry.rollNo === 'REPORT-' + tag);
    assert.equal(matchingStudentPayments.length, 2);
    assert.deepEqual(
      matchingStudentPayments.map((entry) => entry.totalPaid).sort((a, b) => a - b),
      [75, 100],
    );
    assert.ok(matchingStudentPayments.every((entry) => entry.paymentDate === '2026-11-24T00:00:00.000Z'));
  });

  await t.test('collection report validates date ranges', async () => {
    assert.equal((await api('/api/fees/collection-report?startDate=2026-02-30&endDate=2026-03-01')).status, 400);
    assert.equal((await api('/api/fees/collection-report?startDate=2026-11-23&endDate=2026-11-22')).status, 400);
    assert.equal((await api('/api/fees/collection-report?startDate=2025-01-01&endDate=2026-11-22')).status, 400);
  });

  await t.test('an unpaid fee record can still be deleted', async () => {
    const unpaid = await Fees.create({
      studentName: 'Unpaid Family ' + tag,
      standard: 'Nursery',
      batchYear: '2026-2027',
      stuNo: 'UNPAID-' + tag,
      totalStandardFees: 1000,
      totalFeesPaid: 0,
      totalFeesRemaining: 1000,
      paymentDetails: [],
    });
    const response = await api('/api/fees/delete/' + unpaid._id, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(await Fees.exists({ _id: unpaid._id }), null);
  });
});
