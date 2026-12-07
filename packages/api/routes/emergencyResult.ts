/**
 * Emergency Maintenance Result — 4-phase system
 *
 * Phase 1 (pre-state):  PUT  /api/emergency-result/:taskId/pre-state
 * Phase 2 (actions):    PUT  /api/emergency-result/:taskId/actions
 * Phase 3 (post-state): PUT  /api/emergency-result/:taskId/post-state
 * Phase 4 (costs):      PUT  /api/emergency-result/:taskId/costs
 * Full result:          GET  /api/emergency-result/:taskId
 * Device history:       GET  /api/emergency-result/device/:contractId/history
 */

import { Router } from 'express';
import type { PoolClient } from 'pg';
import { evaluateMembraneEfficiency, membraneEfficiencyIssueMessage } from '@golden-crm/shared';
import pool from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { getOrBuildAuthContext, requirePermission } from '../middleware/permission.js';
import {
  canReadMaintenanceResult,
  MAINTENANCE_RESULT_READ_KEYS,
  type MaintenanceResultSubject,
} from '../policies/maintenanceResultPolicy.js';
// Phase 6b — service_request_problems integration (hybrid path)
import {
  addProblem,
  changeProblemStatus,
} from '../services/serviceRequests/problemsService.js';
import { computeDerivedOutcome } from '../services/serviceRequests/derivedOutcomeCalc.js';
import { checkAndCompleteVisit } from '../services/visitCompletion.js';
import { recordMovement } from '../services/financialMovements.js';
import { createInstallmentCollectionTasksForMaintenance } from '../services/installmentCollectionTasks.js';
import {
  findPeriodicAttachmentCandidate,
  generateNextPeriodicMaintenanceTask,
  clearPeriodicCommitmentStatus,
  supersedePeriodicWithinEmergency,
} from '../services/periodicMaintenanceTasks.js';
import {
  assertCanRecordSuccessfulDeviceTaskResult,
  DeviceTaskEligibilityError,
  type DeviceTaskType,
} from '../services/deviceTaskEligibilityGuard.js';
import {
  getEmergencyDirectWorkshopRetrieval,
  recordEmergencyDirectWorkshopRetrieval,
} from '../services/emergencyDirectWorkshopRetrieval.js';
import { ResultValidationError } from '../services/visitTaskResultReflection.js';
import { runWithChangeContext } from '../auditContext.js';
import { authorize } from '../services/authorizationService.js';
import { resolveResultReason, ResultReasonError } from '../services/resultReason.js';
import { assertVisitEditable, loadVisitEditState } from '../services/visitResultRevert.js';
import { ensureMaintenanceSnapshot, writeMaintenanceJournal } from '../services/maintenanceAttemptJournal.js';
import { FxRateMissingError, attachUsdDues, getRateOn, snapshotMaintenanceUsdRate } from '../services/fxRates.js';

const router = Router();

/**
 * A task the previous result created, cancelled on an edit that no longer
 * wants it — only while it still waits untouched. In planning or in a visit it
 * is real work now: the edit is refused and the task named, never left behind.
 */
async function cancelUntouchedCreatedTask(db: PoolClient, input: {
  sql: string;
  params: unknown[];
  reason: string;
  label: string;
}) {
  const { rows } = await db.query<{ id: number; status: string }>(input.sql, input.params);
  for (const created of rows) {
    const { rows: [attempt] } = await db.query(
      `SELECT vt.field_visit_id FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.source_open_task_id = $1 AND vt.status <> 'cancelled' AND fv.status <> 'cancelled'
        LIMIT 1`,
      [created.id],
    );
    if (attempt || !['open', 'needs_follow_up'].includes(created.status)) {
      throw new ResultValidationError(
        `لا يمكن تغيير القرار: ${input.label} #${created.id} التي أنشأتها النتيجة السابقة دخلت الجدولة`
          + (attempt ? ` (الزيارة #${attempt.field_visit_id})` : ''),
        409,
      );
    }
    await db.query(
      `UPDATE open_tasks SET status = 'cancelled', cancellation_reason = $2, updated_at = NOW() WHERE id = $1`,
      [created.id, input.reason],
    );
  }
}

/**
 * @swagger
 * components:
 *   schemas:
 *     DeviceTechnicalState:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         contractId:
 *           type: integer
 *         openTaskId:
 *           type: integer
 *         phase:
 *           type: string
 *         waterSourceType:
 *           type: string
 *         waterSourceTds:
 *           type: number
 *         waterPressure:
 *           type: string
 *         hasPressureRegulator:
 *           type: boolean
 *         tapTdsBefore:
 *           type: number
 *         pumpPressure:
 *           type: number
 *         membraneOutputTds:
 *           type: number
 *         membraneInputTds:
 *           type: number
 *         membraneFlow:
 *           type: string
 *         flowCupSize:
 *           type: string
 *         sterilizationTransformer:
 *           type: string
 *         uvLamp:
 *           type: string
 *         sterilizationSleeve:
 *           type: string
 *         highPressureTds:
 *           type: number
 *         lowPressureSwitch:
 *           type: string
 *         tankTds:
 *           type: number
 *         valveType:
 *           type: string
 *         pumpTransformer:
 *           type: string
 *         hasFifthTap:
 *           type: boolean
 *         deviceConnection:
 *           type: string
 *         additionalNotes:
 *           type: string
 *         recordedBy:
 *           type: integer
 *         createdAt:
 *           type: string
 *           format: date-time
 *         membraneEfficiency:
 *           type: number
 *     EmergencyMaintenanceAction:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         actionTypeId:
 *           type: integer
 *         actionTypeLabel:
 *           type: string
 *         actionsTaken:
 *           type: string
 *         partsUsed:
 *           type: array
 *           items:
 *             type: object
 *         technicianNotes:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *     EmergencyResultCosts:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         finalDecision:
 *           type: string
 *         closingNotes:
 *           type: string
 *         laborCost:
 *           type: number
 *         partsCost:
 *           type: number
 *         totalCost:
 *           type: number
 *         transportFee:
 *           type: number
 *         assemblyFee:
 *           type: number
 *         discountPercentage:
 *           type: number
 *         discountReasonId:
 *           type: integer
 *         paymentMethod:
 *           type: string
 *         collectedAmount:
 *           type: number
 *         invoiceNotes:
 *           type: string
 *         decisionReasonId:
 *           type: integer
 *         followUpPriority:
 *           type: string
 *         followUpExpectedDate:
 *           type: string
 *           format: date
 *         paymentType:
 *           type: string
 *         installmentMonths:
 *           type: integer
 *         paymentDelivery:
 *           type: string
 *         transferCompanyId:
 *           type: integer
 *         barterDescription:
 *           type: string
 *         barterValueSyp:
 *           type: number
 *         pay1Currency:
 *           type: string
 *         pay1Amount:
 *           type: number
 *         pay1ExchangeRate:
 *           type: number
 *         pay2Currency:
 *           type: string
 *         pay2Amount:
 *           type: number
 *         pay2ExchangeRate:
 *           type: number
 *         closingNote:
 *           type: string
 *         closingEmployeeId:
 *           type: integer
 *         closingEmployeeName:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *     EmergencyResultPart:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         sparePartId:
 *           type: integer
 *         partNameSnapshot:
 *           type: string
 *         partCodeSnapshot:
 *           type: string
 *         maintenanceType:
 *           type: string
 *         unitPrice:
 *           type: number
 *         quantity:
 *           type: integer
 *         lineTotal:
 *           type: number
 *         retrieved:
 *           type: boolean
 *         placementState:
 *           type: string
 *           enum: [installed, customer_stock]
 *         noRetrievalReasonId:
 *           type: integer
 *         noRetrievalReasonText:
 *           type: string
 *         noRetrievalReasonLabel:
 *           type: string
 *     EmergencyPaymentEntry:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         method:
 *           type: string
 *         amountValue:
 *           type: number
 *         currency:
 *           type: string
 *         exchangeRate:
 *           type: number
 *         amountSyp:
 *           type: number
 *         transferCompanyId:
 *           type: integer
 *         transferCompanyName:
 *           type: string
 *         barterDescription:
 *           type: string
 *         sortOrder:
 *           type: integer
 *     EmergencyInstallment:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         installmentNumber:
 *           type: integer
 *         dueDate:
 *           type: string
 *           format: date
 *         amountSyp:
 *           type: number
 *         status:
 *           type: string
 *         dueId:
 *           type: integer
 */
router.use(requireAuth);

