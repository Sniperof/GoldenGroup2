import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyGroupLevel,
  availableLevelsForScope,
  choiceItems,
  isChoiceGroup,
  nearestWiderScope,
  scopeExcludedPermissions,
  buildPermissionGroups,
  buildProfileWarnings,
  getActionLevel,
  getSectionKey,
  isFieldLookupGroup,
  mainGroupOf,
  pickGroupScope,
  readGroupState,
  type LadderPermission,
  type ScopeType,
} from './permissionLadder.js';

const ALL: ScopeType[] = ['GLOBAL', 'BRANCH', 'ASSIGNED'];

function perm(id: number, module: string, subModule: string, action: string, allowedScopes: ScopeType[] = ALL): LadderPermission {
  return { id, key: `${module}.${subModule}.${action}`, module, subModule, action, allowedScopes, displayOrder: id };
}

const clients = [
  perm(1, 'clients', 'clients', 'view_list'),
  perm(2, 'clients', 'clients', 'view'),
  perm(3, 'clients', 'clients', 'create', ['GLOBAL', 'BRANCH']),
  perm(4, 'clients', 'clients', 'edit'),
  perm(5, 'clients', 'clients', 'delete', ['GLOBAL', 'BRANCH']),
  perm(6, 'clients', 'clients', 'can_be_assigned'),
  perm(7, 'clients', 'profile_call_log', 'view'),
  perm(8, 'clients', 'profile_call_log', 'edit'),
];

test('derives ladder levels from the action name', () => {
  for (const a of ['view', 'view_list', 'view_detail', 'lookup', 'task_lookup', 'manager_lookup', 'nav', 'view_device_demo']) {
    assert.equal(getActionLevel(a), 1, a);
  }
  for (const a of ['create', 'create_delivery_task', 'edit', 'edit_notes', 'record_result', 'update_result', 'add_trainees', 'link_visit', 'book', 'schedule', 'change_status', 'start', 'start_processing', 'complete', 'send', 'request_information', 'generate', 'triage', 'escalate', 'withdraw', 'cooldown_unlock']) {
    assert.equal(getActionLevel(a), 2, a);
  }
  for (const a of ['manage', 'delete', 'archive', 'decide', 'approve_delivery', 'reject', 'cancel', 'close', 'reopen', 'reopen_closed', 'reverse', 'override_active_emergency', 'suspend', 'resume_processing', 'reactivate', 'bulk_activate', 'assign_handler', 'assignment_manage', 'reassign_team', 'transfer_branch', 'publish_update', 'hire', 'resolve_escalation', 'verify_condition', 'review', 'review_duplicates', 'delivery_suspension_manage', 'abuse', 'duplicates', 'manual_delivery']) {
    assert.equal(getActionLevel(a), 3, a);
  }
  for (const a of ['export', 'download', 'can_be_assigned', 'appear', 'be_trainer', 'direct_manager_eligible', 'direct_manager_branch_fallback', 'something_new', '']) {
    assert.equal(getActionLevel(a), null, a);
  }
});

test('places modules under the 8 sections with system as the fallback', () => {
  assert.equal(getSectionKey('clients'), 'customers');
  assert.equal(getSectionKey('open_tasks'), 'operations');
  assert.equal(getSectionKey('golden_warranty'), 'devices');
  assert.equal(getSectionKey('complaints'), 'requests');
  assert.equal(getSectionKey('jobs'), 'people');
  assert.equal(getSectionKey('reports'), 'reports');
  assert.equal(getSectionKey('admin'), 'system');
  assert.equal(getSectionKey('brand_new_module'), 'system');
});

test('groups keys by module/sub_module with extras apart', () => {
  const groups = buildPermissionGroups(clients);
  const main = groups.find(g => g.id === 'clients/clients')!;
  assert.deepEqual(main.levels[1].map(p => p.id), [1, 2]);
  assert.deepEqual(main.levels[2].map(p => p.id), [3, 4]);
  assert.deepEqual(main.levels[3].map(p => p.id), [5]);
  assert.deepEqual(main.extras.map(p => p.id), [6]);
});

test('a higher level grants every lower level and removes higher keys', () => {
  const [main] = buildPermissionGroups(clients);
  const manage = applyGroupLevel(main, new Map(), 3, 'BRANCH');
  assert.deepEqual([...manage.assigned.keys()].sort(), [1, 2, 3, 4, 5]);
  const view = applyGroupLevel(main, manage.assigned, 1, 'BRANCH');
  assert.deepEqual([...view.assigned.keys()].sort(), [1, 2]);
  assert.deepEqual(readGroupState(main, view.assigned), { kind: 'level', level: 1, scope: 'BRANCH', plus: [], exceptions: [] });
  const none = applyGroupLevel(main, view.assigned, 0, 'BRANCH');
  assert.equal(none.assigned.size, 0);
});

