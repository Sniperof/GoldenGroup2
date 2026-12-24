// Rules of a service agreement (DEC-CT-02, migr 485), shared by the agreements
// routes and by external-device creation: its terms, its money and its states.
//
//   draft → active | discarded         active → completed | cancelled
//   completed → active | cancelled     cancelled, discarded: final
//
// The fee is booked once, on activation, so an agreement never goes back to a
// state where the fee can change. Payments never exceed the fee and refunds never
// exceed what was paid.

import type { PoolClient } from 'pg';
import { recordMovement, recordServiceAgreementPaymentMovement, syncServiceAgreementMovements } from './financialMovements.js';
import { generateFirstPeriodicMaintenanceTask } from './periodicMaintenanceTasks.js';
import { issueActivationPaymentReceipts, issueOfficeMovementReceipt } from './resultReceipts.js';
import { insertServiceAgreementPayment, normalizeServiceAgreementPayment, type PaymentInput } from './serviceAgreementPayments.js';

type Db = PoolClient;

export class AgreementError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const bad = (code: string, message: string) => new AgreementError(400, code, message);
const round = (v: number) => Math.round(v * 100) / 100;
const money = (v: number) => `${v.toLocaleString('en-US')} ل.س`;

const TRANSITIONS: Record<string, readonly string[]> = {
  draft: ['active', 'discarded'],
  active: ['completed', 'cancelled'],
  completed: ['active', 'cancelled'],
  cancelled: [],
  discarded: [],
};

export function assertAgreementTransition(from: string, to: string): void {
  if (from === to || TRANSITIONS[from]?.includes(to)) return;
  if (from === 'cancelled') throw bad('agreement_final', 'الاتفاقية الملغاة لا تُعاد — أنشئ اتفاقية جديدة');
  if (from === 'discarded') throw bad('agreement_final', 'الاتفاقية المهملة لا تُعاد — أنشئ اتفاقية جديدة');
  if (from !== 'draft' && (to === 'draft' || to === 'discarded')) {
    throw bad('agreement_booked', 'رسوم الاتفاقية مسجّلة على الزبون — لإيقافها ألغِ الاتفاقية');
  }
  throw bad('agreement_transition', 'لا يمكن نقل الاتفاقية إلى هذه الحالة');
}

// ── Terms ────────────────────────────────────────────────────────────────────

export interface AgreementTerms {
  agreementNumber: string | null; agreementDate: string | null; maintenancePlan: string | null;
  visitsCount: number | null; feeSyp: number; startDate: string | null; endDate: string | null; notes: string | null;
}

const blank = (v: unknown) => v == null || String(v).trim() === '';
const text = (v: unknown) => (blank(v) ? null : String(v).trim());

function dateOf(value: unknown, label: string): string | null {
  if (blank(value)) return null;
  const s = String(value).trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
    throw bad('invalid_date', `${label} غير صالح`);
  }
  return s;
}

/** Validates the terms of an agreement; accepts camelCase or snake_case fields. */
export function parseAgreementTerms(b: Record<string, any>): AgreementTerms {
  const feeRaw = b.feeSyp ?? b.fee_syp;
  const fee = blank(feeRaw) ? 0 : Number(feeRaw);
  if (!Number.isFinite(fee) || fee < 0) throw bad('invalid_fee', 'بدل اتفاق الخدمة غير صالح');
  const visitsRaw = b.visitsCount ?? b.visits_count;
  const visits = blank(visitsRaw) ? null : Number(visitsRaw);
  if (visits != null && (!Number.isInteger(visits) || visits <= 0 || visits > 10_000)) {
    throw bad('invalid_visits_count', 'عدد زيارات اتفاق الخدمة غير صالح');
  }
  const terms: AgreementTerms = {
    agreementNumber: text(b.agreementNumber ?? b.agreement_number),
    agreementDate: dateOf(b.agreementDate ?? b.agreement_date, 'تاريخ الاتفاق'),
    maintenancePlan: text(b.maintenancePlan ?? b.maintenance_plan),
    visitsCount: visits,
    feeSyp: round(fee),
    startDate: dateOf(b.startDate ?? b.start_date, 'تاريخ بداية الاتفاق'),
    endDate: dateOf(b.endDate ?? b.end_date, 'تاريخ نهاية الاتفاق'),
    notes: text(b.notes),
  };
  if ((terms.agreementNumber?.length ?? 0) > 50) throw bad('invalid_number', 'رقم الاتفاق أطول من المسموح');
  if ((terms.maintenancePlan?.length ?? 0) > 20) throw bad('invalid_plan', 'خطة الصيانة غير صالحة');
  if (terms.startDate && terms.endDate && terms.startDate > terms.endDate) {
    throw bad('invalid_period', 'تاريخ انتهاء الاتفاق يسبق بدايته');
  }
  return terms;
}

// ── Money ────────────────────────────────────────────────────────────────────

