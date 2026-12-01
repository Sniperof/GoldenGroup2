// ============================================================
// deviceDemoReversal.ts — reverting a device demo recorded in the office
// (DEC-027 D9 §3, DEC-023 D2–D5; owner design 2026-11-29)
// ============================================================
// Read from the result's effects journal, which snapshots the task's offers
// and every customer offer the result wrote, before and after.
//
// Refused while anything moved since: the task, a later visit attempt, an
// offer row changed after the result, or — D3 — a live contract created from
// one of its offers or carrying its sale reference.
//
// Otherwise, in one numbered operation:
//   * offers that existed before return to their exact previous values;
//   * offers the result created are removed, with a full copy kept in the
//     revert operation's journal entry (they are not money and nothing else
//     references them while no contract exists);
//   * the task waits again and the result row is stamped reverted (kept).
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import {
  findLaterAttempt, findLaterDependentResult, laterDependentResultMessage, isVisitRevert, journalMatchesTarget, restoreVisitAttempt, restoredTaskStatus,
  revertChannelParams, type ResultRevertTarget,
} from './resultRevertChannel.js';

export class DeviceDemoReversalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'DeviceDemoReversalError';
    this.status = status;
  }
}

type Row = Record<string, any>;
interface RecordedDemoEffects {
  saleReferenceNumber: string | null;
  taskOffers: { before: Row[]; after: Row[] };
  customerOffers: { updated: Array<{ id: number; before: Row }>; createdIds: number[]; after: Row[] };
  openTask: { id: number; before: Row; after: Row };
  visitTask: unknown;
  detachedBooking?: { visitId: string } | null;
}

const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');
/** Rows compare by their last write: JSON timestamps keep full precision. */
const unchanged = (current: Row | undefined, recorded: Row) =>
  current != null && same(new Date(current.updated_at).toISOString(), new Date(recorded.updated_at).toISOString());

const TABLES = new Set(['open_task_pre_offers', 'customer_device_pre_offers']);

/** Puts a row back to a recorded snapshot, every column but its id. */
async function restoreRow(db: PoolClient, table: string, snapshot: Row) {
  if (!TABLES.has(table)) throw new Error(`restoreRow: unexpected table ${table}`);
  const columns = Object.keys(snapshot).filter(column => column !== 'id' && /^[a-z_][a-z0-9_]*$/.test(column));
  const list = columns.map(column => `"${column}"`).join(', ');
  await db.query(
    `UPDATE ${table} SET (${list}) = (SELECT ${list} FROM jsonb_populate_record(NULL::${table}, $2::jsonb)) WHERE id = $1`,
    [snapshot.id, JSON.stringify(snapshot)],
  );
}