async function requireVisitResultContext(req: any, res: any, next: any) {
  const taskId = Number(req.params.taskId);
  const visitId = Number(req.query.visitId);
  const visitTaskId = Number(req.query.visitTaskId);
  if (!Number.isInteger(taskId) || taskId <= 0) {
    return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  }
  if (!Number.isInteger(visitId) || visitId <= 0 || !Number.isInteger(visitTaskId) || visitTaskId <= 0) {
    return res.status(400).json({ error: 'سياق الزيارة ومهمة الزيارة مطلوبان لتسجيل نتيجة الصيانة' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT vt.id AS "visitTaskId",
              fv.id AS "visitId",
              fv.status AS "visitStatus",
              fv.branch_id AS "branchId",
              vt.task_type AS "taskType"
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.source_open_task_id = $1
          AND vt.id = $2
          AND fv.id = $3
          AND vt.task_type IN ('emergency_maintenance', 'periodic_maintenance')
        LIMIT 1`,
      [taskId, visitTaskId, visitId],
    );
    const context = rows[0];
    if (!context || !['in_progress', 'ended', 'completed'].includes(context.visitStatus)) {
      return res.status(409).json({
        error: 'تُسجّل نتيجة الصيانة من داخل زيارة بدأت فعلياً فقط',
      });
    }
    const authContext = await getOrBuildAuthContext(req);
    if (context.visitStatus !== 'completed') {
      // Documenting the attempt while the visit is open (DEC-004 D9).
      if (!authorize(authContext, { permission: 'marketing_visits.update_result' }).allowed) {
        return res.status(403).json({ error: 'ليس لديك صلاحية تسجيل نتيجة الصيانة' });
      }
      req.visitTaskResultContext = context;
      return next();
    }
    // Owner decision 2026-12-03 (until the maintenance revert exists, DEC-027 §3):
    // after the visit completes a maintenance result is saved again only by the
    // results editor (D7), inside the edit window (D8), with a reason from the
    // revert list (D18); the task log records it as result_edit with that reason.
    if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: Number(context.branchId) }).allowed) {
      return res.status(403).json({ error: 'تعديل نتيجة الصيانة بعد اكتمال الزيارة يحتاج صلاحية تعديل نتائج الزيارة' });
    }
    try {
      assertVisitEditable(await loadVisitEditState(pool, Number(context.visitId)), { completingSession: true });
    } catch (error) {
      return res.status(409).json({ error: (error as Error).message });
    }
    let reason;
    try {
      reason = await resolveResultReason(pool, 'revert', {
        reasonId: req.query.editReasonId, reasonNote: req.query.editReasonNote,
      });
    } catch (error) {
      if (error instanceof ResultReasonError) return res.status(error.status).json({ error: error.message });
      throw error;
    }
    req.visitTaskResultContext = context;
    return runWithChangeContext(
      { changeContext: 'result_edit', changeReason: reason.text, visitTaskId: Number(context.visitTaskId) },
      async () => next(),
    );
  } catch (err) {
    console.error('[emergency-result] visit context guard error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من سياق الزيارة' });
  }
}

/** The attempt a wizard save belongs to, for its effects journal (DEC-023 D2). */
function attemptOf(req: any) {
  return {
    visitTaskId: Number(req.visitTaskResultContext.visitTaskId),
    openTaskId: Number(req.params.taskId),
    taskType: String(req.visitTaskResultContext.taskType),
  };
}

// ── Read guards (2026-11-04) ─────────────────────────────────────────────────
// The reads opened on the key alone: any holder read any task's result and
// payment amounts by id. They now check the record's branch, and an ASSIGNED
// grant reads only a task on a visit whose team includes the actor.

const VISIT_TEAM_COLUMNS = `fv.branch_id, fv.team_snapshot, fv.reassigned_supervisor_id,
       fv.reassigned_technician_id, fv.reassigned_trainee_id`;

async function actorEmployeeId(userId: number): Promise<number | null> {
  const { rows } = await pool.query(
    'SELECT employee_id AS "employeeId" FROM hr_users WHERE id = $1 AND is_active = TRUE',
    [userId],
  );
  const id = Number(rows[0]?.employeeId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function guardMaintenanceRead(req: any, res: any, next: any, subject: MaintenanceResultSubject | null) {
  if (!subject) return res.status(404).json({ error: 'السجل غير موجود' });
  const authContext = await getOrBuildAuthContext(req);
  const access = canReadMaintenanceResult(authContext, subject, await actorEmployeeId(authContext.userId));
  if (!access.allowed) {
    return res.status(403).json({ error: 'غير مسموح بعرض نتيجة هذه المهمة ضمن نطاق صلاحيتك', code: access.reason });
  }
  return next();
}

async function requireMaintenanceTaskRead(req: any, res: any, next: any) {
  const taskId = Number(req.params.taskId);
  if (!Number.isInteger(taskId) || taskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const { rows: [task] } = await pool.query('SELECT branch_id FROM open_tasks WHERE id = $1', [taskId]);
    if (!task) return guardMaintenanceRead(req, res, next, null);
    const { rows: visits } = await pool.query(
      `SELECT ${VISIT_TEAM_COLUMNS}
         FROM visit_tasks vt JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.source_open_task_id = $1`,
      [taskId],
    );
    return guardMaintenanceRead(req, res, next, { branchId: task.branch_id, visits });
  } catch (err) {
    console.error('[emergency-result] read guard error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من صلاحية العرض' });
  }
}

async function requireMaintenanceContractRead(req: any, res: any, next: any) {
  const contractId = Number(req.params.contractId);
  if (!Number.isInteger(contractId) || contractId <= 0) return res.status(400).json({ error: 'معرف العقد غير صالح' });
  try {
    const { rows: [contract] } = await pool.query(
      'SELECT COALESCE(service_branch_id, branch_id) AS branch_id FROM contracts WHERE id = $1',
      [contractId],
    );
    if (!contract) return guardMaintenanceRead(req, res, next, null);
    const { rows: visits } = await pool.query(
      `SELECT ${VISIT_TEAM_COLUMNS}
         FROM visit_tasks vt JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.contract_id = $1`,
      [contractId],
    );
    return guardMaintenanceRead(req, res, next, { branchId: contract.branch_id, visits });
  } catch (err) {
    console.error('[emergency-result] read guard error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من صلاحية العرض' });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

export const TECH_STATE_FIELDS = `
  id, contract_id AS "contractId", open_task_id AS "openTaskId",
  installed_device_id AS "installedDeviceId", task_type_snapshot AS "taskTypeSnapshot", phase,
  water_source_type AS "waterSourceType", water_source_tds AS "waterSourceTds",
  water_pressure AS "waterPressure", has_pressure_regulator AS "hasPressureRegulator",
  tap_tds_before AS "tapTdsBefore", pump_pressure AS "pumpPressure",
  membrane_output_tds AS "membraneOutputTds", membrane_input_tds AS "membraneInputTds",
  membrane_flow AS "membraneFlow", flow_cup_size AS "flowCupSize",
  sterilization_transformer AS "sterilizationTransformer",
  uv_lamp AS "uvLamp", sterilization_sleeve AS "sterilizationSleeve",
  high_pressure_tds AS "highPressureTds", low_pressure_switch AS "lowPressureSwitch",
  tank_tds AS "tankTds", valve_type AS "valveType", pump_transformer AS "pumpTransformer",
  has_fifth_tap AS "hasFifthTap", device_connection AS "deviceConnection",
  additional_notes AS "additionalNotes", recorded_by AS "recordedBy", created_at AS "createdAt"
`;

function mapNum(v: any) { return v != null ? Number(v) : null; }
export function mapTechState(r: any) {
  const membrane = evaluateMembraneEfficiency(r.membraneInputTds, r.membraneOutputTds);
  return {
    ...r,
    waterSourceTds:    mapNum(r.waterSourceTds),
    tapTdsBefore:      mapNum(r.tapTdsBefore),
    pumpPressure:      mapNum(r.pumpPressure),
    membraneOutputTds: mapNum(r.membraneOutputTds),
    membraneInputTds:  mapNum(r.membraneInputTds),
    highPressureTds:   mapNum(r.highPressureTds),
    tankTds:           mapNum(r.tankTds),
    membraneEfficiency: membrane.percentage,
    membraneEfficiencyStatus: membrane.status,
  };
}

// open_tasks.priority accepts high / medium / low; older forms sent Critical / High / Normal.
function normalizeFollowUpPriority(value: unknown): 'high' | 'medium' | 'low' {
  const p = String(value ?? '').toLowerCase();
  return p === 'medium' || p === 'normal' ? 'medium' : p === 'low' ? 'low' : 'high';
}

function membraneReadingError(body: any): string | null {
  const evaluation = evaluateMembraneEfficiency(body?.membraneInputTds, body?.membraneOutputTds);
  return evaluation.status === 'invalid' ? membraneEfficiencyIssueMessage(evaluation.issue) : null;
}

// سجل الحركات المالية لنتيجة الصيانة: تكلفة الخدمة (charge) والمبلغ المحصّل (payment).
// النتيجة تراكمية على مستوى المهمة (المحاولة الثانية تكمل على الأولى)، فتُكتب حركة واحدة
// لكل (المهمة، زيارة المحاولة، النوع) بقيمة «التراكمي − ما سجّلته محاولات سابقة».
// أول حفظ بمبلغ فعلي داخل المحاولة يثبّتها (السجل append-only)؛ النقصان لا يُعكس هنا.
// Legacy rows keyed by costsId (before per-attempt booking) count as earlier attempts.
export async function recordMaintenanceMovement(
  db: PoolClient,
  m: { taskId: number; taskType: string; visitTaskId: number; kind: 'charge' | 'payment'; cumulativeSyp: number; recordedBy: number | null },
) {
  const { rows } = await db.query(
    `SELECT client_id, branch_id, contract_id FROM open_tasks WHERE id = $1 LIMIT 1`,
    [m.taskId],
  );
  const ot = rows[0];
  if (!ot?.client_id || !(m.visitTaskId > 0)) return;
  const isPeriodic = m.taskType === 'periodic_maintenance';
  const sourceType = isPeriodic ? 'periodic_maintenance' : 'emergency_maintenance';
  // Installment charges (maintenance_installment, booked at confirm) are part of the
  // same cost, so they count as already booked.
  const { rows: bookedRows } = await db.query<{ booked: string }>(
    `SELECT COALESCE(SUM(amount_syp), 0) AS booked
       FROM financial_movements
      WHERE source_id = $2 AND kind = $3
        AND (
          (source_type = $1 AND source_ref_id IS DISTINCT FROM $4)
          OR ($3 = 'charge' AND source_type = 'maintenance_installment')
        )`,
    [sourceType, m.taskId, m.kind, m.visitTaskId],
  );
  const delta = m.cumulativeSyp - Number(bookedRows[0]?.booked ?? 0);
  const serviceLabel = isPeriodic ? 'صيانة دورية' : 'صيانة طارئة';
  await recordMovement(db, {
    clientId: Number(ot.client_id), occurredAt: new Date(), kind: m.kind, amountSyp: delta,
    sourceType, sourceId: m.taskId, sourceRefId: m.visitTaskId, contractId: ot.contract_id ?? null,
    description: `${m.kind === 'charge' ? 'تكلفة' : 'تحصيل'} ${serviceLabel} (مهمة #${m.taskId})`,
    occurredBranchId: ot.branch_id ?? null, recordedBy: m.recordedBy,
  });
}

// Active service agreement covering a device today (DEC-CT-02, decision 2026-10-19):
// its fee pays for the periodic visits, so periodic visit fees are zero; parts are
// still the customer's.
async function findCoveringServiceAgreement(db: Pick<PoolClient, 'query'>, installedDeviceId: number | null) {
  if (!installedDeviceId) return null;
  const { rows } = await db.query(
    `SELECT id, agreement_number AS "agreementNumber", end_date AS "endDate"
       FROM service_agreements
      WHERE installed_device_id = $1 AND status = 'active'
        AND (start_date IS NULL OR start_date <= CURRENT_DATE)
        AND (end_date IS NULL OR end_date >= CURRENT_DATE)
      ORDER BY agreement_date DESC, id DESC
      LIMIT 1`,
    [installedDeviceId],
  );
  return rows[0] ?? null;
}

// استحقاق لكل قسط صيانة مؤكَّد بتاريخ أجله (maintenance_installment، ref = رقم القسط).
export async function recordMaintenanceInstallmentCharges(
  db: PoolClient,
  m: { taskId: number; taskType: string; installmentIds: number[]; recordedBy: number | null },
) {
  if (m.installmentIds.length === 0) return;
  // Guard: a cost booked in full before installment plans were split (legacy) already
  // covers these installments — booking them again would double the debt.
  const { rows: guard } = await db.query<{ booked: string; total: string; inst: string }>(
    `SELECT
       (SELECT COALESCE(SUM(amount_syp), 0) FROM financial_movements
         WHERE source_id = $1 AND kind = 'charge'
           AND source_type IN ('periodic_maintenance', 'emergency_maintenance', 'maintenance_installment')) AS booked,
       (SELECT COALESCE(MAX(c.total_cost), 0) FROM emergency_result_costs c
          JOIN open_tasks ot ON ot.em_costs_id = c.id WHERE ot.id = $1) AS total,
       (SELECT COALESCE(SUM(amount_syp), 0) FROM emergency_installments WHERE id = ANY($2::int[])) AS inst`,
    [m.taskId, m.installmentIds],
  );
  if (Number(guard[0].booked) + Number(guard[0].inst) > Number(guard[0].total)) return;
  const { rows } = await db.query(
    `SELECT i.id, i.installment_number, i.due_date, i.amount_syp,
            ot.client_id, ot.branch_id, ot.contract_id
       FROM emergency_installments i
       JOIN open_tasks ot ON ot.id = i.open_task_id
      WHERE i.id = ANY($1::int[])
      ORDER BY i.installment_number`,
    [m.installmentIds],
  );
  const serviceLabel = m.taskType === 'periodic_maintenance' ? 'صيانة دورية' : 'صيانة طارئة';
  for (const i of rows) {
    if (!i.client_id) continue;
    await recordMovement(db, {
      clientId: Number(i.client_id), occurredAt: i.due_date, kind: 'charge', amountSyp: Number(i.amount_syp),
      sourceType: 'maintenance_installment', sourceId: m.taskId, sourceRefId: Number(i.id),
      contractId: i.contract_id ?? null,
      description: `استحقاق قسط رقم ${i.installment_number} — ${serviceLabel} (مهمة #${m.taskId})`,
      occurredBranchId: i.branch_id ?? null, recordedBy: m.recordedBy,
    });
  }
}

// Parts of a maintenance task across all its visit attempts, each tagged with the visit
// it was recorded in (the UI locks parts from earlier visits).
async function listTaskParts(db: Pick<PoolClient, 'query'>, taskId: number) {
  const { rows } = await db.query(
    `SELECT erp.id, erp.spare_part_id AS "sparePartId",
              erp.part_name_snapshot AS "partNameSnapshot",
              erp.part_code_snapshot AS "partCodeSnapshot",
              erp.maintenance_type AS "maintenanceType",
              erp.unit_price AS "unitPrice", erp.quantity, erp.line_total AS "lineTotal",
              erp.retrieved, erp.placement_state AS "placementState",
              erp.no_retrieval_reason_id AS "noRetrievalReasonId",
              erp.no_retrieval_reason_text AS "noRetrievalReasonText",
              erp.recommendation_status AS "recommendationStatus",
              erp.customer_decision AS "customerDecision",
              erp.execution_status AS "executionStatus",
              erp.customer_refusal_reason_id AS "customerRefusalReasonId",
              erp.customer_refusal_reason_text AS "customerRefusalReasonText",
              sl.value AS "noRetrievalReasonLabel",
              erp.visit_task_id AS "visitTaskId",
              vt.field_visit_id AS "visitId",
              fv.scheduled_date AS "visitDate"
         FROM emergency_result_parts erp
         LEFT JOIN system_lists sl ON sl.id = erp.no_retrieval_reason_id
         LEFT JOIN visit_tasks vt ON vt.id = erp.visit_task_id
         LEFT JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE erp.open_task_id = $1
        ORDER BY erp.id`,
    [taskId],
  );
  return rows.map((r: any) => ({ ...r, unitPrice: Number(r.unitPrice), lineTotal: Number(r.lineTotal) }));
}

async function getTaskMeta(taskId: number) {
  const { rows } = await pool.query(
    `SELECT ot.id, ot.status, ot.contract_id AS "contractId",
            ot.task_type AS "taskType",
            ot.em_pre_state_id AS "preStateId", ot.em_post_state_id AS "postStateId",
            ot.em_action_id AS "actionId", ot.em_costs_id AS "costsId",
            ot.source_service_request_id AS "sourceServiceRequestId",
            COALESCE(
              ot.source_service_request_id,
              (
                SELECT sr.id
                  FROM service_requests sr
                 WHERE sr.linked_open_task_id = ot.id
                   AND sr.status = 'promoted'
                 ORDER BY sr.closed_at DESC NULLS LAST, sr.id DESC
                 LIMIT 1
              )
            ) AS "problemServiceRequestId",
            ot.device_id AS "installedDeviceId",
            ot.team_snapshot AS "teamSnapshot",
            ot.created_at AS "taskDate",
            c.name AS "clientName", c.mobile AS "clientPhone",
            ctr.contract_number AS "contractRef"
       FROM open_tasks ot
       LEFT JOIN clients c ON c.id = ot.client_id
       LEFT JOIN contracts ctr ON ctr.id = ot.contract_id
      WHERE ot.id = $1`,
    [taskId],
  );
  return rows[0] ?? null;
}

// ── GET /emergency-result/:taskId — full result ───────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}:
 *   get:
 *     tags: [Emergency Results]
 *     summary: Retrieve full emergency result
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     responses:
 *       200:
 *         description: Successful retrieval
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Task not found
 *       500:
 *         description: Server error
 */
router.get('/:taskId', requirePermission(...MAINTENANCE_RESULT_READ_KEYS), requireMaintenanceTaskRead, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });

    const [preRow, postRow, actionRow, costsRow, periodicAttachmentCandidate, directWorkshopRetrieval] = await Promise.all([
      meta.preStateId
        ? pool.query(`SELECT ${TECH_STATE_FIELDS} FROM device_technical_states WHERE id = $1`, [meta.preStateId]).then(r => r.rows[0])
        : null,
      meta.postStateId
        ? pool.query(`SELECT ${TECH_STATE_FIELDS} FROM device_technical_states WHERE id = $1`, [meta.postStateId]).then(r => r.rows[0])
        : null,
      meta.actionId
        ? pool.query(
            `SELECT ema.id, ema.action_type_id AS "actionTypeId", eat.arabic_label AS "actionTypeLabel",
                    ema.actions_taken AS "actionsTaken", ema.parts_used AS "partsUsed",
                    ema.technician_notes AS "technicianNotes", ema.created_at AS "createdAt", ema.updated_at AS "updatedAt"
               FROM emergency_maintenance_actions ema
               LEFT JOIN emergency_action_types eat ON eat.id = ema.action_type_id
              WHERE ema.id = $1`, [meta.actionId]).then(r => r.rows[0])
        : null,
      meta.costsId
        ? pool.query(
            `SELECT erc.id, final_decision AS "finalDecision", closing_notes AS "closingNotes",
                    labor_cost AS "laborCost", parts_cost AS "partsCost", total_cost AS "totalCost",
                    transport_fee AS "transportFee", assembly_fee AS "assemblyFee",
                    discount_percentage AS "discountPercentage", discount_reason_id AS "discountReasonId",
                    payment_method AS "paymentMethod", collected_amount AS "collectedAmount",
                    invoice_notes AS "invoiceNotes",
                    decision_reason_id AS "decisionReasonId",
                    follow_up_priority AS "followUpPriority", follow_up_expected_date AS "followUpExpectedDate",
                    payment_type AS "paymentType", installment_months AS "installmentMonths",
                    payment_delivery AS "paymentDelivery", transfer_company_id AS "transferCompanyId",
                    barter_description AS "barterDescription", barter_value_syp AS "barterValueSyp",
                    pay1_currency AS "pay1Currency", pay1_amount AS "pay1Amount", pay1_exchange_rate AS "pay1ExchangeRate",
                    pay2_currency AS "pay2Currency", pay2_amount AS "pay2Amount", pay2_exchange_rate AS "pay2ExchangeRate",
                    closing_note AS "closingNote",
                    erc.closing_employee_id AS "closingEmployeeId",
                    emp.name AS "closingEmployeeName",
                    erc.created_at AS "createdAt"
               FROM emergency_result_costs erc
               LEFT JOIN employees emp ON emp.id = erc.closing_employee_id
              WHERE erc.id = $1`, [meta.costsId]).then(r => r.rows[0])
        : null,
      meta.taskType === 'emergency_maintenance'
        ? findPeriodicAttachmentCandidate(pool, meta.installedDeviceId ?? null)
        : null,
      meta.taskType === 'emergency_maintenance'
        ? getEmergencyDirectWorkshopRetrieval(pool, taskId)
        : null,
    ]);

    // Phase 6b — expose problems + source path so the wizard can dispatch V1/V2.
    const problemServiceRequestId = meta.problemServiceRequestId ?? meta.sourceServiceRequestId ?? null;
    const isNewPath = problemServiceRequestId != null;
    let problems: any[] = [];
    let derivedOutcome: { outcome: string; counts: Record<string, number>; total: number } | null = null;
    if (isNewPath) {
      const problemsRes = await pool.query(
        `SELECT id,
                service_request_id AS "serviceRequestId",
                open_task_id AS "openTaskId",
                installed_device_id AS "installedDeviceId",
                problem_type_id AS "problemTypeId",
                details, status,
                added_during_phase AS "addedDuringPhase",
                creator_role_snapshot AS "creatorRoleSnapshot",
                created_by_user_id AS "createdByUserId",
                created_at AS "createdAt",
                resolved_at AS "resolvedAt",
                resolution_recorded_by_user_id AS "resolutionRecordedByUserId",
                repaired_by_employee_id AS "repairedByEmployeeId",
                resolution_visit_task_id AS "resolutionVisitTaskId",
                resolution_notes AS "resolutionNotes",
                no_resolve_reason AS "noResolveReason",
                edit_count AS "editCount"
           FROM service_request_problems
          WHERE open_task_id = $1 AND deleted_at IS NULL
          ORDER BY created_at ASC`,
        [taskId],
      );
      problems = problemsRes.rows;
      derivedOutcome = await computeDerivedOutcome(taskId);
    }

    res.json({
      taskId,
      taskMeta: {
        clientName:   meta.clientName   ?? null,
        clientPhone:  meta.clientPhone  ?? null,
        contractRef:  meta.contractRef  ?? null,
        taskDate:     meta.taskDate     ?? null,
        sourceServiceRequestId: meta.sourceServiceRequestId ?? null,
        problemServiceRequestId,
        installedDeviceId:      meta.installedDeviceId ?? null,
        // Technician derived from team_snapshot (one technician per team).
        // Field is exposed flat so the wizard can auto-fill repaired_by.
        technicianEmployeeId:
          meta.teamSnapshot?.technician?.id
            ?? meta.teamSnapshot?.technicianEmployeeId
            ?? null,
        technicianName:
          meta.teamSnapshot?.technician?.name
            ?? null,
        // Periodic visit fees are covered by this agreement (null = not covered).
        serviceAgreementCoverage: meta.taskType === 'periodic_maintenance'
          ? await findCoveringServiceAgreement(pool, meta.installedDeviceId ?? null)
          : null,
      },
      periodicAttachmentCandidate,
      directWorkshopRetrieval,
      problems,
      derivedOutcome,
      phases: {
        preState:  preRow  ? mapTechState(preRow)  : null,
        actions:   actionRow ?? null,
        postState: postRow ? mapTechState(postRow) : null,
        costs:     costsRow ? {
          ...costsRow,
          laborCost:          mapNum(costsRow.laborCost),
          partsCost:          mapNum(costsRow.partsCost),
          totalCost:          mapNum(costsRow.totalCost),
          transportFee:       mapNum(costsRow.transportFee),
          assemblyFee:        mapNum(costsRow.assemblyFee),
          discountPercentage: mapNum(costsRow.discountPercentage),
          collectedAmount:    mapNum(costsRow.collectedAmount),
          barterValueSyp:     mapNum(costsRow.barterValueSyp),
          pay1Amount:         mapNum(costsRow.pay1Amount),
          pay1ExchangeRate:   mapNum(costsRow.pay1ExchangeRate),
          pay2Amount:         mapNum(costsRow.pay2Amount),
          pay2ExchangeRate:   mapNum(costsRow.pay2ExchangeRate),
          installmentMonths:  costsRow.installmentMonths ? Number(costsRow.installmentMonths) : null,
        } : null,
      },
      completedPhases: {
        preState:  !!meta.preStateId,
        actions:   !!meta.actionId,
        postState: !!meta.postStateId,
        costs:     !!meta.costsId,
      },
    });
  } catch (err: any) {
    console.error('[emergency-result] GET error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /:taskId/pre-state — save Phase 1 ────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/pre-state:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Save or update phase 1 pre-state
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DeviceTechnicalState'
 *     responses:
 *       200:
 *         description: Pre-state saved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DeviceTechnicalState'
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Task not found
 *       500:
 *         description: Server error
 */
router.put('/:taskId/pre-state', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });

    const b = req.body ?? {};
    const membraneError = membraneReadingError(b);
    if (membraneError) return res.status(400).json({ error: membraneError });
    const recordedBy = (req.authContext as any)?.userId ?? null;

    const fields = [
      'water_source_type', 'water_source_tds', 'water_pressure', 'has_pressure_regulator',
      'tap_tds_before', 'pump_pressure', 'membrane_output_tds', 'membrane_input_tds',
      'membrane_flow', 'flow_cup_size',
      'sterilization_transformer', 'uv_lamp', 'sterilization_sleeve',
      'high_pressure_tds', 'low_pressure_switch', 'tank_tds',
      'valve_type', 'pump_transformer', 'has_fifth_tap', 'device_connection',
      'additional_notes',
    ];
    const camel: Record<string, string> = {
      water_source_type: 'waterSourceType', water_source_tds: 'waterSourceTds',
      water_pressure: 'waterPressure', has_pressure_regulator: 'hasPressureRegulator',
      tap_tds_before: 'tapTdsBefore', pump_pressure: 'pumpPressure',
      membrane_output_tds: 'membraneOutputTds', membrane_input_tds: 'membraneInputTds',
      membrane_flow: 'membraneFlow', flow_cup_size: 'flowCupSize',
      sterilization_transformer: 'sterilizationTransformer', uv_lamp: 'uvLamp',
      sterilization_sleeve: 'sterilizationSleeve', high_pressure_tds: 'highPressureTds',
      low_pressure_switch: 'lowPressureSwitch', tank_tds: 'tankTds',
      valve_type: 'valveType', pump_transformer: 'pumpTransformer',
      has_fifth_tap: 'hasFifthTap', device_connection: 'deviceConnection',
      additional_notes: 'additionalNotes',
    };

    let stateId = meta.preStateId;
    // A health reading is keyed on the physical device (constitution 01i §2) —
    // refuse explicitly rather than hit a raw constraint error.
    if (!stateId && !meta.installedDeviceId) {
      return res.status(400).json({ error: 'لا يمكن تسجيل حالة فنية لمهمة بلا جهاز مرتبط' });
    }
    const visitTaskId = Number((req as any).visitTaskResultContext.visitTaskId);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, { visitTaskId, openTaskId: taskId });
      if (stateId) {
        // Update existing
        const sets = fields.map((f, i) => `${f} = $${i + 1}`);
        const vals = fields.map(f => b[camel[f]] ?? null);
        await db.query(
          `UPDATE device_technical_states SET ${sets.join(', ')} WHERE id = $${fields.length + 1}`,
          [...vals, stateId],
        );
      } else {
        const cols = ['open_task_id', 'installed_device_id', 'contract_id', 'task_type_snapshot', 'phase', 'recorded_by', ...fields];
        const vals = [taskId, meta.installedDeviceId, meta.contractId ?? null, meta.taskType ?? null, 'pre', recordedBy, ...fields.map(f => b[camel[f]] ?? null)];
        const params = vals.map((_, i) => `$${i + 1}`);
        const { rows } = await db.query(
          `INSERT INTO device_technical_states (${cols.join(', ')}) VALUES (${params.join(', ')}) RETURNING id`,
          vals,
        );
        stateId = rows[0].id;
        await db.query('UPDATE open_tasks SET em_pre_state_id = $1 WHERE id = $2', [stateId, taskId]);
      }
      await writeMaintenanceJournal(db, { visitTaskId, openTaskId: taskId, taskType: meta.taskType });
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }

    const { rows: updated } = await pool.query(
      `SELECT ${TECH_STATE_FIELDS} FROM device_technical_states WHERE id = $1`, [stateId],
    );
    res.json(mapTechState(updated[0]));
  } catch (err: any) {
    console.error('[emergency-result] pre-state error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /:taskId/post-state — save Phase 3 (same fields, phase='post') ────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/post-state:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Save or update phase 3 post-state
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DeviceTechnicalState'
 *     responses:
 *       200:
 *         description: Post-state saved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DeviceTechnicalState'
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Task not found
 *       500:
 *         description: Server error
 */
router.put('/:taskId/post-state', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });

    const b = req.body ?? {};
    const membraneError = membraneReadingError(b);
    if (membraneError) return res.status(400).json({ error: membraneError });
    const recordedBy = (req.authContext as any)?.userId ?? null;

    const fields = [
      'water_source_type', 'water_source_tds', 'water_pressure', 'has_pressure_regulator',
      'tap_tds_before', 'pump_pressure', 'membrane_output_tds', 'membrane_input_tds',
      'membrane_flow', 'flow_cup_size',
      'sterilization_transformer', 'uv_lamp', 'sterilization_sleeve',
      'high_pressure_tds', 'low_pressure_switch', 'tank_tds',
      'valve_type', 'pump_transformer', 'has_fifth_tap', 'device_connection',
      'additional_notes',
    ];
    const camel: Record<string, string> = {
      water_source_type: 'waterSourceType', water_source_tds: 'waterSourceTds',
      water_pressure: 'waterPressure', has_pressure_regulator: 'hasPressureRegulator',
      tap_tds_before: 'tapTdsBefore', pump_pressure: 'pumpPressure',
      membrane_output_tds: 'membraneOutputTds', membrane_input_tds: 'membraneInputTds',
      membrane_flow: 'membraneFlow', flow_cup_size: 'flowCupSize',
      sterilization_transformer: 'sterilizationTransformer', uv_lamp: 'uvLamp',
      sterilization_sleeve: 'sterilizationSleeve', high_pressure_tds: 'highPressureTds',
      low_pressure_switch: 'lowPressureSwitch', tank_tds: 'tankTds',
      valve_type: 'valveType', pump_transformer: 'pumpTransformer',
      has_fifth_tap: 'hasFifthTap', device_connection: 'deviceConnection',
      additional_notes: 'additionalNotes',
    };

    let stateId = meta.postStateId;
    // Insert new — device-keyed health reading (constitution 01i §2).
    if (!stateId && !meta.installedDeviceId) {
      return res.status(400).json({ error: 'لا يمكن تسجيل حالة فنية لمهمة بلا جهاز مرتبط' });
    }
    const visitTaskId = Number((req as any).visitTaskResultContext.visitTaskId);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, { visitTaskId, openTaskId: taskId });
      if (stateId) {
        const sets = fields.map((f, i) => `${f} = $${i + 1}`);
        const vals = fields.map(f => b[camel[f]] ?? null);
        await db.query(
          `UPDATE device_technical_states SET ${sets.join(', ')} WHERE id = $${fields.length + 1}`,
          [...vals, stateId],
        );
      } else {
        const cols = ['open_task_id', 'installed_device_id', 'contract_id', 'task_type_snapshot', 'phase', 'recorded_by', ...fields];
        const vals = [taskId, meta.installedDeviceId, meta.contractId ?? null, meta.taskType ?? null, 'post', recordedBy, ...fields.map(f => b[camel[f]] ?? null)];
        const params = vals.map((_, i) => `$${i + 1}`);
        const { rows } = await db.query(
          `INSERT INTO device_technical_states (${cols.join(', ')}) VALUES (${params.join(', ')}) RETURNING id`,
          vals,
        );
        stateId = rows[0].id;
        await db.query('UPDATE open_tasks SET em_post_state_id = $1 WHERE id = $2', [stateId, taskId]);
      }
      await writeMaintenanceJournal(db, { visitTaskId, openTaskId: taskId, taskType: meta.taskType });
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }

    const { rows: updated } = await pool.query(
      `SELECT ${TECH_STATE_FIELDS} FROM device_technical_states WHERE id = $1`, [stateId],
    );
    res.json(mapTechState(updated[0]));
  } catch (err: any) {
    console.error('[emergency-result] post-state error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /:taskId/actions — save Phase 2 ──────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/actions:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Save or update phase 2 maintenance actions
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EmergencyMaintenanceAction'
 *     responses:
 *       200:
 *         description: Actions saved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EmergencyMaintenanceAction'
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Task not found
 *       500:
 *         description: Server error
 */
router.put('/:taskId/actions', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  const taskId = Number(req.params.taskId);
  const meta = await getTaskMeta(taskId);
  if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });

  const {
    actionTypeId,
    actionsTaken,
    partsUsed,
    technicianNotes,
    // ── Phase 6 (new): service_request_problems integration ──────────────────
    /** Updates to existing problems on this open_task.
     *  Each entry: { problemId, status, reason?, repairedByEmployeeId?,
     *                resolutionRecordedByUserId?, resolutionNotes?,
     *                resolutionVisitTaskId? }
     *  Ignored when source_service_request_id IS NULL (legacy path). */
    problemsStatusUpdates,
    /** Field-discovery problems added during the visit (٠.١٩.ط).
     *  Each entry: { installedDeviceId, problemTypeId, details?,
     *                creatorRoleSnapshot? }
     *  Ignored when source_service_request_id IS NULL. */
    newProblems,
  } = req.body ?? {};
  const recordedBy = (req.authContext as any)?.userId ?? null;
  const problemServiceRequestId = meta.problemServiceRequestId ?? meta.sourceServiceRequestId ?? null;
  const isNewPath = problemServiceRequestId != null;

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await ensureMaintenanceSnapshot(db, attemptOf(req));

    // ── Legacy block: emergency_maintenance_actions (unchanged behavior) ────
    let actionId = meta.actionId;
    if (actionId) {
      await db.query(
        `UPDATE emergency_maintenance_actions
            SET action_type_id = $1, actions_taken = $2, parts_used = $3::jsonb,
                technician_notes = $4, updated_at = NOW()
          WHERE id = $5`,
        [actionTypeId ?? null, actionsTaken ?? null, JSON.stringify(partsUsed ?? []), technicianNotes ?? null, actionId],
      );
    } else {
      const { rows } = await db.query(
        `INSERT INTO emergency_maintenance_actions
           (open_task_id, action_type_id, actions_taken, parts_used, technician_notes, recorded_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id`,
        [taskId, actionTypeId ?? null, actionsTaken ?? null, JSON.stringify(partsUsed ?? []), technicianNotes ?? null, recordedBy],
      );
      actionId = rows[0].id;
      await db.query('UPDATE open_tasks SET em_action_id = $1 WHERE id = $2', [actionId, taskId]);
    }

    // ── Phase 6 new-path block: service_request_problems writes ─────────────
    const newProblemsCreated: Array<{ id: number; status: string }> = [];
    const problemsUpdated: Array<{ id: number; from: string; to: string }> = [];

    if (isNewPath) {
      // 1. Add field-discovery problems first so their IDs can be referenced
      //    by later status updates if the frontend bundles them.
      if (Array.isArray(newProblems) && newProblems.length > 0) {
        for (const np of newProblems) {
          if (!np?.installedDeviceId || !np?.problemTypeId) {
            await db.query('ROLLBACK');
            return res.status(400).json({
              error: 'newProblems entry missing installedDeviceId or problemTypeId',
            });
          }
          const result = await addProblem(
            {
              serviceRequestId: problemServiceRequestId,
              installedDeviceId: Number(np.installedDeviceId),
              problemTypeId: Number(np.problemTypeId),
              details: np.details ?? null,
              addedDuringPhase: 'field_discovery',
              createdByUserId: recordedBy ?? 0,
              creatorRoleSnapshot: np.creatorRoleSnapshot ?? 'technician',
              actorRole: 'operator',
            },
            db,
          );
          if (result.ok !== true) {
            await db.query('ROLLBACK');
            return res.status(400).json({
              error: result.code,
              message: result.message ?? null,
              phase: 'field_discovery',
            });
          }
          newProblemsCreated.push({ id: result.data.id, status: result.data.status });
          // Stamp the new problem onto this open_task so it shows up in queries.
          await db.query(
            `UPDATE service_request_problems
                SET open_task_id = $2, updated_at = NOW()
              WHERE id = $1`,
            [result.data.id, taskId],
          );
        }
      }

      // 2. Apply status updates to existing/just-created problems.
      if (Array.isArray(problemsStatusUpdates) && problemsStatusUpdates.length > 0) {
        for (const u of problemsStatusUpdates) {
          if (!u?.problemId || !u?.status) {
            await db.query('ROLLBACK');
            return res.status(400).json({
              error: 'problemsStatusUpdates entry missing problemId or status',
            });
          }
          // Sanity-check: the problem must belong to this open_task.
          const { rows: own } = await db.query<{ open_task_id: number | null }>(
            `SELECT open_task_id FROM service_request_problems
              WHERE id = $1 AND deleted_at IS NULL`,
            [Number(u.problemId)],
          );
          if (own.length === 0) {
            await db.query('ROLLBACK');
            return res.status(404).json({
              error: 'problem_not_found',
              problemId: u.problemId,
            });
          }
          if (own[0].open_task_id !== taskId) {
            await db.query('ROLLBACK');
            return res.status(400).json({
              error: 'problem_not_on_this_open_task',
              problemId: u.problemId,
            });
          }
          const result = await changeProblemStatus(
            {
              problemId: Number(u.problemId),
              toStatus: u.status,
              actorUserId: recordedBy ?? 0,
              actorRole: 'operator',
              resolutionRecordedByUserId: u.resolutionRecordedByUserId ?? recordedBy ?? null,
              repairedByEmployeeId: u.repairedByEmployeeId ?? null,
              resolutionVisitTaskId: u.resolutionVisitTaskId ?? null,
              resolutionNotes: u.resolutionNotes ?? null,
              reason: u.reason ?? null,
            },
            db,
          );
          if (result.ok !== true) {
            await db.query('ROLLBACK');
            return res.status(400).json({
              error: result.code,
              message: result.message ?? null,
              problemId: u.problemId,
            });
          }
          problemsUpdated.push({ id: Number(u.problemId), from: result.data.from, to: result.data.to });
        }
      }
    }

    // ── Read back the action row for the response ──────────────────────────
    const { rows } = await db.query(
      `SELECT ema.id, ema.action_type_id AS "actionTypeId", eat.arabic_label AS "actionTypeLabel",
              ema.actions_taken AS "actionsTaken", ema.parts_used AS "partsUsed",
              ema.technician_notes AS "technicianNotes", ema.updated_at AS "updatedAt"
         FROM emergency_maintenance_actions ema
         LEFT JOIN emergency_action_types eat ON eat.id = ema.action_type_id
        WHERE ema.id = $1`, [actionId],
    );

    await writeMaintenanceJournal(db, attemptOf(req));
    await db.query('COMMIT');

    // Legacy callers receive the action row at the top level (unchanged shape).
    // New-path callers receive additional fields they can opt into reading.
    res.json({
      ...rows[0],
      ...(isNewPath
        ? {
            newProblemsCreated,
            problemsUpdated,
            sourceServiceRequestId: meta.sourceServiceRequestId,
            problemServiceRequestId,
          }
        : {}),
    });
  } catch (err: any) {
    try { await db.query('ROLLBACK'); } catch { /* ignore */ }
    console.error('[emergency-result] actions error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    db.release();
  }
});

