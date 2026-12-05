// ============================================================
// collectionReversal.ts — «عكس التحصيل» (owner decision D3, migr 496)
// ============================================================
// A recorded installment collection is corrected by REVERSAL, never by editing
// or deleting ledger rows. For the latest paid result of a collection task:
//   * each payment entry of that result gets a mirror refund entry
//     (reverses_entry_id) → the balance recompute restores the installment;
//     USD-linked rows carry usd_settled, so the remaining USD is restored too;
//   * each entry's ledger payment gets an opposite refund movement
//     (reverses_id) described «عكس دفعة … — السبب: …» → the statement nets to
//     the pre-collection balance;
//   * each FX-ledger row gets an opposite row (reverses_id) → nets to zero;
//   * the collection task becomes collectable again (same visit when it is
//     still open, else back to the waiting queue); an unstarted follow-up task
//     created by the result is cancelled; the result is stamped reversed.
// Office results also support golden warranty installments with result-linked payments.
// A journaled visit result with no payment (rescheduled, refused) is reverted
// too: no money rows, only the task, its visit line and its follow-up go back.
// A result can be reversed once; after a new result is recorded on the task,
// that new result can be reversed on its own.
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import { findLaterDependentResult, laterDependentResultMessage, restoreVisitAttempt } from './resultRevertChannel.js';

export class CollectionReversalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'CollectionReversalError';
    this.status = status;
  }
}

export interface CollectionReversalResult {
  visitTaskResultId: number;
  kind: CollectionReversalKind;
  installmentId: number;
  reversedEntryIds: number[];
  refundEntryIds: number[];
  fxReversalIds: number[];
  cancelledFollowupTaskId: number | null;
  openTaskStatus: string;
}

type CollectionReversalKind = 'contract' | 'maintenance' | 'warranty';

const collectionTables = {
  contract: {
    installment: 'contract_installments', payment: 'contract_payment_entries', taskColumn: 'installment_id',
    movementSource: 'contract_payment',
  },
  maintenance: {
    installment: 'emergency_installments', payment: 'emergency_payment_entries', taskColumn: 'maintenance_installment_id',
    movementSource: 'maintenance_installment_payment',
  },
  warranty: {
    installment: 'device_warranty_installments', payment: 'device_warranty_payments', taskColumn: 'warranty_installment_id',
    movementSource: 'golden_warranty_payment',
  },
} as const;

interface RecordedCollectionEffects {
  installment: { kind: CollectionReversalKind; id: number; remainingAfter: number };
  payments: { entryId: number; movementId: number | null; fxDifferenceId?: number }[];
  createdFollowupTaskId: number | null;
  openTask: { id: number; before: CollectionTaskState; after: CollectionTaskState };
  visitTask: { id: number; after: string } | null;
  detachedBooking?: { visitId: string; visitTaskId: string; visitCancelled: boolean } | null;
}

interface CollectionTaskState {
  status: string;
  last_waiting_status: string | null;
  cancellation_reason: string | null;
}

interface OfficeReversalContext {
  resultId: number;
  authorizeBranch: (branchId: number) => boolean;
  /** DEC-023: a journaled visit result, reverted from its visit (visitResultRevert.ts). */
  visitTaskId?: number;
}

/** Loads the most recent result and the task's branch for authorization. */
export async function loadReversalTarget(db: PoolClient | { query: PoolClient['query'] }, openTaskId: number) {
  const { rows } = await db.query(
    `SELECT ot.id AS open_task_id, ot.branch_id, ot.client_id, ot.task_type, ot.status AS open_task_status,
            ot.installment_id, ot.maintenance_installment_id, ot.warranty_installment_id,
            ot.last_waiting_status, ot.cancellation_reason,
            vt.id AS visit_task_id, vt.field_visit_id, fv.status AS visit_status, vt.status AS attempt_status,
            vtr.id AS visit_task_result_id, vtr.final_decision,
            s.id AS side_id, s.paid_amount_syp, s.payment_entry_id, s.reversed_at,
            s.created_followup_task_id
       FROM open_tasks ot
       JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
       JOIN field_visits fv ON fv.id = vt.field_visit_id
       JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id
       JOIN visit_task_installment_collection_results s ON s.visit_task_result_id = vtr.id
      WHERE ot.id = $1 AND ot.task_type = 'installment_collection'
      ORDER BY vtr.closed_at DESC NULLS LAST, vtr.id DESC
      LIMIT 1`,
    [openTaskId],
  );
  return rows[0] ?? null;
}

