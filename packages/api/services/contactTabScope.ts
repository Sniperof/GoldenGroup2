import type { Request, Response } from 'express';
import pool from '../db.js';
import { authorize } from './authorizationService.js';
import { canAccessTaskList } from './telemarketingScope.js';
import { loadClientSubject } from './customerOwnership.js';

export const contactTaskSql = `SELECT 1 FROM open_tasks ot
           LEFT JOIN installed_devices d ON d.id = ot.device_id
           LEFT JOIN contact_targets ct ON ct.id = $8 AND ct.target_type = 'client'
             AND ct.target_id = $2 AND ct.branch_id = $3 AND ct.team_key = $4 AND ct.date = $5::date
           LEFT JOIN contact_target_open_tasks link ON link.contact_target_id = ct.id
             AND link.open_task_id = ot.id AND link.team_key = ct.team_key
             AND link.branch_id = ct.branch_id AND link.date = ct.date
           WHERE ot.id = $1 AND ot.client_id = $2 AND ot.branch_id = $3
             AND (NOT $6::boolean OR ot.task_type = 'device_demo')
             AND (($7::boolean AND ot.device_id IS NULL)
                  OR (d.customer_id = ot.client_id AND d.branch_id = ot.branch_id))
             AND ($8::bigint IS NULL OR ct.id IS NOT NULL)
             AND (
               (NOT $9::boolean AND ot.status IN ('assigned', 'in_scheduling', 'scheduled', 'needs_follow_up')
                AND ot.assigned_team_key = $4 AND ot.assigned_for_date = $5::date
                AND (link.link_status IS NULL OR link.link_status IN ('ready','queued')))
               OR
               (ct.status = 'closed' AND link.link_status IN ('ready','queued','closed')
                AND (ot.assigned_for_date IS DISTINCT FROM $5::date OR ot.assigned_team_key = $4)
                AND (
                  (ct.closing_reason = 'booked' AND ct.latest_visit_id IS NOT NULL)
                  OR (ct.closing_reason = 'all_tasks_refused' AND link.link_status = 'closed')
                  OR ct.closing_reason = 'manual_telemarketer'
                  OR (ct.closing_reason = 'tasks_cancelled' AND link.link_status = 'closed')
                  OR ($9::boolean AND ct.closing_reason IN ('plan_ended_manual','plan_ended_automatic')
                      AND link.link_status = 'closed' AND (
                        EXISTS (
                          SELECT 1 FROM task_activity_log history
                          WHERE history.task_id = ot.id AND history.event_type = 'status_change'
                            AND history.reason = ct.closing_reason AND history.created_at = ct.closed_at
                            AND history.old_value IN ('assigned','in_scheduling')
                        )
                        -- Day close skips these tasks: no log row, and they keep this
                        -- team and day. A withdrawal clears both, so it stays denied.
                        OR (ot.status IN ('needs_follow_up','completed','cancelled')
                            AND ot.assigned_team_key = $4 AND ot.assigned_for_date = $5::date)
                      ))
                ))
             )`;

export type ContactScope = { branchId: number; list: string; item: string; target: number | null; demoOnly: boolean; can: (permission: string) => boolean };

