import test from 'node:test';
import assert from 'node:assert/strict';
import { decideTeamMove, planTeamMoves, teamKeysOfEmployee, type TeamMoveFacts } from './teamMove.js';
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
