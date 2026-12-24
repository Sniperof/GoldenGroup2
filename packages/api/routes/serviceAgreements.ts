// DEC-CT-02: service_agreements — independent from contracts.
//
// Covers third-party devices we service (no sale on our books). The schema
// is intentionally lean compared to sale contracts: no installments and no
// contract warranty record. External periodic maintenance can link an
// agreement to one installed external device through installed_device_id.
//
// Endpoints:
//   GET    /api/service-agreements            — list (paginated)
//   GET    /api/service-agreements/:id        — detail
//   POST   /api/service-agreements            — create
//   PUT    /api/service-agreements/:id        — update editable fields
//
// Cancellation/completion use the same vocabulary as contracts
// (DEC-CT-01 mirror): draft / active / cancelled / completed / discarded.
// The rules (allowed states, money limits) live in services/serviceAgreementLifecycle.ts.

import { Router } from 'express';
import { readRequestedBranchId, resolveBranchView, sendBranchViewRefusal } from '../services/branchViewService.js';
import pool from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permission.js';
import { authorize } from '../services/authorizationService.js';
import {
  recordServiceAgreementCancellation,
  reverseServiceAgreementPaymentMovement,
} from '../services/financialMovements.js';
import { mapServiceAgreementPayment as mapPayment } from '../services/serviceAgreementPayments.js';
import {
  activateAgreement, addAgreementPayment, agreementPaidSyp, agreementRefusal, assertAgreementTransition,
  completeEndedAgreements, createServiceAgreement, lockAgreement, parseAgreementTerms, parseSigningPayments,
} from '../services/serviceAgreementLifecycle.js';

const router = Router();
router.use(requireAuth);

const ALLOWED_STATUS = ['draft', 'active', 'cancelled', 'completed', 'discarded'] as const;
// Once active the fee is a booked charge: it cannot change (renewal = a new agreement).
const FINANCIAL_STATUSES = new Set(['active', 'completed', 'cancelled']);

function mapRow(r: any) {
  return {
    id:                       r.id,
    agreementNumber:          r.agreement_number,
    customerId:               r.customer_id,
    customerName:             r.customer_name,
    branchId:                 r.branch_id,
    installedDeviceId:        r.installed_device_id,
    agreementDate:            r.agreement_date,
    externalDeviceModelName:  r.external_device_model_name,
    externalDeviceSerial:     r.external_device_serial,
    externalDeviceNotes:      r.external_device_notes,
    maintenancePlan:          r.maintenance_plan,
    visitsCount:              r.visits_count,
    feeSyp:                   Number(r.fee_syp),
    status:                   r.status,
    startDate:                r.start_date,
    endDate:                  r.end_date,
    closingEmployeeId:        r.closing_employee_id,
    createdBy:                r.created_by,
    legacyContractId:         r.legacy_contract_id,
    notes:                    r.notes,
    createdAt:                r.created_at,
    updatedAt:                r.updated_at,
  };
}

async function assertExternalDeviceLink(deviceId: number, customerId: number, branchId?: number | null, db: Pick<import('pg').PoolClient, 'query'> = pool) {
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return { ok: false as const, status: 400, error: 'installedDeviceId غير صالح' };
  }
  const { rows } = await db.query(
    `SELECT id, customer_id, branch_id, device_source
       FROM installed_devices
      WHERE id = $1 FOR SHARE`,
    [deviceId],
  );
  const device = rows[0];
  if (!device) return { ok: false as const, status: 404, error: 'الجهاز غير موجود' };
  if (Number(device.customer_id) !== Number(customerId)) {
    return { ok: false as const, status: 400, error: 'اتفاق الخدمة يجب أن يرتبط بجهاز لنفس الزبون' };
  }
  if (branchId != null && Number(device.branch_id) !== Number(branchId)) {
    return { ok: false as const, status: 400, error: 'اتفاق الخدمة يجب أن يرتبط بجهاز ضمن نفس الفرع' };
  }
  if (device.device_source !== 'external') {
    return { ok: false as const, status: 400, error: 'اتفاق الخدمة الدوري يربط بالأجهزة الخارجية فقط' };
  }
  return { ok: true as const, branchId: Number(device.branch_id) };
}

