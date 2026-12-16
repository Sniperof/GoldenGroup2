// DEC-028: an employee moves to a new team on the same day once the plan of
// every team they are in that day has ended («إنهاء الخطة», planning_day_cycles
// status 'closed') and none of their visits that day is still to be done.
//
// Eligibility is computed, never stored (D3): one decision function used by the
// schedule save (to refuse) and by the scheduling screen (to show the reason).

import type { PoolClient } from 'pg';
import { teamIdentity, type ScheduledTeam } from './daySchedule.js';

type Queryable = { query: PoolClient['query'] };

/** Visit statuses that keep the employee on their current team (D2). */
export const MOVE_BLOCKING_VISIT_STATUSES = ['scheduled', 'in_progress'] as const;

export type TeamMoveBlock =
  | { code: 'NOT_SCHEDULED' }
  | { code: 'TEAM_PLAN_OPEN'; teamKey: string }
  | { code: 'OPEN_VISITS'; visitIds: number[] };

export interface TeamMoveEligibility {
  employeeId: number;
  /** Teams of the day the employee is in. */
  teamKeys: string[];
  eligible: boolean;
  blocks: TeamMoveBlock[];
}

export interface TeamMoveFacts {
  /** Team keys of the day whose planning cycle is closed. */
  closedTeamKeys: Set<string>;
  /** Open visits of the day per employee (crew member or responsible). */
  openVisitIdsByEmployee: Map<number, number[]>;
  /** ISO time each closed team's plan ended (planning_day_cycles.closed_at). */
  closedAtByKey?: Map<string, string>;
}

/**
 * When the employee became free to move: the latest plan end among the teams
 * they are in (all ended when they are eligible). Null when unknown.
 */
export function freeSince(teamKeys: string[], facts: TeamMoveFacts): string | null {
  let latest: string | null = null;
  for (const key of teamKeys) {
    const closedAt = facts.closedAtByKey?.get(key);
    if (!closedAt) return null;
    if (latest == null || Date.parse(closedAt) > Date.parse(latest)) latest = closedAt;
  }
  return latest;
}

/**
 * D1: a mover joins a new team only, meaning one created after their plan
 * ended. A team first saved in this same save is new. A stored team counts
 * only if it records a creation time later than `since`.
 */
export function isNewTeamFor(team: { createdAt?: string | null } | undefined, isStored: boolean, since: string | null): boolean {
  if (!isStored) return true;
  if (!team?.createdAt || !since) return false;
  return Date.parse(team.createdAt) > Date.parse(since);
}

export function teamKeysOfEmployee(teams: ScheduledTeam[], employeeId: number): string[] {
  return teams
    .filter(team => Object.values(team.members).some(ids => ids.includes(employeeId)))
    .map(team => team.key);
}

/**
 * Can the employee join a new team now? `teamKeys` are the teams they are in
 * today, before the move.
 */
export function decideTeamMove(employeeId: number, teamKeys: string[], facts: TeamMoveFacts): TeamMoveEligibility {
  const blocks: TeamMoveBlock[] = [];
  if (teamKeys.length === 0) blocks.push({ code: 'NOT_SCHEDULED' });
  for (const teamKey of teamKeys) {
    if (!facts.closedTeamKeys.has(teamKey)) blocks.push({ code: 'TEAM_PLAN_OPEN', teamKey });
  }
  const visitIds = facts.openVisitIdsByEmployee.get(employeeId) ?? [];
  if (visitIds.length > 0) blocks.push({ code: 'OPEN_VISITS', visitIds });
  return { employeeId, teamKeys, eligible: blocks.length === 0, blocks };
}

/**
 * A team whose plan ended keeps its type and members for the rest of the day
 * (DEC-028 D1, D5): nobody leaves it, nobody joins it, and it is not deleted.
 * An employee moves by being added to a new team while staying in this one.
 * Closing the plan releases the team's assigned tasks, so the usual freeze
 * (work scope / assignment / exclusion) often no longer holds it; this does.
 * Returns the key of the first closed team the save would change, or null.
 */
export function findChangedClosedTeam(
  stored: ScheduledTeam[],
  merged: ScheduledTeam[],
  closedTeamKeys: Set<string>,
): string | null {
  const mergedByKey = new Map(merged.map(team => [team.key, team]));
  for (const team of stored) {
    if (!closedTeamKeys.has(team.key)) continue;
    const after = mergedByKey.get(team.key);
    if (!after || teamIdentity(after, team.key) !== teamIdentity(team, team.key)) return team.key;
  }
  return null;
}

