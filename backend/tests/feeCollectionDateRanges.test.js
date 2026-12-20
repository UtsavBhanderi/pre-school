'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getSchoolDateKey,
  getUtcDateRange,
  getSchoolDateRange,
  getSchoolWeekRange,
  getSchoolMonthRange,
  getPaymentDateRange,
} = require('../utils/feeCollectionDateRanges');

const options = {
  timeZone: 'Asia/Kolkata',
  // This is 00:15 on 20 December in India, but still 19 December in UTC.
  now: new Date('2026-12-19T18:45:00.000Z'),
};

test('school date keys use the configured timezone instead of the server timezone', () => {
  assert.equal(getSchoolDateKey(options), '2026-12-20');
  assert.equal(getSchoolDateKey({ ...options, timeZone: 'UTC' }), '2026-12-19');
});

test('daily fee collection ranges are UTC date-key boundaries for the school day', () => {
  const today = getSchoolDateRange(0, options);
  const yesterday = getSchoolDateRange(-1, options);

  assert.equal(today.start.toISOString(), '2026-12-20T00:00:00.000Z');
  assert.equal(today.end.toISOString(), '2026-12-20T23:59:59.999Z');
  assert.equal(yesterday.start.toISOString(), '2026-12-19T00:00:00.000Z');
  assert.equal(yesterday.end.toISOString(), '2026-12-19T23:59:59.999Z');
});

test('weekly fee ranges use the school calendar week beginning Sunday', () => {
  const thisWeek = getSchoolWeekRange(0, options);
  const previousWeek = getSchoolWeekRange(-1, options);

  assert.equal(thisWeek.start.toISOString(), '2026-12-20T00:00:00.000Z');
  assert.equal(thisWeek.end.toISOString(), '2026-12-26T23:59:59.999Z');
  assert.equal(previousWeek.start.toISOString(), '2026-12-13T00:00:00.000Z');
  assert.equal(previousWeek.end.toISOString(), '2026-12-19T23:59:59.999Z');
});

test('monthly fee ranges use the school calendar month', () => {
  const thisMonth = getSchoolMonthRange(0, options);
  const previousMonth = getSchoolMonthRange(-1, options);

  assert.equal(thisMonth.start.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(thisMonth.end.toISOString(), '2026-12-31T23:59:59.999Z');
  assert.equal(previousMonth.start.toISOString(), '2026-11-01T00:00:00.000Z');
  assert.equal(previousMonth.end.toISOString(), '2026-11-30T23:59:59.999Z');
});

test('collection report ranges validate dates and use an exclusive UTC end boundary', () => {
  const range = getUtcDateRange('2026-12-20', '2026-12-21');

  assert.equal(range.valid, true);
  assert.equal(range.days, 2);
  assert.equal(range.start.toISOString(), '2026-12-20T00:00:00.000Z');
  assert.equal(range.endExclusive.toISOString(), '2026-12-22T00:00:00.000Z');
  assert.equal(getUtcDateRange('2026-02-30', '2026-03-01').valid, false);
  assert.equal(getUtcDateRange('2026-12-21', '2026-12-20').reason, 'order');
});

test('payment MM/DD/YYYY values map to the UTC date used by MongoDB date parsing', () => {
  const range = getPaymentDateRange('12/20/2026');

  assert.ok(range);
  assert.equal(range.start.toISOString(), '2026-12-20T00:00:00.000Z');
  assert.equal(range.endExclusive.toISOString(), '2026-12-21T00:00:00.000Z');
  assert.equal(getPaymentDateRange('02/30/2026'), null);
  assert.equal(getPaymentDateRange('12-20-2026'), null);
});
