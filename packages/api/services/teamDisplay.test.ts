import assert from 'node:assert/strict';
import test from 'node:test';
import { describeTeamSnapshot } from './teamDisplay.js';

const slot = (slotKey: string, label: string, slotFunction: string) =>
  ({ slotKey, label, slotFunction, countsOwnership: false, minMembers: 0, maxMembers: null, roleIds: [] });
const catalog = new Map<string, any>([
  ['standard', { key: 'standard', name: 'فريق قياسي', slots: [slot('supervisor', 'مشرف', 'lead'), slot('technician', 'فني', 'field'), slot('telemarketers', 'مسوقون', 'caller')] }],
  ['emergency', { key: 'emergency', name: 'فريق طوارئ', slots: [slot('technician', 'فني', 'lead'), slot('telemarketers', 'مسوقون', 'caller')] }],
  // The type as edited after booking: renamed, and one slot removed.
  ['type_hero', { key: 'type_hero', name: 'فريق الأبطال', slots: [slot('slot_chef', 'الطاهي', 'lead')] }],
]);
const names = new Map([[1, 'أحمد'], [2, 'سامر'], [3, 'ليلى'], [4, 'نور']]);

test('names frozen at booking win over the type as it is now (owner decision 2026-12-03)', () => {
  const view = describeTeamSnapshot({
    teamType: 'type_hero',
    teamTypeName: 'فريق سوبر هيرو',
    slots: [
      { slotKey: 'slot_helper', label: 'مساعد أيمن', slotFunction: 'field' },
      { slotKey: 'slot_chef', label: 'الشيف', slotFunction: 'lead' },
      { slotKey: 'slot_calls', label: 'التيلماركتيون', slotFunction: 'caller' },
    ],
    leadEmployeeId: 1,
    members: { slot_helper: [2, 3], slot_chef: [1], slot_calls: [4] },
  }, catalog, names);
  assert.equal(view?.typeName, 'فريق سوبر هيرو');
  assert.deepEqual(view?.slots.map(s => [s.label, s.slotFunction, s.members.map(m => m.name)]), [
    ['الشيف', 'lead', ['أحمد']],
    ['مساعد أيمن', 'field', ['سامر', 'ليلى']],
    ['التيلماركتيون', 'caller', ['نور']],
  ]);
  assert.equal(view?.lead?.name, 'أحمد');
});

test('a typed snapshot from before the freeze reads the type now; a removed slot is named by its function', () => {
  const view = describeTeamSnapshot({
    teamType: 'type_hero', leadEmployeeId: 1, members: { slot_chef: [1], slot_gone: [2] },
  }, catalog, names);
  assert.equal(view?.typeName, 'فريق الأبطال');
  assert.deepEqual(view?.slots.map(s => [s.label, s.members[0].name]), [['الطاهي', 'أحمد'], ['عضو ميداني', 'سامر']]);
});

test('the oldest snapshots read as the standard or emergency team, trainee included', () => {
  const standard = describeTeamSnapshot({ teamKey: 'team_1', supervisorEmployeeId: 1, technicianEmployeeId: 2, traineeEmployeeId: 3 }, catalog, names);
  assert.deepEqual(standard?.slots.map(s => [s.label, s.slotFunction]), [['مشرف', 'lead'], ['فني', 'field'], ['متدرّب', 'field']]);
  assert.equal(standard?.typeName, 'فريق قياسي');
  assert.equal(standard?.lead?.name, 'أحمد');
  const emergency = describeTeamSnapshot({ teamKey: 'solo_1', technicianEmployeeId: 2 }, catalog, names);
  assert.deepEqual(emergency?.slots.map(s => [s.label, s.slotFunction]), [['فني', 'lead']]);
  assert.equal(emergency?.lead?.name, 'سامر');
  assert.equal(describeTeamSnapshot(null, catalog, names), null);
});
