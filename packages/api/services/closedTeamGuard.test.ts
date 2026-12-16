import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOSED_TEAM_MESSAGE,
  CLOSED_TEAM_MOVED_MEMBER_MESSAGE,
  decideClosedTeamWork,
  isEmergencyOnly,
  movedAwayMemberIds,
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

test('movedAwayMemberIds counts only members who joined another team later', () => {
  const team = (key: string, members: Record<string, number[]>, joinedAt?: Record<string, string>) =>
    ({ key, teamType: 'standard', members, ...(joinedAt ? { joinedAt } : {}) });
  const teams = [
    team('team_0', { supervisor: [10], technician: [11] }),
    team('team_1', { supervisor: [12], technician: [13], telemarketers: [20] }),
    team('team_2', { supervisor: [14], technician: [11] }, { '11': '2026-12-04T10:00:00.000Z' }),
    team('team_3', { supervisor: [15], technician: [11] }, { '11': '2026-12-04T12:00:00.000Z' }),
    team('team_4', { supervisor: [16], telemarketers: [20] }),
  ];
  // #11 left team_0 for team_2, then team_2 for team_3.
  assert.deepEqual(movedAwayMemberIds(teams, 'team_0', [10, 11]), [11]);
  assert.deepEqual(movedAwayMemberIds(teams, 'team_2', [14, 11]), [11]);
  // team_3 is where #11 is now: moving IN does not count.
  assert.deepEqual(movedAwayMemberIds(teams, 'team_3', [15, 11]), []);
  // A caller shared across teams (DEC-029) has no join time: not a move.
  assert.deepEqual(movedAwayMemberIds(teams, 'team_1', [12, 13, 20]), []);
  assert.deepEqual(movedAwayMemberIds(teams, 'team_9', [11]), []);
});