// GET /api/service-agreements
router.get('/', requirePermission('contracts.view_list'), async (req, res) => {
  const authContext = req.authContext!;
  const params: any[] = [];
  const conds: string[] = [];

  // Branch bound from the view grant (branchViewService) — was the acting branch.
  const view = resolveBranchView(authContext, 'contracts.view_list', readRequestedBranchId(req.headers['x-branch-id'] ?? req.query.branchId));
  if (!view.ok) return sendBranchViewRefusal(res, view);
  if (view.branchIds != null) conds.push(`branch_id = ANY($${params.push(view.branchIds)}::int[])`);
  const installedDeviceId = Number(req.query.installedDeviceId);
  if (Number.isInteger(installedDeviceId) && installedDeviceId > 0) {
    conds.push(`installed_device_id = $${params.push(installedDeviceId)}`);
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT * FROM service_agreements ${where} ORDER BY id DESC`,
    params,
  );
  res.json(rows.map(mapRow));
});

// GET /api/service-agreements/:id
router.get('/:id', requirePermission('contracts.view_list'), async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = await pool.query('SELECT * FROM service_agreements WHERE id = $1', [id]);
  if (!rows[0]) return res.status(404).json({ error: 'اتفاقية الخدمة غير موجودة' });

  const access = authorize(req.authContext!, { permission: 'contracts.view_list', branchId: rows[0].branch_id });
  if (!access.allowed) return res.status(403).json({ error: 'غير مسموح' });

  res.json(mapRow(rows[0]));
});

// POST /api/service-agreements
router.post('/', requirePermission('contracts.edit'), async (req, res) => {
  const b = req.body ?? {};
  const actorId = (req as any).user?.id ?? null;
  const rawDeviceId = b.installedDeviceId ?? b.installed_device_id ?? null;
  const installedDeviceId = rawDeviceId == null || rawDeviceId === '' ? null : Number(rawDeviceId);
  const customerId = Number(b.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0 || !b.agreementDate) {
    return res.status(400).json({ error: 'الزبون وتاريخ الاتفاق حقلان مطلوبان' });
  }
  const status = b.status ?? 'active';
  if (status !== 'draft' && status !== 'active') {
    return res.status(400).json({ error: 'الاتفاقية تُنشأ مسودة أو فعّالة فقط' });
  }

  const client = await pool.connect();
  const refuse = async (code: number, error: string) => {
    await client.query('ROLLBACK');
    return res.status(code).json({ error });
  };
  try {
    const terms = parseAgreementTerms(b);
    const payments = parseSigningPayments(b.payments, terms.feeSyp);
    await client.query('BEGIN');
    const { rows: [customer] } = await client.query(
      'SELECT name, branch_id FROM clients WHERE id = $1 AND deleted_at IS NULL FOR SHARE', [customerId]);
    if (!customer) return await refuse(404, 'الزبون غير موجود');
    // The branch is never the caller's word: the device's, else the customer's own.
    let branchId = Number(customer.branch_id);
    if (installedDeviceId != null) {
      const deviceCheck = await assertExternalDeviceLink(installedDeviceId, customerId, b.branchId ?? null, client);
      if (!deviceCheck.ok) return await refuse(deviceCheck.status, deviceCheck.error);
      branchId = deviceCheck.branchId;
    } else if (b.branchId != null && Number(b.branchId) !== branchId) {
      return await refuse(400, 'الاتفاق بلا جهاز يُسجّل في فرع الزبون');
    }
    if (!branchId || !authorize(req.authContext!, { permission: 'contracts.edit', branchId, assignedUserId: null }).allowed) {
      return await refuse(403, 'لا تملك صلاحية إنشاء اتفاق في هذا الفرع');
    }
    const { agreement, firstPeriodic } = await createServiceAgreement(client, {
      customerId, customerName: customer.name, branchId, deviceId: installedDeviceId, status, terms, payments, actorId,
      closingEmployeeId: b.closingEmployeeId ?? null, deviceModelName: b.externalDeviceModelName ?? null,
      deviceSerial: b.externalDeviceSerial ?? null, deviceNotes: b.externalDeviceNotes ?? null,
    });
    await client.query('COMMIT');
    res.status(201).json({ ...mapRow(agreement), firstPeriodic });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const refusal = agreementRefusal(err);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    console.error('[service-agreements] create error:', err);
    res.status(500).json({ error: 'فشل إنشاء اتفاقية الخدمة' });
  } finally {
    client.release();
  }
});

// PUT /api/service-agreements/:id
router.put('/:id', requirePermission('contracts.edit'), async (req, res) => {
  const id = Number(req.params.id);
  const b  = req.body ?? {};
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'اتفاقية الخدمة غير موجودة' });
  if (b.status !== undefined && !ALLOWED_STATUS.includes(b.status)) {
    return res.status(400).json({ error: `status غير صالح. القيم: ${ALLOWED_STATUS.join(', ')}` });
  }
  const actorId = (req as any).user?.id ?? null;
  const client = await pool.connect();
  const refuse = async (code: number, error: string) => {
    await client.query('ROLLBACK');
    return res.status(code).json({ error });
  };
  try {
    await client.query('BEGIN');
    // Locked for the whole edit: the state and fee checked are the ones written over.
    const existing = await lockAgreement(client, id);
    if (!authorize(req.authContext!, { permission: 'contracts.edit', branchId: existing.branch_id }).allowed) {
      return await refuse(403, 'غير مسموح');
    }
    const status = b.status ?? existing.status;
    assertAgreementTransition(existing.status, status);
    const wasFinancial = FINANCIAL_STATUSES.has(existing.status);
    if (wasFinancial && b.feeSyp !== undefined && Number(b.feeSyp) !== Number(existing.fee_syp)) {
      return await refuse(400, 'رسوم الاتفاقية مقفلة بعد التفعيل — لتغييرها ألغِ الاتفاقية وأنشئ اتفاقية جديدة');
    }
    const pick = (key: string, column: string) => (b[key] !== undefined ? b[key] : existing[column]);
    const terms = parseAgreementTerms({
      agreementNumber: pick('agreementNumber', 'agreement_number'), agreementDate: pick('agreementDate', 'agreement_date'),
      maintenancePlan: pick('maintenancePlan', 'maintenance_plan'), visitsCount: pick('visitsCount', 'visits_count'),
      feeSyp: pick('feeSyp', 'fee_syp'), startDate: pick('startDate', 'start_date'), endDate: pick('endDate', 'end_date'),
      notes: pick('notes', 'notes'),
    });
    if (!terms.agreementDate) return await refuse(400, 'تاريخ الاتفاق مطلوب');
    if (!wasFinancial) {
      const paid = await agreementPaidSyp(client, id);
      if (paid > terms.feeSyp) return await refuse(400, 'الرسوم أقل من المدفوع على الاتفاقية');
      if (status === 'discarded' && paid > 0) return await refuse(400, 'على المسودة دفعات مسجّلة — احذفها قبل إهمالها');
    }

    let deviceId: number | null = existing.installed_device_id;
    if (b.installedDeviceId !== undefined || b.installed_device_id !== undefined) {
      const raw = b.installedDeviceId ?? b.installed_device_id;
      deviceId = raw == null || raw === '' ? null : Number(raw);
      if (deviceId != null) {
        const deviceCheck = await assertExternalDeviceLink(deviceId, Number(existing.customer_id), existing.branch_id ?? null, client);
        if (!deviceCheck.ok) return await refuse(deviceCheck.status, deviceCheck.error);
      }
    }
    // Entering 'active' closes an ended agreement still holding the device.
    if (status === 'active' && existing.status !== 'active' && deviceId != null) await completeEndedAgreements(client, deviceId);

    const activating = existing.status === 'draft' && status === 'active';
    const cancelling = existing.status !== 'cancelled' && status === 'cancelled';
    // The customer and legacy_contract_id stay immutable.
    const { rows: [updated] } = await client.query(
      `UPDATE service_agreements SET
         agreement_number = $2, agreement_date = $3, maintenance_plan = $4, visits_count = $5, fee_syp = $6,
         start_date = $7, end_date = $8, notes = $9, status = $10, installed_device_id = $11,
         external_device_model_name = $12, external_device_serial = $13, external_device_notes = $14,
         closing_employee_id = $15,
         activated_at = CASE WHEN $16::boolean THEN COALESCE(activated_at, NOW()) ELSE activated_at END,
         cancelled_at = CASE WHEN $17::boolean THEN NOW() ELSE cancelled_at END
       WHERE id = $1 RETURNING *`,
      [
        id, terms.agreementNumber, terms.agreementDate, terms.maintenancePlan, terms.visitsCount, terms.feeSyp,
        terms.startDate, terms.endDate, terms.notes, status, deviceId,
        pick('externalDeviceModelName', 'external_device_model_name'), pick('externalDeviceSerial', 'external_device_serial'),
        pick('externalDeviceNotes', 'external_device_notes'), pick('closingEmployeeId', 'closing_employee_id'),
        activating, cancelling,
      ],
    );
    // Activation books the fee (and any payments taken while draft); cancellation
    // waives what is still unpaid.
    const firstPeriodic = activating ? await activateAgreement(client, updated, actorId) : null;
    if (cancelling) await recordServiceAgreementCancellation(client, id, actorId);
    await client.query('COMMIT');
    res.json({ ...mapRow(updated), firstPeriodic });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const refusal = agreementRefusal(err);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    console.error('[service-agreements] update error:', err);
    res.status(500).json({ error: 'فشل تحديث اتفاقية الخدمة' });
  } finally {
    client.release();
  }
});

// ── Payments (migr 485) ───────────────────────────────────────────────────────

async function loadAgreementForAccess(agreementId: any) {
  const { rows } = await pool.query(
    'SELECT id, branch_id, fee_syp, status FROM service_agreements WHERE id = $1',
    [agreementId],
  );
  return rows[0] ?? null;
}

// GET /api/service-agreements/:id/payments
router.get('/:id/payments', requirePermission('contracts.view_list'), async (req, res) => {
  const a = await loadAgreementForAccess(req.params.id);
  if (!a) return res.status(404).json({ error: 'اتفاقية الخدمة غير موجودة' });
  if (!authorize(req.authContext!, { permission: 'contracts.view_list', branchId: a.branch_id }).allowed) {
    return res.status(403).json({ error: 'غير مسموح' });
  }
  const { rows } = await pool.query(
    'SELECT * FROM service_agreement_payments WHERE agreement_id = $1 ORDER BY received_at DESC, id DESC',
    [req.params.id],
  );
  const paid = rows.reduce((sum, r) => sum + Number(r.entry_type === 'refund' ? -r.amount_syp : r.amount_syp), 0);
  res.json({
    payments: rows.map(mapPayment), feeSyp: Number(a.fee_syp ?? 0), paidSyp: paid,
    // A cancelled agreement owes nothing more; what was paid can still be given back.
    remainingSyp: ['cancelled', 'discarded'].includes(a.status) ? 0 : Math.max(Number(a.fee_syp ?? 0) - paid, 0),
    refundableSyp: a.status === 'cancelled' ? Math.max(paid, 0) : 0,
  });
});

// POST /api/service-agreements/:id/payments
router.post('/:id/payments', requirePermission('contracts.edit'), async (req, res) => {
  const a = await loadAgreementForAccess(req.params.id);
  if (!a) return res.status(404).json({ error: 'اتفاقية الخدمة غير موجودة' });
  if (!authorize(req.authContext!, { permission: 'contracts.edit', branchId: a.branch_id }).allowed) {
    return res.status(403).json({ error: 'غير مسموح' });
  }
  const actorId = (req as any).user?.id ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { row, replayed } = await addAgreementPayment(client, Number(a.id), req.body ?? {}, actorId);
    await client.query('COMMIT');
    res.status(replayed ? 200 : 201).json(mapPayment(row));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const refusal = agreementRefusal(err);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    console.error('[service-agreements] add payment error:', err);
    res.status(500).json({ error: 'فشل تسجيل دفعة الاتفاقية' });
  } finally {
    client.release();
  }
});

// DELETE /api/service-agreements/payments/:paymentId
router.delete('/payments/:paymentId', requirePermission('contracts.edit'), async (req, res) => {
  const paymentId = Number(req.params.paymentId);
  if (!Number.isInteger(paymentId) || paymentId <= 0) return res.status(404).json({ error: 'الدفعة غير موجودة' });
  const { rows: pRows } = await pool.query(
    `SELECT p.id, p.agreement_id, a.branch_id FROM service_agreement_payments p
       JOIN service_agreements a ON a.id = p.agreement_id WHERE p.id = $1`,
    [req.params.paymentId],
  );
  if (!pRows[0]) return res.status(404).json({ error: 'الدفعة غير موجودة' });
  if (!authorize(req.authContext!, { permission: 'contracts.edit', branchId: pRows[0].branch_id }).allowed) {
    return res.status(403).json({ error: 'غير مسموح' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const agreement = await lockAgreement(client, Number(pRows[0].agreement_id));
    const { rows: [payment] } = await client.query(
      'SELECT entry_type, amount_syp FROM service_agreement_payments WHERE id = $1', [pRows[0].id]);
    let refusal: { status: number; error: string } | null = null;
    if (!payment) refusal = { status: 404, error: 'الدفعة غير موجودة' };
    // The cancellation already settled the balance around this payment.
    else if (agreement.status === 'cancelled') refusal = { status: 400, error: 'الاتفاقية ملغاة — لإعادة المبلغ إلى الزبون سجّل مرتجعاً' };
    else if (payment.entry_type !== 'refund' && await agreementPaidSyp(client, Number(agreement.id)) < Number(payment.amount_syp)) {
      refusal = { status: 400, error: 'أُعيد جزء من هذا المبلغ إلى الزبون — احذف المرتجع أولاً' };
    }
    if (refusal) {
      await client.query('ROLLBACK');
      return res.status(refusal.status).json({ error: refusal.error });
    }
    // Append-only ledger: book the reversal, then drop the payment row.
    await reverseServiceAgreementPaymentMovement(client, Number(req.params.paymentId), (req as any).user?.id ?? null);
    await client.query('DELETE FROM service_agreement_payments WHERE id = $1', [req.params.paymentId]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[service-agreements] delete payment error:', err);
    res.status(500).json({ error: 'فشل حذف دفعة الاتفاقية' });
  } finally {
    client.release();
  }
});

export default router;
