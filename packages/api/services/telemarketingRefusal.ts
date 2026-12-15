// DEC-033 — "not interested" is a refusal of tasks the telemarketer picks.
//
// One server transaction records the call and applies its effect:
//   D1  only the picked tasks of the contact target are touched;
//   D2  marketing tasks (task_type_config.contact_target_visit_type =
//       'marketing') are cancelled; every other task goes back to waiting;
//   D3  no client cooldown; a task sent back to waiting is held out of
//       planning until refusal_deferred_until (CURRENT_DATE + setting);
//   D4  the reason lives on customer_call_logs, the per-task effect on
//       call_task_links (refused links are the call's subject, is_primary);
//   D5  refusing every open task of the target closes it
//       (closing_reason = 'all_tasks_refused');
//   D6  the reason is mandatory, from not_interested_reasons; «أخرى» needs a
//       note.
//
// Access, branch, contact-control and the target lock are checked by the
// route before this runs; this module owns the data rules.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { OPEN_TASK_PRE_SCHEDULE_CANCELLABLE_STATUSES } from '@golden-crm/shared';
import {
  cancelLockedOpenTaskWithReasonText,
  loadOpenTaskCancellationSubject,
} from './openTaskCancellation.js';
import { markContactTargetFirstContact } from './contactTargetLocks.js';
import { syncContactTargetSiblingItems } from './taskListItemSync.js';
import { resolveCommunication } from './telemarketingCallOutcome.js';

export const NOT_INTERESTED_REASON_CATEGORY = 'not_interested_reasons';
export const REFUSAL_OTHER_REASON_VALUE = 'أخرى';
export const REFUSAL_DEFERRAL_SETTING = 'refused_task_deferral_days';
export const REFUSAL_DEFERRAL_DEFAULT_DAYS = 7;

export class TaskRefusalError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'TaskRefusalError';
  }
}

export interface TaskRefusalInput {
  taskListId: string;
  itemId: string;
  contactTargetId: number | null;
  clientId: number;
  teamKey: string;
  branchId: number | null;
  userId: number;
  callerRole: string | null;
  refusedTaskIds: unknown;
  reasonId: unknown;
  reasonNote?: unknown;
  deferralDays: number;
  contactId?: string | null;
  contactNumber?: string | null;
  contactLabel?: string | null;
  communicationChannel?: string | null;
  communicationMethod?: string | null;
  notes?: string | null;
}

export type TaskRefusalEffect = 'cancelled' | 'deferred';

export interface TaskRefusalResult {
  telemarketingCallLogId: string;
  customerCallId: string;
  reasonLabel: string;
  contactTargetClosed: boolean;
  tasks: Array<{ taskId: number; effect: TaskRefusalEffect; deferredUntil: string | null }>;
}

/** Only `marketing` work is cancelled by a refusal; anything else is deferred (D2). */
export function refusalEffectForVisitType(visitType: string | null | undefined): TaskRefusalEffect {
  return visitType === 'marketing' ? 'cancelled' : 'deferred';
}

export function parseRefusedTaskIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids = value.map((id) => Number(id));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) return [];
  return [...new Set(ids)];
}

interface ResolvedReason {
  id: number;
  label: string;
}

export async function resolveRefusalReason(
  db: Pick<PoolClient, 'query'>,
  reasonId: unknown,
  reasonNote: unknown,
): Promise<ResolvedReason> {
  const id = Number(reasonId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new TaskRefusalError('سبب عدم الاهتمام مطلوب', 400, 'REFUSAL_REASON_REQUIRED');
  }
  const { rows } = await db.query(
    `SELECT id, value, metadata
       FROM system_lists
      WHERE id = $1 AND category = $2 AND is_active = TRUE
      LIMIT 1`,
    [id, NOT_INTERESTED_REASON_CATEGORY],
  );
  if (!rows[0]) {
    throw new TaskRefusalError('سبب عدم الاهتمام غير صالح', 400, 'REFUSAL_REASON_INVALID');
  }
  const value = String(rows[0].value).trim();
  const metadata = rows[0].metadata && typeof rows[0].metadata === 'object' ? rows[0].metadata : {};
  const label = typeof metadata.label === 'string' && metadata.label.trim() ? metadata.label.trim() : value;
  const note = typeof reasonNote === 'string' ? reasonNote.trim() : '';
  if (value === REFUSAL_OTHER_REASON_VALUE && !note) {
    throw new TaskRefusalError('اكتب ملاحظة توضح السبب عند اختيار «أخرى»', 400, 'REFUSAL_NOTE_REQUIRED');
  }
  return { id: Number(rows[0].id), label: note ? `${label} — ${note}` : label };
}

