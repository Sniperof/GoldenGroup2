import assert from 'node:assert/strict';
import test from 'node:test';
import { SCOPE_SUPPORT_GROUPS, isScopeSupported } from '@golden-crm/shared';
import {
  SECTION_DEFS, activePreset, applyPreset, buildCatalog, changePageScope, closePage, diffGrants, dropKey, fitScope,
  fitGrants, grantKey, ineffectiveGrants, invalidGrants, isPageOpen, missingGates, openPage, pageScope, pageScopes, presetPlan, riskyChanges, scopeMismatch, setKeyScope,
  type Grants, type ScopeType,
} from './permissionPages.js';

const NARROW: Record<string, ScopeType[]> = {
  'clients.create': ['GLOBAL', 'BRANCH'], 'clients.delete': ['GLOBAL', 'BRANCH'], 'clients.ownership.view': ['GLOBAL', 'BRANCH'],
  'clients.activity_log.view': ['GLOBAL', 'BRANCH'], 'service_requests.view': ['GLOBAL', 'BRANCH'], 'service_requests.decide': ['GLOBAL'],
};
const keys = new Set<string>();
for (const page of SECTION_DEFS.flatMap(s => s.pages)) {
  page.gate?.forEach(k => keys.add(k));
  const lists = [page.variants, page.file ? [page.file] : [], page.tabs, page.daily, page.sensitive, page.props, page.legacy];
  for (const list of lists) list?.forEach(e => keys.add(e[0]));
}
const permissions = [...keys].map(key => ({
  key, displayName: key, allowedScopes: NARROW[key] ?? (['GLOBAL', 'BRANCH', 'ASSIGNED'] as ScopeType[]),
}));
const catalog = buildCatalog(permissions);
const page = (id: string) => catalog.pages.find(p => p.id === id)!;
const entry = (key: string) => catalog.entries.get(key)!;

test('page ids are unique and a key repeats across pages only when marked shared', () => {
  assert.equal(new Set(catalog.pages.map(p => p.id)).size, catalog.pages.length);
  const seen = new Set<string>();
  for (const e of catalog.pages.flatMap(p => p.entries)) {
    if (seen.has(e.key)) assert.ok(e.shared, `${e.key} repeats without being shared`);
    seen.add(e.key);
    if (e.requires) assert.ok(keys.has(e.requires), `${e.key} requires unknown ${e.requires}`);
  }
});

test('a key missing from the catalogue shows under «غير مصنّف»', () => {
  const c = buildCatalog([...permissions, { key: 'new.thing', displayName: 'شيء جديد', allowedScopes: ['GLOBAL'] }]);
  assert.deepEqual(c.pages.find(p => p.id === 'unmapped')!.entries.map(e => [e.key, e.label]), [['new.thing', 'شيء جديد']]);
  assert.equal(catalog.pages.some(p => p.id === 'unmapped'), false);
});

test('keys absent from the database are not offered', () => {
  const c = buildCatalog(permissions.filter(p => !p.key.startsWith('complaints.')));
  assert.equal(c.pages.some(p => p.id === 'complaints'), false);
});

test('opening the employees page grants both the menu key and the list key', () => {
  assert.deepEqual(missingGates(page('employees'), { 'employees.nav': 'BRANCH' }), ['employees.view_list']);
  assert.equal(isPageOpen(page('employees'), { 'employees.view_list': 'BRANCH' }), false);
  assert.deepEqual(openPage(catalog, {}, page('employees'), 'BRANCH'), { 'employees.nav': 'BRANCH', 'employees.view_list': 'BRANCH' });
});

test('dependencies follow in both directions', () => {
  const g = grantKey(catalog, {}, entry('clients.rating.edit'), 'ASSIGNED');
  assert.equal(g['clients.rating.view'], 'ASSIGNED');
  assert.equal(g['clients.view'], 'ASSIGNED');
  assert.deepEqual(dropKey(catalog, g, 'clients.view'), {});
});

