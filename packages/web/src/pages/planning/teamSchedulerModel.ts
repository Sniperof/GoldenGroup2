// Pure helpers of the team scheduler screen: how staff are grouped and told
// apart, how ready a team is, and what changed since the load. The server
// re-checks every rule on save.
import type { Employee, TeamSlotFunction, TeamTypeDef } from '../../lib/types';

/** What a role does in the branch's teams; drives its color and order. */
export type RoleTone = TeamSlotFunction | 'other';

const TONE_ORDER: RoleTone[] = ['lead', 'field', 'caller', 'other'];

/**
 * The main function a role serves in the given types: lead before field
 * before caller. Leading a type that has no field slot (a technician alone in
 * an emergency team) is field work, not leading people.
 */
export function roleToneOf(roleId: number | null | undefined, types: TeamTypeDef[]): RoleTone {
    if (roleId == null) return 'other';
    const functions = new Set<TeamSlotFunction>();
    for (const type of types) {
        const hasField = type.slots.some(slot => slot.slotFunction === 'field');
        for (const slot of type.slots) {
            if (!slot.roleIds.includes(roleId)) continue;
            functions.add(slot.slotFunction === 'lead' && !hasField ? 'field' : slot.slotFunction);
        }
    }
    return TONE_ORDER.find(tone => functions.has(tone as TeamSlotFunction)) ?? 'other';
}

/** A label for a role without a name: the first slot that accepts it. */
function slotLabelOf(roleId: number, types: TeamTypeDef[]): string | null {
    for (const type of types) {
        const slot = type.slots.find(s => s.roleIds.includes(roleId));
        if (slot) return slot.label;
    }
    return null;
}

export interface RoleGroup<T> {
    key: string;
    label: string;
    tone: RoleTone;
    items: T[];
}

/** Staff grouped by role, leads first, then field, then callers; names sorted inside. */
export function groupByRole<T>(items: T[], employeeOf: (item: T) => Employee, types: TeamTypeDef[]): RoleGroup<T>[] {
    const groups = new Map<string, RoleGroup<T>>();
    for (const item of items) {
        const employee = employeeOf(item);
        const roleId = employee.roleId ?? null;
        const key = roleId == null ? 'none' : String(roleId);
        let group = groups.get(key);
        if (!group) {
            const label = employee.roleName?.replace(/\s+/g, ' ').trim() || (roleId != null ? slotLabelOf(roleId, types) : null) || 'أخرى';
            group = { key, label, tone: roleToneOf(roleId, types), items: [] };
            groups.set(key, group);
        }
        group.items.push(item);
    }
    const byName = (a: T, b: T) => employeeOf(a).name.localeCompare(employeeOf(b).name, 'ar');
    return [...groups.values()]
        .map(group => ({ ...group, items: [...group.items].sort(byName) }))
        .sort((a, b) => TONE_ORDER.indexOf(a.tone) - TONE_ORDER.indexOf(b.tone) || a.label.localeCompare(b.label, 'ar'));
}

/** Two letters for an avatar without a picture. */
export function initialsOf(name: string | null | undefined): string {
    const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return '؟';
    return words.slice(0, 2).map(word => word[0]).join('');
}

const NEW_EMPLOYEE_DAYS = 60;

/** Started work within the last two months before `onDate` (YYYY-MM-DD). */
export function isNewEmployee(startWorkDate: string | null | undefined, onDate: string): boolean {
    if (!startWorkDate) return false;
    const start = Date.parse(startWorkDate.slice(0, 10));
    const day = Date.parse(onDate);
    if (Number.isNaN(start) || Number.isNaN(day)) return false;
    const days = (day - start) / 86_400_000;
    return days >= 0 && days < NEW_EMPLOYEE_DAYS;
}

export type TeamReadiness =
    | { state: 'closed' }
    | { state: 'unknownType' }
    | { state: 'incomplete'; missing: string[] }
    | { state: 'complete' };

/** Closed, missing a required slot, or ready. */
export function teamReadiness(members: Record<string, number[]>, type: TeamTypeDef | null, closed: boolean): TeamReadiness {
    if (closed) return { state: 'closed' };
    if (!type) return { state: 'unknownType' };
    const missing = type.slots
        .filter(slot => (members[slot.slotKey]?.length ?? 0) < slot.minMembers)
        .map(slot => slot.label);
    return missing.length > 0 ? { state: 'incomplete', missing } : { state: 'complete' };
}

/** A team's type and non-empty slots, order-insensitive. */
export function teamSignature(team: { teamType: string; members: Record<string, number[]> }): string {
    const slots = Object.entries(team.members)
        .filter(([, ids]) => ids.length > 0)
        .map(([slotKey, ids]) => `${slotKey}:${[...ids].sort((a, b) => a - b).join(',')}`)
        .sort();
    return `${team.teamType}|${slots.join(';')}`;
}

/**
 * Unsaved changes, one per team: added, removed, or with another type or
 * members than when loaded. `loaded` maps a stored key to its signature.
 */
export function countChanges(
    loaded: ReadonlyMap<string, string>,
    current: Array<{ key: string; isNew?: boolean; teamType: string; members: Record<string, number[]> }>,
): number {
    let changes = 0;
    const kept = new Set<string>();
    for (const team of current) {
        if (team.isNew || !loaded.has(team.key)) {
            changes += 1;
            continue;
        }
        kept.add(team.key);
        if (loaded.get(team.key) !== teamSignature(team)) changes += 1;
    }
    for (const key of loaded.keys()) if (!kept.has(key)) changes += 1;
    return changes;
}
