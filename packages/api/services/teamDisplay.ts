// ============================================================
// teamDisplay.ts — a visit's or task's team as the screens show it (DEC-026).
// ============================================================
// A team snapshot stores employee ids by slot. Its slot names and type name
// are frozen at booking (owner decision 2026-12-03); older typed snapshots
// take them from the type as it is now, and the oldest (supervisor /
// technician / trainee only) read as the standard or emergency team.
// ============================================================

import type { PoolClient } from 'pg';
import pool from '../db.js';
import { EMERGENCY_TEAM_TYPE, loadTeamTypeCatalog, type TeamTypeCatalog } from './daySchedule.js';
import { snapshotCrew, snapshotTeamType } from './visitCrew.js';

type Queryable = Pick<PoolClient, 'query'>;

export interface TeamMemberView { id: number; name: string }
export interface TeamSlotView {
  slotKey: string;
  label: string;
  slotFunction: 'lead' | 'field' | 'caller';
  members: TeamMemberView[];
}
export interface TeamView {
  typeKey: string;
  typeName: string | null;
  /** Lead first, then field slots, then callers (who do not travel). */
  slots: TeamSlotView[];
  lead: TeamMemberView | null;
}

const FUNCTION_ORDER = { lead: 0, field: 1, caller: 2 } as const;
const FUNCTION_LABEL = { lead: 'رئيس الفريق', field: 'عضو ميداني', caller: 'مسوق' } as const;
// The fixed slots of the two original types, for snapshots older than the catalog.
const LEGACY_SLOTS: Record<string, { label: string; slotFunction: TeamSlotView['slotFunction'] }> = {
  supervisor: { label: 'مشرف', slotFunction: 'lead' },
  technician: { label: 'فني', slotFunction: 'field' },
  trainee: { label: 'متدرّب', slotFunction: 'field' },
  telemarketers: { label: 'مسوقون', slotFunction: 'caller' },
};

function toId(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Members by slot, with the trainee the legacy reader leaves out. */
function crewOf(snapshot: any): Record<string, number[]> {
  const crew = snapshotCrew(snapshot);
  if (!snapshot?.members) {
    const trainee = toId(snapshot?.traineeEmployeeId);
    if (trainee != null) crew.trainee = [trainee];
  }
  return crew;
}

/** Every employee id a snapshot names, to resolve their names in one query. */
export function teamSnapshotEmployeeIds(snapshot: any): number[] {
  if (!snapshot || typeof snapshot !== 'object') return [];
  return [...new Set(Object.values(crewOf(snapshot)).flat())];
}

export async function loadEmployeeNames(db: Queryable, ids: Iterable<number>): Promise<Map<number, string>> {
  const list = [...new Set(ids)].filter(id => Number.isInteger(id) && id > 0);
  if (list.length === 0) return new Map();
  const { rows } = await db.query('SELECT id, name FROM employees WHERE id = ANY($1::int[])', [list]);
  return new Map(rows.map((row: any) => [Number(row.id), String(row.name)]));
}

/** The team of a snapshot by slot, with names. Null when there is no snapshot. */
export function describeTeamSnapshot(snapshot: any, catalog: TeamTypeCatalog, names: Map<number, string>): TeamView | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const typeKey = snapshotTeamType(snapshot);
  const type = catalog.get(typeKey) ?? null;
  const frozen: any[] = Array.isArray(snapshot.slots) ? snapshot.slots : [];
  const crew = crewOf(snapshot);
  const member = (id: number): TeamMemberView => ({ id, name: names.get(id) ?? `#${id}` });

  const leadEmployeeId = toId(snapshot.leadEmployeeId);
  const slotInfo = (slotKey: string, ids: number[]) => {
    const atBooking = frozen.find(slot => slot?.slotKey === slotKey);
    if (atBooking?.label) return { label: String(atBooking.label), slotFunction: atBooking.slotFunction as TeamSlotView['slotFunction'] };
    const now = type?.slots.find(slot => slot.slotKey === slotKey);
    if (now) return { label: now.label, slotFunction: now.slotFunction as TeamSlotView['slotFunction'] };
    const legacy = LEGACY_SLOTS[slotKey];
    if (legacy) {
      // An emergency team is led by its technician.
      return typeKey === EMERGENCY_TEAM_TYPE && slotKey === 'technician' ? { ...legacy, slotFunction: 'lead' as const } : legacy;
    }
    // A slot since removed from the type: named by what it did.
    const fn = leadEmployeeId != null && ids.includes(leadEmployeeId) ? 'lead' : 'field';
    return { label: FUNCTION_LABEL[fn], slotFunction: fn as TeamSlotView['slotFunction'] };
  };

  const slots: TeamSlotView[] = Object.entries(crew)
    .map(([slotKey, ids]) => ({ slotKey, ...slotInfo(slotKey, ids), members: ids.map(member) }))
    .filter(slot => slot.members.length > 0);
  // The slot order of the type where known, the function order otherwise.
  const position = (slotKey: string) => {
    const index = (frozen.length ? frozen : type?.slots ?? []).findIndex((slot: any) => slot?.slotKey === slotKey);
    return index < 0 ? 99 : index;
  };
  slots.sort((a, b) => FUNCTION_ORDER[a.slotFunction] - FUNCTION_ORDER[b.slotFunction] || position(a.slotKey) - position(b.slotKey));

  const leadId = leadEmployeeId ?? slots.find(slot => slot.slotFunction === 'lead')?.members[0]?.id ?? null;
  return {
    typeKey,
    typeName: typeof snapshot.teamTypeName === 'string' && snapshot.teamTypeName ? snapshot.teamTypeName : type?.name ?? null,
    slots,
    lead: leadId != null ? member(leadId) : null,
  };
}

/** Several snapshots at once: one catalog read and one name query. */
export async function describeTeamSnapshots(snapshots: any[], db: Queryable = pool): Promise<Array<TeamView | null>> {
  const present = snapshots.filter(snapshot => snapshot && typeof snapshot === 'object');
  if (present.length === 0) return snapshots.map(() => null);
  const [catalog, names] = await Promise.all([
    loadTeamTypeCatalog(db),
    loadEmployeeNames(db, present.flatMap(teamSnapshotEmployeeIds)),
  ]);
  return snapshots.map(snapshot => describeTeamSnapshot(snapshot, catalog, names));
}