test('form pickers are added when missing and never overwritten', () => {
  assert.equal(grantKey(catalog, {}, entry('clients.create'), 'ASSIGNED')['geo_units.lookup'], 'BRANCH');
  assert.equal(grantKey(catalog, { 'geo_units.lookup': 'GLOBAL' }, entry('clients.create'), 'BRANCH')['geo_units.lookup'], 'GLOBAL');
});

test('quick fill never widens past the page scope, except for new records', () => {
  const plan = presetPlan(catalog, page('clients'), 'full', 'ASSIGNED');
  assert.ok(plan.grant.some(e => e.key === 'clients.create'));
  assert.deepEqual(plan.skipped.map(e => e.key).sort(), [
    'clients.activity_log.view', 'clients.assignment.manage', 'clients.call_log.create', 'clients.contacts.edit',
    'clients.delete', 'clients.device_warranties.view', 'clients.ownership.view', 'clients.parts_stock.view', 'clients.pre_offers.view', 'clients.visits.view',
  ]);
  const g = applyPreset(catalog, {}, page('clients'), 'full', 'ASSIGNED');
  assert.equal(g['clients.delete'], undefined);
  assert.equal(activePreset(catalog, g, page('clients'), 'ASSIGNED'), 'full');
  const viewOnly = applyPreset(catalog, g, page('clients'), 'view', 'ASSIGNED');
  assert.equal(viewOnly['clients.edit'], undefined);
  assert.equal(activePreset(catalog, viewOnly, page('clients'), 'ASSIGNED'), 'view');
});

test('shared task keys survive closing or emptying one task page', () => {
  const g: Grants = { 'tasks.demo.view': 'BRANCH', 'tasks.create.device_demo': 'BRANCH', 'tasks.results.record': 'ASSIGNED' };
  assert.deepEqual(closePage(catalog, g, page('demo')), { 'tasks.results.record': 'ASSIGNED' });
  assert.equal(applyPreset(catalog, g, page('demo'), 'view', 'BRANCH')['tasks.results.record'], 'ASSIGNED');
});

test('the field team keeps carrying out its visits when the branch visits page is closed', () => {
  const before: Grants = {
    'field_visits.view': 'BRANCH', 'field_visits.edit': 'BRANCH', 'marketing_visits.update_result': 'ASSIGNED',
    'field_visits.reassign_team': 'BRANCH', 'field_visits.my_visits.view': 'ASSIGNED',
  };
  const after = closePage(catalog, before, page('field_visits'));
  assert.deepEqual(after, {
    'field_visits.edit': 'BRANCH', 'marketing_visits.update_result': 'ASSIGNED', 'field_visits.my_visits.view': 'ASSIGNED',
  });
  const mine = page('my_visits').entries.map(e => e.key);
  for (const key of ['field_visits.edit', 'marketing_visits.update_result', 'tasks.results.record']) assert.ok(mine.includes(key), key);
  const edit = page('my_visits').entries.find(e => e.key === 'field_visits.edit')!;
  assert.equal(grantKey(catalog, { 'field_visits.my_visits.view': 'ASSIGNED' }, edit, 'ASSIGNED')['field_visits.view'], undefined);
});

test('changing the page scope moves its keys but keeps deliberate exceptions', () => {
  const g: Grants = { 'clients.view_list': 'ASSIGNED', 'clients.edit': 'ASSIGNED', 'clients.create': 'BRANCH', 'clients.devices.view': 'BRANCH' };
  const wide = changePageScope(catalog, g, page('clients'), 'ASSIGNED', 'GLOBAL');
  assert.equal(wide['clients.edit'], 'GLOBAL');
  assert.equal(wide['clients.create'], 'GLOBAL');
  assert.equal(scopeMismatch(catalog, entry('clients.devices.view'), g, 'ASSIGNED'), 'wider');
  assert.equal(scopeMismatch(catalog, entry('clients.create'), g, 'ASSIGNED'), null);
  assert.equal(wide['clients.devices.view'], 'BRANCH');
});

