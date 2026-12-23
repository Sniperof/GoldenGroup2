import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const scope = readFileSync(new URL('./telemarketingScope.ts', import.meta.url), 'utf8');
const route = readFileSync(new URL('../routes/telemarketing.ts', import.meta.url), 'utf8');
const workspace = readFileSync(
  new URL('../../web/src/pages/TelemarketerWorkspace.tsx', import.meta.url),
  'utf8',
);

test('task-list subject access depends on permission context and saved team membership, not employee role text', () => {
  const accessFunction = scope.slice(
    scope.indexOf('export async function canAccessTaskList'),
    scope.indexOf('export async function canGenerateForTeam'),
  );
  assert.doesNotMatch(accessFunction, /getCurrentEmployeeRole|employeeRole/);
  assert.match(accessFunction, /telemarketing\.lists\.view_device_demo/);
  assert.match(accessFunction, /isEmployeeSupervisorInTeam\(employeeId, team\)/);
  assert.match(accessFunction, /return isEmployeeTelemarketerInTeam\(employeeId, team\);/);
});

test('snapshot computes accessible teams from membership and returns team options', () => {
  assert.doesNotMatch(route, /getCurrentEmployeeRole/);
  assert.match(route, /isEmployeeSupervisorInTeam\(employeeId, team\) \|\| isEmployeeTelemarketerInTeam\(employeeId, team\)/);
  assert.match(route, /availableTeams/);
});

test('DEC-028: a caller placed after the list was generated sees it, because access reads the saved schedule each time', () => {
  // A list stores no callers; who calls for it is the team's caller slots on
  // the list's day as saved now, not as they were at generation.
  const accessFunction = scope.slice(
    scope.indexOf('export async function canAccessTaskList'),
    scope.indexOf('export async function canGenerateForTeam'),
  );
  assert.match(accessFunction, /loadDaySchedule\(taskList\.date\)/);
  assert.match(route, /const schedule = await loadDaySchedule\(dateToCheck\);/);
});

test('F15: a team with no caller opens its lists to no branch-wide pool of callers', () => {
  // Removed 2026-12-05 by the product owner: the pool came from the stale
  // employees.role label, so real callers never got it and stale labels did.
  for (const source of [scope, route]) {
    assert.doesNotMatch(source, /getTeamTelemarketerAccessEmployeeIds/);
    assert.doesNotMatch(source, /e\.role\s*=\s*'telemarketer'/);
  }
});

test('telemarketer workspace no longer reads the planning-management schedule endpoint', () => {
  assert.doesNotMatch(workspace, /api\.schedules\.get/);
  assert.match(workspace, /availableTeams:\s*snapshotTeams[^}]*\bloadData\b[^}]*\}\s*=\s*useTelemarketingStore\(\)/);
  assert.match(workspace, /const hasPlanSnapshot\s*=\s*loadedPlanKey === planKey/);
  assert.match(workspace, /const availableTeams\s*=\s*hasPlanSnapshot \? snapshotTeams : EMPTY_TEAMS/);
});