/** Team keys of the day whose plan has ended (planning_day_cycles closed). */
export async function loadClosedTeamKeys(db: Queryable, date: string): Promise<Set<string>> {
  const { rows } = await db.query<{ teamKey: string }>(
    `SELECT DISTINCT team_key AS "teamKey"
       FROM planning_day_cycles
      WHERE planning_date = $1::date AND status = 'closed'`,
    [date],
  );
  return new Set(rows.map(r => String(r.teamKey)));
}

/**
 * D9: the employee's team now is the one whose plan has not ended. With every
 * team ended the last one is returned, so callers still name a team and the
 * closed-team guard (D5) gives the reason.
 */
export function pickCurrentTeamKey(teamKeys: string[], closedTeamKeys: Set<string>): string | null {
  return teamKeys.find(key => !closedTeamKeys.has(key)) ?? teamKeys[teamKeys.length - 1] ?? null;
}

export async function loadTeamMoveFacts(db: Queryable, date: string, employeeIds: number[]): Promise<TeamMoveFacts> {
  const { rows: closedRows } = await db.query<{ teamKey: string; closedAt: Date | string | null }>(
    `SELECT team_key AS "teamKey", max(closed_at) AS "closedAt"
       FROM planning_day_cycles
      WHERE planning_date = $1::date AND status = 'closed'
      GROUP BY team_key`,
    [date],
  );
  const closedTeamKeys = new Set(closedRows.map(r => String(r.teamKey)));
  const closedAtByKey = new Map<string, string>();
  for (const row of closedRows) {
    if (row.closedAt != null) closedAtByKey.set(String(row.teamKey), new Date(row.closedAt).toISOString());
  }
  const openVisitIdsByEmployee = new Map<number, number[]>();
  if (employeeIds.length > 0) {
    // Any open visit of the day counts, not only the visits of the employee's
    // own teams: a per-member swap (DEC-020) can put them on another team's visit.
    const { rows } = await db.query<{ employeeId: number; visitIds: number[] }>(
      `SELECT e.id AS "employeeId", array_agg(DISTINCT fv.id ORDER BY fv.id) AS "visitIds"
         FROM unnest($2::int[]) AS e(id)
         JOIN field_visits fv
           ON fv.scheduled_date = $1::date
          AND fv.status = ANY($3::text[])
          AND (
            e.id = ANY(public.field_visit_member_ids(
              fv.team_snapshot, fv.reassigned_supervisor_id, fv.reassigned_technician_id,
              fv.reassigned_trainee_id, fv.reassigned_team_snapshot))
            OR fv.team_responsible_user_id IN (SELECT u.id FROM hr_users u WHERE u.employee_id = e.id)
          )
        GROUP BY e.id`,
      [date, employeeIds, [...MOVE_BLOCKING_VISIT_STATUSES]],
    );
    for (const row of rows) {
      openVisitIdsByEmployee.set(Number(row.employeeId), (row.visitIds ?? []).map(Number));
    }
  }
  return { closedTeamKeys, openVisitIdsByEmployee, closedAtByKey };
}

/** Arabic reason for one block, for API errors and the scheduling screen. */
export function teamMoveBlockMessage(block: TeamMoveBlock, teamLabel: (key: string) => string = key => key): string {
  switch (block.code) {
    case 'NOT_SCHEDULED':
      return 'ليس ضمن أي فريق اليوم';
    case 'TEAM_PLAN_OPEN':
      return `خطة ${teamLabel(block.teamKey)} لم تنتهِ`;
    case 'OPEN_VISITS':
      return `عليه زيارات لم تنتهِ: ${block.visitIds.map(id => `#${id}`).join('، ')}`;
  }
}

export type TeamMovePlan =
  | { ok: true; repeatableEmployeeIds: Set<number>; joins: Array<{ employeeId: number; teamKey: string; fromTeamKeys: string[] }> }
  | { ok: false; employeeId: number; error: string };

/**
 * True when every place the employee holds in the day's teams is a caller slot.
 * Such an employee may serve the caller slots of several teams at once: callers
 * never go on visits and never own clients, so nothing in the field collides.
 */
