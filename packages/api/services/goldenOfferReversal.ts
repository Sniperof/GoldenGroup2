// ============================================================
// goldenOfferReversal.ts — reverting a golden warranty offer activated in the
// office (DEC-027 §3, DEC-023 D5 and D15)
// ============================================================
// Read from the result's effects journal, which lists per device the
// warranty, its installments, the payments taken, the ledger movements and
// the collection tasks created.
//
// Refused (D15, D3) while anything was built on the warranty: it is no longer
// active, a VIP card task is linked to it, a later golden warranty on the same
// device, a later result on the device (maintenance under the warranty), an
// installment collected or any payment beyond the activation's, a collection
// task that moved or entered a visit, the device's golden end date changed, or
// a recorded movement already reversed.
//
// Otherwise, in one numbered operation, nothing is deleted (D5):
//   * each activation payment gets a refund entry and an opposite ledger
//     movement;
//   * each ledger charge (sale, installments) gets an opposite «discount»
//     movement linked by reverses_id, so the customer's balance nets to zero
//     (owner decision 2026-11-29);
//   * the collection tasks are cancelled;
//   * the warranty is cancelled with reason «result_reverted» and the device's
//     golden end date returns to its previous value;
//   * the offer task waits again and the result row is stamped reverted.
// The technical reading recorded at activation is kept (D17).
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import {
  findLaterAttempt, findLaterDependentResult, laterDependentResultMessage, isVisitRevert, journalMatchesTarget, restoreVisitAttempt, restoredTaskStatus,
  revertChannelParams, type ResultRevertTarget,
} from './resultRevertChannel.js';
import { reverseGoldenWarrantyPaymentMovement } from './financialMovements.js';

export class GoldenOfferReversalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'GoldenOfferReversalError';
    this.status = status;
  }
}

interface RecordedWarranty {
  warrantyId: number;
  deviceId: number;
  deviceGoldenEnd: { before: string | null; after: string | null };
  installmentIds: number[];
  paymentIds: number[];
  movements: Array<{ id: number; kind: string; sourceType: string; sourceRefId: number }>;
  collectionTaskIds: number[];
}
interface RecordedOfferEffects {
  warranties: RecordedWarranty[];
  openTask: { id: number; before: Record<string, any>; after: Record<string, any> };
  visitTask: unknown;
  detachedBooking?: { visitId: string } | null;
}

const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');
const sameIds = (a: number[], b: number[]) =>
  a.length === b.length && [...a].sort((x, y) => x - y).every((id, i) => id === [...b].sort((x, y) => x - y)[i]);

