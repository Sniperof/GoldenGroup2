import test from 'node:test';
import assert from 'node:assert/strict';
import { decideTeamMove, findChangedClosedTeam, freeSince, isCallerOnly, isNewTeamFor, planTeamMoves, teamKeysOfEmployee, type TeamMoveFacts } from './teamMove.js';
import type { ScheduledTeam } from './daySchedule.js';

const facts = (closed: string[], openVisits: Array<[number, number[]]> = []): TeamMoveFacts => ({
  closedTeamKeys: new Set(closed),
  openVisitIdsByEmployee: new Map(openVisits),
});
const team = (key: string, members: Record<string, number[]>): ScheduledTeam => ({ key, teamType: 'standard', members });
const plan = (merged: ScheduledTeam[], stored: ScheduledTeam[], f: TeamMoveFacts) =>
  planTeamMoves({ merged, stored, facts: f, employeeName: id => `#${id}`, teamLabel: key => key });

const teamA = team('team_0', { supervisor: [10], technician: [11] });

test('eligible only when every team of the day is closed and no visit is open', () => {
  assert.equal(decideTeamMove(11, ['team_0'], facts(['team_0'])).eligible, true);
  assert.deepEqual(decideTeamMove(11, ['team_0'], facts([])).blocks, [{ code: 'TEAM_PLAN_OPEN', teamKey: 'team_0' }]);
  assert.deepEqual(decideTeamMove(11, ['team_0'], facts(['team_0'], [[11, [7, 9]]])).blocks, [{ code: 'OPEN_VISITS', visitIds: [7, 9] }]);
  assert.deepEqual(decideTeamMove(11, [], facts([])).blocks, [{ code: 'NOT_SCHEDULED' }]);
});

test('teamKeysOfEmployee lists every team the employee sits in', () => {
  assert.deepEqual(teamKeysOfEmployee([teamA, team('team_3', { supervisor: [11] })], 11), ['team_0', 'team_3']);
});

test('joining a new team after the plan ended is allowed and recorded', () => {
  const newTeam = team('team_3', { supervisor: [11] });
  const result = plan([teamA, newTeam], [teamA], facts(['team_0']));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual([...result.repeatableEmployeeIds], [11]);
  assert.deepEqual(result.joins, [{ employeeId: 11, teamKey: 'team_3', fromTeamKeys: ['team_0'] }]);
});

test('joining is refused while the first plan is open or a visit is open', () => {
  const newTeam = team('team_3', { supervisor: [11] });
  const open = plan([teamA, newTeam], [teamA], facts([]));
  assert.equal(open.ok, false);
  if (!open.ok) assert.match(open.error, /فريق واحد لم تنتهِ خطته/);
  const busy = plan([teamA, newTeam], [teamA], facts(['team_0'], [[11, [42]]]));
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.match(busy.error, /#42/);
});

test('a placement already saved is not re-checked; chained moves follow the same rule', () => {
  const teamB = team('team_3', { supervisor: [11] });
  // re-saving the day after the move, with a visit now open in team B: still fine
  const resave = plan([teamA, teamB], [teamA, teamB], facts(['team_0'], [[11, [50]]]));
  assert.equal(resave.ok, true);
  // B ended too, C is new → allowed
  const teamC = team('team_4', { supervisor: [11] });
  const chained = plan([teamA, teamB, teamC], [teamA, teamB], facts(['team_0', 'team_3']));
  assert.equal(chained.ok, true);
  if (chained.ok) assert.deepEqual(chained.joins, [{ employeeId: 11, teamKey: 'team_4', fromTeamKeys: ['team_0', 'team_3'] }]);
});

test('adding a member to a team whose plan ended is refused', () => {
  const closedB = team('team_3', { supervisor: [12], technician: [11] });
  const result = plan([teamA, closedB], [teamA, team('team_3', { supervisor: [12] })], facts(['team_0', 'team_3']));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /خطته انتهت/);
});

test('D9: the current team is the one whose plan has not ended', async () => {
  const { pickCurrentTeamKey } = await import('./teamMove.js');
  assert.equal(pickCurrentTeamKey(['team_0', 'team_3'], new Set(['team_0'])), 'team_3');
  assert.equal(pickCurrentTeamKey(['team_0'], new Set()), 'team_0');
  assert.equal(pickCurrentTeamKey(['team_0', 'team_3'], new Set(['team_0', 'team_3'])), 'team_3');
  assert.equal(pickCurrentTeamKey([], new Set()), null);
});

test('D4: employees who moved in are read from the team join times', async () => {
  const { movedInEmployeeIds } = await import('./teamPlanningScope.js');
  assert.deepEqual(movedInEmployeeIds({ joinedAt: { '11': '2026-12-03T12:00:00.000Z' } }), [11]);
  assert.deepEqual(movedInEmployeeIds({}), []);
});

