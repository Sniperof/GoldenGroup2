import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const route = readFileSync(new URL('./telemarketing.ts', import.meta.url), 'utf8');
const workspace = readFileSync(
  new URL('../../web/src/pages/TelemarketerWorkspace.tsx', import.meta.url),
  'utf8',
);
const api = readFileSync(new URL('../../web/src/lib/api.ts', import.meta.url), 'utf8');

const endpoint = route.slice(
  route.indexOf("'/task-lists/:taskListId/items/:itemId/client-details'"),
  route.indexOf("'/task-lists/:taskListId/clients'"),
);
const listClientsEndpoint = route.slice(
  route.indexOf("'/task-lists/:taskListId/clients'"),
  route.indexOf('// LEGACY endpoint'),
);
const batchTargetsEndpoint = route.slice(
  route.indexOf("router.get('/customers/all-targets-today'"),
  route.indexOf('/api/telemarketing/call-logs:'),
);

test('contextual client details require a list permission and the saved task-list subject', () => {
  assert.match(endpoint, /requirePermission\('telemarketing\.lists\.view', 'telemarketing\.lists\.view_device_demo'\)/);
  assert.match(endpoint, /verifyTaskListAccess\(req, res, taskListId, \{ allowClosed: true \}\)/);
  assert.match(endpoint, /loadTaskListItem\(pool, taskListId, itemId\)/);
  assert.match(endpoint, /item\.entity_type !== 'client'/);
});

test('restricted supervisors cannot pivot from an allowed row to another client', () => {
  assert.match(endpoint, /sibling\.task_list_id = \$1/);
  assert.match(endpoint, /sibling\.entity_id = \$2/);
  assert.match(endpoint, /task\.task_type = 'device_demo'/);
  assert.match(endpoint, /WHERE c\.id = \$1 AND c\.branch_id = \$2/);
});

test('list clients use the same contextual guards, scoped to the list items and its branch', () => {
  assert.ok(listClientsEndpoint.length > 0);
  assert.match(listClientsEndpoint, /requirePermission\('telemarketing\.lists\.view', 'telemarketing\.lists\.view_device_demo'\)/);
  assert.match(listClientsEndpoint, /verifyTaskListAccess\(req, res, taskListId, \{ allowClosed: true \}\)/);
  assert.match(listClientsEndpoint, /WHERE c\.branch_id = \$2/);
  assert.match(listClientsEndpoint, /item\.task_list_id = \$1/);
  assert.match(listClientsEndpoint, /item\.entity_type = 'client'/);
  // device_demo-restricted supervisors only get clients that have a device_demo row on the list.
  assert.match(listClientsEndpoint, /getTelemarketingTaskTypeScope\(req\.authContext\) === 'device_demo'/);
  assert.match(listClientsEndpoint, /task\.task_type = 'device_demo'/);
});

test('batch cross-team targets keep the branch scope and cap the batch', () => {
  assert.ok(batchTargetsEndpoint.length > 0);
  assert.match(batchTargetsEndpoint, /requirePermission\('telemarketing\.lists\.view', 'telemarketing\.lists\.view_device_demo'\)/);
  assert.match(batchTargetsEndpoint, /branchId == null/);
  assert.match(batchTargetsEndpoint, /MAX_BATCH_TARGET_CLIENTS/);
  assert.match(route, /ct\.branch_id = \$1\s+AND ct\.target_type = 'client'\s+AND ct\.target_id = ANY\(\$2::int\[\]\)/);
});

test('workspace never loads branch-wide clients, contracts or maintenance requests', () => {
  assert.doesNotMatch(workspace, /useClientStore|loadClients\(/);
  assert.doesNotMatch(workspace, /api\.contracts\.list\(\)/);
  assert.doesNotMatch(workspace, /api\.maintenanceRequests\./);
  assert.match(workspace, /api\.telemarketing\.taskListClients\(activeTaskListId\)/);
  assert.doesNotMatch(workspace, /api\.(contracts\.list|fieldVisits\.list|openTasks\.get)/);
  assert.match(workspace, /<ProfileTabsBar tabs=\{tabs\}/);
  assert.match(workspace, /<ContactReadContext.Provider value=\{contact\}/);
  assert.match(workspace, /<LifecycleTab clientId=/);
  assert.match(workspace, /api\.contactView<ContactTask\[\]>\(contact, 'tasks'/);
  // One cross-team request per board, not one per client.
  assert.match(workspace, /api\.telemarketing\.customersTargetsToday\(clientIds, date\)/);
  assert.doesNotMatch(workspace, /api\.telemarketing\.customerTargetsToday\(/);
});

test('workspace loads the selected client through its task-list item context', () => {
  assert.match(api, /clientDetails: \(taskListId: string, itemId: string\)/);
  assert.match(workspace, /api\.telemarketing\.clientDetails\(activeTaskList\.id, selectedCustomer\.primaryItem\.id\)/);
  assert.doesNotMatch(
    workspace.slice(workspace.indexOf('const listedSelectedClient'), workspace.indexOf('const updateWorkspaceClient')),
    /api\.clients\.get/,
  );
});

test('the visits tab of a call-list contact has its own permission and stays in the list branch', () => {
  assert.match(endpoint, /visits: \['clients\.visits\.view','field_visits\.view'\]\.some\(scope\.can\)/);
  const visits = readFileSync(new URL('./fieldVisits.ts', import.meta.url), 'utf8');
  const list = visits.slice(visits.indexOf("router.get('/', requirePermission('clients.visits.view'"), visits.indexOf("router.get('/my-visits'"));
  assert.match(list, /contactScope\(req, res, clientId \?\? 0, \['clients\.visits\.view', 'field_visits\.view'\]\);\s+if \(scope === false\) return;/);
  assert.match(list, /if \(scope\) \{\s+conditions\.push\(`fv\.branch_id = \$\$\{idx\+\+\}`\);\s+params\.push\(scope\.branchId\);/);
  assert.match(workspace, /activeTab === 'visits'/);
});