export async function reverseOfficeGoldenOffer(
  db: PoolClient,
  openTaskId: number,
  context: ResultRevertTarget,
  reason: string,
  userId: number,
): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string; cancelledWarrantyIds: number[] }> {
  const why = (reason ?? '').trim();
  if (!why) throw new GoldenOfferReversalError('سبب التراجع مطلوب');
  const fail = (message: string, status = 409) => { throw new GoldenOfferReversalError(message, status); };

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
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = 'golden_warranty_offer'
        AND r.execution_channel = $4 AND ($5::bigint IS NULL OR r.visit_task_id = $5)
      FOR SHARE OF c`,
    [openTaskId, context.resultId, windowHours, ...revertChannelParams(context)],
  );
  if (!t) fail('لا توجد نتيجة تفعيل كفالة من المكتب بهذا الرقم على المهمة', 404);
  if (!t.branch_id || (!isVisitRevert(context) && Number(t.branch_id) !== Number(t.client_branch_id)) || !context.authorizeBranch(Number(t.branch_id))) {
    fail('ليست لديك صلاحية التراجع عن تفعيل الكفالة في هذا الفرع', 403);
  }
  if (t.reverted_at) fail('تم التراجع عن هذا التفعيل سابقاً');
  if (!isVisitRevert(context) && t.correction_expired) fail('انتهت مهلة تصحيح نتيجة المكتب');
  await db.query('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE', [t.result_id]);
  const { rows: [again] } = await db.query('SELECT reverted_at FROM visit_task_results WHERE id = $1', [t.result_id]);
  if (again?.reverted_at) fail('تم التراجع عن هذا التفعيل سابقاً');

  const resultId = Number(t.result_id);
  const { rows: [journal] } = await db.query<{ id: string; payload: RecordedOfferEffects }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'golden_warranty_offer'
      ORDER BY id DESC LIMIT 1`,
    [resultId],
  );
  const effects = journal?.payload;
  if (!effects || !journalMatchesTarget(effects, context) || effects.openTask?.id !== openTaskId
      || !Array.isArray(effects.warranties) || effects.warranties.length === 0) {
    fail('لا يوجد سجل آثار مكتمل للتراجع عن هذا التفعيل');
  }

  // ── D3 / D15: nothing was built on the activation ───────────────────────
  const after = effects!.openTask.after;
  if (!same(after.status, t.open_task_status) || !same(after.last_waiting_status, t.last_waiting_status)
      || !same(after.cancellation_reason, t.cancellation_reason)) {
    fail('تغيّرت حالة المهمة منذ التفعيل');
  }
  // D3 (general rule): a later result elsewhere on the same device / contract / installment.
  const dependent = await findLaterDependentResult(db, openTaskId, resultId, context);
  if (dependent) fail(laterDependentResultMessage(dependent));
  const laterAttempt = await findLaterAttempt(db, openTaskId, context, t.created_at);
  if (laterAttempt) fail(`لا يمكن التراجع لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`);

  for (const w of effects!.warranties) {
    const { rows: [warranty] } = await db.query(
      'SELECT status, card_delivery_task_id FROM device_warranties WHERE id = $1 FOR UPDATE',
      [w.warrantyId],
    );
    if (!warranty || warranty.status !== 'active') fail(`تغيّرت حالة الكفالة #${w.warrantyId} منذ التفعيل`);
    const { rows: [card] } = await db.query(
      `SELECT task_id FROM open_task_golden_warranties
        WHERE warranty_id = $1 AND link_status IN ('active', 'delivered') LIMIT 1`,
      [w.warrantyId],
    );
    if (warranty.card_delivery_task_id != null || card) {
      fail(`لا يمكن التراجع لأن كرت الكفالة #${w.warrantyId} مرتبط بمهمة التسليم #${warranty.card_delivery_task_id ?? card.task_id}`);
    }
    const { rows: [chained] } = await db.query(
      `SELECT id FROM device_warranties
        WHERE device_id = $1 AND warranty_type = 'golden' AND id > $2 AND status <> 'cancelled' LIMIT 1`,
      [w.deviceId, w.warrantyId],
    );
    if (chained) fail(`لا يمكن التراجع لأن الكفالة #${chained.id} اللاحقة على الجهاز نفسه مبنية عليها`);
    const { rows: [laterResult] } = await db.query(
      `SELECT r.id, ot.task_type
         FROM visit_task_results r
         LEFT JOIN visit_tasks vt ON vt.id = r.visit_task_id
         JOIN open_tasks ot ON ot.id = COALESCE(r.open_task_id, vt.source_open_task_id)
        WHERE ot.device_id = $1 AND r.id <> $2 AND r.reverted_at IS NULL
          AND (r.created_at, r.id) > ((SELECT created_at FROM visit_task_results WHERE id = $2), $2::bigint)
        ORDER BY r.id LIMIT 1`,
      [w.deviceId, resultId],
    );
    if (laterResult) fail(`سُجّلت نتيجة لاحقة #${laterResult.id} على الجهاز #${w.deviceId} (مثل صيانة تحت الكفالة)`);
    const { rows: [device] } = await db.query(
      'SELECT golden_warranty_end_date::text AS end_date FROM installed_devices WHERE id = $1 FOR UPDATE',
      [w.deviceId],
    );
    if (!device || !same(device.end_date, w.deviceGoldenEnd.after)) fail(`تغيّر تاريخ نهاية كفالة الجهاز #${w.deviceId} منذ التفعيل`);

    const { rows: payments } = await db.query<{ id: number }>(
      'SELECT id FROM device_warranty_payments WHERE warranty_id = $1 ORDER BY id FOR UPDATE',
      [w.warrantyId],
    );
    if (!sameIds(payments.map(p => Number(p.id)), w.paymentIds)) fail(`سُجّلت دفعة لاحقة على الكفالة #${w.warrantyId}`);
    if (w.installmentIds.length > 0) {
      const { rows: [collected] } = await db.query(
        `SELECT installment_number FROM device_warranty_installments
          WHERE id = ANY($1::int[]) AND COALESCE(paid_amount, 0) > 0 ORDER BY installment_number LIMIT 1`,
        [w.installmentIds],
      );
      if (collected) fail(`لا يمكن التراجع لأن القسط رقم ${collected.installment_number} من الكفالة #${w.warrantyId} حُصّل`);
    }
    if (w.collectionTaskIds.length > 0) {
      const { rows: tasks } = await db.query(
        'SELECT id, status FROM open_tasks WHERE id = ANY($1::int[]) FOR UPDATE',
        [w.collectionTaskIds],
      );
      const moved = tasks.find((task: any) => !['open', 'needs_follow_up'].includes(task.status));
      if (moved || tasks.length !== w.collectionTaskIds.length) {
        fail(`لا يمكن التراجع لأن مهمة التحصيل #${moved?.id ?? w.collectionTaskIds[0]} تغيّرت`);
      }
      const { rows: [booked] } = await db.query(
        `SELECT source_open_task_id, field_visit_id FROM visit_tasks
          WHERE source_open_task_id = ANY($1::int[]) AND status <> 'cancelled' LIMIT 1`,
        [w.collectionTaskIds],
      );
      if (booked) fail(`لا يمكن التراجع لأن مهمة التحصيل #${booked.source_open_task_id} دخلت الزيارة #${booked.field_visit_id}`);
    }
    if (w.movements.length > 0) {
      const ids = w.movements.map(m => m.id);
      const { rows: present } = await db.query('SELECT id FROM financial_movements WHERE id = ANY($1::bigint[])', [ids]);
      const { rows: [reversed] } = await db.query(
        'SELECT reverses_id FROM financial_movements WHERE reverses_id = ANY($1::bigint[]) LIMIT 1',
        [ids],
      );
      if (present.length !== ids.length || reversed) fail(`تغيّرت قيود الدفتر لكفالة #${w.warrantyId} منذ التفعيل`);
    }
  }

  // ── The operation (DEC-023 D11), recorded before every log write ──────────
  const { rows: [operation] } = await db.query<{ id: string }>(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, 'golden_warranty_offer_reversal', $2::jsonb) RETURNING id`,
    [resultId, JSON.stringify({ applicationEffectId: journal!.id, reason: why, userId, warrantyIds: effects!.warranties.map(w => w.warrantyId) })],
  );
  const operationId = Number(operation.id);
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(operationId), why],
  );

  const note = `تراجع عن تفعيل الكفالة — السبب: ${why}`;
  const cancelledTasks: number[] = [];
  for (const w of effects!.warranties) {
    // Money: each activation payment is refunded, never deleted.
    for (const paymentId of w.paymentIds) {
      await db.query(
        `INSERT INTO device_warranty_payments (
           warranty_id, method, currency, amount_value, exchange_rate, amount_syp,
           reference_number, barter_name, barter_value_syp, transfer_company_id,
           received_by_employee_id, notes, entry_type, installment_id, visit_task_result_id, reverses_entry_id
         )
         SELECT warranty_id, method, currency, amount_value, exchange_rate, amount_syp,
                reference_number, barter_name, barter_value_syp, transfer_company_id,
                received_by_employee_id, $2, 'refund', installment_id, $3, id
           FROM device_warranty_payments WHERE id = $1 AND entry_type <> 'refund'`,
        [paymentId, note, resultId],
      );
      await reverseGoldenWarrantyPaymentMovement(db, paymentId, userId);
    }
    // Ledger charges (sale and installments): an opposite discount each.
    for (const charge of w.movements.filter(m => m.kind === 'charge')) {
      await db.query(
        `INSERT INTO financial_movements (
           client_id, occurred_at, kind, amount_syp, currency, amount_original, exchange_rate,
           source_type, source_id, source_ref_id, contract_id, description, reference_no,
           occurred_branch_id, recorded_by, reverses_id, notes
         )
         SELECT client_id, NOW(), 'discount', amount_syp, currency, amount_original, exchange_rate,
                source_type, source_id, source_ref_id, contract_id, 'إلغاء ' || description, reference_no,
                occurred_branch_id, $2, id, $3
           FROM financial_movements WHERE id = $1`,
        [charge.id, userId, why],
      );
    }
    if (w.collectionTaskIds.length > 0) {
      const { rows } = await db.query(
        `UPDATE open_tasks SET status = 'cancelled', cancellation_reason = 'warranty_offer_reversed', updated_at = NOW()
          WHERE id = ANY($1::int[]) AND status IN ('open', 'needs_follow_up') RETURNING id, status`,
        [w.collectionTaskIds],
      );
      for (const row of rows) {
        cancelledTasks.push(Number(row.id));
        await db.query(
          `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
           VALUES ($1, 'status_change', $2, NULL, 'cancelled', $3, $4, 'result_revert', NOW())`,
          [row.id, userId, `أُلغيت لأن تفعيل الكفالة #${w.warrantyId} أُلغي على المهمة #${openTaskId}، عملية تراجع #${operationId}. السبب: ${why}`, operationId],
        );
      }
    }
    await db.query(
      `UPDATE device_warranties
          SET status = 'cancelled', cancellation_reason = 'result_reverted', cancelled_at = NOW(),
              -- cancelled_by references employees: the employee behind the user, if any.
              cancelled_by = (SELECT employee_id FROM hr_users WHERE id = $2)
        WHERE id = $1`,
      [w.warrantyId, userId],
    );
    await db.query(
      'UPDATE installed_devices SET golden_warranty_end_date = $2::date, updated_at = NOW() WHERE id = $1',
      [w.deviceId, w.deviceGoldenEnd.before],
    );
  }

  // The task waits again. A detached appointment may have released its slot.
  const previous = effects!.openTask.before;
  const newStatus = restoredTaskStatus(effects!);
  await restoreVisitAttempt(db, openTaskId, effects!, context);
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
  const warrantyIds = effects!.warranties.map(w => w.warrantyId);
  const payments = effects!.warranties.reduce((n, w) => n + w.paymentIds.length, 0);
  const undone = [
    `عملية تراجع #${operationId}`,
    warrantyIds.length === 1 ? `إلغاء الكفالة #${warrantyIds[0]}` : `إلغاء ${warrantyIds.length} كفالات`,
    payments > 0 ? `عكس ${payments} دفعة` : null,
    'حسم معاكس لاستحقاقات الدفتر',
    cancelledTasks.length > 0 ? `إلغاء ${cancelledTasks.length} مهمة تحصيل` : null,
  ].filter(Boolean).join(' · ');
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

  return { visitTaskResultId: resultId, operationId, openTaskStatus: newStatus, cancelledWarrantyIds: warrantyIds };
}