test('stored grants outside the accepted scopes are reported, not rewritten', () => {
  const g: Grants = { 'service_requests.view': 'ASSIGNED', 'clients.view': 'ASSIGNED' };
  assert.deepEqual(invalidGrants(catalog, g), ['service_requests.view']);
  assert.equal(pageScope(catalog, page('service_requests'), g), 'ASSIGNED');
  assert.equal(fitScope(catalog, 'service_requests.view', 'ASSIGNED'), 'BRANCH');
});

test('review lists additions, removals and scope moves, and flags risky ones', () => {
  const before: Grants = { 'contracts.close': 'BRANCH', 'contracts.edit': 'BRANCH', 'contracts.create': 'BRANCH' };
  const after: Grants = { 'contracts.close': 'GLOBAL', 'contracts.edit': 'GLOBAL', 'contracts.delete': 'BRANCH' };
  assert.deepEqual(diffGrants(before, after), {
    added: ['contracts.delete'], removed: ['contracts.create'], rescoped: ['contracts.close', 'contracts.edit'],
  });
  assert.deepEqual(riskyChanges(catalog, before, after), ['contracts.delete', 'contracts.close']);
  assert.deepEqual(riskyChanges(catalog, after, before), []);
});

test('a single key takes the exact scope chosen for it', () => {
  const g = setKeyScope(catalog, { 'clients.view_list': 'ASSIGNED', 'clients.view': 'ASSIGNED' }, page('clients'), entry('clients.devices.view'), 'GLOBAL');
  assert.deepEqual(g, { 'clients.view_list': 'ASSIGNED', 'clients.view': 'ASSIGNED', 'clients.devices.view': 'GLOBAL' });
  assert.equal(setKeyScope(catalog, g, page('clients'), entry('clients.devices.view'), null)['clients.devices.view'], undefined);
  const demoOnly = { 'telemarketing.lists.view_device_demo': 'BRANCH' } as Grants;
  assert.deepEqual(setKeyScope(catalog, demoOnly, page('telemarketer'), entry('telemarketing.lists.view'), 'BRANCH'), { 'telemarketing.lists.view': 'BRANCH' });
});

test('the scope record and the page catalogue cover the same permissions', () => {
  const recorded = new Set(SCOPE_SUPPORT_GROUPS.flatMap(g => g.keys));
  assert.deepEqual([...keys].filter(k => !recorded.has(k)), []);
  assert.deepEqual([...recorded].filter(k => !keys.has(k)), []);
});

test('no page offers a scope its keys do not apply', () => {
  for (const p of catalog.pages) {
    assert.ok(pageScopes(catalog, p).length > 0, p.id);
    for (const e of p.entries) for (const s of catalog.scopesOf(e.key)) assert.ok(isScopeSupported(e.key, s), `${e.key} ${s}`);
  }
  assert.deepEqual(pageScopes(catalog, page('demo')), ['BRANCH', 'GLOBAL']);
  assert.deepEqual(pageScopes(catalog, page('clients')), ['ASSIGNED', 'BRANCH', 'GLOBAL']);
});

test('a stored scope that does nothing is reported apart from one that blocks saving, and can be corrected', () => {
  const g: Grants = { 'tasks.demo.view': 'ASSIGNED', 'clients.view_list': 'ASSIGNED', 'service_requests.view': 'ASSIGNED' };
  assert.deepEqual(ineffectiveGrants(catalog, g), ['tasks.demo.view']);
  assert.deepEqual(invalidGrants(catalog, g), ['service_requests.view']);
  assert.deepEqual(fitGrants(catalog, g, ['tasks.demo.view']), { ...g, 'tasks.demo.view': 'BRANCH' });
});
