// DEC-028 D5/D6: a team whose plan ended («إنهاء الخطة», planning_day_cycles
// 'closed') takes no new work that day: no booking, no instant visit, no visit
// moved into it, no task pulled into its visits. Rescheduling a visit is a new
// booking, so the booking guard covers it.
//
// Exception (D6): work made only of emergency_maintenance is still accepted,
// unless a member who goes on the team's visits has moved to another team.
//
// Moving work OUT of the team, executing, ending or cancelling its visits, and
// entering or correcting results are untouched.

import type { PoolClient } from 'pg';
import { loadScheduledTeams, loadTeamTypeCatalog, resolveTeam, type ScheduledTeam } from './daySchedule.js';

type Queryable = { query: PoolClient['query'] };

export const EMERGENCY_TASK_TYPE = 'emergency_maintenance';

export const CLOSED_TEAM_MESSAGE =
  'انتهت خطة هذا الفريق اليوم، فلا يقبل عملاً جديداً. انقل العمل إلى فريق آخر.';
export const CLOSED_TEAM_MOVED_MEMBER_MESSAGE =
  'انتهت خطة هذا الفريق اليوم وانتقل أحد أعضائه إلى فريق آخر، فلا يقبل حتى الصيانة الطارئة.';

export function isEmergencyOnly(taskTypes: string[]): boolean {
  return taskTypes.length > 0 && taskTypes.every(type => type === EMERGENCY_TASK_TYPE);
}

/**
 * Pure decision. `movedMemberIds` are the team's travelling members who also sit
 * in another team of the day.
 */
export function decideClosedTeamWork(params: {
  closed: boolean;
  taskTypes: string[];
  movedMemberIds: number[];
}): string | null {
  if (!params.closed) return null;
  if (!isEmergencyOnly(params.taskTypes)) return CLOSED_TEAM_MESSAGE;
  return params.movedMemberIds.length > 0 ? CLOSED_TEAM_MOVED_MEMBER_MESSAGE : null;
}

/**
 * Hold the day's schedule row and plan-cycle rows (of `teamKey`, or of every
 * team) until the caller's transaction ends. A schedule save locks the
 * schedule row and «إنهاء الخطة» locks the cycle row FOR UPDATE, so each one
 * either commits before the checks here read them, or waits for this work to
 * commit and then sees it (a move then sees the new visit). The locks are
 * shared, so concurrent bookings never wait for each other. Call it before
 * locking other rows where possible.
 */
export async function holdDayAgainstPlanChanges(db: Queryable, date: string, teamKey?: string | null): Promise<void> {
  await db.query('SELECT 1 FROM day_schedules WHERE date = $1 FOR SHARE', [date]);
  await db.query(
    `SELECT 1 FROM planning_day_cycles
      WHERE planning_date = $1::date AND ($2::text IS NULL OR team_key = $2)
      FOR SHARE`,
    [date, teamKey ?? null],
  );
}