// Missing context keeps profile behavior. Invalid context always fails closed.
export async function contactScope(req: Request, res: Response, clientId: number, permissions: string[], ids = req.query): Promise<ContactScope | undefined | false> {
  const { contactList: list, contactItem: item } = ids;
  if (list === undefined && item === undefined) return undefined;
  res.set('Cache-Control', 'no-store');
  const deny = () => { res.status(403).json({error: 'غير مسموح ضمن جهة الاتصال'}); return false as const; };
  const auth = req.authContext;
  if (!auth || typeof list !== 'string' || typeof item !== 'string' || !list || !item || !Number.isSafeInteger(clientId) || clientId < 1) return deny();
  const { rows: [row] } = await pool.query(
    `SELECT tl.team_key, tl.date, tl.branch_id, tl.status, i.open_task_id, i.contact_target_id, c.branch_id = tl.branch_id AS local_client
       FROM telemarketing_task_lists tl JOIN telemarketing_task_list_items i ON i.task_list_id = tl.id
       JOIN clients c ON c.id = i.entity_id AND c.deleted_at IS NULL
      WHERE tl.id = $1 AND i.id = $2 AND i.entity_type = 'client' AND i.entity_id = $3`, [list,item,clientId]);
  if (!row?.branch_id) return deny();
  const branchId = Number(row.branch_id);
  const subject = await loadClientSubject(clientId);
  if (!subject) return deny();
  const can = (permission: string) => authorize(auth, {permission, branchId,
    assignedUserId: subject.assignedUserIds.includes(auth.userId) ? auth.userId : null}).allowed;
  const demoOnly = !can('telemarketing.lists.view');
  if ((demoOnly && !can('telemarketing.lists.view_device_demo')) || !permissions.some(can) ||
      !await canAccessTaskList(auth, {teamKey:row.team_key, date:row.date, branchId})) return deny();
  if (row.open_task_id != null) {
    const result = await pool.query(contactTaskSql,[row.open_task_id,clientId,branchId,row.team_key,row.date,demoOnly,!!row.local_client,row.contact_target_id,row.status==='closed']);
    if (!result.rows[0]) return deny();
  } else if (!row.local_client || demoOnly) return deny();
  return {branchId,list,item,target:row.contact_target_id == null ? null : Number(row.contact_target_id),demoOnly,can};
}

export function giftInServiceBranch(alias: 'gr' | 'g', branch: string, customer: string) {
  return `(EXISTS (SELECT 1 FROM installed_devices gdv WHERE gdv.contract_id = ${alias}.contract_id
           AND gdv.branch_id = ${branch} AND gdv.customer_id = ${customer})
       OR (${alias}.responsible_branch_id = ${branch} AND ${alias}.status IN ('promised','approved_for_delivery','delivery_task_created')))`;
}

export const contactTasksSql = `SELECT DISTINCT ot.id, ot.task_type AS "taskType", ot.reason, ot.priority
       FROM telemarketing_task_list_items i
       JOIN open_tasks ot ON ot.id = i.open_task_id AND ot.client_id = i.entity_id
       JOIN telemarketing_task_lists tl ON tl.id = i.task_list_id
      WHERE i.task_list_id = $1 AND i.entity_id = $2 AND i.entity_type = 'client'
        AND ot.branch_id = $3 AND (NOT $4::boolean OR ot.task_type = 'device_demo')
        AND ((i.contact_target_id = $5) OR ($5::bigint IS NULL AND i.id = $6))
        AND ot.assigned_team_key = tl.team_key AND ot.assigned_for_date = tl.date::date
        AND ot.status IN ('assigned','in_scheduling','scheduled','waiting_execution','needs_follow_up')
        AND (i.contact_target_id IS NULL OR EXISTS (
          SELECT 1 FROM contact_target_open_tasks link
          WHERE link.contact_target_id = i.contact_target_id AND link.open_task_id = ot.id
            AND link.team_key = tl.team_key AND link.date = tl.date::date AND link.branch_id = $3
            AND link.link_status IN ('ready','queued','closed')
        ))
        AND (ot.device_id IS NULL OR EXISTS (
          SELECT 1 FROM installed_devices d WHERE d.id = ot.device_id
            AND d.customer_id = i.entity_id AND d.branch_id = $3
        ))
      ORDER BY ot.id`;
export async function listContactTasks(scope: ContactScope, clientId: number) {
  if (!scope.can('open_tasks.view')) return [];
  const { rows } = await pool.query(
    contactTasksSql, [scope.list,clientId,scope.branchId,scope.demoOnly,scope.target,scope.item]);
  return rows;
}