// ── PUT /:taskId/costs — save Phase 4 (final decision + financials) ───────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/costs:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Save or update phase 4 costs and financials
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EmergencyResultCosts'
 *     responses:
 *       200:
 *         description: Costs saved successfully
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Task not found
 *       500:
 *         description: Server error
 */
router.put('/:taskId/costs', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });

    const {
      finalDecision, closingNotes,
      partsCost, transportFee, assemblyFee,
      discountPercentage, discountReasonId, discountReasonText,
      paymentMethod, collectedAmount, invoiceNotes,
      decisionReasonId, decisionReasonText,
      followUpPriority, followUpExpectedDate,
      // new payment fields
      paymentType, installmentMonths,
      paymentDelivery, transferCompanyId,
      barterDescription, barterValueSyp,
      pay1Currency, pay1Amount, pay1ExchangeRate,
      pay2Currency, pay2Amount, pay2ExchangeRate,
      closingNote,
      closingEmployeeId,
      coveredPeriodicTaskId,
      directWorkshopRetrieval,
    } = req.body ?? {};

    if (!finalDecision) return res.status(400).json({ error: 'finalDecision مطلوب' });
    const emergencyFinalDecisions = ['resolved', 'unresolved', 'needs_followup', 'cancelled'];
    const periodicFinalDecisions = ['performed', 'partially_performed', 'not_performed'];
    const allowedFinalDecisions = meta.taskType === 'periodic_maintenance'
      ? periodicFinalDecisions
      : emergencyFinalDecisions;
    if (!allowedFinalDecisions.includes(finalDecision)) {
      return res.status(400).json({ error: 'finalDecision غير صالح' });
    }
    const periodicReasonCategoryByDecision: Record<string, string> = {
      partially_performed: 'periodic_partially_performed_reason',
      not_performed: 'periodic_not_performed_reason',
    };
    const requiredPeriodicReasonCategory = meta.taskType === 'periodic_maintenance'
      ? periodicReasonCategoryByDecision[finalDecision]
      : null;
    if (requiredPeriodicReasonCategory) {
      const parsedReasonId = Number(decisionReasonId);
      if (!Number.isInteger(parsedReasonId) || parsedReasonId <= 0) {
        return res.status(400).json({ error: 'سبب القرار مطلوب' });
      }
      const { rows: reasonRows } = await pool.query(
        `SELECT id
           FROM system_lists
          WHERE id = $1
            AND category = $2
            AND is_active = TRUE
          LIMIT 1`,
        [parsedReasonId, requiredPeriodicReasonCategory],
      );
      if (reasonRows.length === 0) {
        return res.status(400).json({ error: 'سبب القرار غير صالح' });
      }
    }

    const recordedBy = (req.authContext as any)?.userId ?? null;
    const pCost  = Number(partsCost)          || 0;
    // A periodic visit under an active service agreement charges no visit fees —
    // the agreement fee covers them; parts stay billable.
    const agreementCoversVisit = meta.taskType === 'periodic_maintenance'
      && (await findCoveringServiceAgreement(pool, meta.installedDeviceId ?? null)) != null;
    const tFee   = agreementCoversVisit ? 0 : Number(transportFee) || 0;
    const aFee   = agreementCoversVisit ? 0 : Number(assemblyFee)  || 0;
    const discPct = Number(discountPercentage) || 0;
    const subtotal = pCost + tFee + aFee;
    const discAmt  = Math.round(subtotal * discPct / 100);
    const total    = subtotal - discAmt;

    // ── Status mapping ──────────────────────────────────────────────────────
    const statusMap: Record<string, string> = {
      resolved:      'completed',
      unresolved:    'needs_follow_up',
      needs_followup:'needs_follow_up',
      cancelled:     'cancelled',
      performed:     'completed',
      partially_performed: 'needs_follow_up',
      not_performed: 'needs_follow_up',
    };
    const newTaskStatus = statusMap[finalDecision] ?? 'needs_follow_up';

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, attemptOf(req));
      if (
        (meta.taskType === 'emergency_maintenance' || meta.taskType === 'periodic_maintenance')
        && meta.installedDeviceId
      ) {
        await assertCanRecordSuccessfulDeviceTaskResult(db, {
          taskType: meta.taskType as DeviceTaskType,
          installedDeviceId: Number(meta.installedDeviceId),
          finalDecision,
        });
      }

      // Compute total paid in SYP from multi-currency inputs
      const p1Syp = pay1Currency === 'usd'
        ? (Number(pay1Amount) || 0) * (Number(pay1ExchangeRate) || 0)
        : (Number(pay1Amount) || 0);
      const p2Syp = pay2Currency
        ? (pay2Currency === 'usd'
          ? (Number(pay2Amount) || 0) * (Number(pay2ExchangeRate) || 0)
          : (Number(pay2Amount) || 0))
        : 0;
      const totalPaidSyp = p1Syp + p2Syp;

      const costsVals = [
        finalDecision, closingNotes ?? null,
        0, pCost, total,
        paymentMethod ?? null, totalPaidSyp, invoiceNotes ?? null,
        tFee, aFee, discPct,
        discountReasonId ?? null, discountReasonText ?? null,
        decisionReasonId ?? null, decisionReasonText ?? null,
        // new payment fields
        paymentType ?? null, installmentMonths ? Number(installmentMonths) : null,
        paymentDelivery ?? null, transferCompanyId ? Number(transferCompanyId) : null,
        barterDescription ?? null, barterValueSyp ? Number(barterValueSyp) : null,
        pay1Currency ?? null, pay1Amount ? Number(pay1Amount) : null, pay1ExchangeRate ? Number(pay1ExchangeRate) : null,
        pay2Currency ?? null, pay2Amount ? Number(pay2Amount) : null, pay2ExchangeRate ? Number(pay2ExchangeRate) : null,
        closingNote ?? null,
        closingEmployeeId ? Number(closingEmployeeId) : null,
      ];

      let costsId = meta.costsId;
      // The result as saved before this request (an edit), read under lock.
      const { rows: [previousCosts] } = costsId ? await db.query(
        'SELECT final_decision, follow_up_task_id FROM emergency_result_costs WHERE id = $1 FOR UPDATE',
        [costsId],
      ) : { rows: [] as any[] };
      if (costsId) {
        await db.query(
          `UPDATE emergency_result_costs
              SET final_decision = $1, closing_notes = $2, labor_cost = $3, parts_cost = $4,
                  total_cost = $5, payment_method = $6, collected_amount = $7,
                  invoice_notes = $8, transport_fee = $9, assembly_fee = $10,
                  discount_percentage = $11, discount_reason_id = $12, discount_reason_text = $13,
                  decision_reason_id = $14, decision_reason_text = $15,
                  payment_type = $16, installment_months = $17,
                  payment_delivery = $18, transfer_company_id = $19,
                  barter_description = $20, barter_value_syp = $21,
                  pay1_currency = $22, pay1_amount = $23, pay1_exchange_rate = $24,
                  pay2_currency = $25, pay2_amount = $26, pay2_exchange_rate = $27,
                  closing_note = $28,
                  closing_employee_id = $29,
                  updated_at = NOW()
            WHERE id = $30`,
          [...costsVals, costsId],
        );
      } else {
        const { rows } = await db.query(
          `INSERT INTO emergency_result_costs
             (open_task_id, final_decision, closing_notes, labor_cost, parts_cost, total_cost,
              payment_method, collected_amount, invoice_notes, transport_fee, assembly_fee,
              discount_percentage, discount_reason_id, discount_reason_text,
              decision_reason_id, decision_reason_text,
              payment_type, installment_months,
              payment_delivery, transfer_company_id,
              barter_description, barter_value_syp,
              pay1_currency, pay1_amount, pay1_exchange_rate,
              pay2_currency, pay2_amount, pay2_exchange_rate,
              closing_note, closing_employee_id, recorded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                   $17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31) RETURNING id`,
          [taskId, ...costsVals, recordedBy],
        );
        costsId = rows[0].id;
        await db.query('UPDATE open_tasks SET em_costs_id = $1 WHERE id = $2', [costsId, taskId]);
      }

      // سجل الحركات المالية: تكلفة الخدمة (charge) والمبلغ المحصّل (payment).
      // تُكتب مرّة واحدة لكل (المصدر، costsId، النوع) — أول حفظ بمبلغ فعلي يثبّتها.
      const attemptVisitTaskId = Number((req as any).visitTaskResultContext.visitTaskId);
      // Installment plans book their charges at confirm (upfront part + one per installment
      // at its due date), so the full cost isn't shown as due today.
      if (paymentType !== 'installment') {
        await recordMaintenanceMovement(db, { taskId, taskType: meta.taskType, visitTaskId: attemptVisitTaskId, kind: 'charge', cumulativeSyp: total, recordedBy });
      }
      await recordMaintenanceMovement(db, { taskId, taskType: meta.taskType, visitTaskId: attemptVisitTaskId, kind: 'payment', cumulativeSyp: totalPaidSyp, recordedBy });

      // An edit of a saved result first undoes what the previous decision
      // created and the new one does not want (task-path audit 2026-12-05):
      // a periodic «تمت» created the next periodic, which blocked turning the
      // task active again (one active periodic per device); a legacy «يحتاج
      // متابعة» created a follow-up task on every save. Each is cancelled only
      // while untouched; once it has a visit, the edit is refused and named.
      const previousDecision: string | null = previousCosts?.final_decision ?? null;
      if (meta.taskType === 'periodic_maintenance' && previousDecision === 'performed' && finalDecision !== 'performed') {
        await cancelUntouchedCreatedTask(db, {
          sql: `SELECT id, status FROM open_tasks
                 WHERE task_type = 'periodic_maintenance' AND device_id = $2 AND id <> $1
                   AND status NOT IN ('completed', 'closed', 'cancelled')
                   AND ((source_context_type = 'periodic_result' AND source_context_id = $1)
                     OR (source_context_type IS NULL AND creation_origin = 'system_trigger'
                         AND notes LIKE '%المهمة #' || $1::text || '. %'))
                 FOR UPDATE`,
          params: [taskId, meta.installedDeviceId ?? null],
          reason: 'periodic_result_edited',
          label: 'الصيانة الدورية التالية',
        });
      }
      const previousFollowUpId = previousCosts?.follow_up_task_id == null ? null : Number(previousCosts.follow_up_task_id);
      if (previousFollowUpId != null && finalDecision !== 'needs_followup') {
        await cancelUntouchedCreatedTask(db, {
          sql: 'SELECT id, status FROM open_tasks WHERE id = $1 FOR UPDATE',
          params: [previousFollowUpId],
          reason: 'emergency_result_edited',
          label: 'مهمة المتابعة',
        });
        await db.query('UPDATE emergency_result_costs SET follow_up_task_id = NULL WHERE id = $1', [costsId]);
      }
      // A periodic left open by its result must be the device's only open one.
      if (meta.taskType === 'periodic_maintenance' && meta.installedDeviceId
          && !['completed', 'closed', 'cancelled'].includes(newTaskStatus)) {
        const { rows: [otherPeriodic] } = await db.query(
          `SELECT id FROM open_tasks
            WHERE task_type = 'periodic_maintenance' AND device_id = $1 AND id <> $2
              AND status NOT IN ('completed', 'closed', 'cancelled')
            LIMIT 1`,
          [meta.installedDeviceId, taskId],
        );
        if (otherPeriodic) {
          throw new ResultValidationError(
            `لا يمكن تغيير القرار: على الجهاز صيانة دورية مفتوحة أخرى #${otherPeriodic.id}`, 409,
          );
        }
      }

      // Update open_task status
      await db.query('UPDATE open_tasks SET status = $1 WHERE id = $2', [newTaskStatus, taskId]);

      // Mirror the final decision onto visit_task_results so the visit
      // page sees "النتيجة مسجلة" and checkAndCompleteVisit's guard passes.
      // (Reflection service doesn't cover emergency_maintenance yet.)
      // The visit the technician is working in (verified by requireVisitResultContext),
      // not a guess — a re-attempted task has several visit_tasks.
      const visitTaskId: number | null = Number((req as any).visitTaskResultContext?.visitTaskId) || null;
      if (visitTaskId) {
        await db.query(
          `INSERT INTO visit_task_results
             (visit_task_id, final_decision, closing_notes, closed_at, closed_by)
           VALUES ($1, $2, $3, NOW(), $4)
           ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE
              SET final_decision = EXCLUDED.final_decision,
                  closing_notes  = COALESCE(EXCLUDED.closing_notes, visit_task_results.closing_notes),
                  closed_at      = NOW(),
                  closed_by      = EXCLUDED.closed_by,
                  updated_at     = NOW()`,
          [visitTaskId, finalDecision, closingNotes ?? null, recordedBy],
        );
        // The visit's part of the task is done once its result is recorded — the open
        // task may still need follow-up, but this visit task must not stay 'pending'.
        // Same rule as the other result paths: cancelled → cancelled, else completed.
        await db.query(
          `UPDATE visit_tasks SET status = $1, updated_at = NOW() WHERE id = $2`,
          [finalDecision === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
        );
      }

      let directWorkshopRetrievalResult = null;
      if (directWorkshopRetrieval?.requested === true) {
        if (!visitTaskId || !Number.isInteger(Number(recordedBy))) {
          throw new ResultValidationError('تعذر تحديد الزيارة أو المستخدم لتسجيل سحب الجهاز إلى الورشة');
        }
        directWorkshopRetrievalResult = await recordEmergencyDirectWorkshopRetrieval(
          db,
          taskId,
          visitTaskId,
          Number(recordedBy),
          {
            requested: true,
            finalDecision,
            waterDisconnected: directWorkshopRetrieval.waterDisconnected === true,
            electricityDisconnected: directWorkshopRetrieval.electricityDisconnected === true,
            accessoriesRemoved: directWorkshopRetrieval.accessoriesRemoved === true,
            customerAcknowledged: directWorkshopRetrieval.customerAcknowledged === true,
            notes: closingNotes ?? null,
          },
        );
      }

      // ── needs_followup cascade ───────────────────────────────────────────
      // Phase 6b.3 — Cascade is preserved ONLY for legacy tasks. New-path
      // tasks (source_service_request_id IS NOT NULL) follow V-R007: the
      // same open_task stays open and the scheduler attaches a second
      // visit_task later — no new open_task spawned.
      let followUpTaskId: number | null = null;
      const problemServiceRequestId = meta.problemServiceRequestId ?? meta.sourceServiceRequestId ?? null;
      const isNewPath = problemServiceRequestId != null;
      // A re-save keeps the follow-up this result already created (it used to
      // create one more each time). Not yet in a visit: it follows the new
      // priority / date, or is cancelled when the result no longer needs it.
      // Already in a visit: kept as it is, and dropping it is refused.
      const priority = normalizeFollowUpPriority(followUpPriority);
      const { rows: [prior] } = await db.query(
        `SELECT ot.id,
                EXISTS (SELECT 1 FROM visit_tasks vt WHERE vt.source_open_task_id = ot.id) AS in_visit
           FROM emergency_result_costs c
           JOIN open_tasks ot ON ot.id = c.follow_up_task_id
          WHERE c.id = $1 AND ot.status NOT IN ('cancelled', 'completed', 'closed')`,
        [costsId],
      );
      if (finalDecision === 'needs_followup' && meta.contractId && !isNewPath) {
        if (prior) {
          followUpTaskId = Number(prior.id);
          if (!prior.in_visit) {
            await db.query(
              `UPDATE open_tasks
                  SET priority = $2, expected_date = $3::date,
                      notes = COALESCE($4, notes), updated_at = NOW()
                WHERE id = $1`,
              [followUpTaskId, priority, followUpExpectedDate ?? null, closingNotes?.trim() || null],
            );
          }
        } else {
          const { rows: newTaskRows } = await db.query(
            `INSERT INTO open_tasks
               (client_id, branch_id, contract_id, task_type, task_family, reason,
                status, priority, expected_date, source, notes, created_by)
             SELECT client_id, branch_id, $1, 'emergency_maintenance', 'emergency',
                    'service_request', 'needs_follow_up', $2, $3::date, 'emergency_follow_up', $4, $5
               FROM open_tasks WHERE id = $6
             RETURNING id`,
            [meta.contractId, priority, followUpExpectedDate ?? null, closingNotes?.trim() || null, recordedBy, taskId],
          );
          followUpTaskId = newTaskRows[0]?.id ?? null;
        }
        if (followUpTaskId) {
          await db.query(
            'UPDATE emergency_result_costs SET follow_up_task_id = $1, follow_up_priority = $2, follow_up_expected_date = $3 WHERE id = $4',
            [followUpTaskId, priority, followUpExpectedDate ?? null, costsId],
          );
        }
      } else if (prior) {
        if (prior.in_visit) {
          throw new ResultValidationError(`مهمة المتابعة #${prior.id} دخلت زيارة — لا يمكن تغيير القرار إلى قرار لا يحتاج متابعة`);
        }
        await db.query(
          `UPDATE open_tasks
              SET status = 'cancelled', cancellation_reason = $2, updated_at = NOW()
            WHERE id = $1`,
          [Number(prior.id), `عُدّلت نتيجة الصيانة #${taskId} ولم تعد تحتاج متابعة`],
        );
        await db.query(
          'UPDATE emergency_result_costs SET follow_up_task_id = NULL, follow_up_priority = NULL, follow_up_expected_date = NULL WHERE id = $1',
          [costsId],
        );
      }

      let nextPeriodicTask: unknown = null;
      let supersededPeriodicTask: unknown = null;
      if (meta.taskType === 'emergency_maintenance' && coveredPeriodicTaskId) {
        supersededPeriodicTask = await supersedePeriodicWithinEmergency(db, {
          emergencyTaskId: taskId,
          periodicTaskId: Number(coveredPeriodicTaskId),
          installedDeviceId: meta.installedDeviceId ?? null,
          actorUserId: recordedBy,
        });
      }
      if (meta.taskType === 'periodic_maintenance') {
        if (finalDecision === 'performed') {
          nextPeriodicTask = await generateNextPeriodicMaintenanceTask(db, taskId, recordedBy);
        } else {
          await clearPeriodicCommitmentStatus(db, taskId);
          nextPeriodicTask = {
            createdTaskId: null,
            skippedReason: 'periodic_result_requires_followup',
            dueDate: null,
            intervalDays: null,
          };
        }
      }

      // ── Phase 6b.3 — derived_outcome on new-path tasks ───────────────────
      // Computed from the problems list (٠.١٩.ح). Returned to the frontend
      // so CostsForm V2 can render the read-only badge instead of the
      // DECISIONS picker.
      let derivedOutcome: {
        outcome: string;
        counts: Record<string, number>;
        total: number;
      } | null = null;
      if (isNewPath) {
        derivedOutcome = await computeDerivedOutcome(taskId, db);
      }

      // D2: the attempt journal, with what this save created that the task state does not show.
      const createdId = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? [Number(v)] : []);
      await writeMaintenanceJournal(db, {
        ...attemptOf(req),
        created: {
          followUpTaskIds: createdId(followUpTaskId),
          nextPeriodicTaskIds: [
            ...createdId((nextPeriodicTask as any)?.createdTaskId),
            ...createdId((supersededPeriodicTask as any)?.nextPeriodicTask?.createdTaskId),
          ],
          supersededPeriodicTaskIds: createdId((supersededPeriodicTask as any)?.supersededTaskId),
          workshopRetrievals: directWorkshopRetrievalResult ? [directWorkshopRetrievalResult] : [],
        },
      });
      await db.query('COMMIT');

      // Auto-complete the visit when all linked visit_tasks have results.
      // Mirrors the unified result endpoint's behavior for device_demo etc.
      let visitCompletion: unknown = null;
      try {
        // Same visit the result was recorded in — an unordered lookup by task could pick
        // an earlier, already-closed attempt and leave the current visit open.
        const visitId: number | null = Number((req as any).visitTaskResultContext?.visitId) || null;
        if (visitId) {
          visitCompletion = await checkAndCompleteVisit(visitId, recordedBy ?? null);
        }
      } catch (e) {
        // Non-blocking — result is saved either way.
        console.warn('[emergency-result] checkAndCompleteVisit failed:', e);
      }

      const result: Record<string, unknown> = {
        costsId,
        followUpTaskId,
        taskStatus: newTaskStatus,
        visitCompletion,
        directWorkshopRetrieval: directWorkshopRetrievalResult,
      };
      if (nextPeriodicTask) {
        result.nextPeriodicTask = nextPeriodicTask;
      }
      if (supersededPeriodicTask) {
        result.supersededPeriodicTask = supersededPeriodicTask;
      }
      if (isNewPath) {
        result.sourceServiceRequestId = meta.sourceServiceRequestId;
        result.problemServiceRequestId = problemServiceRequestId;
        result.derivedOutcome = derivedOutcome;
        result.cascadeSkipped = finalDecision === 'needs_followup';
      }
      return res.json(result);
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }
  } catch (err: any) {
    if (err instanceof DeviceTaskEligibilityError || err instanceof ResultValidationError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[emergency-result] costs error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /:taskId/parts — save parts list ─────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/parts:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Update spare parts list for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               parts:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/EmergencyResultPart'
 *     responses:
 *       200:
 *         description: Parts list updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/EmergencyResultPart'
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.put('/:taskId/parts', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const { parts } = req.body ?? {};
    if (!Array.isArray(parts)) return res.status(400).json({ error: 'parts must be array' });

    // The result is cumulative per task (a re-attempt continues the first), but each part
    // belongs to the visit it was recorded in. Parts from earlier visits are read-only:
    // only the current visit's parts are replaced, earlier ones are kept whatever is sent.
    const currentVisitTaskId = Number((req as any).visitTaskResultContext.visitTaskId);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, attemptOf(req));
      const { rows: lockedRows } = await db.query<{ id: number }>(
        `SELECT id FROM emergency_result_parts
          WHERE open_task_id = $1 AND visit_task_id IS NOT NULL AND visit_task_id <> $2`,
        [taskId, currentVisitTaskId],
      );
      const lockedIds = new Set(lockedRows.map((r) => Number(r.id)));
      const editableParts = parts.filter((p: any) => !(p?.id && lockedIds.has(Number(p.id))));
      await db.query(
        `DELETE FROM emergency_result_parts
          WHERE open_task_id = $1 AND (visit_task_id = $2 OR visit_task_id IS NULL)`,
        [taskId, currentVisitTaskId],
      );
      for (const p of editableParts) {
        if (!p.partNameSnapshot?.trim()) continue;
        const executionStatus = ['replaced', 'delivered_to_customer_stock', 'not_replaced_customer_refused', 'not_replaced_unavailable', 'not_replaced_technician_decision'].includes(p.executionStatus)
          ? p.executionStatus
          : (p.placementState === 'customer_stock' ? 'delivered_to_customer_stock' : 'replaced');
        const customerDecision = ['approved', 'refused', 'not_required'].includes(p.customerDecision)
          ? p.customerDecision
          : executionStatus === 'not_replaced_customer_refused'
            ? 'refused'
            : ['replaced', 'delivered_to_customer_stock'].includes(executionStatus)
              ? 'approved'
              : 'not_required';
        await db.query(
          `INSERT INTO emergency_result_parts
             (open_task_id, spare_part_id, part_name_snapshot, part_code_snapshot,
              maintenance_type, unit_price, quantity, retrieved, placement_state,
              no_retrieval_reason_id, no_retrieval_reason_text,
              recommendation_status, customer_decision, execution_status,
              customer_refusal_reason_id, customer_refusal_reason_text, visit_task_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            taskId,
            p.sparePartId ?? null,
            p.partNameSnapshot.trim(),
            p.partCodeSnapshot ?? null,
            p.maintenanceType ?? null,
            Number(p.unitPrice) || 0,
            Number(p.quantity) || 1,
            executionStatus === 'replaced' ? p.retrieved !== false : true,
            p.placementState === 'customer_stock' ? 'customer_stock' : 'installed',
            executionStatus === 'replaced' && p.retrieved === false ? p.noRetrievalReasonId ?? null : null,
            executionStatus === 'replaced' && p.retrieved === false ? p.noRetrievalReasonText ?? null : null,
            ['required', 'optional'].includes(p.recommendationStatus) ? p.recommendationStatus : 'required',
            customerDecision,
            executionStatus,
            p.customerRefusalReasonId ?? null,
            p.customerRefusalReasonText ?? null,
            currentVisitTaskId,
          ],
        );
      }

      // Phase 5: sync parts to device_installed_parts (device-centric history)
      const { rows: taskRows } = await db.query(
        'SELECT device_id FROM open_tasks WHERE id = $1',
        [taskId],
      );
      const deviceId: number | null = taskRows[0]?.device_id ?? null;
      if (deviceId) {
        await db.query(
          `DELETE FROM device_installed_parts
            WHERE open_task_id = $1 AND (visit_task_id = $2 OR visit_task_id IS NULL)`,
          [taskId, currentVisitTaskId],
        );
        for (const p of editableParts) {
          if (!p.partNameSnapshot?.trim()) continue;
          const executionStatus = ['replaced', 'delivered_to_customer_stock', 'not_replaced_customer_refused', 'not_replaced_unavailable', 'not_replaced_technician_decision'].includes(p.executionStatus)
            ? p.executionStatus
            : (p.placementState === 'customer_stock' ? 'delivered_to_customer_stock' : 'replaced');
          if (executionStatus !== 'replaced') continue;
          await db.query(
            `INSERT INTO device_installed_parts
               (device_id, open_task_id, spare_part_id, part_name_snapshot, part_code_snapshot,
                maintenance_type, unit_price, quantity, line_total, visit_task_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              deviceId,
              taskId,
              p.sparePartId ?? null,
              p.partNameSnapshot.trim(),
              p.partCodeSnapshot ?? null,
              p.maintenanceType ?? null,
              Number(p.unitPrice) || 0,
              Number(p.quantity) || 1,
              (Number(p.unitPrice) || 0) * (Number(p.quantity) || 1),
              currentVisitTaskId,
            ],
          );
        }
      }

      await writeMaintenanceJournal(db, attemptOf(req));
      await db.query('COMMIT');
      res.json(await listTaskParts(pool, taskId));
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /:taskId/parts — get parts list ──────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/parts:
 *   get:
 *     tags: [Emergency Results]
 *     summary: Retrieve spare parts list for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     responses:
 *       200:
 *         description: Successful retrieval
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/EmergencyResultPart'
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/:taskId/parts', requirePermission(...MAINTENANCE_RESULT_READ_KEYS), requireMaintenanceTaskRead, async (req, res) => {
  try {
    res.json(await listTaskParts(pool, Number(req.params.taskId)));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /device/:contractId/history — device technical history ────────────────
/**
 * @swagger
 * /api/emergency-result/device/{contractId}/history:
 *   get:
 *     tags: [Emergency Results]
 *     summary: Retrieve device technical states history by contract ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: contractId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Contract ID
 *     responses:
 *       200:
 *         description: Successful retrieval
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/DeviceTechnicalState'
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/device/:contractId/history', requirePermission(...MAINTENANCE_RESULT_READ_KEYS), requireMaintenanceContractRead, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${TECH_STATE_FIELDS},
              ot.task_type AS "taskType",
              et.problem_description AS "problemDescription"
         FROM device_technical_states dts
         LEFT JOIN open_tasks ot ON ot.id = dts.open_task_id
         LEFT JOIN emergency_tickets et ON et.open_task_id = dts.open_task_id
        WHERE dts.contract_id = $1
          AND dts.voided_at IS NULL -- DEC-023 D5: readings of reverted results
        ORDER BY dts.created_at DESC`,
      [req.params.contractId],
    );
    res.json(rows.map(mapTechState));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /:taskId/payment-entries ─────────────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/payment-entries:
 *   get:
 *     tags: [Emergency Results]
 *     summary: Retrieve payment entries for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     responses:
 *       200:
 *         description: Successful retrieval
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/EmergencyPaymentEntry'
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/:taskId/payment-entries', requirePermission(...MAINTENANCE_RESULT_READ_KEYS), requireMaintenanceTaskRead, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta?.costsId) return res.json([]);
    const { rows } = await pool.query(
      `SELECT epe.id, epe.method, epe.amount_value AS "amountValue",
              epe.currency, epe.exchange_rate AS "exchangeRate",
              epe.amount_syp AS "amountSyp",
              epe.transfer_company_id AS "transferCompanyId",
              sl.value AS "transferCompanyName",
              epe.barter_description AS "barterDescription",
              epe.sort_order AS "sortOrder"
         FROM emergency_payment_entries epe
         LEFT JOIN system_lists sl ON sl.id = epe.transfer_company_id
        WHERE epe.costs_id = $1 AND epe.installment_id IS NULL  -- upfront only; installment collections are their own receivable
        ORDER BY epe.sort_order, epe.id`,
      [meta.costsId],
    );
    res.json(rows.map(r => ({ ...r, amountValue: mapNum(r.amountValue), exchangeRate: mapNum(r.exchangeRate), amountSyp: mapNum(r.amountSyp) })));
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ── PUT /:taskId/payment-entries ─────────────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/payment-entries:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Save payment entries for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               entries:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/EmergencyPaymentEntry'
 *     responses:
 *       200:
 *         description: Payment entries saved successfully
 *       401:
 *         description: Unauthorized
 *       400:
 *         description: Bad request
 *       500:
 *         description: Server error
 */
router.put('/:taskId/payment-entries', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!meta.costsId) return res.status(400).json({ error: 'يجب حفظ التكاليف أولاً' });

    const { entries } = req.body ?? {};
    if (!Array.isArray(entries)) return res.status(400).json({ error: 'entries must be array' });

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, attemptOf(req));
      // Only the upfront payments are replaced; installment collections are kept.
      await db.query('DELETE FROM emergency_payment_entries WHERE costs_id = $1 AND installment_id IS NULL', [meta.costsId]);

      let totalSyp = 0;
      const saved: any[] = [];
      // USD cash is priced at the central rate of the day; a typed rate is ignored
      // (owner decision with migr 495). No central rate -> a USD entry is refused.
      const central = entries.some((e: any) => e?.currency === 'usd' && e?.method !== 'barter')
        ? await getRateOn(db, null)
        : null;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const amtVal = Number(e.amountValue) || 0;
        const isUsd  = e.currency === 'usd' && e.method !== 'barter';
        if (isUsd && !central) {
          throw new FxRateMissingError('لا يوجد سعر صرف مركزي معتمد اليوم — لا يمكن تسجيل دفعة بالدولار. الدفعات بالليرة غير متأثرة.');
        }
        const rate   = isUsd ? central!.rate : (Number(e.exchangeRate) || 1);
        const amtSyp = isUsd ? Math.round(amtVal * rate) : (e.currency === 'usd' ? amtVal * rate : amtVal);
        totalSyp += amtSyp;
        const { rows } = await db.query(
          `INSERT INTO emergency_payment_entries
             (costs_id, method, amount_value, currency, exchange_rate, amount_syp,
              transfer_company_id, barter_description, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [meta.costsId, e.method, amtVal, e.currency || 'syp', e.currency === 'usd' ? rate : null,
           amtSyp, e.transferCompanyId ? Number(e.transferCompanyId) : null,
           e.barterDescription ?? null, i],
        );
        saved.push({ ...e, id: rows[0].id, amountSyp: amtSyp });
      }
      // Update collected_amount
      await db.query('UPDATE emergency_result_costs SET collected_amount = $1 WHERE id = $2', [totalSyp, meta.costsId]);
      // The costs save only books pay1/pay2; the current UI sends payments here, so book
      // them now. Same (task, attempt, payment) key → never double-counted with costs.
      await recordMaintenanceMovement(db, {
        taskId, taskType: meta.taskType,
        visitTaskId: Number((req as any).visitTaskResultContext.visitTaskId),
        kind: 'payment', cumulativeSyp: totalSyp,
        recordedBy: (req.authContext as any)?.userId ?? null,
      });
      await writeMaintenanceJournal(db, attemptOf(req));
      await db.query('COMMIT');
      res.json({ entries: saved, totalSyp });
    } catch (err) { await db.query('ROLLBACK'); throw err; }
    finally { db.release(); }
  } catch (err: any) {
    if (err instanceof FxRateMissingError) return res.status(err.status).json({ error: err.message, code: err.code });
    res.status(500).json({ error: err.message });
  }
});

// ── GET /:taskId/installments ─────────────────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/installments:
 *   get:
 *     tags: [Emergency Results]
 *     summary: Retrieve installment plan for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     responses:
 *       200:
 *         description: Successful retrieval
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 installments:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/EmergencyInstallment'
 *                 confirmed:
 *                   type: boolean
 *                 hasFirstPayment:
 *                   type: boolean
 *                 installmentsCount:
 *                   type: integer
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/:taskId/installments', requirePermission(...MAINTENANCE_RESULT_READ_KEYS), requireMaintenanceTaskRead, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta?.costsId) return res.json({ installments: [], confirmed: false, hasFirstPayment: false });

    const { rows: costsRow } = await pool.query(
      `SELECT has_first_payment AS "hasFirstPayment",
              installments_count AS "installmentsCount",
              installments_confirmed AS "installmentsConfirmed",
              usd_rate_snapshot::float AS "usdRateSnapshot"
         FROM emergency_result_costs WHERE id = $1`, [meta.costsId],
    );
    const { rows } = await pool.query(
      `SELECT id, installment_number AS "installmentNumber",
              due_date AS "dueDate", amount_syp AS "amountSyp",
              status, confirmed,
              paid_amount AS "paidAmount", remaining_balance AS "remainingBalance",
              amount_usd::float AS "amountUsd"
         FROM emergency_installments
        WHERE costs_id = $1
        ORDER BY installment_number`,
      [meta.costsId],
    );
    // USD link (migr 495): today's due for linked installments.
    const withUsd = await attachUsdDues(pool, rows, 'id', 'maintenance');
    res.json({
      usdRateSnapshot: costsRow[0]?.usdRateSnapshot ?? null,
      installments: withUsd.map(r => ({ ...r, amountSyp: mapNum(r.amountSyp) })),
      confirmed:       costsRow[0]?.installmentsConfirmed ?? false,
      hasFirstPayment: costsRow[0]?.hasFirstPayment ?? false,
      installmentsCount: costsRow[0]?.installmentsCount ?? null,
    });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ── PUT /:taskId/installments — save draft schedule ───────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/installments:
 *   put:
 *     tags: [Emergency Results]
 *     summary: Save installment draft plan for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               installments:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/EmergencyInstallment'
 *               hasFirstPayment:
 *                 type: boolean
 *               installmentsCount:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Installment draft saved successfully
 *       401:
 *         description: Unauthorized
 *       400:
 *         description: Bad request
 *       500:
 *         description: Server error
 */
router.put('/:taskId/installments', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!meta.costsId) return res.status(400).json({ error: 'يجب حفظ التكاليف أولاً' });

    const { installments, hasFirstPayment, installmentsCount } = req.body ?? {};
    if (!Array.isArray(installments)) return res.status(400).json({ error: 'installments must be array' });

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, attemptOf(req));
      // Delete unconfirmed installments only (keep confirmed/paid)
      await db.query(
        `DELETE FROM emergency_installments WHERE costs_id = $1 AND confirmed = FALSE`,
        [meta.costsId],
      );
      for (const inst of installments) {
        const amount = Number(inst.amountSyp) || 0;
        await db.query(
          `INSERT INTO emergency_installments
             (costs_id, open_task_id, installment_number, due_date, amount_syp, remaining_balance)
           VALUES ($1,$2,$3,$4,$5,$5)`,
          [meta.costsId, taskId, inst.installmentNumber, inst.dueDate, amount],
        );
      }
      await db.query(
        `UPDATE emergency_result_costs
            SET has_first_payment = $1, installments_count = $2, installments_confirmed = FALSE
          WHERE id = $3`,
        [!!hasFirstPayment, installmentsCount ?? installments.length, meta.costsId],
      );
      await writeMaintenanceJournal(db, attemptOf(req));
      await db.query('COMMIT');
      res.json({ saved: installments.length });
    } catch (err) { await db.query('ROLLBACK'); throw err; }
    finally { db.release(); }
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ── POST /:taskId/installments/confirm ────────────────────────────────────────
/**
 * @swagger
 * /api/emergency-result/{taskId}/installments/confirm:
 *   post:
 *     tags: [Emergency Results]
 *     summary: Confirm installment plan and generate dues for the task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: taskId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Open Task ID
 *     responses:
 *       200:
 *         description: Installment plan confirmed successfully
 *       401:
 *         description: Unauthorized
 *       400:
 *         description: Bad request
 *       500:
 *         description: Server error
 */
router.post('/:taskId/installments/confirm', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    const meta = await getTaskMeta(taskId);
    if (!meta) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!meta.costsId) return res.status(400).json({ error: 'يجب حفظ التكاليف أولاً' });
    // No contract required: the receivable is the customer's (e.g. an external device).

    // Load installments + costs + first payment total
    const { rows: instRows } = await pool.query(
      `SELECT id, installment_number AS "installmentNumber", due_date AS "dueDate", amount_syp AS "amountSyp"
         FROM emergency_installments WHERE costs_id = $1 AND confirmed = FALSE
         ORDER BY installment_number`,
      [meta.costsId],
    );
    const { rows: costRow } = await pool.query(
      `SELECT total_cost AS "totalCost",
              has_first_payment AS "hasFirstPayment"
         FROM emergency_result_costs WHERE id = $1`, [meta.costsId],
    );
    const { rows: entryRows } = await pool.query(
      `SELECT SUM(amount_syp) AS total FROM emergency_payment_entries WHERE costs_id = $1 AND installment_id IS NULL`,
      [meta.costsId],
    );

    const grandTotal      = mapNum(costRow[0]?.totalCost) ?? 0;
    const firstPaymentSyp = mapNum(entryRows[0]?.total) ?? 0;
    const installableAmount = grandTotal - firstPaymentSyp;
    const instTotal = instRows.reduce((s: number, r: any) => s + (mapNum(r.amountSyp) ?? 0), 0);

    if (Math.abs(instTotal - installableAmount) > 1) {
      return res.status(400).json({
        error: `مجموع الأقساط (${instTotal.toLocaleString()} ل.س) لا يساوي المبلغ المقسّط (${installableAmount.toLocaleString()} ل.س)`,
        instTotal, installableAmount,
      });
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await ensureMaintenanceSnapshot(db, attemptOf(req));
      // The plan becomes a receivable: each installment is its own balance (collected
      // later through installment_collection tasks) and its own ledger charge at its
      // due date. Replaces the old unread `dues` rows.
      await db.query(
        `UPDATE emergency_installments
            SET confirmed = TRUE, remaining_balance = amount_syp
          WHERE id = ANY($1::int[])`,
        [instRows.map((r: any) => Number(r.id))],
      );
      await db.query(
        `UPDATE emergency_result_costs SET installments_confirmed = TRUE WHERE id = $1`,
        [meta.costsId],
      );
      // USD link (migr 495): the deferred installments are fixed in USD at the
      // central rate of today (server-side). No rate in effect -> refused.
      // Global switch off (migr 497) -> the schedule stays plain SYP.
      await snapshotMaintenanceUsdRate(db, Number(meta.costsId), instRows.map((r: any) => Number(r.id)));
      const recordedBy = (req.authContext as any)?.userId ?? null;
      await recordMaintenanceInstallmentCharges(db, { taskId, taskType: meta.taskType, installmentIds: instRows.map((r: any) => Number(r.id)), recordedBy });
      // Upfront part = cumulative cost − every installment charge (booked just above).
      await recordMaintenanceMovement(db, {
        taskId, taskType: meta.taskType,
        visitTaskId: Number((req as any).visitTaskResultContext.visitTaskId),
        kind: 'charge', cumulativeSyp: grandTotal, recordedBy,
      });
      // One collection task per installment, in the same queue as contract installments.
      const collection = await createInstallmentCollectionTasksForMaintenance(
        db, instRows.map((r: any) => Number(r.id)), recordedBy,
      );
      await writeMaintenanceJournal(db, attemptOf(req));
      await db.query('COMMIT');
      res.json({ confirmed: true, installmentsConfirmed: instRows.length, collectionTaskIds: collection.created });
    } catch (err) { await db.query('ROLLBACK'); throw err; }
    finally { db.release(); }
  } catch (err: any) {
    if (err instanceof FxRateMissingError) return res.status(err.status).json({ error: err.message, code: err.code });
    res.status(500).json({ error: err.message });
  }
});

export default router;
