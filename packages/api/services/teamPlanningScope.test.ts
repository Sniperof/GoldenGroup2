import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyRoleView, resolveTeam, type ScheduledTeam } from './daySchedule.js';
import { movedInEmployeeIds, planningLeadEmployeeId, planningOwnerEmployeeIds } from './teamPlanningScope.js';
import type { TeamType } from './teamTypes.js';

const SUPERVISOR = 11;
const TECHNICIAN = 22;
const CALLER = 33;

function standard(technicianOwns: boolean): TeamType {
  return {
    id: 1, key: 'standard', name: 'فريق قياسي', description: null, isSystem: true, isActive: true, sortOrder: 10, taskTypes: [],
    slots: [
      { slotKey: 'supervisor', label: 'مشرف', slotFunction: 'lead', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [2] },
      { slotKey: 'technician', label: 'فني', slotFunction: 'field', countsOwnership: technicianOwns, minMembers: 1, maxMembers: 1, roleIds: [4] },
      { slotKey: 'telemarketers', label: 'مسوقون', slotFunction: 'caller', countsOwnership: false, minMembers: 0, maxMembers: null, roleIds: [6] },
    ],
  };
}

const team: ScheduledTeam = {
  key: 'team_0',
  teamType: 'standard',
  members: { supervisor: [SUPERVISOR], technician: [TECHNICIAN], telemarketers: [CALLER] },
};

/** The owners resolveTeamPlanningScopeForTeam passes on, without the database. */
function ownersOf(scheduled: ScheduledTeam, type: TeamType): number[] {
  const resolved = resolveTeam(scheduled, type);
  const roles = legacyRoleView(resolved);
  return planningOwnerEmployeeIds({
    supervisor: roles.supervisor,
    technician: roles.technician,
    ownerEmployeeIds: resolved.ownerEmployeeIds,
    nonOwnerEmployeeIds: movedInEmployeeIds(resolved),
  });
}

test('F18: the technician owns only while their slot owns', () => {
  assert.deepEqual(ownersOf(team, standard(true)), [SUPERVISOR, TECHNICIAN]);
  // Unticking «زبائنه يدخلون الحمل» on the seeded slot takes effect.
  assert.deepEqual(ownersOf(team, standard(false)), [SUPERVISOR]);
});

test('callers never own, and a member who moved in today brings no clients (DEC-028 D4)', () => {
  assert.ok(!ownersOf(team, standard(true)).includes(CALLER));
  const movedIn: ScheduledTeam = { ...team, joinedAt: { [TECHNICIAN]: '2026-12-05T09:00:00Z' } };
  assert.deepEqual(ownersOf(movedIn, standard(true)), [SUPERVISOR]);
});

const emergency: TeamType = {
  id: 2, key: 'emergency', name: 'فريق طوارئ', description: null, isSystem: true, isActive: true, sortOrder: 20, taskTypes: ['emergency_maintenance'],
  slots: [
    { slotKey: 'technician', label: 'فني', slotFunction: 'lead', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [4] },
    { slotKey: 'telemarketers', label: 'مسوقون', slotFunction: 'caller', countsOwnership: false, minMembers: 0, maxMembers: null, roleIds: [6] },
  ],
};

/** The employee resolveTeamPlanningScopeForTeam hands to the device gate. */
function gateEmployeeOf(scheduled: ScheduledTeam, type: TeamType): number | null {
  const resolved = resolveTeam(scheduled, type);
  return planningLeadEmployeeId({ supervisor: legacyRoleView(resolved).supervisor, lead: resolved.leadEmployeeId });
}

test('device gate follows the team lead: the supervisor of a standard team', () => {
  assert.equal(gateEmployeeOf(team, standard(true)), SUPERVISOR);
});

test('device gate follows the team lead: a technician lead is not skipped (BUG 05)', () => {
  const emergencyTeam: ScheduledTeam = {
    key: 'solo_0', teamType: 'emergency', members: { technician: [TECHNICIAN], telemarketers: [CALLER] },
  };
  const resolved = resolveTeam(emergencyTeam, emergency);
  // The legacy view has no supervisor here — the gate used to fall open on it.
  assert.equal(legacyRoleView(resolved).supervisor, null);
  assert.equal(gateEmployeeOf(emergencyTeam, emergency), TECHNICIAN);
});

test('without a lead given the supervisor stands in for it', () => {
  assert.equal(planningLeadEmployeeId({ supervisor: SUPERVISOR }), SUPERVISOR);
  assert.equal(planningLeadEmployeeId({ supervisor: SUPERVISOR, lead: null }), null);
  assert.equal(planningLeadEmployeeId({}), null);
});

test('without an owner set the owners are the supervisor and the technician', () => {
  assert.deepEqual(planningOwnerEmployeeIds({ supervisor: SUPERVISOR, technician: TECHNICIAN }), [SUPERVISOR, TECHNICIAN]);
  assert.deepEqual(planningOwnerEmployeeIds({ supervisor: SUPERVISOR, technician: null, nonOwnerEmployeeIds: [SUPERVISOR] }), []);
});
