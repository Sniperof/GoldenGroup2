import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOSED_TEAM_MESSAGE,
  CLOSED_TEAM_MOVED_MEMBER_MESSAGE,
  decideClosedTeamWork,
  isEmergencyOnly,
} from './closedTeamGuard.js';

test('an open team takes any work', () => {
  assert.equal(decideClosedTeamWork({ closed: false, taskTypes: ['device_demo'], movedMemberIds: [] }), null);
});

test('a closed team takes no new work', () => {
  assert.equal(decideClosedTeamWork({ closed: true, taskTypes: ['device_demo'], movedMemberIds: [] }), CLOSED_TEAM_MESSAGE);
  assert.equal(decideClosedTeamWork({ closed: true, taskTypes: [], movedMemberIds: [] }), CLOSED_TEAM_MESSAGE);
  assert.equal(
    decideClosedTeamWork({ closed: true, taskTypes: ['emergency_maintenance', 'installment_collection'], movedMemberIds: [] }),
    CLOSED_TEAM_MESSAGE,
  );
});

test('emergency maintenance is the exception, unless a member moved away', () => {
  assert.equal(decideClosedTeamWork({ closed: true, taskTypes: ['emergency_maintenance'], movedMemberIds: [] }), null);
  assert.equal(
    decideClosedTeamWork({ closed: true, taskTypes: ['emergency_maintenance'], movedMemberIds: [11] }),
    CLOSED_TEAM_MOVED_MEMBER_MESSAGE,
  );
});

test('isEmergencyOnly needs at least one task and only emergency tasks', () => {
  assert.equal(isEmergencyOnly([]), false);
  assert.equal(isEmergencyOnly(['emergency_maintenance']), true);
  assert.equal(isEmergencyOnly(['emergency_maintenance', 'device_demo']), false);
});
