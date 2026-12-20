'use strict';

const { getTodayInTimeZone } = require('./zonedDate');
const { parseDateOnly } = require('./dateOnly');

const DAY_MS = 24 * 60 * 60 * 1000;

function shiftDateKey(value, days) {
  const date = parseDateOnly(value);
  if (!date || !Number.isInteger(days)) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function getSchoolDateKey(options = {}) {
  const timeZone = options.timeZone || process.env.SCHOOL_TIME_ZONE || 'Asia/Kolkata';
  const now = options.now instanceof Date ? options.now : new Date();
  const today = getTodayInTimeZone(timeZone, now);
  if (!today) throw new RangeError('SCHOOL_TIME_ZONE must be a valid IANA timezone.');
  return today;
}

/**
 * Payment dates are stored as MM/DD/YYYY strings and MongoDB parses them as
 * UTC midnight. Build the query interval from ISO date keys in UTC so server
 * locale/timezone settings can never move a payment into the previous day.
 */
function getUtcDateRange(startDateKey, endDateKey) {
  const start = parseDateOnly(startDateKey);
  const endDate = parseDateOnly(endDateKey);
  if (!start || !endDate) return { valid: false, reason: 'invalid' };
  if (endDate < start) return { valid: false, reason: 'order' };

  const days = Math.round((endDate.getTime() - start.getTime()) / DAY_MS) + 1;
  const endExclusive = new Date(endDate.getTime());
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);

  return {
    valid: true,
    start,
    endExclusive,
    end: new Date(endExclusive.getTime() - 1),
    days,
  };
}

function getSchoolDateRange(daysOffset = 0, options = {}) {
  const dateKey = shiftDateKey(getSchoolDateKey(options), daysOffset);
  const range = getUtcDateRange(dateKey, dateKey);
  if (!range.valid) throw new RangeError('Unable to calculate the school-local fee date range.');
  return { start: range.start, end: range.end };
}

function getSchoolWeekRange(weekOffset = 0, options = {}) {
  if (!Number.isInteger(weekOffset)) throw new TypeError('Week offset must be an integer.');
  const referenceKey = shiftDateKey(getSchoolDateKey(options), weekOffset * 7);
  const referenceDate = parseDateOnly(referenceKey);
  if (!referenceDate) throw new RangeError('Unable to calculate the school-local week.');

  const startDate = new Date(referenceDate.getTime());
  startDate.setUTCDate(startDate.getUTCDate() - startDate.getUTCDay());
  const endDate = new Date(startDate.getTime());
  endDate.setUTCDate(endDate.getUTCDate() + 6);

  const range = getUtcDateRange(startDate.toISOString().slice(0, 10), endDate.toISOString().slice(0, 10));
  return { start: range.start, end: range.end };
}

function getSchoolMonthRange(monthOffset = 0, options = {}) {
  if (!Number.isInteger(monthOffset)) throw new TypeError('Month offset must be an integer.');
  const today = parseDateOnly(getSchoolDateKey(options));
  if (!today) throw new RangeError('Unable to calculate the school-local month.');

  const startDate = new Date(Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth() + monthOffset,
    1,
  ));
  const endExclusive = new Date(Date.UTC(
    startDate.getUTCFullYear(),
    startDate.getUTCMonth() + 1,
    1,
  ));
  const range = getUtcDateRange(
    startDate.toISOString().slice(0, 10),
    new Date(endExclusive.getTime() - DAY_MS).toISOString().slice(0, 10),
  );
  return { start: range.start, end: range.end };
}

function getPaymentDateRange(value) {
  const match = String(value || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;

  const [, monthText, dayText, yearText] = match;
  const dateKey = [
    yearText,
    String(Number(monthText)).padStart(2, '0'),
    String(Number(dayText)).padStart(2, '0'),
  ].join('-');
  const range = getUtcDateRange(dateKey, dateKey);
  return range.valid ? { start: range.start, endExclusive: range.endExclusive } : null;
}

module.exports = {
  shiftDateKey,
  getSchoolDateKey,
  getUtcDateRange,
  getSchoolDateRange,
  getSchoolWeekRange,
  getSchoolMonthRange,
  getPaymentDateRange,
};
