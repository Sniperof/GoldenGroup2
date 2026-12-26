import type { AuthContext, AuthorizationResult, ListAccessPlan } from '@golden-crm/shared';
import { authorize, resolveListAccessScope } from '../services/authorizationService.js';

export const MY_VISITS_PERMISSION = 'field_visits.my_visits.view';

export interface FieldVisitAccessSubject {
  branch_id: number | null;
  team_snapshot?: unknown;
  reassigned_supervisor_id?: unknown;
  reassigned_technician_id?: unknown;
  reassigned_trainee_id?: unknown;
  /** Read it with the ids above: a reassigned typed team keeps its full crew here. */
  reassigned_team_snapshot?: unknown;
}

/**
 * Field-visits domain policy (engineering standard §4.3, §6).
 *
 * The management page supports GLOBAL/BRANCH only: a personal view belongs to
 * the dedicated "my visits" permission, never to field_visits.view. Working on a
 * visit (field_visits.edit) also accepts ASSIGNED: the visits of the actor's own
 * team, and nothing else (2026-12-26).
 */
export function canViewFieldVisit(
  context: AuthContext,
  branchId: number | null,
): AuthorizationResult {
  const grant = context.grants.find(item => item.permission === 'field_visits.view');
  if (!context.isSuperAdmin && grant?.scope === 'ASSIGNED') {
    return { allowed: false, reason: 'ASSIGNMENT_FORBIDDEN', grant };
  }
  return authorize(context, { permission: 'field_visits.view', branchId });
}

export function canEditFieldVisit(
  context: AuthContext,
  visit: FieldVisitAccessSubject,
  actorEmployeeId: number | null,
): AuthorizationResult {
  const onTeam = actorEmployeeId != null && getVisitTeamEmployeeIds(visit).includes(actorEmployeeId);
  return authorize(context, {
    permission: 'field_visits.edit',
    branchId: visit.branch_id,
    assignedUserId: onTeam ? context.userId : null,
  });
}

export function canViewOwnFieldVisit(
  context: AuthContext,
  visit: FieldVisitAccessSubject,
  actorEmployeeId: number | null,
): AuthorizationResult {
  const permissionResult = authorize(context, {
    permission: MY_VISITS_PERMISSION,
    branchId: visit.branch_id,
  });
  if (!permissionResult.allowed) return permissionResult;

  if (
    actorEmployeeId == null
    || !getVisitTeamEmployeeIds(visit).includes(actorEmployeeId)
  ) {
    return {
      allowed: false,
      reason: 'ASSIGNMENT_FORBIDDEN',
      grant: permissionResult.grant,
    };
  }

  return permissionResult;
}

export function canViewFieldVisitOrOwn(
  context: AuthContext,
  visit: FieldVisitAccessSubject,
  actorEmployeeId: number | null,
): AuthorizationResult {
  const managementResult = canViewFieldVisit(context, visit.branch_id);
  if (managementResult.allowed) return managementResult;
  return canViewOwnFieldVisit(context, visit, actorEmployeeId);
}

export function getFieldVisitListAccessPlan(context: AuthContext): ListAccessPlan {
  const plan = resolveListAccessScope(context, 'field_visits.view');
  if (plan.scope !== 'ASSIGNED') return plan;

  return {
    scope: 'NONE',
    userId: plan.userId,
    allowedBranchIds: [],
  };
}

/** The crew that goes, read as public.field_visit_member_ids (migration 507) reads it. */
export function getVisitTeamEmployeeIds(visit: FieldVisitAccessSubject): number[] {
  const replaced = visit.reassigned_supervisor_id != null
    || visit.reassigned_technician_id != null
    || visit.reassigned_trainee_id != null;
  const crew = readCrew(visit.reassigned_team_snapshot) ?? (replaced ? null : readCrew(visit.team_snapshot));
  if (crew) return crew;

  const ids = [
    toPositiveInteger(visit.reassigned_supervisor_id)
      ?? readTeamEmployeeId(visit.team_snapshot, 'supervisorEmployeeId'),
    toPositiveInteger(visit.reassigned_technician_id)
      ?? readTeamEmployeeId(visit.team_snapshot, 'technicianEmployeeId'),
    toPositiveInteger(visit.reassigned_trainee_id)
      ?? readTeamEmployeeId(visit.team_snapshot, 'traineeEmployeeId'),
  ].filter((id): id is number => id != null);

  return [...new Set(ids)];
}

/** DEC-026 typed teams list every travelling member, whatever the slot. */
function readCrew(snapshot: unknown): number[] | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const ids = (snapshot as Record<string, unknown>).fieldEmployeeIds;
  if (!Array.isArray(ids)) return null;
  return [...new Set(ids.map(toPositiveInteger).filter((id): id is number => id != null))];
}

function readTeamEmployeeId(snapshot: unknown, key: string): number | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return toPositiveInteger((snapshot as Record<string, unknown>)[key]);
}

function toPositiveInteger(value: unknown): number | null {
  const numeric = typeof value === 'string' ? Number(value) : value;
  return Number.isInteger(numeric) && (numeric as number) > 0 ? (numeric as number) : null;
}
