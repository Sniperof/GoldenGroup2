import type { PoolClient } from 'pg';
import {
  loadTeamTypeCatalog,
  normalizeDaySchedule,
  resolveTeam,
  teamDisplayLabel,
  type ScheduledTeam,
} from './daySchedule.js';

type Queryable = { query: PoolClient['query'] };

export type SchedulePlacement = { date: string; teamKey: string; teamLabel: string };

/** The teams of the given days that hold the employee in any slot. */
export function teamsHoldingEmployee(
  days: Array<{ date: string; teams: ScheduledTeam[] }>,
  employeeId: number,
): Array<{ date: string; team: ScheduledTeam }> {
  return days.flatMap(day => day.teams
    .filter(team => Object.values(team.members).some(ids => ids.includes(employeeId)))
    .map(team => ({ date: day.date, team })));
}

/**
 * F7: where the employee sits in the schedule of `fromDate` or a later day.
 * A team's branch is its lead's branch, so an employee moved to another
 * branch while scheduled would take the team with them (or leave a member of
 * another branch inside it).
 */
export async function findUpcomingSchedulePlacements(
  db: Queryable,
  employeeId: number,
  fromDate: string,
): Promise<SchedulePlacement[]> {
  // day_schedules.date is text in YYYY-MM-DD, so text order is date order.
  const { rows } = await db.query<{ date: string; teams: unknown; solos: unknown }>(
    'SELECT date, teams, solos FROM day_schedules WHERE date >= $1 ORDER BY date',
    [fromDate],
  );
  const held = teamsHoldingEmployee(rows.map(row => ({ date: row.date, teams: normalizeDaySchedule(row) })), employeeId);
  if (held.length === 0) return [];

  const catalog = await loadTeamTypeCatalog(db);
  const resolved = held.map(({ date, team }) => {
    const type = catalog.get(team.teamType) ?? null;
    return { date, team, typeName: type?.name ?? null, leadId: resolveTeam(team, type).leadEmployeeId };
  });
  const leadIds = [...new Set(resolved.map(r => r.leadId).filter((id): id is number => id != null))];
  const nameById = new Map<number, string>();
  if (leadIds.length > 0) {
    const { rows: names } = await db.query<{ id: number; name: string | null }>(
      'SELECT id, name FROM employees WHERE id = ANY($1::int[])',
      [leadIds],
    );
    names.forEach(row => { if (row.name) nameById.set(Number(row.id), row.name); });
  }
  return resolved.map(({ date, team, typeName, leadId }) => ({
    date,
    teamKey: team.key,
    teamLabel: teamDisplayLabel(team, leadId != null ? nameById.get(leadId) : null, typeName),
  }));
}

const LISTED_PLACEMENTS = 5;

export function scheduledTransferMessage(placements: SchedulePlacement[]): string {
  const listed = placements.slice(0, LISTED_PLACEMENTS).map(p => `${p.teamLabel} بتاريخ ${p.date}`).join('، ');
  const rest = placements.length - LISTED_PLACEMENTS;
  const more = rest > 0 ? ` و${rest} غيرها` : '';
  return `لا يمكن نقل الموظف إلى فرع آخر وهو في جدول الفرق: ${listed}${more}. أخرجه من هذه الفرق أولاً، أو انقله بعد انقضاء أيامها.`;
}
