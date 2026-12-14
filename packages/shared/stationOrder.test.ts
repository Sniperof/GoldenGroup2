import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeStationOrder } from './stationOrder.js';

// DEC-035 D1 — composition order is [route stations…, extra zones…].
const composition = [11, 12, 13, 90];

test('a free order saved by the planner is kept as is', () => {
  assert.deepEqual(normalizeStationOrder([13, 11, 90, 12], composition), [13, 11, 90, 12]);
});

test('an extra zone placed first stays first', () => {
  assert.deepEqual(normalizeStationOrder([90, 11, 12, 13], composition), [90, 11, 12, 13]);
});

test('no saved order gives the composition order', () => {
  assert.deepEqual(normalizeStationOrder([], composition), composition);
  assert.deepEqual(normalizeStationOrder(null, composition), composition);
  assert.deepEqual(normalizeStationOrder(undefined, composition), composition);
});

test('a scope station missing from the saved order follows it, in composition order', () => {
  assert.deepEqual(normalizeStationOrder([13, 11], composition), [13, 11, 12, 90]);
});

test('stations no longer in the scope and repeats are dropped', () => {
  assert.deepEqual(normalizeStationOrder([77, 12, 12, 11], composition), [12, 11, 13, 90]);
});

test('no stations → nothing', () => {
  assert.deepEqual(normalizeStationOrder([1, 2], []), []);
});
