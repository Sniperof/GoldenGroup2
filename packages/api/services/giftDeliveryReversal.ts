// ============================================================
// giftDeliveryReversal.ts — reverting a gift delivery recorded in the office
// (DEC-027 §3, DEC-023 D2–D5)
// ============================================================
// Read from the result's effects journal. Refused while anything moved since:
// the task, a later visit attempt, a gift record's status or a later event on
// one of its gift records. Otherwise, in one numbered operation: each gift
// record returns to the status it had, gets a «delivery_result_reverted»
// event, the task waits again, and the result row is stamped reverted (kept).
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import {
  findLaterAttempt, findLaterDependentResult, laterDependentResultMessage, isVisitRevert, journalMatchesTarget, restoreVisitAttempt, restoredTaskStatus,
  revertChannelParams, type ResultRevertTarget,
} from './resultRevertChannel.js';

export class GiftDeliveryReversalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'GiftDeliveryReversalError';
    this.status = status;
  }
}

export interface OfficeGiftReversalContext {
  resultId: number;
  authorizeBranch: (branchId: number) => boolean;
}

interface RecordedGiftEffects {
  giftRecords: Array<{ id: number; before: string; after: string }>;
  openTask: { id: number; before: Record<string, any>; after: Record<string, any> };
  visitTask: unknown;
  detachedBooking?: { visitId: string } | null;
}

const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');