export function isCallerOnly(
  teams: ScheduledTeam[],
  employeeId: number,
  isCallerSlot: (teamType: string, slotKey: string) => boolean,
): boolean {
  let placed = false;
  for (const team of teams) {
    for (const [slotKey, ids] of Object.entries(team.members)) {
      if (!ids.includes(employeeId)) continue;
      if (!isCallerSlot(team.teamType, slotKey)) return false;
      placed = true;
    }
  }
  return placed;
}

/**
 * Check every employee who sits in more than one team of the day after the
 * save (D1, D2, D8). Exactly one of their teams may be open (plan not ended),
 * and a team they newly join must be that open one, joined while they were
 * eligible. An employee already placed in a team keeps that placement.
 *
 * An employee who holds caller slots only may sit in several open teams; that
 * is not a move (no join time), but a team whose plan ended takes no new caller.
 */
export function planTeamMoves(params: {
  merged: ScheduledTeam[];
  stored: ScheduledTeam[];
  facts: TeamMoveFacts;
  employeeName: (id: number) => string;
  teamLabel: (key: string) => string;
  isCallerSlot?: (teamType: string, slotKey: string) => boolean;
}): TeamMovePlan {
  const { merged, stored, facts, employeeName, teamLabel } = params;
  const isCallerSlot = params.isCallerSlot ?? (() => false);
  const storedByKey = new Map(stored.map(team => [team.key, team]));
  const inStoredTeam = (teamKey: string, employeeId: number) =>
    Object.values(storedByKey.get(teamKey)?.members ?? {}).some(ids => ids.includes(employeeId));

  const employeeIds = new Set(merged.flatMap(team => Object.values(team.members).flat()));
  const repeatableEmployeeIds = new Set<number>();
  const joins: Array<{ employeeId: number; teamKey: string; fromTeamKeys: string[] }> = [];

  for (const employeeId of employeeIds) {
    const teamKeys = teamKeysOfEmployee(merged, employeeId);
    if (teamKeys.length < 2) continue;
    const who = employeeName(employeeId);

    if (isCallerOnly(merged, employeeId, isCallerSlot)) {
      const closedNew = teamKeys.find(key => facts.closedTeamKeys.has(key) && !inStoredTeam(key, employeeId));
      if (closedNew) {
        return { ok: false, employeeId, error: `لا يمكن إضافة ${who} إلى ${teamLabel(closedNew)} لأن خطته انتهت` };
      }
      repeatableEmployeeIds.add(employeeId);
      continue;
    }

    const openKeys = teamKeys.filter(key => !facts.closedTeamKeys.has(key));
    if (openKeys.length > 1) {
      return {
        ok: false,
        employeeId,
        error: `لا يمكن وضع ${who} في ${openKeys.map(teamLabel).join(' و ')} معاً: لا يكون الموظف إلا في فريق واحد لم تنتهِ خطته`,
      };
    }

    const newKeys = teamKeys.filter(key => !inStoredTeam(key, employeeId));
    for (const teamKey of newKeys) {
      if (facts.closedTeamKeys.has(teamKey)) {
        return { ok: false, employeeId, error: `لا يمكن إضافة ${who} إلى ${teamLabel(teamKey)} لأن خطته انتهت` };
      }
      const fromTeamKeys = teamKeys.filter(key => key !== teamKey);
      const decision = decideTeamMove(employeeId, fromTeamKeys, facts);
      if (!decision.eligible) {
        const reasons = decision.blocks.map(block => teamMoveBlockMessage(block, teamLabel)).join('؛ ');
        return { ok: false, employeeId, error: `لا يمكن نقل ${who} إلى ${teamLabel(teamKey)}: ${reasons}` };
      }
      // D1: a new team only, one created after the employee's plan ended.
      if (!isNewTeamFor(storedByKey.get(teamKey), storedByKey.has(teamKey), freeSince(fromTeamKeys, facts))) {
        return {
          ok: false,
          employeeId,
          error: `لا يمكن نقل ${who} إلى ${teamLabel(teamKey)}: ينتقل الموظف إلى فريق جديد فقط، وهذا الفريق أُنشئ قبل انتهاء خطة فريقه. أنشئ له فريقاً جديداً.`,
        };
      }
      joins.push({ employeeId, teamKey, fromTeamKeys });
    }
    repeatableEmployeeIds.add(employeeId);
  }

  return { ok: true, repeatableEmployeeIds, joins };
}
