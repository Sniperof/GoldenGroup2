// ============================================================
// visitFieldCrew.ts — who travelled on a visit, for «الفني الذي أصلح» (DEF-048).
// ============================================================
// A fault resolved during a maintenance visit is repaired by someone of that
// visit's field crew: the lead and the field slots of its effective team
// (after any reassignment). Callers do not travel and are left out.
//
// Default repairer: the member of a slot keyed `technician` (standard and
// emergency teams); else the first field member who is not the lead (custom
// team types, where slots have generated keys); else the lead.
// ============================================================
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { loadTeamTypeCatalog } from './daySchedule.js';
import { describeTeamSnapshot, loadEmployeeNames, teamSnapshotEmployeeIds, type TeamView } from './teamDisplay.js';
import { effectiveCrew } from './visitCrew.js';

type Queryable = Pick<PoolClient, 'query'>;

export interface FieldCrewMember {
  id: number;
  name: string;
  slotKey: string;
  slotLabel: string;
  isLead: boolean;
}

export interface VisitFieldCrew {
  visitTaskId: number;
  fieldVisitId: number;
  members: FieldCrewMember[];
  defaultEmployeeId: number | null;
  /** The crew as it went, stored with the resolution (repair_team_snapshot). */
  teamSnapshot: Record<string, unknown>;
}

const LEGACY_TECHNICIAN_SLOT = 'technician';

/** Lead and field members of a team view, lead first, each person once. */
export function fieldCrewMembers(view: TeamView | null): FieldCrewMember[] {
  if (!view) return [];
  const leadId = view.lead?.id ?? null;
  const seen = new Set<number>();
  const members: FieldCrewMember[] = [];
  for (const slot of view.slots) {
    if (slot.slotFunction === 'caller') continue;
    for (const member of slot.members) {
      if (seen.has(member.id)) continue;
      seen.add(member.id);
      members.push({
        id: member.id,
        name: member.name,
        slotKey: slot.slotKey,
        slotLabel: slot.label,
        isLead: member.id === leadId,
      });
    }
  }
  return members;
}

/** The default «الفني الذي أصلح» among the field crew. */
export function defaultRepairerId(members: FieldCrewMember[]): number | null {
  const technician = members.find(member => member.slotKey === LEGACY_TECHNICIAN_SLOT);
  if (technician) return technician.id;
  const field = members.find(member => !member.isLead);
  if (field) return field.id;
  return members[0]?.id ?? null;
}

function toId(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The visit's effective crew as a snapshot the team display can read. */
function effectiveSnapshot(row: any): Record<string, unknown> {
  const base = row.reassigned_team_snapshot?.members ? row.reassigned_team_snapshot : (row.team_snapshot ?? {});
  const members: Record<string, number[]> = { ...effectiveCrew(row) };
  // Legacy snapshots keep the trainee outside the slot map; a trainee travels.
  if (!row.team_snapshot?.members && !row.reassigned_team_snapshot?.members) {
    const trainee = toId(row.reassigned_trainee_id) ?? toId(row.team_snapshot?.traineeEmployeeId);
    if (trainee != null) members.trainee = [trainee];
  }
  return { ...base, members };
}

/** The field crew of one visit task, or null when the visit task does not exist. */
export async function loadVisitFieldCrew(db: Queryable, visitTaskId: number): Promise<VisitFieldCrew | null> {
  const { rows: [row] } = await db.query(
    `SELECT vt.id AS visit_task_id, fv.id AS field_visit_id,
            fv.team_snapshot, fv.reassigned_team_snapshot,
            fv.reassigned_supervisor_id, fv.reassigned_technician_id, fv.reassigned_trainee_id
       FROM visit_tasks vt
       JOIN field_visits fv ON fv.id = vt.field_visit_id
      WHERE vt.id = $1`,
    [visitTaskId],
  );
  if (!row) return null;
  const snapshot = effectiveSnapshot(row);
  const [catalog, names] = await Promise.all([
    loadTeamTypeCatalog(db),
    loadEmployeeNames(db, teamSnapshotEmployeeIds(snapshot)),
  ]);
  const members = fieldCrewMembers(describeTeamSnapshot(snapshot, catalog, names));
  return {
    visitTaskId: Number(row.visit_task_id),
    fieldVisitId: Number(row.field_visit_id),
    members,
    defaultEmployeeId: defaultRepairerId(members),
    teamSnapshot: snapshot,
  };
}

/**
 * The visit task a fault is resolved on: the one named when it belongs to the
 * fault's task, else the task's latest visit task. Null when the fault has no
 * task or the task never went on a visit (office resolution).
 */
export async function resolveProblemVisitTaskId(
  db: Queryable,
  openTaskId: number | null,
  requestedVisitTaskId: unknown,
): Promise<number | null> {
  if (openTaskId == null) return null;
  const requested = toId(requestedVisitTaskId);
  const { rows } = await db.query(
    `SELECT id FROM visit_tasks
      WHERE source_open_task_id = $1
        AND ($2::int IS NULL OR id = $2::int)
      ORDER BY id DESC
      LIMIT 1`,
    [openTaskId, requested],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

export type RepairerCheck =
  | { ok: true; visitTaskId: number | null; teamSnapshot: Record<string, unknown> | null }
  | { ok: false; error: string };

/**
 * A fault resolved on a visit must name a repairer from that visit's field
 * crew. Faults whose task never went on a visit (office resolution) keep the
 * caller's choice: there is no crew to check against.
 */
export async function checkRepairerForProblem(
  db: Queryable,
  problemId: number,
  repairedByEmployeeId: unknown,
  requestedVisitTaskId: unknown,
): Promise<RepairerCheck> {
  const { rows: [problem] } = await db.query(
    'SELECT open_task_id FROM service_request_problems WHERE id = $1 AND deleted_at IS NULL',
    [problemId],
  );
  if (!problem) return { ok: true, visitTaskId: null, teamSnapshot: null };
  const openTaskId = toId(problem.open_task_id);
  const visitTaskId = await resolveProblemVisitTaskId(db, openTaskId, requestedVisitTaskId);
  if (requestedVisitTaskId != null && requestedVisitTaskId !== '' && visitTaskId == null) {
    return { ok: false, error: 'زيارة الحلّ لا تخص مهمة هذا العطل' };
  }
  if (visitTaskId == null) return { ok: true, visitTaskId: null, teamSnapshot: null };
  const crew = await loadVisitFieldCrew(db, visitTaskId);
  if (!crew) return { ok: true, visitTaskId: null, teamSnapshot: null };
  const repairer = toId(repairedByEmployeeId);
  if (repairer == null || !crew.members.some(member => member.id === repairer)) {
    return { ok: false, error: 'الفني الذي أصلح يجب أن يكون من الفريق الميداني للزيارة' };
  }
  return { ok: true, visitTaskId: crew.visitTaskId, teamSnapshot: crew.teamSnapshot };
}

export async function loadVisitFieldCrewForTask(
  openTaskId: number,
  requestedVisitTaskId: unknown,
  db: Queryable = pool,
): Promise<VisitFieldCrew | null> {
  const visitTaskId = await resolveProblemVisitTaskId(db, openTaskId, requestedVisitTaskId);
  return visitTaskId == null ? null : loadVisitFieldCrew(db, visitTaskId);
}