interface TargetTask {
  id: number;
  taskType: string;
  status: string;
  visitType: string | null;
}

/**
 * Open (not yet booked) tasks of the card the telemarketer is working on:
 * every task of the contact target in this list, or the item's own task when
 * the item has no contact target. Rows are locked for the transaction.
 */
async function loadTargetTasks(db: PoolClient, input: TaskRefusalInput): Promise<TargetTask[]> {
  const { rows: idRows } = await db.query(
    input.contactTargetId != null
      ? `SELECT DISTINCT open_task_id
           FROM telemarketing_task_list_items
          WHERE task_list_id = $1 AND contact_target_id = $2 AND open_task_id IS NOT NULL`
      : `SELECT DISTINCT open_task_id
           FROM telemarketing_task_list_items
          WHERE task_list_id = $1 AND id = $2 AND open_task_id IS NOT NULL`,
    [input.taskListId, input.contactTargetId ?? input.itemId],
  );
  const ids = idRows.map((row: any) => Number(row.open_task_id));
  if (ids.length === 0) return [];
  const { rows } = await db.query(
    `SELECT ot.id, ot.task_type AS "taskType", ot.status, ttc.contact_target_visit_type AS "visitType"
       FROM open_tasks ot
       LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
      WHERE ot.id = ANY($1::int[])
        AND ot.client_id = $2
        AND ot.status = ANY($3::text[])
      ORDER BY ot.id
      FOR UPDATE OF ot`,
    [ids, input.clientId, [...OPEN_TASK_PRE_SCHEDULE_CANCELLABLE_STATUSES]],
  );
  return rows.map((row: any) => ({
    id: Number(row.id),
    taskType: String(row.taskType),
    status: String(row.status),
    visitType: row.visitType ?? null,
  }));
}