export async function reverseOfficeDeviceDemo(
  db: PoolClient,
  openTaskId: number,
  context: ResultRevertTarget,
  reason: string,
  userId: number,
): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string }> {
  const why = (reason ?? '').trim();
  if (!why) throw new DeviceDemoReversalError('سبب التراجع مطلوب');
  const fail = (message: string, status = 409): never => { throw new DeviceDemoReversalError(message, status); };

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
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = 'device_demo'
        AND r.execution_channel = $4 AND ($5::bigint IS NULL OR r.visit_task_id = $5)
      FOR SHARE OF c`,
    [openTaskId, context.resultId, windowHours, ...revertChannelParams(context)],
  );
  if (!t) fail('لا توجد نتيجة عرض من المكتب بهذا الرقم على المهمة', 404);
  if (!t.branch_id || (!isVisitRevert(context) && Number(t.branch_id) !== Number(t.client_branch_id)) || !context.authorizeBranch(Number(t.branch_id))) {
    fail('ليست لديك صلاحية التراجع عن العرض في هذا الفرع', 403);
  }
  if (t.reverted_at) fail('تم التراجع عن هذه النتيجة سابقاً');
  if (!isVisitRevert(context) && t.correction_expired) fail('انتهت مهلة تصحيح نتيجة المكتب');
  await db.query('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE', [t.result_id]);
  const { rows: [again] } = await db.query('SELECT reverted_at FROM visit_task_results WHERE id = $1', [t.result_id]);
  if (again?.reverted_at) fail('تم التراجع عن هذه النتيجة سابقاً');

  const resultId = Number(t.result_id);
  const { rows: [journal] } = await db.query<{ id: string; payload: RecordedDemoEffects }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'device_demo'
      ORDER BY id DESC LIMIT 1`,
    [resultId],
  );
  const effects = journal?.payload;
  if (!effects || !journalMatchesTarget(effects, context) || effects.openTask?.id !== openTaskId) {
    fail('لا يوجد سجل آثار مكتمل للتراجع عن هذه النتيجة');
  }
  const e = effects!;

  // ── D3: nothing was built on the result ──────────────────────────────────
  if (!same(e.openTask.after.status, t.open_task_status) || !same(e.openTask.after.last_waiting_status, t.last_waiting_status)
      || !same(e.openTask.after.cancellation_reason, t.cancellation_reason)) {
    fail('تغيّرت حالة المهمة منذ تسجيل العرض');
  }
  // D3 (general rule): a later result elsewhere on the same device / contract / installment.
  const dependent = await findLaterDependentResult(db, openTaskId, resultId, context);
  if (dependent) fail(laterDependentResultMessage(dependent));
  const laterAttempt = await findLaterAttempt(db, openTaskId, context, t.created_at);
  if (laterAttempt) fail(`لا يمكن التراجع لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`);

  const taskOfferIds = e.taskOffers.after.map(row => Number(row.id));
  const saleReferences = [
    ...new Set([
      ...e.taskOffers.after.map(row => row.sale_reference_number),
      ...e.customerOffers.after.map(row => row.sale_reference_number),
      e.saleReferenceNumber,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0)),
  ];
  const { rows: [contract] } = await db.query(
    `SELECT id, contract_number FROM contracts
      WHERE status NOT IN ('discarded', 'cancelled')
        AND (source_task_offer_id = ANY($1::bigint[]) OR sale_reference_number = ANY($2::text[]))
      ORDER BY id LIMIT 1`,
    [taskOfferIds, saleReferences],
  );
  if (contract) fail(`لا يمكن التراجع لأن العقد ${contract.contract_number ?? `#${contract.id}`} أُنشئ من هذا العرض`);

  const { rows: currentTaskOffers } = await db.query(
    'SELECT * FROM open_task_pre_offers WHERE open_task_id = $1 ORDER BY id FOR UPDATE',
    [openTaskId],
  );
  if (currentTaskOffers.length !== e.taskOffers.after.length
      || e.taskOffers.after.some(row => !unchanged(currentTaskOffers.find((cur: Row) => Number(cur.id) === Number(row.id)), row))) {
    fail('تغيّرت عروض المهمة منذ تسجيل النتيجة');
  }
  const customerIds = e.customerOffers.after.map(row => Number(row.id));
  const { rows: currentCustomerOffers } = customerIds.length > 0
    ? await db.query('SELECT * FROM customer_device_pre_offers WHERE id = ANY($1::bigint[]) FOR UPDATE', [customerIds])
    : { rows: [] as Row[] };
  if (e.customerOffers.after.some(row => !unchanged(currentCustomerOffers.find((cur: Row) => Number(cur.id) === Number(row.id)), row))) {
    fail('تغيّر أحد عروض الزبون منذ تسجيل النتيجة');
  }

  // ── The operation (DEC-023 D11), recorded before every log write ──────────
  const beforeTaskIds = new Set(e.taskOffers.before.map(row => Number(row.id)));
  const createdTaskOffers = currentTaskOffers.filter((row: Row) => !beforeTaskIds.has(Number(row.id)));
  const createdCustomerOffers = currentCustomerOffers.filter((row: Row) => e.customerOffers.createdIds.includes(Number(row.id)));
  const { rows: [operation] } = await db.query<{ id: string }>(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, 'device_demo_reversal', $2::jsonb) RETURNING id`,
    [resultId, JSON.stringify({
      applicationEffectId: journal!.id, reason: why, userId,
      removedTaskOffers: createdTaskOffers, removedCustomerOffers: createdCustomerOffers,
      restoredTaskOfferIds: e.taskOffers.before.map(row => row.id),
      restoredCustomerOfferIds: e.customerOffers.updated.map(item => item.id),
    })],
  );
  const operationId = Number(operation.id);
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(operationId), why],
  );

  // Task offers first: they reference the customer offers.
  if (createdTaskOffers.length > 0) {
    await db.query('DELETE FROM open_task_pre_offers WHERE id = ANY($1::bigint[])', [createdTaskOffers.map((row: Row) => row.id)]);
  }
  for (const row of e.taskOffers.before) await restoreRow(db, 'open_task_pre_offers', row);
  if (createdCustomerOffers.length > 0) {
    await db.query('DELETE FROM customer_device_pre_offers WHERE id = ANY($1::bigint[])', [createdCustomerOffers.map((row: Row) => row.id)]);
  }
  for (const item of e.customerOffers.updated) await restoreRow(db, 'customer_device_pre_offers', item.before);

  // The task waits again. A detached appointment may have released its slot.
  const previous = e.openTask.before;
  const newStatus = restoredTaskStatus(e);
  await restoreVisitAttempt(db, openTaskId, e, context);
  await db.query(
    `UPDATE open_tasks SET status = $2, last_waiting_status = $3, cancellation_reason = $4,
            expected_date = $5::date, expected_time = $6, updated_at = NOW()
      WHERE id = $1`,
    [openTaskId, newStatus, previous.last_waiting_status ?? null, previous.cancellation_reason ?? null,
     previous.expected_date ?? null, previous.expected_time ?? null],
  );
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'status_change', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, String(t.open_task_status ?? ''), newStatus, why, operationId],
  );
  const undone = [
    `عملية تراجع #${operationId}`,
    createdCustomerOffers.length > 0 ? `حذف ${createdCustomerOffers.length} عرض أنشأته النتيجة` : null,
    e.customerOffers.updated.length + e.taskOffers.before.length > 0 ? 'إعادة العروض السابقة إلى حالها' : null,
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

  return { visitTaskResultId: resultId, operationId, openTaskStatus: newStatus };
}
