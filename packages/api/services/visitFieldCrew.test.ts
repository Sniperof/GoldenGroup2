import assert from 'node:assert/strict';
import test from 'node:test';
import { describeTeamSnapshot } from './teamDisplay.js';
import { defaultRepairerId, fieldCrewMembers } from './visitFieldCrew.js';

// DEF-048: «الفني الذي أصلح» = the visit's field crew; callers left out.

const slot = (slotKey: string, label: string, slotFunction: string) =>
  ({ slotKey, label, slotFunction, countsOwnership: false, minMembers: 0, maxMembers: null, roleIds: [] });
const catalog = new Map<string, any>([
  ['standard', { key: 'standard', name: 'فريق قياسي', slots: [slot('supervisor', 'مشرف', 'lead'), slot('technician', 'فني', 'field'), slot('telemarketers', 'مسوقون', 'caller')] }],
  ['emergency', { key: 'emergency', name: 'فريق طوارئ', slots: [slot('technician', 'فني', 'lead'), slot('telemarketers', 'مسوقون', 'caller')] }],
  ['type_custom', { key: 'type_custom', name: 'فريق مخصص', slots: [
    slot('slot_lead', 'مشرفة خدمة الزبائن', 'lead'),
    slot('slot_field', 'المرافقون الميدانيون', 'field'),
    slot('slot_calls', 'التواصل هاتفيا', 'caller'),
  ] }],
]);
const names = new Map([[1, 'رنيم'], [2, 'أكرم'], [3, 'سامر'], [4, 'نور']]);
const crewOf = (snapshot: any) => fieldCrewMembers(describeTeamSnapshot(snapshot, catalog, names));

test('custom team: lead and field members, no callers; default = first field member', () => {
  const members = crewOf({
    teamType: 'type_custom',
    leadEmployeeId: 1,
    members: { slot_lead: [1], slot_field: [2, 3], slot_calls: [4] },
  });
  assert.deepEqual(members.map(m => [m.id, m.slotLabel, m.isLead]), [
    [1, 'مشرفة خدمة الزبائن', true],
    [2, 'المرافقون الميدانيون', false],
    [3, 'المرافقون الميدانيون', false],
  ]);
  assert.equal(defaultRepairerId(members), 2);
});

test('legacy standard snapshot: default = the technician slot', () => {
  const members = crewOf({ supervisorEmployeeId: 1, technicianEmployeeId: 2, telemarketerEmployeeIds: [4] });
  assert.deepEqual(members.map(m => m.id), [1, 2]);
  assert.equal(defaultRepairerId(members), 2);
});

test('emergency team: the technician leads and is the default', () => {
  const members = crewOf({ teamKey: 'solo_1', technicianEmployeeId: 2, telemarketerEmployeeIds: [4] });
  assert.deepEqual(members.map(m => m.id), [2]);
  assert.equal(defaultRepairerId(members), 2);
});

test('a lead alone is the default; no crew, no default', () => {
  const alone = crewOf({ teamType: 'type_custom', leadEmployeeId: 1, members: { slot_lead: [1] } });
  assert.equal(defaultRepairerId(alone), 1);
  assert.equal(defaultRepairerId(crewOf(null)), null);
});
