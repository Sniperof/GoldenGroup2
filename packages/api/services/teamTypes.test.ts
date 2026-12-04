import test from 'node:test';
import assert from 'node:assert/strict';
import { TeamTypeError, checkLegacySlotKeys, checkTeamTypeUpdate, normalizeTeamTypeInput, type TeamType } from './teamTypes.js';

const collectionTeam = {
  name: 'فريق تحصيل',
  slots: [
    { slotKey: 'collector', label: 'محصّل', slotFunction: 'lead', roleIds: [7, 3] },
    { label: 'سائق', slotFunction: 'field', countsOwnership: false, minMembers: 0, maxMembers: 1, roleIds: [9] },
    { label: 'مسوقون', slotFunction: 'caller', countsOwnership: true, maxMembers: '', roleIds: [6] },
  ],
  taskTypes: ['installment_collection', 'gift_delivery', 'installment_collection'],
};

function rejects(raw: unknown, pattern: RegExp) {
  assert.throws(() => normalizeTeamTypeInput(raw), (err: unknown) =>
    err instanceof TeamTypeError && pattern.test(err.message));
}

test('a valid type is normalized: lead forced to one owning member, callers never own', () => {
  const input = normalizeTeamTypeInput(collectionTeam);
  const [lead, driver, callers] = input.slots;
  assert.deepEqual(
    { ...lead, slotKey: undefined },
    { slotKey: undefined, label: 'محصّل', slotFunction: 'lead', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [3, 7] },
  );
  assert.equal(lead!.slotKey, 'collector');
  assert.match(driver!.slotKey, /^slot_[0-9a-f]{8}$/);
  assert.equal(driver!.maxMembers, 1);
  assert.equal(callers!.countsOwnership, false);
  assert.equal(callers!.maxMembers, null);
  assert.deepEqual(input.taskTypes, ['gift_delivery', 'installment_collection']);
});

test('exactly one lead slot is required', () => {
  rejects({ ...collectionTeam, slots: collectionTeam.slots.slice(1) }, /خانة رئيس واحدة/);
  rejects({ ...collectionTeam, slots: [...collectionTeam.slots, { label: 'رئيس 2', slotFunction: 'lead', roleIds: [1] }] }, /خانة رئيس واحدة/);
});

test('every slot accepts at least one role and has a unique label', () => {
  rejects({ ...collectionTeam, slots: [{ label: 'محصّل', slotFunction: 'lead', roleIds: [] }] }, /دوراً واحداً/);
  rejects({ ...collectionTeam, slots: [...collectionTeam.slots, { label: 'سائق', slotFunction: 'field', roleIds: [9] }] }, /مكرر/);
});

test('member bounds are checked', () => {
  rejects({ ...collectionTeam, slots: [collectionTeam.slots[0], { label: 'فني', slotFunction: 'field', minMembers: 2, maxMembers: 1, roleIds: [4] }] }, /أقل من أقل عدد/);
  rejects({ ...collectionTeam, slots: [collectionTeam.slots[0], { label: 'فني', slotFunction: 'field', minMembers: -1, roleIds: [4] }] }, /غير صالح/);
});

test('a type needs a name and at least one task type', () => {
  rejects({ ...collectionTeam, name: '  ' }, /اسم نوع الفريق مطلوب/);
  rejects({ ...collectionTeam, taskTypes: [] }, /نوع مهمة واحداً/);
});

const storedStandard: TeamType = {
  id: 1, key: 'standard', name: 'فريق قياسي', description: null, isSystem: true, isActive: true, sortOrder: 10,
  slots: [
    { slotKey: 'supervisor', label: 'مشرف', slotFunction: 'lead', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [2] },
    { slotKey: 'technician', label: 'فني', slotFunction: 'field', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [4] },
  ],
  taskTypes: ['device_demo', 'periodic_maintenance'],
};

function update(changes: Partial<{ slots: any[]; taskTypes: string[] }>) {
  return normalizeTeamTypeInput({
    name: 'فريق قياسي',
    slots: changes.slots ?? storedStandard.slots,
    taskTypes: changes.taskTypes ?? storedStandard.taskTypes,
  });
}

test('a slot keeps its function', () => {
  const next = update({ slots: [storedStandard.slots[0], { ...storedStandard.slots[1], slotFunction: 'caller' }] });
  assert.throws(() => checkTeamTypeUpdate({ ...storedStandard, isSystem: false }, next, false), /وظيفة الخانة/);
});

test('a used or system type keeps its slots; an unused custom type may drop one', () => {
  const next = update({ slots: [storedStandard.slots[0]] });
  assert.throws(() => checkTeamTypeUpdate(storedStandard, next, false), /لا يمكن حذف الخانة/);
  assert.throws(() => checkTeamTypeUpdate({ ...storedStandard, isSystem: false }, next, true), /لا يمكن حذف الخانة/);
  assert.doesNotThrow(() => checkTeamTypeUpdate({ ...storedStandard, isSystem: false }, next, false));
});

test('a system type keeps its allowed task types but may change roles and labels', () => {
  assert.throws(() => checkTeamTypeUpdate(storedStandard, update({ taskTypes: ['device_demo'] }), false), /ثابتة/);
  const relabeled = update({ slots: [{ ...storedStandard.slots[0], label: 'مشرفة', roleIds: [2, 5] }, storedStandard.slots[1]] });
  assert.doesNotThrow(() => checkTeamTypeUpdate(storedStandard, relabeled, true));
});

test('F18: the seeded technician slot holds one person; its ownership option may change', () => {
  for (const maxMembers of [2, '']) {
    assert.throws(
      () => update({ slots: [storedStandard.slots[0], { ...storedStandard.slots[1], maxMembers }] }),
      (err: unknown) => err instanceof TeamTypeError && /تتسع لشخص واحد/.test(err.message),
    );
  }
  const notOwning = update({ slots: [storedStandard.slots[0], { ...storedStandard.slots[1], countsOwnership: false }] });
  assert.equal(notOwning.slots[1]!.countsOwnership, false);
  assert.doesNotThrow(() => checkTeamTypeUpdate(storedStandard, notOwning, true));
});

test('F18: a legacy slot key stays on the slot that holds it; no new slot takes one', () => {
  const reserved = (err: unknown) => err instanceof TeamTypeError && err.code === 'TEAM_TYPE_SLOT_KEY_RESERVED';
  // A caller posing as the supervisor of the old readers.
  const posing = normalizeTeamTypeInput({
    ...collectionTeam,
    slots: [collectionTeam.slots[0], { slotKey: 'supervisor', label: 'مسوق', slotFunction: 'caller', maxMembers: 1, roleIds: [6] }],
  });
  assert.throws(() => checkLegacySlotKeys(null, posing), reserved);
  // A custom type gaining a `technician` slot on update.
  const custom: TeamType = { ...storedStandard, id: 5, key: 'type_x', isSystem: false, slots: [{ ...storedStandard.slots[0], slotKey: 'collector' }] };
  const gaining = update({ slots: [custom.slots[0], { slotKey: 'technician', label: 'فني', slotFunction: 'field', minMembers: 0, maxMembers: 1, roleIds: [4] }] });
  assert.throws(() => checkLegacySlotKeys(custom, gaining), reserved);
  // The seeded type keeps its own keys.
  assert.doesNotThrow(() => checkLegacySlotKeys(storedStandard, update({})));
  assert.doesNotThrow(() => checkLegacySlotKeys(null, normalizeTeamTypeInput(collectionTeam)));
});
