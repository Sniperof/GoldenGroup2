// ============================================================
// goldenCardDeliveryReversal.ts — reverting a VIP card delivery recorded in
// the office (DEC-027 §3, DEC-023 D2–D5)
// ============================================================
// Read from the result's effects journal. Refused while anything moved since:
// the task, a later visit attempt, or any card link / warranty card stamp.
// Otherwise, in one numbered operation: each warranty loses the card stamp
// this task wrote, its link returns to «active», the task waits again, and
// the result row is stamped reverted (kept).
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import {
  findLaterAttempt, findLaterDependentResult, laterDependentResultMessage, isVisitRevert, journalMatchesTarget, restoreVisitAttempt, restoredTaskStatus,
  revertChannelParams, type ResultRevertTarget,
} from './resultRevertChannel.js';

export class GoldenCardReversalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'GoldenCardReversalError';
    this.status = status;
  }
}

interface CardState { linkStatus: string; cardDeliveryTaskId: number | string | null }
interface RecordedCardEffects {
  cards: Array<{ warrantyId: number; before: CardState; after: CardState }>;
  openTask: { id: number; before: Record<string, any>; after: Record<string, any> };
  visitTask: unknown;
  detachedBooking?: { visitId: string } | null;
}

const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');

export async function reverseOfficeGoldenCardDelivery(
  db: PoolClient,
  openTaskId: number,
  context: ResultRevertTarget,
  reason: string,
  userId: number,
): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string; warrantyIds: number[] }> {
  const why = (reason ?? '').trim();
  if (!why) throw new GoldenCardReversalError('سبب التراجع مطلوب');

  await db.query('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE', [openTaskId]);
  const windowHours = await getTaskResultEditWindowHours();
  const { rows: [t] } = await db.query(
    `SELECT ot.branch_id, c.branch_id AS client_branch_id, ot.status AS open_task_status,
            ot.last_waiting_status, ot.cancellation_reason,
            r.id AS result_id, r.reverted_at, r.final_decision, r.created_at,
            r.created_at <= clock_timestamp() - make_interval(hours => $3::int) AS correction_expired
       FROM open_tasks ot
       JOIN clients c ON c.id = ot.client_id
       JOIN visit_task_results r ON r.open_task_id = ot.id
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = 'golden_warranty_card_delivery'
        AND r.execution_channel = $4 AND ($5::bigint IS NULL OR r.visit_task_id = $5)
      FOR SHARE OF c`,
    [openTaskId, context.resultId, windowHours, ...revertChannelParams(context)],
  );
  if (!t) throw new GoldenCardReversalError('لا توجد نتيجة تسليم كرت من المكتب بهذا الرقم على المهمة', 404);
  if (!t.branch_id || (!isVisitRevert(context) && Number(t.branch_id) !== Number(t.client_branch_id)) || !context.authorizeBranch(Number(t.branch_id))) {
    throw new GoldenCardReversalError('ليست لديك صلاحية التراجع عن تسليم الكرت في هذا الفرع', 403);
  }
  if (t.reverted_at) throw new GoldenCardReversalError('تم التراجع عن هذا التسليم سابقاً', 409);
  if (!isVisitRevert(context) && t.correction_expired) throw new GoldenCardReversalError('انتهت مهلة تصحيح نتيجة المكتب', 409);
  await db.query('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE', [t.result_id]);
  const { rows: [again] } = await db.query('SELECT reverted_at FROM visit_task_results WHERE id = $1', [t.result_id]);
  if (again?.reverted_at) throw new GoldenCardReversalError('تم التراجع عن هذا التسليم سابقاً', 409);

  const resultId = Number(t.result_id);
  const { rows: [journal] } = await db.query<{ id: string; payload: RecordedCardEffects }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'golden_warranty_card_delivery'
      ORDER BY id DESC LIMIT 1`,
    [resultId],
  );
  const effects = journal?.payload;
  if (!effects || !journalMatchesTarget(effects, context) || effects.openTask?.id !== openTaskId
      || !Array.isArray(effects.cards) || effects.cards.length === 0) {
    throw new GoldenCardReversalError('لا يوجد سجل آثار مكتمل للتراجع عن هذا التسليم', 409);
  }

  // ── DEC-023 D3: nothing moved since ─────────────────────────────────────
  const after = effects.openTask.after;
  if (!same(after.status, t.open_task_status) || !same(after.last_waiting_status, t.last_waiting_status)
      || !same(after.cancellation_reason, t.cancellation_reason)) {
    throw new GoldenCardReversalError('تغيّرت حالة المهمة منذ التسليم', 409);
  }
  // D3 (general rule): a later result elsewhere on the same device / contract / installment.
  const dependent = await findLaterDependentResult(db, openTaskId, resultId, context);
  if (dependent) throw new GoldenCardReversalError(laterDependentResultMessage(dependent), 409);
  const laterAttempt = await findLaterAttempt(db, openTaskId, context, t.created_at);
  if (laterAttempt) {
    throw new GoldenCardReversalError(`لا يمكن التراجع لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`, 409);
  }
  const warrantyIds = effects.cards.map(card => Number(card.warrantyId));
  const { rows: current } = await db.query(
    `SELECT link.warranty_id AS "warrantyId", link.link_status AS "linkStatus",
            w.card_delivery_task_id AS "cardDeliveryTaskId"
       FROM open_task_golden_warranties link
       JOIN device_warranties w ON w.id = link.warranty_id
      WHERE link.task_id = $1 AND link.warranty_id = ANY($2::int[])
      FOR UPDATE OF link, w`,
    [openTaskId, warrantyIds],
  );
  for (const card of effects.cards) {
    const row = current.find((item: any) => Number(item.warrantyId) === Number(card.warrantyId));
    if (!row || !same(row.linkStatus, card.after.linkStatus) || !same(row.cardDeliveryTaskId, card.after.cardDeliveryTaskId)) {
      throw new GoldenCardReversalError(`تغيّرت حالة كرت الكفالة #${card.warrantyId} منذ التسليم`, 409);
    }
  }

  // ── The operation (DEC-023 D11), recorded before every log write ──────────
  const { rows: [operation] } = await db.query<{ id: string }>(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, 'golden_warranty_card_delivery_reversal', $2::jsonb) RETURNING id`,
    [resultId, JSON.stringify({ applicationEffectId: journal!.id, reason: why, userId, cards: effects.cards })],
  );
  const operationId = Number(operation.id);
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(operationId), why],
  );

  for (const card of effects.cards) {
    await db.query(
      'UPDATE device_warranties SET card_delivery_task_id = $2, updated_at = NOW() WHERE id = $1',
      [card.warrantyId, card.before.cardDeliveryTaskId ?? null],
    );
    await db.query(
      'UPDATE open_task_golden_warranties SET link_status = $3, updated_at = NOW() WHERE task_id = $1 AND warranty_id = $2',
      [openTaskId, card.warrantyId, card.before.linkStatus],
    );
  }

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
    warrantyIds.length === 1 ? 'الكرت يعود بانتظار التسليم' : `${warrantyIds.length} كروت تعود بانتظار التسليم`,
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

  return { visitTaskResultId: resultId, operationId, openTaskStatus: newStatus, warrantyIds };
}