export async function recordTaskRefusal(
  db: PoolClient,
  input: TaskRefusalInput,
): Promise<TaskRefusalResult> {
  const reason = await resolveRefusalReason(db, input.reasonId, input.reasonNote);
  // DEC-034 D4: channel from the fixed list; the reports column gets the derived method.
  const communication = resolveCommunication(input.communicationChannel, input.communicationMethod);

  const refusedIds = parseRefusedTaskIds(input.refusedTaskIds);
  if (refusedIds.length === 0) {
    throw new TaskRefusalError('اختر مهمة واحدة على الأقل رفضها الزبون', 400, 'REFUSAL_TASKS_REQUIRED');
  }

  const targetTasks = await loadTargetTasks(db, input);
  const targetById = new Map(targetTasks.map((task) => [task.id, task]));
  if (refusedIds.some((id) => !targetById.has(id))) {
    throw new TaskRefusalError(
      'إحدى المهام المختارة ليست مفتوحة ضمن جهة الاتصال هذه',
      409,
      'REFUSAL_TASK_NOT_IN_TARGET',
    );
  }

  // ── The call, in both call tables (the second stays the reports' source) ──
  const telemarketingCallLogId = randomUUID();
  await db.query(
    `INSERT INTO telemarketing_call_logs (
       id, entity_type, entity_id, task_list_id, team_key, outcome,
       contact_label, contact_number, notes, timestamp, called_by,
       communication_method, branch_id, contact_target_id
     ) VALUES ($1, 'client', $2, $3, $4, 'not_interested', $5, $6, $7, NOW(), $8, $9, $10, $11)`,
    [
      telemarketingCallLogId,
      input.clientId,
      input.taskListId,
      input.teamKey,
      input.contactLabel ?? null,
      input.contactNumber ?? null,
      input.notes ?? '',
      input.userId,
      communication.method,
      input.branchId,
      input.contactTargetId,
    ],
  );

  const customerCallId = randomUUID();
  await db.query(
    `INSERT INTO customer_call_logs (
       id, customer_id, contact_id, contact_number, contact_label,
       caller_id, caller_role, call_date, outcome, source_type, source_id,
       notes, branch_id, communication_channel, status,
       refusal_reason_id, refusal_reason_label
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), 'not_interested', 'telemarketing_task', $8,
               $9, $10, $11, 'completed', $12, $13)`,
    [
      customerCallId,
      input.clientId,
      input.contactId ?? null,
      input.contactNumber ?? null,
      input.contactLabel ?? null,
      input.userId,
      input.callerRole,
      input.itemId,
      input.notes ?? null,
      input.branchId,
      communication.channel,
      reason.id,
      reason.label,
    ],
  );

  // Every task of the card is linked (the call shows on each task page); the
  // refused ones are the call's subject. Snapshots are taken before any change.
  const refusedSet = new Set(refusedIds);
  for (const task of targetTasks) {
    await db.query(
      `INSERT INTO call_task_links (call_id, task_id, task_due_date_snapshot, task_status_snapshot, is_primary)
       SELECT $1, ot.id, ot.due_date, ot.status, $3 FROM open_tasks ot WHERE ot.id = $2
       ON CONFLICT (call_id, task_id) DO NOTHING`,
      [customerCallId, task.id, refusedSet.has(task.id)],
    );
  }

  // ── Effect on each refused task (D2, D3) ──────────────────────────────────
  const taskReason = `رفض الزبون (غير مهتم) — ${reason.label}`;
  const effects: TaskRefusalResult['tasks'] = [];
  for (const taskId of refusedIds) {
    const task = targetById.get(taskId)!;
    const effect = refusalEffectForVisitType(task.visitType);
    let deferredUntil: string | null = null;

    if (effect === 'cancelled') {
      const subject = await loadOpenTaskCancellationSubject(db, taskId);
      if (!subject) {
        throw new TaskRefusalError('المهمة غير موجودة', 404, 'REFUSAL_TASK_NOT_FOUND');
      }
      await cancelLockedOpenTaskWithReasonText(db, subject, taskReason, input.userId, input.callerRole);
      await db.query(
        `UPDATE open_tasks SET refusal_reason = $2, refusal_call_id = $3 WHERE id = $1`,
        [taskId, reason.label, customerCallId],
      );
    } else {
      const { rows } = await db.query(
        `UPDATE open_tasks
            SET status = CASE
                  WHEN status IN ('assigned', 'in_scheduling')
                    THEN COALESCE(NULLIF(last_waiting_status, ''), 'open')
                  ELSE status
                END,
                assigned_team_key = NULL,
                assigned_for_date = NULL,
                assigned_at = NULL,
                assigned_scope_id = NULL,
                refusal_deferred_until = CURRENT_DATE + $2::int,
                refusal_reason = $3,
                refusal_call_id = $4,
                updated_at = NOW()
          WHERE id = $1
          RETURNING status, refusal_deferred_until::text AS "deferredUntil"`,
        [taskId, input.deferralDays, reason.label, customerCallId],
      );
      deferredUntil = rows[0]?.deferredUntil ?? null;
      const newStatus = rows[0]?.status ?? task.status;
      if (newStatus !== task.status) {
        await db.query(
          `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, reason)
           VALUES ($1, 'status_change', $2, $3, $4, $5, $6)`,
          [taskId, input.userId, input.callerRole, task.status, newStatus, `${taskReason} — مؤجلة حتى ${deferredUntil}`],
        );
      }
    }

    await db.query(
      `UPDATE call_task_links
          SET refusal_effect = $3, refusal_deferred_until = $4::date
        WHERE call_id = $1 AND task_id = $2`,
      [customerCallId, taskId, effect, deferredUntil],
    );
    if (input.contactTargetId != null) {
      await db.query(
        `UPDATE contact_target_open_tasks
            SET link_status = 'closed', updated_at = NOW()
          WHERE contact_target_id = $1 AND open_task_id = $2 AND link_status <> 'closed'`,
        [input.contactTargetId, taskId],
      );
    }
    effects.push({ taskId, effect, deferredUntil });
  }

  // ── The card: items and contact target (D5) ───────────────────────────────
  await db.query(
    `UPDATE telemarketing_task_list_items
        SET status = 'called', call_outcome = 'not_interested'
      WHERE task_list_id = $1 AND id = $2`,
    [input.taskListId, input.itemId],
  );
  await syncContactTargetSiblingItems(db, input.taskListId, input.itemId);

  const allRefused = targetTasks.every((task) => refusedSet.has(task.id));
  if (input.contactTargetId != null) {
    await markContactTargetFirstContact(db, input.contactTargetId, input.userId);
    if (allRefused) {
      await db.query(
        `UPDATE contact_targets
            SET status = 'closed',
                latest_call_outcome = 'not_interested',
                closing_reason = 'all_tasks_refused',
                closed_by = $2,
                closed_at = COALESCE(closed_at, NOW()),
                locked_by_hr_user_id = NULL,
                locked_at = NULL,
                updated_at = NOW()
          WHERE id = $1`,
        [input.contactTargetId, input.userId],
      );
    } else {
      await db.query(
        `UPDATE contact_targets
            SET latest_call_outcome = 'not_interested',
                status = CASE WHEN status IN ('new', 'queued', 'in_call_list') THEN 'contacted' ELSE status END,
                updated_at = NOW()
          WHERE id = $1`,
        [input.contactTargetId],
      );
    }
  }

  return {
    telemarketingCallLogId,
    customerCallId,
    reasonLabel: reason.label,
    contactTargetClosed: input.contactTargetId != null && allRefused,
    tasks: effects,
  };
}