export async function reverseOfficeGiftDelivery(
  db: PoolClient,
  openTaskId: number,
  context: ResultRevertTarget,
  reason: string,
  userId: number,
): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string; giftRecordIds: number[] }> {
  const why = (reason ?? '').trim();
  if (!why) throw new GiftDeliveryReversalError('سبب التراجع مطلوب');

  await db.query('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE', [openTaskId]);
  const windowHours = await getTaskResultEditWindowHours();
  const { rows: [t] } = await db.query(
    `SELECT ot.branch_id, c.branch_id AS client_branch_id, ot.status AS open_task_status,
            ot.last_waiting_status, ot.cancellation_reason, ot.expected_date::text,
            r.id AS result_id, r.reverted_at, r.final_decision, r.created_at,
            r.created_at <= clock_timestamp() - make_interval(hours => $3::int) AS correction_expired
       FROM open_tasks ot
       JOIN clients c ON c.id = ot.client_id
       JOIN visit_task_results r ON r.open_task_id = ot.id
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = 'gift_delivery'
        AND r.execution_channel = $4 AND ($5::bigint IS NULL OR r.visit_task_id = $5)
      FOR SHARE OF c`,
    [openTaskId, context.resultId, windowHours, ...revertChannelParams(context)],
  );
  if (!t) throw new GiftDeliveryReversalError('لا توجد نتيجة تسليم هدية من المكتب بهذا الرقم على المهمة', 404);
  if (!t.branch_id || (!isVisitRevert(context) && Number(t.branch_id) !== Number(t.client_branch_id)) || !context.authorizeBranch(Number(t.branch_id))) {
    throw new GiftDeliveryReversalError('ليست لديك صلاحية التراجع عن تسليم الهدية في هذا الفرع', 403);
  }
  if (t.reverted_at) throw new GiftDeliveryReversalError('تم التراجع عن هذا التسليم سابقاً', 409);
  if (!isVisitRevert(context) && t.correction_expired) throw new GiftDeliveryReversalError('انتهت مهلة تصحيح نتيجة المكتب', 409);
  await db.query('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE', [t.result_id]);
  const { rows: [again] } = await db.query('SELECT reverted_at FROM visit_task_results WHERE id = $1', [t.result_id]);
  if (again?.reverted_at) throw new GiftDeliveryReversalError('تم التراجع عن هذا التسليم سابقاً', 409);

  const resultId = Number(t.result_id);
  const { rows: [journal] } = await db.query<{ id: string; payload: RecordedGiftEffects }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'gift_delivery'
      ORDER BY id DESC LIMIT 1`,
    [resultId],
  );
  const effects = journal?.payload;
  if (!effects || !journalMatchesTarget(effects, context) || effects.openTask?.id !== openTaskId
      || !Array.isArray(effects.giftRecords) || effects.giftRecords.length === 0) {
    throw new GiftDeliveryReversalError('لا يوجد سجل آثار مكتمل للتراجع عن هذا التسليم', 409);
  }

  // ── DEC-023 D3: nothing moved since ─────────────────────────────────────
  const after = effects.openTask.after;
  if (!same(after.status, t.open_task_status) || !same(after.last_waiting_status, t.last_waiting_status)
      || !same(after.cancellation_reason, t.cancellation_reason)) {
    throw new GiftDeliveryReversalError('تغيّرت حالة المهمة منذ التسليم', 409);
  }
  // D3 (general rule): a later result elsewhere on the same device / contract / installment.
  const dependent = await findLaterDependentResult(db, openTaskId, resultId, context);
  if (dependent) throw new GiftDeliveryReversalError(laterDependentResultMessage(dependent), 409);
  const laterAttempt = await findLaterAttempt(db, openTaskId, context, t.created_at);
  if (laterAttempt) {
    throw new GiftDeliveryReversalError(`لا يمكن التراجع لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`, 409);
  }
  const ids = effects.giftRecords.map(record => Number(record.id));
  const { rows: current } = await db.query<{ id: number; status: string }>(
    'SELECT id, status FROM gift_records WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
    [ids],
  );
  for (const record of effects.giftRecords) {
    const row = current.find(item => Number(item.id) === Number(record.id));
    if (!row || row.status !== record.after) {
      throw new GiftDeliveryReversalError(`تغيّرت حالة الهدية #${record.id} منذ التسليم`, 409);
    }
  }
  const { rows: [laterEvent] } = await db.query(
    `SELECT gift_record_id, event_type FROM gift_record_events
      WHERE gift_record_id = ANY($1::int[]) AND created_at >= $2
        AND NOT (event_type = 'delivery_result_recorded' AND metadata->>'visitTaskResultId' = $3::text)
      ORDER BY id LIMIT 1`,
    [ids, t.created_at, String(resultId)],
  );
  if (laterEvent) {
    throw new GiftDeliveryReversalError(`سُجّل حدث لاحق على الهدية #${laterEvent.gift_record_id} منذ التسليم`, 409);
  }

  // ── The operation (DEC-023 D11), recorded before every log write ──────────
  const { rows: [operation] } = await db.query<{ id: string }>(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, 'gift_delivery_reversal', $2::jsonb) RETURNING id`,
    [resultId, JSON.stringify({ applicationEffectId: journal!.id, reason: why, userId, giftRecords: effects.giftRecords })],
  );
  const operationId = Number(operation.id);
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(operationId), why],
  );

  for (const record of effects.giftRecords) {
    await db.query(
      'UPDATE gift_records SET status = $2, updated_by = $3, updated_at = NOW() WHERE id = $1',
      [record.id, record.before, userId],
    );
  }
  await db.query(
    `INSERT INTO gift_record_events (gift_record_id, event_type, actor_user_id, previous_status, new_status, reason, metadata)
     SELECT record.id, 'delivery_result_reverted', $2, record.after, record.before, $3,
            jsonb_build_object('visitTaskResultId', $4::bigint, 'operationId', $5::bigint, 'openTaskId', $6::bigint)
       FROM jsonb_to_recordset($1::jsonb) AS record(id int, before text, after text)`,
    [JSON.stringify(effects.giftRecords), userId, why, resultId, operationId, openTaskId],
  );

  // The task waits again. A detached appointment may have released its slot.
  const previous = effects.openTask.before;
  const newStatus = restoredTaskStatus(effects);
  await restoreVisitAttempt(db, openTaskId, effects, context);
  await db.query(
    `UPDATE open_tasks SET status = $2, last_waiting_status = $3, cancellation_reason = $4, updated_at = NOW()
      WHERE id = $1`,
    [openTaskId, newStatus, previous.last_waiting_status ?? null, previous.cancellation_reason ?? null],
  );
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'status_change', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, String(t.open_task_status ?? ''), newStatus, why, operationId],
  );
  const undone = [
    `عملية تراجع #${operationId}`,
    ids.length === 1 ? 'الهدية تعود بانتظار التسليم' : `${ids.length} هدايا تعود بانتظار التسليم`,
  ].join(' · ');
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'result_reverted', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, t.final_decision ?? null, undone, why, operationId],
  );
  await db.query(
    `UPDATE visit_task_results
        SET reverted_at = clock_timestamp(), reverted_by = $2, revert_reason = $3, revert_operation_id = $4
      WHERE id = $1`,
    [resultId, userId, why, operationId],
  );

  return { visitTaskResultId: resultId, operationId, openTaskStatus: newStatus, giftRecordIds: ids };
}
