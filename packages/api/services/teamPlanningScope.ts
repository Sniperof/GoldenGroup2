import pool from '../db.js';
import { legacyRoleView, type ResolvedTeam } from './daySchedule.js';

/**
 * Planning scope of a resolved team. Its owners are the lead and the members of
 * field slots that own (DEC-026 D4, ResolvedTeam.ownerEmployeeIds). The legacy
 * supervisor/technician ids only feed their own outputs (device scope, contact
 * targets); they never add an owner (F18), so unticking ownership on a slot
 * keyed `technician` takes effect. DEC-028 D4: an employee who moved into this
 * team today (joinedAt) does not bring their owned clients with them.
 */
export function resolveTeamPlanningScopeForTeam(team: ResolvedTeam, branchId: number | null): Promise<TeamPlanningScope> {
  const roles = legacyRoleView(team);
  return resolveTeamPlanningScope({
    supervisor: roles.supervisor,
    technician: roles.technician,
    lead: team.leadEmployeeId,
    ownerEmployeeIds: team.ownerEmployeeIds,
    nonOwnerEmployeeIds: movedInEmployeeIds(team),
    branchId,
  });
}

/**
 * The employees whose personally owned clients enter the team load: the given
 * owner set (lead + owning field slots), or supervisor + technician when none
 * is given, minus the non-owners (DEC-028 D4). The legacy ids never add to a
 * given owner set (F18).
 */
export function planningOwnerEmployeeIds(team: {
  supervisor?: number | null;
  technician?: number | null;
  ownerEmployeeIds?: number[];
  nonOwnerEmployeeIds?: number[];
}): number[] {
  const nonOwners = new Set(team.nonOwnerEmployeeIds ?? []);
  const owners = team.ownerEmployeeIds ?? [team.supervisor, team.technician];
  return [...new Set(owners.filter((id): id is number => id != null).map(Number))]
    .filter(id => !nonOwners.has(id));
}

/**
 * The employee whose department gates the team's device tasks: the team lead
 * (DEC-026 D4), whatever the lead slot's legacy role. A caller that gives no
 * lead keeps the old rule (the supervisor).
 */
export function planningLeadEmployeeId(team: {
  supervisor?: number | null;
  lead?: number | null;
}): number | null {
  const lead = team.lead !== undefined ? team.lead : team.supervisor;
  return lead != null ? Number(lead) : null;
}

/** Employees who joined the team today after leaving another (DEC-028). */
export function movedInEmployeeIds(team: Pick<ResolvedTeam, 'joinedAt'>): number[] {
  return Object.keys(team.joinedAt ?? {}).map(Number).filter(id => Number.isInteger(id) && id > 0);
}

export interface TeamPlanningScope {
  supervisorEmployeeId: number | null;
  technicianEmployeeId: number | null;
  supervisorHrUserId: number | null;
  technicianHrUserId: number | null;
  /**
   * The team lead's hr_user (DEC-026 D4: the lead is the responsible person,
   * whatever the slot's legacy role). Its department is the team's device gate
   * (DEC-009 R-10) — a technician lead included, so an emergency team no longer
   * escapes the gate because it has no «supervisor».
   */
  leadHrUserId: number | null;
  // hr_users linked to branch-level (company) accounts: employee_id IS NULL, branch_id matches
  companyHrUserIds: number[];
  // union of supervisor + technician + company hr_user IDs used for explicit assignment matching
  actorHrUserIds: number[];
  reason: string | null;
}

/**
 * Resolves the set of hr_user IDs eligible to act as customer-assignment owners
 * for a team. Supports three assignment types:
 *   1. Supervisor assignment  — personal hr_user linked to the supervisor employee
 *   2. Technician assignment  — personal hr_user linked to the technician employee
 *   3. Company assignment     — branch-level hr_users (employee_id IS NULL, branch_id matches)
 *
 * actorHrUserIds is the union of all three and is used for explicit assignment matching.
 * Unassigned branch-owned records are handled separately by the planning SQL layer.
 * If branchId is omitted, company assignment lookup is skipped.
 */
