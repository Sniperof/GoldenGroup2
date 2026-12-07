import assert from 'node:assert/strict';
import test from 'node:test';
import type { Employee, TeamTypeDef } from '../../lib/types';
import {
    countChanges,
    groupByRole,
    initialsOf,
    isNewEmployee,
    roleToneOf,
    teamReadiness,
    teamSignature,
} from './teamSchedulerModel.js';

const SUPERVISOR = 2;
const TECHNICIAN = 4;
const CALLER = 6;
const PROGRAMMER = 9;

const standard: TeamTypeDef = {
    id: 1, key: 'standard', name: 'فريق قياسي', description: null, isSystem: true, isActive: true, sortOrder: 10, taskTypes: [],
    slots: [
        { slotKey: 'supervisor', label: 'مشرف', slotFunction: 'lead', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [SUPERVISOR] },
        { slotKey: 'technician', label: 'فني', slotFunction: 'field', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [TECHNICIAN] },
        { slotKey: 'telemarketers', label: 'مسوقون', slotFunction: 'caller', countsOwnership: false, minMembers: 0, maxMembers: null, roleIds: [CALLER] },
    ],
};
const emergency: TeamTypeDef = {
    ...standard, id: 2, key: 'emergency', name: 'فريق طوارئ',
    slots: [{ slotKey: 'technician', label: 'فني', slotFunction: 'lead', countsOwnership: true, minMembers: 1, maxMembers: 1, roleIds: [TECHNICIAN] }],
};

const person = (id: number, name: string, roleId: number | null, extra: Partial<Employee> = {}): Employee =>
    ({ id, name, roleId, role: null, mobile: '', status: 'active', canAppearInSchedule: true, ...extra } as Employee);

test('a role takes the strongest function it serves', () => {
    assert.equal(roleToneOf(SUPERVISOR, [standard]), 'lead');
    // Alone in an emergency team, a technician still does field work.
    assert.equal(roleToneOf(TECHNICIAN, [standard, emergency]), 'field');
    assert.equal(roleToneOf(TECHNICIAN, [emergency]), 'field');
    assert.equal(roleToneOf(TECHNICIAN, [standard]), 'field');
    assert.equal(roleToneOf(CALLER, [standard]), 'caller');
    assert.equal(roleToneOf(PROGRAMMER, [standard]), 'other');
    assert.equal(roleToneOf(null, [standard]), 'other');
});

test('staff are grouped by role, leads first, names sorted, unnamed roles labelled by their slot', () => {
    const staff = [
        person(1, 'هبة', CALLER, { roleName: 'تلماركتر' }),
        person(2, 'سامر', TECHNICIAN),
        person(3, 'رنا', SUPERVISOR, { roleName: 'مشرفة خدمة زبائن' }),
        person(4, 'باسل', SUPERVISOR, { roleName: 'مشرفة خدمة زبائن' }),
        person(5, 'ماهر', PROGRAMMER, { roleName: 'برمجة' }),
    ];
    const groups = groupByRole(staff, e => e, [standard]);
    assert.deepEqual(groups.map(g => [g.label, g.tone, g.items.map(e => e.name)]), [
        ['مشرفة خدمة زبائن', 'lead', ['باسل', 'رنا']],
        ['فني', 'field', ['سامر']],
        ['تلماركتر', 'caller', ['هبة']],
        ['برمجة', 'other', ['ماهر']],
    ]);
});

test('initials and the new-employee mark', () => {
    assert.equal(initialsOf('سامر خليل حداد'), 'سخ');
    assert.equal(initialsOf('  '), '؟');
    assert.equal(isNewEmployee('2026-11-01', '2026-12-05'), true);
    assert.equal(isNewEmployee('2026-09-01', '2026-12-05'), false);
    assert.equal(isNewEmployee('2026-12-10', '2026-12-05'), false, 'not started yet');
    assert.equal(isNewEmployee(null, '2026-12-05'), false);
});

test('a team is closed, missing required slots, or complete', () => {
    assert.deepEqual(teamReadiness({ supervisor: [3] }, standard, false), { state: 'incomplete', missing: ['فني'] });
    assert.deepEqual(teamReadiness({ supervisor: [3], technician: [2] }, standard, false), { state: 'complete' });
    assert.deepEqual(teamReadiness({}, standard, true), { state: 'closed' });
    assert.deepEqual(teamReadiness({}, null, false), { state: 'unknownType' });
});

test('unsaved changes count added, removed and edited teams, not member order', () => {
    const a = { key: 'team_0', teamType: 'standard', members: { supervisor: [3], telemarketers: [1, 6] } };
    const b = { key: 'team_1', teamType: 'standard', members: { supervisor: [4] } };
    const loaded = new Map([[a.key, teamSignature(a)], [b.key, teamSignature(b)]]);
    assert.equal(countChanges(loaded, [{ ...a, members: { telemarketers: [6, 1], supervisor: [3], technician: [] } }, b]), 0);
    assert.equal(countChanges(loaded, [a, { ...b, members: { supervisor: [4], technician: [2] } }]), 1);
    assert.equal(countChanges(loaded, [a]), 1, 'a removed team');
    assert.equal(countChanges(loaded, [a, b, { key: '', isNew: true, teamType: 'standard', members: {} }]), 1);
});