export function reverseInstallmentCollection(
  db: PoolClient,
  openTaskId: number,
  reason: string,
  userId: number,
): Promise<CollectionReversalResult> {
  return reverseCollection(db, openTaskId, reason, userId);
}

/** DEC-023 D1: a journaled visit result, reverted from its visit. */
export function reverseVisitInstallmentCollection(
  db: PoolClient,
  openTaskId: number,
  context: Required<OfficeReversalContext>,
  reason: string,
  userId: number,
): Promise<CollectionReversalResult> {
  return reverseCollection(db, openTaskId, reason, userId, context);
}

export function reverseOfficeInstallmentCollection(
  db: PoolClient,
  openTaskId: number,
  context: OfficeReversalContext,
  reason: string,
  userId: number,
): Promise<CollectionReversalResult> {
  return reverseCollection(db, openTaskId, reason, userId, context);
}

async function reverseCollection(
  db: PoolClient,
  openTaskId: number,
  reason: string,
  userId: number,
  office?: OfficeReversalContext,
): Promise<CollectionReversalResult> {
  const why = (reason ?? '').trim();
  if (!why) throw new CollectionReversalError('سبب عكس التحصيل مطلوب');

  // Serialize with recording and read the target after taking the lock.
  await db.query('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE', [openTaskId]);
  // A journaled result (office, or a visit result reverted from its visit).
  const visit = office?.visitTaskId != null;
  // Only an office result runs on this window; a visit revert checks its own.
  const windowHours = office && !visit ? await getTaskResultEditWindowHours() : 0;
  const t = office ? (await db.query(
    `SELECT ot.branch_id, ot.client_id, c.branch_id AS client_branch_id, ot.status AS open_task_status,
            ot.last_waiting_status, ot.cancellation_reason,
            ot.installment_id, ot.maintenance_installment_id, ot.warranty_installment_id,
            r.id AS visit_task_result_id, r.reverted_at AS result_reverted_at,
            r.created_at <= clock_timestamp() - make_interval(hours => $3::int) AS correction_expired,
            s.id AS side_id, s.paid_amount_syp, s.reversed_at, s.created_followup_task_id
       FROM open_tasks ot
       JOIN clients c ON c.id = ot.client_id
       JOIN visit_task_results r ON r.open_task_id = ot.id
       JOIN visit_task_installment_collection_results s ON s.visit_task_result_id = r.id
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = 'installment_collection'
        AND r.execution_channel = $4 AND ($5::bigint IS NULL OR r.visit_task_id = $5)
      FOR SHARE OF c`, [openTaskId, office.resultId, windowHours, visit ? 'field_visit' : 'office', office.visitTaskId ?? null],
  )).rows[0] : await loadReversalTarget(db, openTaskId);
  if (!t) throw new CollectionReversalError('لا توجد نتيجة تحصيل مسجَّلة على هذه المهمة', 404);
  if (office && (!t.branch_id || (!visit && Number(t.branch_id) !== Number(t.client_branch_id))
      || !office.authorizeBranch(Number(t.branch_id)))) {
    throw new CollectionReversalError('ليست لديك صلاحية عكس تحصيل المكتب في هذا الفرع', 403);
  }
  if (t.warranty_installment_id && !office) {
    throw new CollectionReversalError('عكس التحصيل غير متاح لأقساط الكفالة الذهبية');
  }
  // A result with no payment («تأجيل», «رفض الدفع»…) moved no money: reverted
  // from its journal, it only puts the task back and cancels its follow-up.
  // Without that journal there is nothing to put back (DEC-023 D10).
  const unpaid = t.paid_amount_syp == null;
  if (unpaid && !office) {
    throw new CollectionReversalError('النتيجة المسجَّلة لا تتضمن دفعة لعكسها');
  }
  if (t.reversed_at || t.result_reverted_at) {
    throw new CollectionReversalError('تم عكس هذا التحصيل سابقاً — لا يمكن عكسه مرتين', 409);
  }
  if (office && !visit && t.correction_expired) {
    throw new CollectionReversalError('انتهت مهلة تصحيح نتيجة المكتب', 409);
  }
  // Lock the result row: two reversals cannot race.
  await db.query('SELECT id FROM visit_task_installment_collection_results WHERE id = $1 FOR UPDATE', [t.side_id]);
  const { rows: again } = await db.query(
    'SELECT reversed_at FROM visit_task_installment_collection_results WHERE id = $1', [t.side_id],
  );
  if (again[0]?.reversed_at) {
    throw new CollectionReversalError('تم عكس هذا التحصيل سابقاً — لا يمكن عكسه مرتين', 409);
  }

  const kind: CollectionReversalKind = t.installment_id ? 'contract' : t.maintenance_installment_id ? 'maintenance' : 'warranty';
  const { installment: installmentTable, payment: table, taskColumn, movementSource } = collectionTables[kind];
  const installmentId = Number(t[taskColumn]);
  const vtrId = Number(t.visit_task_result_id);
  const tsCol = kind === 'maintenance' ? 'created_at' : 'received_at';

  const { rows: [journal] } = await db.query<{ id: string; payload: RecordedCollectionEffects }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'installment_collection'
      ORDER BY id DESC LIMIT 1`,
    [vtrId],
  );
  const effects = journal?.payload;
  const before = effects?.openTask.before;
  const allowedBefore = effects?.detachedBooking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
  if (office && (!effects || !before
      || (visit ? Number(effects.visitTask?.id) !== Number(office.visitTaskId)
        : effects.visitTask !== null || !allowedBefore.includes(before.status)))) {
    throw new CollectionReversalError('لا يوجد سجل آثار مكتمل لعكس نتيجة المكتب', 409);
  }
  const paymentIds = effects?.payments.map(payment => payment.entryId) ?? null;
  if (effects) {
    if (effects.installment.kind !== kind || effects.installment.id !== installmentId
        || effects.openTask.id !== openTaskId
        || (!office && (effects.visitTask?.id !== Number(t.visit_task_id) || effects.visitTask.after !== t.attempt_status))
        || effects.createdFollowupTaskId !== (t.created_followup_task_id == null ? null : Number(t.created_followup_task_id))
        || effects.openTask.after.status !== t.open_task_status
        || effects.openTask.after.last_waiting_status !== t.last_waiting_status
        || effects.openTask.after.cancellation_reason !== t.cancellation_reason
        || !paymentIds || (unpaid ? paymentIds.length > 0 : paymentIds.length === 0)
        || new Set(paymentIds).size !== paymentIds.length) {
      throw new CollectionReversalError('تغيّرت المهمة أو آثار التحصيل منذ تسجيل النتيجة', 409);
    }
    const { rows: [laterAttempt] } = office && !visit ? await db.query(
      `SELECT vt.field_visit_id FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.source_open_task_id = $1 AND vt.status <> 'cancelled'
          AND (fv.status IN ('scheduled', 'in_progress', 'ended') OR vt.created_at >=
            (SELECT created_at FROM visit_task_results WHERE id = $2))
          AND fv.status <> 'cancelled'
        ORDER BY vt.id LIMIT 1`, [openTaskId, vtrId],
    ) : await db.query(
      `SELECT field_visit_id FROM visit_tasks
        WHERE source_open_task_id = $1 AND id > $2 AND status <> 'cancelled'
        ORDER BY id LIMIT 1`,
      [openTaskId, visit ? office!.visitTaskId : t.visit_task_id],
    );
    if (laterAttempt) {
      throw new CollectionReversalError(`لا يمكن العكس لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`, 409);
    }
    if (effects.createdFollowupTaskId != null) {
      const followupId = effects.createdFollowupTaskId;
      const { rows: [followup] } = await db.query(
        'SELECT status, source_context_type, source_context_id FROM open_tasks WHERE id = $1 FOR UPDATE',
        [followupId],
      );
      const { rowCount: attempts } = await db.query(
        'SELECT 1 FROM visit_tasks WHERE source_open_task_id = $1 LIMIT 1', [followupId],
      );
      if (!followup || followup.status !== 'open' || followup.source_context_type !== 'collection_result'
          || Number(followup.source_context_id) !== vtrId || attempts) {
        throw new CollectionReversalError(`لا يمكن العكس لأن مهمة المتابعة #${followupId} تغيّرت أو دخلت زيارة`, 409);
      }
    }
    // D3 (general rule): a later result elsewhere on the same installment / contract / device.
    const dependent = await findLaterDependentResult(db, openTaskId, vtrId, {
      resultId: vtrId, authorizeBranch: () => true,
      visitTaskId: office ? office.visitTaskId : Number(t.visit_task_id),
    });
    if (dependent) throw new CollectionReversalError(laterDependentResultMessage(dependent), 409);
  }

  // Lock the installment row (balance is recomputed below).
  const { rows: [installment] } = await db.query(
    `SELECT remaining_balance FROM ${installmentTable} WHERE id = $1 FOR UPDATE`,
    [installmentId],
  );
  if (effects) {
    const { rowCount: laterPayments } = unpaid ? { rowCount: 0 } : await db.query(
      `SELECT 1 FROM ${table} WHERE installment_id = $1 AND id > $2 LIMIT 1`,
      [installmentId, Math.max(...paymentIds!)],
    );
    if (!installment || Number(installment.remaining_balance) !== effects.installment.remainingAfter || laterPayments) {
      throw new CollectionReversalError('تغيّر رصيد القسط أو سُجّلت عليه حركة لاحقة', 409);
    }
    const { rows: [laterResult] } = await db.query(
      `SELECT other.visit_task_result_id
         FROM visit_task_installment_collection_results other
         JOIN visit_task_results newer ON newer.id = other.visit_task_result_id
         JOIN visit_task_results original ON original.id = $2
        WHERE other.${taskColumn} = $1 AND other.reversed_at IS NULL
          AND newer.reverted_at IS NULL
          AND (newer.closed_at, newer.id) > (original.closed_at, original.id)
        LIMIT 1`,
      [installmentId, vtrId],
    );
    if (laterResult) {
      throw new CollectionReversalError(`سُجّلت نتيجة لاحقة #${laterResult.visit_task_result_id} على القسط نفسه`, 409);
    }
  }

  // Owner decision (2026-11-14): no reversal on a cancelled contract — the
  // cancellation already wrote off the remainder, so a reversal would leave a
  // debt nobody collects on a closed contract. A completed contract is allowed
  // (a wrong «paid in full» on the last installment) and goes back to active.
  let reopenContractId: number | null = null;
  if (kind === 'contract') {
    const { rows: cRows } = await db.query(
      `SELECT c.id, c.status FROM contracts c
         JOIN contract_installments i ON i.contract_id = c.id
        WHERE i.id = $1 FOR UPDATE OF c`,
      [installmentId],
    );
    const contractStatus = String(cRows[0]?.status ?? '');
    if (contractStatus === 'cancelled') {
      throw new CollectionReversalError('لا يمكن عكس تحصيل على عقد ملغى. راجع الإدارة لمعالجة التصحيح.', 409);
    }
    if (contractStatus === 'completed' && !unpaid) reopenContractId = Number(cRows[0].id);
  } else if (kind === 'warranty') {
    const { rows: [warranty] } = await db.query(
      `SELECT w.status, d.customer_id, d.branch_id
         FROM device_warranty_installments i
         JOIN device_warranties w ON w.id = i.warranty_id
         JOIN installed_devices d ON d.id = w.device_id
        WHERE i.id = $1 AND i.confirmed AND w.warranty_type = 'golden'
        FOR SHARE OF w, d`, [installmentId],
    );
    if (!warranty || !['active', 'expired'].includes(warranty.status)
        || Number(warranty.customer_id) !== Number(t.client_id)
        || Number(warranty.branch_id) !== Number(t.branch_id)) {
      throw new CollectionReversalError('تغيّرت حالة الكفالة أو حيازة الجهاز منذ التحصيل', 409);
    }
  }

  // Entries of the result: linked by visit_task_result_id (migr 496); older
  // results fall back to the recorded first entry + its transaction siblings.
  let { rows: entries } = await db.query(
    `SELECT * FROM ${table}
      WHERE visit_task_result_id = $1 AND entry_type = 'collection' AND installment_id = $2
        AND ($3::bigint[] IS NULL OR id = ANY($3::bigint[]))
        AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.reverses_entry_id = ${table}.id)
      ORDER BY id`,
    [vtrId, installmentId, paymentIds],
  );
  if (paymentIds && entries.length !== paymentIds.length) {
    throw new CollectionReversalError('بعض الدفعات المسجّلة في سجل الآثار مفقودة أو معكوسة', 409);
  }
  if (!effects && entries.length === 0 && t.payment_entry_id) {
    ({ rows: entries } = await db.query(
      `SELECT e.* FROM ${table} e
        JOIN ${table} first ON first.id = $1
       WHERE e.installment_id = $2 AND e.entry_type = 'collection'
         AND e.${tsCol} = first.${tsCol}
         AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.reverses_entry_id = e.id)
       ORDER BY e.id`,
      [Number(t.payment_entry_id), installmentId],
    ));
  }
  if (entries.length === 0 && !unpaid) throw new CollectionReversalError('لم يُعثر على دفعات غير معكوسة لهذه النتيجة', 409);

  const note = `عكس التحصيل — السبب: ${why}`;
  const refundIds: number[] = [];
  const fxIds: number[] = [];
  const movementIds: string[] = [];
  for (const e of effects ? entries.reverse() : entries) {
    const payment = effects?.payments.find(item => item.entryId === Number(e.id));
    // 1) mirror refund entry
    let refundId: number;
    if (kind === 'contract') {
      const { rows } = await db.query(
        `INSERT INTO contract_payment_entries
           (contract_id, method, currency, amount_value, exchange_rate, amount_syp,
            reference_number, barter_name, barter_value_syp, received_by_employee_id, notes,
            entry_type, installment_id, collected_syp, usd_settled, day_rate, ref_rate, ref_usd,
            visit_task_result_id, reverses_entry_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'refund',$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING id`,
        [e.contract_id, e.method, e.currency, e.amount_value, e.exchange_rate, e.amount_syp,
         e.reference_number, e.barter_name, e.barter_value_syp, userId, note,
         e.installment_id, e.collected_syp, e.usd_settled, e.day_rate, e.ref_rate, e.ref_usd,
         vtrId, e.id],
      );
      refundId = Number(rows[0].id);
    } else if (kind === 'maintenance') {
      const { rows } = await db.query(
        `INSERT INTO emergency_payment_entries
           (costs_id, method, amount_value, currency, exchange_rate, amount_syp, transfer_company_id,
            barter_description, sort_order, installment_id, collected_syp, usd_settled, day_rate,
            ref_rate, ref_usd, entry_type, visit_task_result_id, reverses_entry_id, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'refund',$16,$17,$18)
         RETURNING id`,
        [e.costs_id, e.method, e.amount_value, e.currency, e.exchange_rate, e.amount_syp,
         e.transfer_company_id, e.barter_description, e.sort_order, e.installment_id,
         e.collected_syp, e.usd_settled, e.day_rate, e.ref_rate, e.ref_usd, vtrId, e.id, note],
      );
      refundId = Number(rows[0].id);
    } else {
      const { rows: [refund] } = await db.query(
        `INSERT INTO device_warranty_payments (
           warranty_id, method, currency, amount_value, exchange_rate, amount_syp,
           reference_number, barter_name, barter_value_syp, transfer_company_id,
           received_by_employee_id, notes, entry_type, installment_id, visit_task_result_id, reverses_entry_id
         )
         SELECT warranty_id, method, currency, amount_value, exchange_rate, amount_syp,
                reference_number, barter_name, barter_value_syp, transfer_company_id,
                $2, $3, 'refund', installment_id, visit_task_result_id, id
           FROM device_warranty_payments WHERE id = $1
         RETURNING id`, [e.id, userId, note],
      );
      refundId = Number(refund.id);
    }
    refundIds.push(refundId);

    // 2) opposite ledger movement (only when the payment reached the ledger)
    const { rows: mv } = payment?.movementId === null ? { rows: [] } : await db.query(
      `SELECT * FROM financial_movements
        WHERE source_type = $1 AND source_ref_id = $2 AND kind = 'payment'
          AND ($3::bigint IS NULL OR id = $3)
        ORDER BY id LIMIT 1`,
      [movementSource, Number(e.id), payment?.movementId ?? null],
    );
    const original = mv[0];
    if (payment?.movementId != null && !original) {
      throw new CollectionReversalError('قيد الدفعة المسجّل في سجل الآثار غير موجود', 409);
    }
    if (original) {
      const { rows: [movement] } = await db.query<{ id: string }>(
        `INSERT INTO financial_movements (
           client_id, occurred_at, kind, amount_syp, currency, amount_original, exchange_rate,
           source_type, source_id, source_ref_id, contract_id, description, reference_no,
           occurred_branch_id, recorded_by, reverses_id, notes
         ) VALUES ($1, NOW(), 'refund', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         RETURNING id`,
        [original.client_id, original.amount_syp, original.currency, original.amount_original,
         original.exchange_rate, movementSource, original.source_id, refundId, original.contract_id,
         `عكس دفعة: ${original.description} — السبب: ${why}`, original.reference_no,
         original.occurred_branch_id, userId, original.id, why],
      );
      movementIds.push(movement.id);
    }

    // 3) opposite FX-ledger row(s). Warranty installments are denominated in SYP.
    if (kind === 'warranty') continue;
    const fxCol = kind === 'contract' ? 'payment_entry_id' : 'maintenance_payment_entry_id';
    const { rows: fxRows } = payment && payment.fxDifferenceId == null ? { rows: [] } : await db.query(
      `SELECT * FROM branch_fx_differences
        WHERE ${fxCol} = $1 AND reverses_id IS NULL AND ($2::bigint IS NULL OR id = $2)
        ORDER BY id`,
      [Number(e.id), payment?.fxDifferenceId ?? null],
    );
    if (payment?.fxDifferenceId != null && fxRows.length !== 1) {
      throw new CollectionReversalError('قيد فرق الصرف المسجّل في سجل الآثار غير موجود', 409);
    }
    for (const f of fxRows) {
      const { rows: ins } = await db.query(
        `INSERT INTO branch_fx_differences
           (branch_id, source_kind, contract_id, installment_id, payment_entry_id, visit_task_result_id,
            contract_rate, day_rate, usd_settled, collected_syp, settled_syp, difference_syp, recorded_by,
            maintenance_installment_id, maintenance_payment_entry_id, open_task_id, reverses_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id`,
        [f.branch_id, f.source_kind, f.contract_id, f.installment_id,
         kind === 'contract' ? refundId : null, f.visit_task_result_id,
         f.contract_rate, f.day_rate, -Number(f.usd_settled), -Number(f.collected_syp),
         -Number(f.settled_syp), -Number(f.difference_syp), userId,
         f.maintenance_installment_id, kind === 'maintenance' ? refundId : null, f.open_task_id, f.id],
      );
      fxIds.push(Number(ins[0].id));
    }
  }

  // 4) balances (contract entries recompute through their trigger as well);
  // a result with no payment changed none.
  if (unpaid) {
    // nothing to recompute
  } else if (kind === 'contract') {
    await db.query('SELECT recompute_installment_balance($1)', [installmentId]);
    // A completed contract owes money again → back to active (completion only
    // ever advances active → completed, it never reopens on its own).
    if (reopenContractId != null) {
      await db.query(
        // Re-fires the activation triggers; both are idempotent (device already
        // materialized; balances recomputed).
        `UPDATE contracts SET status = 'active' WHERE id = $1 AND status = 'completed'`,
        [reopenContractId],
      );
    }
  } else if (kind === 'maintenance') {
    await db.query('SELECT recompute_maintenance_installment_balance($1)', [installmentId]);
  } else {
    await db.query('SELECT recompute_warranty_installment_balance($1)', [installmentId]);
  }

  // 5) follow-up task created by the reversed result: cancel it if not started
  let cancelledFollowup: number | null = null;
  if (t.created_followup_task_id) {
    const { rows: fu } = await db.query(
      `UPDATE open_tasks
          SET status = 'cancelled',
              cancellation_reason = 'collection_reversed',
              updated_at = NOW()
        WHERE id = $1 AND status IN ('open', 'needs_follow_up')
        RETURNING id`,
      [Number(t.created_followup_task_id)],
    );
    if (fu[0]) cancelledFollowup = Number(fu[0].id);
  }

  // DEC-023 D11: the reversal is one numbered operation. Record it before the
  // task-log writes so every row this reversal causes carries its number, its
  // context and its reason (the activity triggers read them from app.*).
  let operationId: number | null = null;
  if (journal) {
    const { rows: [operation] } = await db.query<{ id: string }>(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'installment_collection_reversal', $2::jsonb) RETURNING id`,
      [vtrId, JSON.stringify({ applicationEffectId: journal.id, reason: why, userId, refundIds, movementIds, fxIds, cancelledFollowup })],
    );
    operationId = Number(operation.id);
  }
  const logReference = operationId ?? vtrId;
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(logReference), why],
  );
  const operationLabel = operationId != null ? `عملية تراجع #${operationId}` : `نتيجة #${vtrId}`;
  if (cancelledFollowup != null) {
    await db.query(
      `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
       VALUES ($1, 'status_change', $2, NULL, 'cancelled', $3, $4, 'result_revert', NOW())`,
      [cancelledFollowup, userId,
       `أُلغيت لأن نتيجة التحصيل التي أنشأتها أُلغيت على المهمة #${openTaskId}، ${operationLabel}. السبب: ${why}`,
       logReference],
    );
  }

  // 6) the collection task is collectable again
  const sameVisit = !office && ['in_progress', 'ended', 'completed'].includes(String(t.visit_status));
  const previousTask = office ? effects!.openTask.before : null;
  if (visit) await restoreVisitAttempt(db, openTaskId, effects!, office!);
  // A detached appointment may have released its slot for another booking.
  const newOpenStatus = office && effects?.detachedBooking
    ? (previousTask?.last_waiting_status === 'needs_follow_up' ? 'needs_follow_up' : 'open')
    : previousTask?.status ?? (sameVisit ? 'in_execution' : 'open');
  if (previousTask) {
    await db.query(
      `UPDATE open_tasks SET status = $2, last_waiting_status = $3, cancellation_reason = $4, updated_at = NOW()
        WHERE id = $1`,
      [openTaskId, newOpenStatus, previousTask.last_waiting_status, previousTask.cancellation_reason],
    );
  } else {
    await db.query(
      `UPDATE open_tasks SET status = $2, updated_at = NOW() WHERE id = $1`,
      [openTaskId, newOpenStatus],
    );
    await db.query(
      `UPDATE visit_tasks SET status = $2, updated_at = NOW() WHERE id = $1`,
      [Number(t.visit_task_id), sameVisit ? 'in_progress' : 'cancelled'],
    );
  }
  await db.query(
    `UPDATE visit_task_installment_collection_results
        SET reversed_at = NOW(), reversed_by = $2, reversal_reason = $3, updated_at = NOW()
      WHERE id = $1`,
    [t.side_id, userId, why],
  );
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'status_change', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, String(t.open_task_status ?? ''), newOpenStatus, why, logReference],
  );
  // The reverted result itself, with what it undid (DEC-023 D11 table row 1 and 4).
  const { rows: [reverted] } = await db.query<{ final_decision: string | null }>(
    'SELECT final_decision FROM visit_task_results WHERE id = $1', [vtrId],
  );
  const undone = [
    `${operationLabel}`,
    unpaid ? 'نتيجة بلا دفعة — لا قيود مالية' : `عكس ${refundIds.length} دفعة بحركة معاكسة`,
    unpaid ? null : `رصيد القسط يعود ${Number(t.paid_amount_syp).toLocaleString('en-US')} ل.س`,
    cancelledFollowup != null ? `إلغاء مهمة المتابعة #${cancelledFollowup}` : null,
  ].filter(Boolean).join(' · ');
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'result_reverted', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, reverted?.final_decision ?? null, undone, why, logReference],
  );
  if (office && operationId != null) {
    await db.query(
      `UPDATE visit_task_results
          SET reverted_at = clock_timestamp(), reverted_by = $2, revert_reason = $3, revert_operation_id = $4
        WHERE id = $1`,
      [vtrId, userId, why, operationId],
    );
  }

  return {
    visitTaskResultId: vtrId,
    kind,
    installmentId,
    reversedEntryIds: entries.map((e: any) => Number(e.id)),
    refundEntryIds: refundIds,
    fxReversalIds: fxIds,
    cancelledFollowupTaskId: cancelledFollowup,
    openTaskStatus: newOpenStatus,
  };
}