test('a team whose plan ended keeps its type and members for the day', () => {
  const closed = new Set(['team_0']);
  const a = team('team_0', { supervisor: [10], technician: [11] });
  const open = team('team_1', { supervisor: [12] });
  // unchanged (member order and join times do not count), or only open teams changed
  assert.equal(findChangedClosedTeam([a, open], [team('team_0', { technician: [11], supervisor: [10] }), team('team_1', { supervisor: [13] })], closed), null);
  assert.equal(findChangedClosedTeam([a], [{ ...a, joinedAt: { '10': '2026-12-04T08:00:00Z' } }], closed), null);
  // a member removed, a member added, the type changed, or the team deleted
  assert.equal(findChangedClosedTeam([a], [team('team_0', { supervisor: [10] })], closed), 'team_0');
  assert.equal(findChangedClosedTeam([a], [team('team_0', { supervisor: [10], technician: [11], telemarketers: [20] })], closed), 'team_0');
  assert.equal(findChangedClosedTeam([a], [{ ...a, teamType: 'emergency' }], closed), 'team_0');
  assert.equal(findChangedClosedTeam([a, open], [open], closed), 'team_0');
});

// DEC-029: a caller may serve the caller slots of several teams of the day.
const callerSlot = (_type: string, slotKey: string) => slotKey === 'telemarketers';
const planWithCallers = (merged: ScheduledTeam[], stored: ScheduledTeam[], f: TeamMoveFacts) =>
  planTeamMoves({ merged, stored, facts: f, employeeName: id => `#${id}`, teamLabel: key => key, isCallerSlot: callerSlot });

test('DEC-029: a caller sits in the caller slots of two open teams without a move', () => {
  const a = team('team_0', { supervisor: [10], technician: [11], telemarketers: [20] });
  const b = team('team_1', { supervisor: [12], technician: [13], telemarketers: [20, 21] });
  const result = planWithCallers([a, b], [a], facts([]));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual([...result.repeatableEmployeeIds], [20]);
  assert.deepEqual(result.joins, [], 'serving several teams is not a move');
  assert.equal(isCallerOnly([a, b], 20, callerSlot), true);
});

test('DEC-029: a team whose plan ended takes no new caller', () => {
  const a = team('team_0', { supervisor: [10], technician: [11], telemarketers: [20] });
  const b = team('team_1', { supervisor: [12], technician: [13] });
  const bWithCaller = team('team_1', { supervisor: [12], technician: [13], telemarketers: [20] });
  const result = planWithCallers([a, bWithCaller], [a, b], facts(['team_1']));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /خطته انتهت/);
});

test('DEC-029: a caller who also takes a field slot follows the move rules', () => {
  const a = team('team_0', { supervisor: [10], technician: [11], telemarketers: [20] });
  const b = team('team_1', { supervisor: [20] });
  assert.equal(isCallerOnly([a, b], 20, callerSlot), false);
  const result = planWithCallers([a, b], [a], facts([]));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /فريق واحد لم تنتهِ خطته/);
});

test('D1: a mover joins only a team created after their plan ended', () => {
  const closedAt = (pairs: Array<[string, string]>): TeamMoveFacts => ({
    ...facts(pairs.map(([key]) => key)),
    closedAtByKey: new Map(pairs),
  });
  const f = closedAt([['team_0', '2026-12-04T11:00:00.000Z']]);
  const withMover = (createdAt?: string): ScheduledTeam => ({
    key: 'team_2', teamType: 'standard', members: { supervisor: [12], technician: [11] }, ...(createdAt ? { createdAt } : {}),
  });
  const stored = (createdAt?: string): ScheduledTeam => ({
    key: 'team_2', teamType: 'standard', members: { supervisor: [12] }, ...(createdAt ? { createdAt } : {}),
  });

  // Planned since the morning (no creation time, or created before 11:00): refused.
  for (const created of [undefined, '2026-12-04T08:00:00.000Z']) {
    const result = plan([teamA, withMover(created)], [teamA, stored(created)], f);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /فريق جديد فقط/);
  }
  // Saved after the plan ended, or created in this same save: allowed.
  assert.equal(plan([teamA, withMover('2026-12-04T11:30:00.000Z')], [teamA, stored('2026-12-04T11:30:00.000Z')], f).ok, true);
  assert.equal(plan([teamA, withMover()], [teamA], f).ok, true);

  // Chained: free since the LATEST plan end of their teams.
  const teamB = team('team_3', { supervisor: [11] });
  const chainedFacts = closedAt([['team_0', '2026-12-04T11:00:00.000Z'], ['team_3', '2026-12-04T14:00:00.000Z']]);
  const teamC = (createdAt: string): ScheduledTeam => ({ key: 'team_4', teamType: 'standard', members: { supervisor: [13], technician: [11] }, createdAt });
  const storedC = (createdAt: string): ScheduledTeam => ({ key: 'team_4', teamType: 'standard', members: { supervisor: [13] }, createdAt });
  assert.equal(plan([teamA, teamB, teamC('2026-12-04T12:00:00.000Z')], [teamA, teamB, storedC('2026-12-04T12:00:00.000Z')], chainedFacts).ok, false);
  assert.equal(plan([teamA, teamB, teamC('2026-12-04T14:30:00.000Z')], [teamA, teamB, storedC('2026-12-04T14:30:00.000Z')], chainedFacts).ok, true);

  assert.equal(freeSince(['team_0', 'team_3'], chainedFacts), '2026-12-04T14:00:00.000Z');
  assert.equal(freeSince(['team_0'], facts(['team_0'])), null, 'no recorded end time: unknown');
  assert.equal(isNewTeamFor(undefined, false, null), true, 'a team first saved now is new');
});