/** Payments taken at signing: collections only, together never above the fee. */
export function parseSigningPayments(input: unknown, feeSyp: number): any[] {
  const values = (Array.isArray(input) ? input : []).map((p: PaymentInput) => {
    const n = normalizeServiceAgreementPayment(p);
    if ('error' in n) throw bad('invalid_payment', n.error);
    if (n.values.entryType !== 'collection') throw bad('invalid_payment', 'المرتجع لا يُسجّل عند التوقيع');
    return n.values;
  });
  if (round(values.reduce((s, v) => s + v.amountSyp, 0)) > feeSyp) {
    throw bad('payment_above_fee', `المدفوع عند التوقيع يتجاوز رسوم الاتفاقية (${money(feeSyp)})`);
  }
  return values;
}

/** Checks one payment or refund against the agreement's state and balance. */
export function assertAgreementPaymentAllowed(
  a: { status: string; feeSyp: number; paidSyp: number },
  v: { entryType: string; amountSyp: number },
): void {
  if (v.entryType === 'refund') {
    if (!['active', 'completed', 'cancelled'].includes(a.status)) {
      throw bad('refund_not_allowed', 'المرتجع يُسجّل على اتفاقية مفعّلة أو ملغاة فقط');
    }
    if (round(v.amountSyp) > round(a.paidSyp)) {
      throw bad('refund_above_paid', `المرتجع يتجاوز المدفوع على الاتفاقية (${money(round(Math.max(a.paidSyp, 0)))})`);
    }
    return;
  }
  if (['cancelled', 'discarded'].includes(a.status)) {
    throw bad('agreement_final', 'لا تُسجّل دفعات على اتفاقية ملغاة');
  }
  const left = round(Math.max(a.feeSyp - a.paidSyp, 0));
  if (round(v.amountSyp) > left) {
    throw bad('payment_above_remaining', `المبلغ يتجاوز المتبقي على الاتفاقية (${money(left)})`);
  }
}