test('keys that refuse the scope are skipped, and the level still reads back', () => {
  const [main] = buildPermissionGroups(clients);
  assert.deepEqual(availableLevelsForScope(main, 'ASSIGNED'), [1, 2]);
  assert.deepEqual(availableLevelsForScope(main, 'BRANCH'), [1, 2, 3]);
  const { assigned, skipped } = applyGroupLevel(main, new Map(), 2, 'ASSIGNED');
  assert.deepEqual(skipped.map(p => p.id), [3]);
  assert.deepEqual([...assigned.keys()].sort(), [1, 2, 4]);
  assert.deepEqual(readGroupState(main, assigned), { kind: 'level', level: 2, scope: 'ASSIGNED', plus: [], exceptions: [] });
  const warnings = buildProfileWarnings(buildPermissionGroups(clients), assigned);
  const excluded = warnings.find(w => w.kind === 'scope_excluded');
  assert.ok(excluded && excluded.kind === 'scope_excluded');
  assert.deepEqual(excluded.permissions.map(p => p.id), [3]);
});

test('grants that fit no level read as custom and are left alone', () => {
  const groups = buildPermissionGroups(clients);
  const [main] = groups;
  const editWithoutView = new Map<number, ScopeType>([[4, 'BRANCH']]);
  assert.deepEqual(readGroupState(main, editWithoutView), { kind: 'custom' });
  const mixedScopes = new Map<number, ScopeType>([[1, 'BRANCH'], [2, 'GLOBAL']]);
  assert.deepEqual(readGroupState(main, mixedScopes), { kind: 'custom' });
  const warnings = buildProfileWarnings(groups, editWithoutView);
  assert.ok(warnings.some(w => w.kind === 'custom' && w.groups[0].id === 'clients/clients'));
});

test('extras do not change the level and follow the group scope', () => {
  const [main] = buildPermissionGroups(clients);
  const start = new Map<number, ScopeType>([[1, 'BRANCH'], [2, 'BRANCH'], [6, 'BRANCH']]);
  assert.deepEqual(readGroupState(main, start), { kind: 'level', level: 1, scope: 'BRANCH', plus: [], exceptions: [] });
  const widened = applyGroupLevel(main, start, 1, 'GLOBAL').assigned;
  assert.equal(widened.get(6), 'GLOBAL');
});

test('warns when a group is used without its main group or wider than it', () => {
  const groups = buildPermissionGroups(clients);
  const callLogOnly = new Map<number, ScopeType>([[7, 'BRANCH'], [8, 'BRANCH']]);
  assert.ok(buildProfileWarnings(groups, callLogOnly).some(w => w.kind === 'without_main' && w.group.id === 'clients/profile_call_log'));
  const wider = new Map<number, ScopeType>([[1, 'BRANCH'], [2, 'BRANCH'], [7, 'GLOBAL']]);
  assert.ok(buildProfileWarnings(groups, wider).some(w => w.kind === 'wider_than_main'));
});

test('field-lookup groups and modules without a same-named group raise no main-group warning', () => {
  const perms = [
    perm(1, 'employees', 'navigation', 'nav', ['GLOBAL', 'BRANCH']),
    perm(2, 'employees', 'lookups', 'lookup'),
    perm(3, 'employees', 'lookups', 'manager_lookup'),
    perm(4, 'employees', 'lookups', 'direct_manager_eligible'),
    perm(5, 'geo', 'geography', 'view', ['GLOBAL', 'BRANCH']),
    perm(6, 'geo', 'geo_units', 'lookup'),
    perm(7, 'devices', 'navigation', 'nav'),
    perm(8, 'devices', 'discounts', 'view', ['GLOBAL', 'ASSIGNED']),
    perm(9, 'clients', 'clients', 'view'),
    perm(10, 'clients', 'lookups', 'lookup'),
  ];
  const groups = buildPermissionGroups(perms);
  assert.ok(isFieldLookupGroup(groups.find(g => g.id === 'employees/lookups')!));
  assert.equal(mainGroupOf(groups, 'devices'), undefined);
  assert.equal(mainGroupOf(groups, 'clients')?.id, 'clients/clients');
  const assigned = new Map<number, ScopeType>([
    [2, 'BRANCH'], [3, 'BRANCH'], [6, 'BRANCH'], [7, 'BRANCH'], [8, 'GLOBAL'], [9, 'ASSIGNED'], [10, 'GLOBAL'],
  ]);
  assert.deepEqual(buildProfileWarnings(groups, assigned), []);
});