export async function isTeamPlanClosed(db: Queryable, date: string, teamKey: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM planning_day_cycles
      WHERE planning_date = $1::date AND team_key = $2 AND status = 'closed'
      LIMIT 1`,
    [date, teamKey],
  );
  return rows.length > 0;
}

/**
 * Crew members of `teamKey` who moved AWAY from it: they sit in another team of
 * the day that they joined later than this one (DEC-028 keeps a mover listed in
 * their earlier team, D1). A member who moved INTO this team also sits in their
 * earlier team, but that team's join time is not later, so they are not counted.
 */
export function movedAwayMemberIds(teams: ScheduledTeam[], teamKey: string, crew: number[]): number[] {
  const team = teams.find(t => t.key === teamKey);
  if (!team) return [];
  return crew.filter(id => {
    const joinedHere = team.joinedAt?.[String(id)] ?? null;
    return teams.some(other => {
      if (other.key === teamKey) return false;
      const joinedThere = other.joinedAt?.[String(id)];
      if (!joinedThere || !Object.values(other.members).some(ids => ids.includes(id))) return false;
      return joinedHere == null || Date.parse(joinedThere) > Date.parse(joinedHere);
    });
  });
}

async function loadMovedMemberIds(db: Queryable, date: string, teamKey: string): Promise<number[]> {
  const [teams, catalog] = await Promise.all([loadScheduledTeams(db, date), loadTeamTypeCatalog(db)]);
  const team = teams.find(t => t.key === teamKey);
  if (!team) return [];
  const crew = resolveTeam(team, catalog.get(team.teamType) ?? null).fieldEmployeeIds;
  return movedAwayMemberIds(teams, teamKey, crew);
}

/** Refusal message when `teamKey` may not take this new work on `date`, else null. */
export async function refuseNewWorkOnClosedTeam(
  db: Queryable,
  params: { date: string; teamKey: string | null | undefined; taskTypes: string[] },
): Promise<string | null> {
  if (!params.teamKey) return null;
  await holdDayAgainstPlanChanges(db, params.date, params.teamKey);
  const closed = await isTeamPlanClosed(db, params.date, params.teamKey);
  if (!closed) return null;
  const movedMemberIds = isEmergencyOnly(params.taskTypes)
    ? await loadMovedMemberIds(db, params.date, params.teamKey)
    : [];
  return decideClosedTeamWork({ closed, taskTypes: params.taskTypes, movedMemberIds });
}

/**
 * Per-member crew swap (DEC-020): bringing in someone whose every team of the
 * day has ended is new work for a closed team. Someone not scheduled that day,
 * or whose current team is open, is fine.
 */
export async function refuseIncomingMembersFromClosedTeams(
  db: Queryable,
  params: { date: string; employeeIds: number[]; taskTypes: string[] },
): Promise<string | null> {
  if (params.employeeIds.length === 0 || isEmergencyOnly(params.taskTypes)) return null;
  await holdDayAgainstPlanChanges(db, params.date);
  const teams = await loadScheduledTeams(db, params.date);
  const { rows } = await db.query<{ teamKey: string }>(
    `SELECT DISTINCT team_key AS "teamKey" FROM planning_day_cycles
      WHERE planning_date = $1::date AND status = 'closed'`,
    [params.date],
  );
  const closed = new Set(rows.map(r => String(r.teamKey)));
  for (const employeeId of params.employeeIds) {
    const keys = teams
      .filter(t => Object.values(t.members).some(ids => ids.includes(employeeId)))
      .map(t => t.key);
    if (keys.length > 0 && keys.every(key => closed.has(key))) return CLOSED_TEAM_MESSAGE;
  }
  return null;
}

export function movedBackMessage(name: string): string {
  return `انتقل «${name}» إلى فريق جديد بعد انتهاء خطة هذا الفريق، فلا يعود للعمل في زياراته.`;
}

/**
 * DEC-028 D6/D7: someone who moved away from `teamKey` does not go back to
 * work on its visits, emergency ones included. Returns the first such id.
 */
export async function findMoverBackIntoTeam(
  db: Queryable,
  params: { date: string; teamKey: string | null | undefined; employeeIds: number[] },
): Promise<number | null> {
  if (!params.teamKey || params.employeeIds.length === 0) return null;
  await holdDayAgainstPlanChanges(db, params.date, params.teamKey);
  const teams = await loadScheduledTeams(db, params.date);
  const team = teams.find(t => t.key === params.teamKey);
  if (!team) return null;
  const listed = params.employeeIds.filter(id => Object.values(team.members).some(ids => ids.includes(id)));
  return movedAwayMemberIds(teams, params.teamKey, listed)[0] ?? null;
}

/** Task types of a visit's tasks (not cancelled). */
export async function loadVisitTaskTypes(db: Queryable, visitId: number): Promise<string[]> {
  const { rows } = await db.query<{ taskType: string }>(
    `SELECT DISTINCT task_type AS "taskType" FROM visit_tasks
      WHERE field_visit_id = $1 AND status <> 'cancelled'`,
    [visitId],
  );
  return rows.map(r => String(r.taskType));
}
