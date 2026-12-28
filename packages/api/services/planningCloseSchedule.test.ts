import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advancePlanningClose, damascusClock, initialPlanningCloseState, MAX_CLOSE_ATTEMPTS, settlePlanningClose,
} from './planningCloseSchedule.js';

const DAY = '2026-12-27';
const NEXT = '2026-12-28';
const idleAt = (time: string, date = DAY) => ({ last: { date, time }, pending: null, failures: 0 });

test('the closing hour is read on the Damascus clock, whatever the server clock', () => {
  assert.deepEqual(damascusClock(new Date('2026-12-27T20:59:30Z')), { date: '2026-12-27', time: '23:59' });
  assert.deepEqual(damascusClock(new Date('2026-12-27T21:00:00Z')), { date: '2026-12-28', time: '00:00' });
  assert.deepEqual(damascusClock(new Date('2026-12-27T23:59:00Z')), { date: '2026-12-28', time: '02:59' });
});

test('boot closes older days only, even after the closing time', () => {
  const state = advancePlanningClose(initialPlanningCloseState(), DAY, '22:30', '22:00');
  assert.equal(state.pending, 'older');
  const done = settlePlanningClose(state, true);
  assert.equal(advancePlanningClose(done, DAY, '22:31', '22:00').pending, null);
});

test('the close runs once when its minute is reached, and also when that minute is skipped', () => {
  const due = advancePlanningClose(idleAt('21:59'), DAY, '22:00', '22:00');
  assert.equal(due.pending, 'full');
  assert.equal(advancePlanningClose(settlePlanningClose(due, true), DAY, '22:01', '22:00').pending, null);
  assert.equal(advancePlanningClose(idleAt('21:59'), DAY, '22:01', '22:00').pending, 'full');
});

test('a new day makes up for a close missed around midnight', () => {
  assert.equal(advancePlanningClose(idleAt('23:58'), NEXT, '00:00', '23:59').pending, 'older');
  assert.equal(advancePlanningClose(idleAt('23:58'), NEXT, '00:01', '00:00').pending, 'full');
});

test('moving the setting to an hour already past closes nothing today', () => {
  assert.equal(advancePlanningClose(idleAt('20:00'), DAY, '20:01', '19:00').pending, null);
  assert.equal(advancePlanningClose(idleAt('20:00'), DAY, '20:01', '20:30').pending, null);
});

test('a failed close is retried, then left for the next day', () => {
  let state = advancePlanningClose(idleAt('21:59'), DAY, '22:00', '22:00');
  for (let i = 1; i < MAX_CLOSE_ATTEMPTS; i += 1) {
    state = advancePlanningClose(settlePlanningClose(state, false), DAY, `22:0${i}`, '22:00');
    assert.equal(state.pending, 'full', `attempt ${i + 1}`);
  }
  state = settlePlanningClose(state, false);
  assert.equal(state.pending, null);
  assert.equal(advancePlanningClose(state, NEXT, '00:00', '22:00').pending, 'older');
});