test('picks the default scope when allowed, otherwise the narrowest allowed', () => {
  const [main] = buildPermissionGroups([perm(1, 'admin', 'roles', 'view', ['GLOBAL'])]);
  assert.equal(pickGroupScope(main, 'BRANCH'), 'GLOBAL');
  const [mixed] = buildPermissionGroups([perm(1, 'x', 'y', 'view', ['GLOBAL', 'BRANCH'])]);
  assert.equal(pickGroupScope(mixed, 'ASSIGNED'), 'BRANCH');
});

test('reads a complete level plus extra keys above it («درجة + إضافات»)', () => {
  const groups = buildPermissionGroups(clients);
  const callLog = groups.find(g => g.id === 'clients/profile_call_log')!;
  const withCreate = buildPermissionGroups([
    ...clients,
    perm(9, 'clients', 'profile_call_log', 'create'),
  ]).find(g => g.id === 'clients/profile_call_log')!;
  const state = readGroupState(withCreate, new Map<number, ScopeType>([[7, 'ASSIGNED'], [9, 'ASSIGNED']]));
  assert.equal(state.kind, 'level');
  assert.ok(state.kind === 'level');
  assert.equal(state.level, 1);
  assert.deepEqual(state.plus.map(p => p.id), [9]);
  const full = readGroupState(callLog, new Map<number, ScopeType>([[7, 'BRANCH'], [8, 'BRANCH']]));
  assert.ok(full.kind === 'level' && full.level === 2 && full.plus.length === 0);
});

test('a refused key granted at its nearest wider scope is an explicit exception, kept by applyGroupLevel', () => {
  const [main] = buildPermissionGroups(clients);
  assert.equal(nearestWiderScope(main.levels[2][0], 'ASSIGNED'), 'BRANCH');
  const assigned = new Map<number, ScopeType>([[1, 'ASSIGNED'], [2, 'ASSIGNED'], [3, 'BRANCH'], [4, 'ASSIGNED']]);
  const state = readGroupState(main, assigned);
  assert.ok(state.kind === 'level');
  assert.equal(state.level, 2);
  assert.equal(state.scope, 'ASSIGNED');
  assert.deepEqual(state.exceptions.map(p => p.id), [3]);
  assert.deepEqual(scopeExcludedPermissions(main, state, assigned), []);
  const reapplied = applyGroupLevel(main, assigned, 2, 'ASSIGNED');
  assert.equal(reapplied.assigned.get(3), 'BRANCH');
  assert.deepEqual(reapplied.skipped, []);
  const wrongScope = new Map<number, ScopeType>([[1, 'ASSIGNED'], [2, 'ASSIGNED'], [3, 'GLOBAL'], [4, 'ASSIGNED']]);
  assert.deepEqual(readGroupState(main, wrongScope), { kind: 'custom' });
});

test('groups repeating an action are choice groups with items per report or per key', () => {
  const reportPerms = [
    perm(1, 'reports', 'performance', 'view'),
    perm(2, 'reports', 'performance', 'export'),
    perm(3, 'reports', 'performance', 'view'),
    perm(4, 'reports', 'performance', 'export'),
  ];
  reportPerms[0].key = 'reports.performance.sales.view';
  reportPerms[1].key = 'reports.performance.sales.export';
  reportPerms[2].key = 'reports.performance.calls.view';
  reportPerms[3].key = 'reports.performance.calls.export';
  const [reports] = buildPermissionGroups(reportPerms);
  assert.ok(isChoiceGroup(reports));
  assert.deepEqual(choiceItems(reports).map(i => i.keys.map(p => p.id)), [[1, 2], [3, 4]]);
  const tasks = buildPermissionGroups([
    { ...perm(5, 'tasks', 'task_creation', 'create'), key: 'tasks.create.a' },
    { ...perm(6, 'tasks', 'task_creation', 'create'), key: 'tasks.create.b' },
    { ...perm(7, 'tasks', 'task_creation', 'create'), key: 'emergency_tickets.create' },
  ])[0];
  assert.deepEqual(choiceItems(tasks).map(i => i.id), ['tasks.create.a', 'tasks.create.b', 'emergency_tickets.create']);
  const state = readGroupState(tasks, new Map<number, ScopeType>([[6, 'BRANCH']]));
  assert.ok(state.kind === 'choices' && state.total === 3 && state.granted[0].id === 6);
  assert.equal(isChoiceGroup(buildPermissionGroups(clients)[0]), false);
});
