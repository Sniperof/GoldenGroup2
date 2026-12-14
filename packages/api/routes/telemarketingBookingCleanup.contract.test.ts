import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const openTasks = read('./openTasks.ts');
const telemarketing = read('./telemarketing.ts');
const migration = read('../../../migrations/532_telemarketing_legacy_cleanup.sql');

// DEC-034 D3 — direct booking: everything inside the booking transaction.
test('direct booking closes the target and books the cards inside bookVisit', () => {
  const start = openTasks.indexOf("router.post('/:id/schedule-from-expected'");
  const handler = openTasks.slice(start, openTasks.indexOf('\n});', start));
  assert.ok(start >= 0);
  assert.match(handler, /contactTargetClosure: \{/);
  assert.match(handler, /taskListItemIds:/);
  assert.match(handler, /clientWaterSource:/);
  // Nothing is written after the visit is committed.
  const afterBooking = handler.slice(handler.indexOf('const result = await bookVisit('));
  assert.doesNotMatch(afterBooking, /pool\.query\(/);
  assert.doesNotMatch(afterBooking, /UPDATE contact_targets|UPDATE telemarketing_task_list_items/);
});

// DEC-034 D7 — the retired booking route is gone.
test('the old POST /telemarketing/appointments route is removed', () => {
  assert.doesNotMatch(telemarketing, /router\.post\('\/appointments'/);
  assert.doesNotMatch(telemarketing, /\/api\/telemarketing\/appointments:/);
});

// DEC-034 D5/D6 — migration 532.
test('migration 532 removes the four unused keys with their grants', () => {
  for (const key of [
    'telemarketing.appointments.create',
    'telemarketing.appointments.view',
    'telemarketing.calls.view_history',
    'telemarketing.targets.view',
  ]) {
    assert.ok(migration.includes(`'${key}'`), key);
  }
  assert.match(migration, /DELETE FROM public\.role_permission_grants/);
  assert.match(migration, /DELETE FROM public\.role_permissions/);
  assert.match(migration, /DELETE FROM public\.permissions/);
  // The live booking key stays.
  assert.doesNotMatch(migration, /'telemarketing\.appointments\.book'/);
});

test('migration 532 archives telemarketing_appointments by renaming it', () => {
  assert.match(migration, /RENAME TO _archived_telemarketing_appointments/);
  assert.doesNotMatch(migration, /DROP TABLE/);
});

test('no route checks a removed key', () => {
  for (const source of [openTasks, telemarketing]) {
    assert.doesNotMatch(source, /telemarketing\.(appointments\.create|appointments\.view'|calls\.view_history|targets\.view)/);
  }
});