export async function resolveTeamPlanningScope(team: {
  supervisor: number | null | undefined;
  technician: number | null | undefined;
  /** The team lead (DEC-026 D4). Omitted → the supervisor stands in for it. */
  lead?: number | null;
  /**
   * DEC-026 D4: every member whose personally owned clients enter the team
   * load (lead + owning field slots). When given it is the whole owner set
   * (F18); when omitted the owners are supervisor + technician.
   */
  ownerEmployeeIds?: number[];
  /**
   * Members whose owned clients stay out of the load even when their slot owns
   * (DEC-028 D4). Their role fields (supervisor/technician ids) are untouched.
   */
  nonOwnerEmployeeIds?: number[];
  branchId?: number | null;
}): Promise<TeamPlanningScope> {
  const supervisorEmployeeId = team.supervisor != null ? Number(team.supervisor) : null;
  const technicianEmployeeId = team.technician != null ? Number(team.technician) : null;
  const leadEmployeeId = planningLeadEmployeeId(team);
  const branchId = team.branchId != null ? Number(team.branchId) : null;

  const ownerEmployeeIds = planningOwnerEmployeeIds(team);
  // Looked up together: the owners, and the legacy ids for their own outputs.
  const employeeIds = [...new Set([
    supervisorEmployeeId,
    technicianEmployeeId,
    leadEmployeeId,
    ...ownerEmployeeIds,
  ].filter((id): id is number => id != null))];

  // Fetch company hr_user IDs in parallel with personal lookup when branchId is available
  const companyHrUserIdsPromise: Promise<number[]> =
    branchId != null
      ? pool
          .query<{ id: number }>(
            `SELECT id FROM hr_users WHERE employee_id IS NULL AND is_active = TRUE AND branch_id = $1`,
            [branchId],
          )
          .then(r => r.rows.map(row => Number(row.id)))
      : Promise.resolve([]);

  if (employeeIds.length === 0) {
    const companyHrUserIds = await companyHrUserIdsPromise;
    const actorHrUserIds = companyHrUserIds;
    return {
      supervisorEmployeeId,
      technicianEmployeeId,
      supervisorHrUserId: null,
      technicianHrUserId: null,
      leadHrUserId: null,
      companyHrUserIds,
      actorHrUserIds,
      reason:
        actorHrUserIds.length === 0
          ? 'TEAM_HAS_NO_SUPERVISOR_OR_TECHNICIAN'
          : 'TEAM_HAS_NO_SUPERVISOR_OR_TECHNICIAN_COMPANY_ONLY',
    };
  }

  const [{ rows }, companyHrUserIds] = await Promise.all([
    pool.query<{ id: number; employee_id: number }>(
      `SELECT id, employee_id FROM hr_users WHERE employee_id = ANY($1::int[]) AND is_active = TRUE`,
      [employeeIds],
    ),
    companyHrUserIdsPromise,
  ]);

  const hrUserByEmployee = new Map<number, number>();
  rows.forEach(row => {
    hrUserByEmployee.set(Number(row.employee_id), Number(row.id));
  });

  const supervisorHrUserId = supervisorEmployeeId != null ? (hrUserByEmployee.get(supervisorEmployeeId) ?? null) : null;
  const technicianHrUserId = technicianEmployeeId != null ? (hrUserByEmployee.get(technicianEmployeeId) ?? null) : null;
  const leadHrUserId = leadEmployeeId != null ? (hrUserByEmployee.get(leadEmployeeId) ?? null) : null;

  const ownerHrUserIds = ownerEmployeeIds
    .map(id => hrUserByEmployee.get(id) ?? null)
    .filter((id): id is number => id != null);
  const actorHrUserIds = [...new Set([...ownerHrUserIds, ...companyHrUserIds])];

  return {
    supervisorEmployeeId,
    technicianEmployeeId,
    supervisorHrUserId,
    technicianHrUserId,
    leadHrUserId,
    companyHrUserIds,
    actorHrUserIds,
    reason: actorHrUserIds.length === 0 ? 'TEAM_ACTORS_HAVE_NO_ACTIVE_HR_USER' : null,
  };
}
