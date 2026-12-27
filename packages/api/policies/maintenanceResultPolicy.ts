import type { AuthContext, AuthorizationResult } from '@golden-crm/shared';
import { authorize } from '../services/authorizationService.js';
import { canViewOpenTask } from './openTaskPolicy.js';
import { canViewFieldVisitOrOwn, getVisitTeamEmployeeIds, type FieldVisitAccessSubject } from './fieldVisitPolicy.js';

/**
 * Reading a maintenance (emergency / periodic) result: the result itself, its
 * parts, payments, installments, and the device's technical history.
 *
 * Whoever may RECORD the result may read it back: before, reading needed
 * marketing_visits.view while saving needed marketing_visits.update_result, so a
 * supervisor holding only the second could save parts and never see them
 * (2026-11-04). Any of these keys opens the read:
 */
export const MAINTENANCE_RESULT_READ_KEYS = [
  'marketing_visits.view',
  'marketing_visits.update_result',
  'tasks.results.record',
] as const;

/**
 * Recording a maintenance result while the visit is open. tasks.results.record
 * records every other task type and shows the button, while the save here asked
 * for the older marketing key only and refused its holder. Either key records
 * now (2026-12-26), so no role loses what it had.
 */
export const MAINTENANCE_RECORD_KEYS = ['tasks.results.record', 'marketing_visits.update_result'] as const;

/** Once the visit completed, only the results editor may re-enter one (DEC-023). */
export function canRecordMaintenanceResult(
  context: AuthContext,
  visit: FieldVisitAccessSubject,
  visitCompleted: boolean,
  actorEmployeeId: number | null,
): AuthorizationResult {
  const onTeam = actorEmployeeId != null && getVisitTeamEmployeeIds(visit).includes(actorEmployeeId);
  let denied: AuthorizationResult = { allowed: false, reason: 'MISSING_PERMISSION' };
  for (const permission of visitCompleted ? ['field_visits.edit_results'] : MAINTENANCE_RECORD_KEYS) {
    const result = authorize(context, {
      permission, branchId: visit.branch_id, assignedUserId: onTeam ? context.userId : null,
    });
    if (result.allowed) return result;
    if (result.reason !== 'MISSING_PERMISSION') denied = result;
  }
  return denied;
}

export interface MaintenanceResultSubject {
  /** Branch of the task (or of the contract, for device history). */
  branchId: number | null;
  /** The visits that carry the task (or the contract's device). */
  visits: FieldVisitAccessSubject[];
}

/**
 * Before, the read endpoints checked the key only: any holder — ASSIGNED
 * included — read any task's result and payment amounts company-wide by id.
 * Now the record's branch must be in the grant's scope, and an ASSIGNED grant
 * reads only a task whose visit team includes the actor (the «my visits» team).
 */
export function canReadMaintenanceResult(
  context: AuthContext,
  subject: MaintenanceResultSubject,
  actorEmployeeId: number | null,
): AuthorizationResult {
  if (context.isSuperAdmin) return { allowed: true, reason: 'SUPER_ADMIN' };

  let lastDenied: AuthorizationResult = { allowed: false, reason: 'MISSING_PERMISSION' };
  for (const permission of MAINTENANCE_RESULT_READ_KEYS) {
    const grant = context.grants.find(item => item.permission === permission);
    if (!grant) continue;

    const branchResult = authorize(context, { permission, branchId: subject.branchId });
    if (!branchResult.allowed) {
      lastDenied = branchResult;
      continue;
    }
    if (grant.scope !== 'ASSIGNED') return branchResult;

    const onTeam = actorEmployeeId != null
      && subject.visits.some(visit => getVisitTeamEmployeeIds(visit).includes(actorEmployeeId));
    if (onTeam) return branchResult;
    lastDenied = { allowed: false, reason: 'ASSIGNMENT_FORBIDDEN', grant };
  }
  return lastDenied;
}

/** Check the exact visit carrying this result, including reassignments. */
export async function allowsMaintenanceVisit(db:Pick<import('pg').PoolClient,'query'>,context:AuthContext,
  visitId:number,permission:string,lock=false){
 const {rows:[visit]}=await db.query(`SELECT fv.branch_id,fv.team_snapshot,fv.reassigned_supervisor_id,
   fv.reassigned_technician_id,fv.reassigned_trainee_id,fv.reassigned_team_snapshot,actor.employee_id
   FROM field_visits fv LEFT JOIN hr_users actor ON actor.id=$2 AND actor.is_active
   WHERE fv.id=$1 ${lock?'FOR UPDATE OF fv':''}`,[visitId,context.userId]);
 if(!visit)return false;
 const assigned=visit.employee_id!=null&&getVisitTeamEmployeeIds(visit).includes(Number(visit.employee_id));
 return authorize(context,{permission,branchId:visit.branch_id,assignedUserId:assigned?context.userId:null}).allowed;
}

export type MaintenanceBlocker = {kind:'task'|'visit'|'part'|'installment'|'result'; id:number};

// Editing the original visit does not confer access to a dependent record.
export async function visibleMaintenanceReference(
  db:Pick<import('pg').PoolClient,'query'>, context:AuthContext, ref:MaintenanceBlocker,
):Promise<string> {
  if(!Number.isSafeInteger(ref.id) || ref.id<=0) return '';
  const label=' #'+ref.id;
  if(context.isSuperAdmin) return label;
  if(ref.kind==='task'){
    const {rows:[task]}=await db.query('SELECT branch_id FROM open_tasks WHERE id=$1',[ref.id]);
    return task && canViewOpenTask(context,task.branch_id).allowed ? label : '';
  }
  if(ref.kind==='visit'){
    const {rows:[v]}=await db.query(`SELECT f.branch_id,f.team_snapshot,f.reassigned_supervisor_id,
      f.reassigned_technician_id,f.reassigned_trainee_id,f.reassigned_team_snapshot,u.employee_id FROM field_visits f
      LEFT JOIN hr_users u ON u.id=$2 AND u.is_active WHERE f.id=$1`,[ref.id,context.userId]);
    return v && canViewFieldVisitOrOwn(context,v,v.employee_id).allowed ? label : '';
  }
  // Other result types have their own read policies. Do not infer access.
  if(ref.kind==='result') return '';
  const source=ref.kind==='part'
    ? 'emergency_result_parts b JOIN visit_tasks vt ON vt.id=b.visit_task_id AND vt.source_open_task_id=b.open_task_id'
    : 'emergency_installments b JOIN visit_tasks vt ON vt.source_open_task_id=b.open_task_id';
  const {rows}=await db.query(`SELECT f.branch_id, f.team_snapshot,f.reassigned_supervisor_id,
    f.reassigned_technician_id,f.reassigned_trainee_id,f.reassigned_team_snapshot,ot.branch_id AS task_branch,u.employee_id
    FROM ${source} JOIN open_tasks ot ON ot.id=b.open_task_id
    JOIN field_visits f ON f.id=vt.field_visit_id
    LEFT JOIN hr_users u ON u.id=$2 AND u.is_active WHERE b.id=$1`,[ref.id,context.userId]);
  if(!rows.length) return '';
  return canReadMaintenanceResult(context,{branchId:rows[0].task_branch,visits:rows},rows[0].employee_id).allowed ? label : '';
}
