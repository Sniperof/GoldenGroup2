import test from 'node:test';
import assert from 'node:assert/strict';
import { isCalendarDate, isPastPlanningDay, todayInDamascus } from './planningPastDayLock.js';

// 2026-11-22T22:30Z is already 2026-11-23 01:30 in Damascus (+03).
const lateNightUtc = new Date('2026-11-22T22:30:00Z');

test('today is taken from the Damascus calendar, not UTC', () => {
  assert.equal(todayInDamascus(lateNightUtc), '2026-11-23');
});

test('yesterday is locked, today and future days stay editable', () => {
  assert.equal(isPastPlanningDay('2026-11-22', lateNightUtc), true);
  assert.equal(isPastPlanningDay('2026-11-23', lateNightUtc), false);
  assert.equal(isPastPlanningDay('2026-11-24', lateNightUtc), false);
});

test('only real calendar days are dates', () => {
  assert.equal(isCalendarDate('2026-12-04'), true);
  assert.equal(isCalendarDate('2028-02-29'), true);
  // Date.parse rolls these over to March; they are not days.
  assert.equal(isCalendarDate('2026-02-30'), false);
  assert.equal(isCalendarDate('2026-02-29'), false);
  assert.equal(isCalendarDate('2026-13-01'), false);
  assert.equal(isCalendarDate('2026-1-01'), false);
  assert.equal(isCalendarDate(20261204), false);
});
