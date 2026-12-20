'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { safeInternalHref, buildDedupeKey } = require('../utils/notifications');

test('notification links accept only safe same-origin paths', () => {
  assert.equal(safeInternalHref('/parent-portal'), '/parent-portal');
  assert.equal(safeInternalHref('/dashboard/communications?tab=homework'), '/dashboard/communications?tab=homework');
  assert.equal(safeInternalHref('https://example.test'), '');
  assert.equal(safeInternalHref('//example.test/path'), '');
  assert.equal(safeInternalHref('javascript:alert(1)'), '');
  assert.equal(safeInternalHref('/parent-portal\\\\evil'), '');
  assert.equal(safeInternalHref('/parent-portal\nheader'), '');
  assert.equal(safeInternalHref('/' + 'x'.repeat(301)), '');
});

test('notification deduplication keys are deterministic and bounded', () => {
  assert.equal(buildDedupeKey('homework', 'assignment', '123'), 'homework:assignment:123');
  assert.equal(buildDedupeKey('homework', 'assignment', '123'), buildDedupeKey('homework', 'assignment', '123'));
  assert.equal(buildDedupeKey('x'.repeat(120), 'y'.repeat(120), 'z'.repeat(120)).length, 220);
});