export async function agreementPaidSyp(db: Pick<Db, 'query'>, agreementId: number): Promise<number> {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN entry_type = 'refund' THEN -amount_syp ELSE amount_syp END), 0) AS paid
       FROM service_agreement_payments WHERE agreement_id = $1`, [agreementId]);
  return Number(rows[0].paid);
}

/** Locks the agreement so its state and balance cannot move under the caller. */
export async function lockAgreement(db: Db, agreementId: number) {
  const { rows } = await db.query('SELECT * FROM service_agreements WHERE id = $1 FOR UPDATE', [agreementId]);
  if (!rows[0]) throw new AgreementError(404, 'agreement_not_found', 'اتفاقية الخدمة غير موجودة');
  return rows[0];
}

/** Adds one payment or refund; the same submission key never adds a second row. */
export async function addAgreementPayment(
  db: Db, agreementId: number, input: PaymentInput & { submissionKey?: unknown }, actorId: number | null,
) {
  const n = normalizeServiceAgreementPayment(input);
  if ('error' in n) throw bad('invalid_payment', n.error);
  const v = n.values;
  const key = blank(input.submissionKey) ? null : String(input.submissionKey).trim().toLowerCase();
  if (key && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key)) {
    throw bad('invalid_submission_key', 'معرّف الحفظ غير صالح');
  }

  const agreement = await lockAgreement(db, agreementId);
  if (key) {
    const { rows: [saved] } = await db.query('SELECT * FROM service_agreement_payments WHERE submission_key = $1', [key]);
    if (saved) {
      if (Number(saved.agreement_id) !== agreementId || saved.method !== v.method || saved.entry_type !== v.entryType
        || Number(saved.amount_syp) !== v.amountSyp) {
        throw new AgreementError(409, 'submission_changed', 'استُخدم معرّف الحفظ لدفعة أخرى. حدّث الصفحة.');
      }
      return { row: saved, replayed: true };
    }
  }
  assertAgreementPaymentAllowed({
    status: agreement.status, feeSyp: Number(agreement.fee_syp), paidSyp: await agreementPaidSyp(db, agreementId),
  }, v);

  const row = await insertServiceAgreementPayment(db, agreementId, { ...v, submissionKey: key }, actorId);
  const movementId = await recordServiceAgreementPaymentMovement(db, Number(row.id), actorId);
  await issueOfficeMovementReceipt(db, movementId, row.method);
  if (v.entryType === 'refund' && agreement.status === 'cancelled') {
    // Cancelling kept the paid part of the fee; giving it back waives that part too,
    // otherwise the refund would reopen a debt on a cancelled agreement.
    await recordMovement(db, {
      clientId: Number(agreement.customer_id), occurredAt: row.received_at, kind: 'discount', amountSyp: v.amountSyp,
      sourceType: 'service_agreement_payment', sourceId: agreementId, sourceRefId: Number(row.id),
      description: `إبطال رسوم مرتجعة — اتفاقية الخدمة ${agreement.agreement_number ?? `#${agreementId}`}`,
      occurredBranchId: agreement.branch_id ?? null, recordedBy: actorId,
    });
  }
  return { row, replayed: false };
}

// ── Activation ───────────────────────────────────────────────────────────────

/** An agreement past its end date stays 'active' until closed; a new one closes it. */
export async function completeEndedAgreements(db: Db, deviceId: number): Promise<void> {
  await db.query(
    `UPDATE service_agreements SET status = 'completed'
      WHERE installed_device_id = $1 AND status = 'active' AND end_date < CURRENT_DATE`, [deviceId]);
}

export type FirstPeriodic = { createdTaskId: number | null; skippedReason: string | null; dueDate: string | null };

/**
 * First periodic visit of an agreement, on the documented anchor (the device's
 * activation date, else the agreement's start). A device with earlier periodics,
 * or whose anchor puts the visit before the agreement itself, is left to the
 * employee: no date is guessed.
 */
export async function seedAgreementPeriodic(
  db: Db, deviceId: number, startDate: string | null, actorId: number | null,
): Promise<FirstPeriodic> {
  const plan = await generateFirstPeriodicMaintenanceTask(db, deviceId, actorId, { dryRun: true });
  const dueDate = plan.dueDate == null ? null : String(plan.dueDate).slice(0, 10);
  if (plan.skippedReason !== 'dry_run_would_create') {
    return { createdTaskId: null, skippedReason: plan.skippedReason, dueDate };
  }
  const { rowCount } = await db.query(
    "SELECT 1 FROM open_tasks WHERE device_id = $1 AND task_type = 'periodic_maintenance' LIMIT 1", [deviceId]);
  if (rowCount) return { createdTaskId: null, skippedReason: 'has_periodic_history', dueDate: null };
  if (startDate && dueDate && dueDate < startDate) {
    return { createdTaskId: null, skippedReason: 'due_before_agreement', dueDate: null };
  }
  const made = await generateFirstPeriodicMaintenanceTask(db, deviceId, actorId);
  return { createdTaskId: made.createdTaskId, skippedReason: made.skippedReason, dueDate };
}

/** Books the fee and any payments already taken, issues their receipts, seeds the first visit. */
export async function activateAgreement(db: Db, agreement: any, actorId: number | null): Promise<FirstPeriodic | null> {
  await syncServiceAgreementMovements(db, Number(agreement.id), actorId);
  await issueActivationPaymentReceipts(db, 'service_agreement_payment', Number(agreement.id));
  if (agreement.installed_device_id == null) return null;
  return seedAgreementPeriodic(db, Number(agreement.installed_device_id), agreement.start_date ?? null, actorId);
}

export async function createServiceAgreement(db: Db, input: {
  customerId: number; customerName: string; branchId: number; deviceId: number | null; status: 'draft' | 'active';
  terms: AgreementTerms; payments: any[]; actorId: number | null; closingEmployeeId?: number | null;
  deviceModelName?: string | null; deviceSerial?: string | null; deviceNotes?: string | null;
}) {
  const { terms: t } = input;
  if (input.deviceId != null && input.status === 'active') await completeEndedAgreements(db, input.deviceId);
  const { rows: [agreement] } = await db.query(
    `INSERT INTO service_agreements (
       agreement_number, customer_id, customer_name, branch_id, installed_device_id, agreement_date,
       external_device_model_name, external_device_serial, external_device_notes,
       maintenance_plan, visits_count, fee_syp, status, start_date, end_date,
       closing_employee_id, created_by, notes, activated_at
     ) VALUES ($1,$2,$3,$4,$5,COALESCE($6::date, CURRENT_DATE),$7,$8,$9,$10,$11,$12,$13::text,$14,$15,$16,$17,$18,
               CASE WHEN $13::text = 'active' THEN NOW() END)
     RETURNING *`,
    [
      t.agreementNumber, input.customerId, input.customerName, input.branchId, input.deviceId, t.agreementDate,
      input.deviceModelName ?? null, input.deviceSerial ?? null, input.deviceNotes ?? null,
      t.maintenancePlan, t.visitsCount, t.feeSyp, input.status, t.startDate, t.endDate,
      input.closingEmployeeId ?? null, input.actorId, t.notes,
    ],
  );
  for (const v of input.payments) await insertServiceAgreementPayment(db, Number(agreement.id), v, input.actorId);
  const firstPeriodic = input.status === 'active' ? await activateAgreement(db, agreement, input.actorId) : null;
  return { agreement, firstPeriodic };
}

/** The HTTP answer for a rule or unique-index refusal, or null for anything else. */
export function agreementRefusal(err: unknown): { status: number; body: { error: string; code: string } } | null {
  if (err instanceof AgreementError) return { status: err.status, body: { error: err.message, code: err.code } };
  const constraint = (err as { constraint?: string } | null)?.constraint;
  if (constraint === 'uidx_service_agreements_active_device') {
    return { status: 409, body: { code: 'active_agreement_exists', error: 'يوجد اتفاق خدمة فعّال لهذا الجهاز. أنهِه أو ألغِه أولاً' } };
  }
  if (constraint === 'service_agreements_agreement_number_key') {
    return { status: 409, body: { code: 'agreement_number_taken', error: 'رقم الاتفاق مستخدم في اتفاقية أخرى' } };
  }
  if (constraint === 'uidx_service_agreement_payments_submission_key') {
    return { status: 409, body: { code: 'submission_changed', error: 'استُخدم معرّف الحفظ لدفعة أخرى. حدّث الصفحة.' } };
  }
  return null;
}
