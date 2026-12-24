import { issueTaskResultReceipt } from '../services/resultReceipts.js';
import { maintenanceClosers } from '../services/contractClosers.js';
import { confirmRestoredOperation } from '../services/maintenanceDevice.js';
import {getVisitTeamEmployeeIds} from '../policies/fieldVisitPolicy.js';
/** DEF-045: one atomic approval per active visit attempt. */

import { MaintenanceInputError, validateAttempt, validateReading } from '../services/maintenanceApproval.js';
import {mountableCustomerParts} from '../services/customerPartsStock.js';
import { findUnavailableSparePartsForNewCommercialUse } from '../services/catalogActiveStateService.js';
import { Router } from 'express';
import type { PoolClient } from 'pg';
import { countOpenFaults, evaluateMembraneEfficiency, membraneEfficiencyIssueMessage } from '@golden-crm/shared';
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
import { ResultValidationError, TECH_STATE_COLUMN_MAP } from '../services/visitTaskResultReflection.js';

import { authorize } from '../services/authorizationService.js';

import { assertVisitEditable, loadVisitEditState } from '../services/visitResultRevert.js';
import { ensureMaintenanceSnapshot, writeMaintenanceJournal } from '../services/maintenanceAttemptJournal.js';
import { FxRateMissingError, attachUsdDues, getRateOn, snapshotMaintenanceUsdRate } from '../services/fxRates.js';
import { loadVisitFieldCrewForTask } from '../services/visitFieldCrew.js';

const router = Router();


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
      `SELECT ${VISIT_TEAM_COLUMNS},vt.id AS "visitTaskId",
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
    const permission=context.visitStatus==='completed'?'field_visits.edit_results':'marketing_visits.update_result';
    if(!authContext.isSuperAdmin && authContext.grants.find(g=>g.permission===permission)?.scope==='ASSIGNED'){
      const employee=await actorEmployeeId(authContext.userId);
      if(!employee||!getVisitTeamEmployeeIds(context).includes(employee))return res.status(403).json({error:'المهمة غير مسندة إليك'});
    }
    if (context.visitStatus !== 'completed') {
      // Documenting the attempt while the visit is open (DEC-004 D9).
      if (!authorize(authContext, { permission: 'marketing_visits.update_result', branchId: Number(context.branchId) }).allowed) {
        return res.status(403).json({ error: 'ليس لديك صلاحية تسجيل نتيجة الصيانة' });
      }
      req.visitTaskResultContext = context;
      return next();
    }
    if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: Number(context.branchId) }).allowed) {
      return res.status(403).json({ error: 'تعديل نتيجة الصيانة بعد اكتمال الزيارة يحتاج صلاحية تعديل نتائج الزيارة' });
    }
    try {
      assertVisitEditable(await loadVisitEditState(pool, Number(context.visitId)), { completingSession: true });
    } catch (error) {
      return res.status(409).json({ error: (error as Error).message });
    }
    req.visitTaskResultContext = context;
    return next();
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

// The invoice is cumulative. Each ledger entry is only this attempt’s amount.
export async function recordMaintenanceMovement(
  db: PoolClient,
  m: { taskId: number; taskType: string; visitTaskId: number; kind: 'charge' | 'payment'; attemptSyp: number; recordedBy: number | null },
) {
  const { rows } = await db.query(
    `SELECT client_id, branch_id, contract_id FROM open_tasks WHERE id = $1 LIMIT 1`,
    [m.taskId],
  );
  const ot = rows[0];
  if (!ot?.client_id || !m.visitTaskId) return;
  const isPeriodic = m.taskType === 'periodic_maintenance';
  const sourceType = isPeriodic ? 'periodic_maintenance' : 'emergency_maintenance';
  const delta = m.attemptSyp;
  const serviceLabel = isPeriodic ? 'صيانة دورية' : 'صيانة طارئة';
  const inserted = await recordMovement(db, {
    clientId: Number(ot.client_id), occurredAt: new Date(), kind: m.kind, amountSyp: delta,
    sourceType, sourceId: m.taskId, sourceRefId: m.visitTaskId, contractId: ot.contract_id ?? null,
    description: `${m.kind === 'charge' ? 'تكلفة' : 'تحصيل'} ${serviceLabel} (مهمة #${m.taskId})`,
    occurredBranchId: ot.branch_id ?? null, recordedBy: m.recordedBy,
  });
  if(!inserted) throw new ResultValidationError("تعذر تسجيل الحركة المالية",409);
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
    const installmentCharge=await recordMovement(db, {
      clientId: Number(i.client_id), occurredAt: i.due_date, kind: 'charge', amountSyp: Number(i.amount_syp),
      sourceType: 'maintenance_installment', sourceId: m.taskId, sourceRefId: Number(i.id),
      contractId: i.contract_id ?? null,
      description: `استحقاق قسط رقم ${i.installment_number} — ${serviceLabel} (مهمة #${m.taskId})`,
      occurredBranchId: i.branch_id ?? null, recordedBy: m.recordedBy,
    });
    if(!installmentCharge) throw new ResultValidationError("تعذر إثبات استحقاق القسط",409);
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

async function getTaskMeta(taskId: number, db: Pick<PoolClient, "query"> = pool) {
  const { rows } = await db.query(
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
            COALESCE(ot.service_branch_id, ctr.service_branch_id, ot.branch_id) AS "serviceBranchId",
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
    let problems: any[] = [];
    let derivedOutcome: { outcome: string; counts: Record<string, number>; total: number } | null = null;
    // A task without a request keeps its faults on itself (migration 538).
    {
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
                (SELECT e.name FROM employees e WHERE e.id = repaired_by_employee_id) AS "repairedByEmployeeName",
                resolution_visit_task_id AS "resolutionVisitTaskId",
                resolution_notes AS "resolutionNotes",
                no_resolve_reason AS "noResolveReason",
                edit_count AS "editCount"
           FROM service_request_problems
          WHERE open_task_id = $1 AND deleted_at IS NULL
          ORDER BY created_at ASC`,
        [taskId],
      );
      // pg returns BIGSERIAL ids as strings; the wizard and approval require numeric ids.
      problems = problemsRes.rows.map(problem => ({ ...problem, id: Number(problem.id) }));
      if (problemServiceRequestId != null || problems.length > 0) derivedOutcome = await computeDerivedOutcome(taskId);
    }

    // DEF-048: «الفني الذي أصلح» comes from the visit's own field crew, not the
    // employee directory. The visit task named by the screen, else the task's latest.
    const crew = await loadVisitFieldCrewForTask(taskId, req.query.visitTaskId);
    const fieldCrew = crew
      ? {
          visitTaskId: crew.visitTaskId,
          members: crew.members.map(({ id, name, slotLabel, isLead }) => ({ id, name, slotLabel, isLead })),
          defaultEmployeeId: crew.defaultEmployeeId,
        }
      : null;

    const {rows:attempts}=await pool.query(`
      SELECT vt.id AS "visitTaskId",vt.field_visit_id AS "visitId",r.final_decision AS decision,
        e.payload->'detail' AS detail, e.payload->'after'->'preState' AS pre,
        e.payload->'after'->'postState' AS post
      FROM visit_tasks vt JOIN visit_task_results r ON r.visit_task_id=vt.id AND r.reverted_at IS NULL
      JOIN LATERAL (SELECT payload FROM task_result_effects WHERE visit_task_result_id=r.id AND effect_type=vt.task_type
        ORDER BY id DESC LIMIT 1) e ON true
      WHERE vt.source_open_task_id=$1 AND e.payload->'detail'->>'version'='1'
      ORDER BY r.created_at,r.id`,[taskId]);
    res.json({
      employeeClosers: await maintenanceClosers(pool, Number(meta.serviceBranchId)),
      attempts:attempts.map(a=>({visitTaskId:a.visitTaskId,visitId:a.visitId,decision:a.decision,
        ...a.detail,preState:a.detail.operational?null:historicalReading(a.pre),postState:a.detail.operational?null:historicalReading(a.post)})),
      taskId,
      taskMeta: {
        clientName:   meta.clientName   ?? null,
        clientPhone:  meta.clientPhone  ?? null,
        contractRef:  meta.contractRef  ?? null,
        taskDate:     meta.taskDate     ?? null,
        sourceServiceRequestId: meta.sourceServiceRequestId ?? null,
        problemServiceRequestId,
        installedDeviceId:      meta.installedDeviceId ?? null,
        // Periodic visit fees are covered by this agreement (null = not covered).
        serviceAgreementCoverage: meta.taskType === 'periodic_maintenance'
          ? await findCoveringServiceAgreement(pool, meta.installedDeviceId ?? null)
          : null,
      },
      periodicAttachmentCandidate,
      directWorkshopRetrieval,
      problems,
      fieldCrew,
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

function historicalReading(row:any){
  if(!row)return null;
  return Object.fromEntries(Object.entries(TECH_STATE_COLUMN_MAP).map(([field,column])=>[field,row[column]??null]));
}

async function applyReading(db:PoolClient, taskId:number, meta:any, phase:'pre'|'post', b:any, recordedBy:number) {
    validateReading(b);
    const issue=membraneReadingError(b);
    if(issue) throw new ResultValidationError(issue);
    if(!meta.installedDeviceId) throw new ResultValidationError('الجهاز مطلوب');
    const camel=Object.fromEntries(Object.entries(TECH_STATE_COLUMN_MAP).map(([k,c])=>[c,k]));
    const fields=Object.keys(camel);
    let stateId;
        const cols = ['open_task_id', 'installed_device_id', 'contract_id', 'task_type_snapshot', 'phase', 'recorded_by', ...fields];
        const vals = [taskId, meta.installedDeviceId, meta.contractId ?? null, meta.taskType ?? null, phase, recordedBy, ...fields.map(f => b[camel[f]] ?? null)];
        const params = vals.map((_,i)=>'$'+(i+1));
        const { rows } = await db.query(
          `INSERT INTO device_technical_states (${cols.join(', ')}) VALUES (${params.join(', ')}) RETURNING id`,
          vals,
        );
        stateId = rows[0].id;
        await db.query(`UPDATE open_tasks SET em_${phase}_state_id = $1 WHERE id = $2`, [stateId, taskId]);

}

router.post('/:taskId/approve', requirePermission('marketing_visits.update_result', 'field_visits.edit_results'), requireVisitResultContext, async (req,res)=>{
  const db=await pool.connect();
  const draft=req.body;
  const {visitTaskId,openTaskId:taskId}=attemptOf(req);
  const context=(req as any).visitTaskResultContext;
  const recordedBy=Number((req.authContext as any).userId);
  try{
    await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const {rows:[locked]}=await db.query(`SELECT ${VISIT_TEAM_COLUMNS}, ot.client_id, ot.branch_id, vt.status, fv.status visit_status,
      EXISTS(SELECT 1 FROM visit_task_results r WHERE r.visit_task_id=vt.id AND reverted_at IS NULL) AS saved
      FROM visit_tasks vt JOIN open_tasks ot ON ot.id=vt.source_open_task_id
      JOIN field_visits fv ON fv.id=vt.field_visit_id
      WHERE vt.id=$1 AND ot.id=$2 AND fv.id=$3 AND fv.branch_id=$4 AND vt.task_type=ot.task_type AND ot.client_id=fv.client_id
      FOR UPDATE OF vt,ot,fv`,[visitTaskId,taskId,context.visitId,context.branchId]);
    if(!locked || !locked.client_id || locked.saved || locked.visit_status!==context.visitStatus ||
       !['pending','in_progress'].includes(locked.status))
      throw new ResultValidationError('تغيّرت المهمة أو اعتُمدت النتيجة، أعد تحميل الزيارة',409);
    if(context.visitStatus==='completed') {
      const edit=await loadVisitEditState(db,context.visitId);
      assertVisitEditable(edit,{completingSession:true});
      if(!edit.editSessionId)throw new ResultValidationError('جلسة التعديل مغلقة',409);
      const prior=await db.query('SELECT id,revert_operation_id FROM visit_task_results WHERE visit_task_id=$1 AND reverted_at IS NOT NULL ORDER BY reverted_at DESC LIMIT 1',[visitTaskId]);
      if(prior.rows[0]?.revert_operation_id)await db.query("SELECT set_config('app.reference_id',$1,true)",[String(prior.rows[0].revert_operation_id)]);
      if(!prior.rowCount) throw new ResultValidationError('يجب التراجع عن النتيجة أولاً',409);
    }
    const permission=context.visitStatus==='completed'?'field_visits.edit_results':'marketing_visits.update_result';
    if(req.authContext?.grants.find(g=>g.permission===permission)?.scope==='ASSIGNED'&&!req.authContext.isSuperAdmin){
      const actor=await actorEmployeeId(recordedBy);
      if(!actor||!getVisitTeamEmployeeIds(locked).includes(actor))throw new ResultValidationError('تغيّر إسناد المهمة',403);
    }
    await db.query("SELECT set_config('app.visit_task_id',$1,true),set_config('app.change_context',$2,true)",[String(visitTaskId),context.visitStatus==='completed'?'result_redo':'visit_result']);
    const meta=await getTaskMeta(taskId,db);
    const problemRequestId = meta?.problemServiceRequestId ?? meta?.sourceServiceRequestId ?? null;
    if(!meta) throw new ResultValidationError('المهمة غير موجودة');
    const selectedCloser = draft?.costs?.closingEmployeeId;
    if (!Number.isInteger(selectedCloser) || selectedCloser <= 0 || selectedCloser > 2147483647) {
      throw new ResultValidationError('يجب اختيار موظف التسكير قبل اعتماد النتيجة');
    }
    const eligible = await maintenanceClosers(db, Number(meta.serviceBranchId), selectedCloser);
    if (!eligible.length) throw new ResultValidationError('موظف التسكير غير مؤهل لفرع الخدمة');
    await ensureMaintenanceSnapshot(db,attemptOf(req));
    const {editableParts,entries,installments,pCost,operational}=validateAttempt(draft);
    const links:any[]=[];
    const existingParts=await db.query('SELECT id FROM emergency_result_parts WHERE visit_task_id=$1 UNION ALL SELECT id FROM device_installed_parts WHERE visit_task_id=$1',[visitTaskId]);
    if(existingParts.rowCount)throw new ResultValidationError('توجد قطع سابقة لهذه المحاولة تحتاج مراجعة قبل الاعتماد',409);
    const reasonCheck=async(category:string,id:unknown,text:unknown)=>{
      const {rows:[reason]}=await db.query('SELECT value FROM system_lists WHERE id=$1 AND category=$2 AND is_active',[id,category]);
      if(!reason || (/أخرى|اخرى|آخر|other/i.test(reason.value)&&!String(text??'').trim()))
        throw new ResultValidationError('اختر سبباً صالحاً ووضّح السبب الآخر');
    };
    if(Number(draft.costs.discountPercentage)>0) await reasonCheck('discount_reason',draft.costs.discountReasonId,draft.costs.discountReasonText);
    for(const p of editableParts){
      if(p.executionStatus==='not_replaced_customer_refused')await reasonCheck('part_customer_refusal_reason',p.customerRefusalReasonId,p.customerRefusalReasonText);
      if(p.executionStatus==='replaced'&&p.oldPart==='left')await reasonCheck('part_no_retrieval_reason',p.noRetrievalReasonId,p.noRetrievalReasonText);
    }
    // DEC-012 §5 (2026-12-21): a new part comes from the active catalog. An
    // inactive part stays accepted only when this task already recorded it, or
    // when it is handed from the customer's stock (sourceDeliveryId, fromCustomerStock).
    const catalogIds=editableParts.filter((p:any)=>!p.fromCustomerStock&&!p.sourceDeliveryId&&p.sparePartId).map((p:any)=>p.sparePartId);
    const unavailable=await findUnavailableSparePartsForNewCommercialUse(db,catalogIds);
    if(unavailable.length){
      const {rows:used}=await db.query<{id:number}>(
        'SELECT DISTINCT spare_part_id AS id FROM emergency_result_parts WHERE open_task_id=$1 AND spare_part_id = ANY($2::int[])',
        [taskId,unavailable.map(u=>Number(u.id))]);
      const usedIds=new Set(used.map(r=>Number(r.id)));
      const blocked=unavailable.filter(u=>!usedIds.has(Number(u.id)));
      if(blocked.length)
        throw new ResultValidationError(`القطعة «${blocked.map(b=>b.name??('#'+b.id)).join('، ')}» غير نشطة في الكتالوج؛ اختر قطعة نشطة`,409);
    }
    if(!operational){
      await applyReading(db,taskId,meta,'pre',draft.preState,recordedBy);
      await applyReading(db,taskId,meta,'post',draft.postState,recordedBy);
      if(editableParts.some((p:any)=>p.sourceDeliveryId||p.fromCustomerStock)){
        const available=await mountableCustomerParts(db,taskId,true);
        for(const p of editableParts.filter((x:any)=>x.sourceDeliveryId||x.fromCustomerStock)){
          const row=available.find(r=>p.fromCustomerStock?r.fromCustomerStock&&Number(r.sparePartId)===Number(p.sparePartId):Number(r.id)===Number(p.sourceDeliveryId));
          if(!row || Number(row.sparePartId)!==Number(p.sparePartId) || row.remaining<Number(p.quantity))
            throw new ResultValidationError('تعذر إثبات مصدر القطعة أو الكمية المتاحة',409);
          row.remaining-=Number(p.quantity);
          p.partNameSnapshot=row.partNameSnapshot;
          p.partCodeSnapshot=row.partCodeSnapshot;
        }
      }
  const {
    actionTypeId,
    actionsTaken,
    partsUsed,
    technicianNotes,
    // ── Phase 6 (new): service_request_problems integration ──────────────────
    /** Updates to existing problems on this open_task.
     *  Each entry: { problemId, status, reason?, repairedByEmployeeId?,
     *                resolutionRecordedByUserId?, resolutionNotes?,
     *                resolutionVisitTaskId? } */
    problemsStatusUpdates,
    /** Field-discovery problems added during the visit (٠.١٩.ط).
     *  Each entry: { installedDeviceId, problemTypeId, details?,
     *                creatorRoleSnapshot? }
     *  They join the task's request, or the task itself when it has none. */
    newProblems,
  } = draft.actions ?? {};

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

    // ── Faults: service_request_problems writes ─────────────
    const newProblemsCreated: Array<{ id: number; status: string }> = [];
    const problemsUpdated: Array<{ id: number; from: string; to: string }> = [];

    const temporaryProblemIds = new Map<number, number>();
    {
      // 1. Add field-discovery problems first so their IDs can be referenced
      //    by later status updates if the frontend bundles them.
      if (Array.isArray(newProblems) && newProblems.length > 0) {
        for (const np of newProblems) {
          if (Number(np?.installedDeviceId) !== Number(meta.installedDeviceId) || !np?.installedDeviceId || !np?.problemTypeId) {

            throw new ResultValidationError('newProblems entry missing installedDeviceId or problemTypeId');
          }
          const temporaryId = np.temporaryId;
          if (temporaryId != null && (!Number.isSafeInteger(temporaryId) || temporaryId >= 0 || temporaryProblemIds.has(temporaryId))) {
            throw new ResultValidationError('معرّف عطل المسودة غير صالح أو مكرر');
          }
          const result = await addProblem(
            {
              serviceRequestId: problemRequestId,
              openTaskId: taskId,
              installedDeviceId: Number(np.installedDeviceId),
              problemTypeId: Number(np.problemTypeId),
              details: np.details ?? null,
              addedDuringPhase: 'field_discovery',
              createdByUserId: recordedBy ?? 0,
              creatorRoleSnapshot: 'technician',
              actorRole: 'operator',
            },
            db,
          );
          if (result.ok !== true) {

            throw new ResultValidationError(result.code);
          }
          if (temporaryId != null) temporaryProblemIds.set(temporaryId, Number(result.data.id));
          newProblemsCreated.push({ id: result.data.id, status: result.data.status });
        }
      }

      // 2. Apply status updates to existing/just-created problems.
      if (Array.isArray(problemsStatusUpdates) && problemsStatusUpdates.length > 0) {
        for (const u of problemsStatusUpdates) {
          if (!u?.problemId || !u?.status) {

            throw new ResultValidationError('problemsStatusUpdates entry missing problemId or status');
          }
          if (!Number.isSafeInteger(u.problemId)) throw new ResultValidationError('معرّف العطل غير صالح');
          const problemId = u.problemId < 0 ? temporaryProblemIds.get(u.problemId) : u.problemId;
          if (!problemId) throw new ResultValidationError('عطل المسودة غير موجود');
          // Sanity-check: the problem must belong to this open_task.
          const { rows: own } = await db.query<{ open_task_id: number | null }>(
            `SELECT open_task_id FROM service_request_problems
              WHERE id = $1 AND deleted_at IS NULL`,
            [problemId],
          );
          if (own.length === 0) {

            throw new ResultValidationError('problem_not_found');
          }
          if (Number(own[0].open_task_id) !== taskId) {

            throw new ResultValidationError('problem_not_on_this_open_task');
          }
          const result = await changeProblemStatus(
            {
              problemId: problemId,
              toStatus: u.status,
              actorUserId: recordedBy ?? 0,
              actorRole: 'operator',
              resolutionRecordedByUserId: recordedBy,
              repairedByEmployeeId: u.repairedByEmployeeId ?? null,
              resolutionVisitTaskId: visitTaskId,
              resolutionNotes: u.resolutionNotes ?? null,
              noResolveReason: u.reason ?? null,
              reason: u.reason ?? null,
            },
            db,
          );
          if (result.ok !== true) {

            throw new ResultValidationError(result.code);
          }
          problemsUpdated.push({ id: problemId, from: result.data.from, to: result.data.to });
        }
      }
    }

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
        const added = await db.query(
          `INSERT INTO emergency_result_parts
             (open_task_id, spare_part_id, part_name_snapshot, part_code_snapshot,
              maintenance_type, unit_price, quantity, retrieved, placement_state,
              no_retrieval_reason_id, no_retrieval_reason_text,
              recommendation_status, customer_decision, execution_status,
              customer_refusal_reason_id, customer_refusal_reason_text, visit_task_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
          [
            taskId,
            p.sparePartId ?? null,
            p.partNameSnapshot.trim(),
            p.partCodeSnapshot ?? null,
            p.maintenanceType ?? null,
            Number(p.unitPrice) || 0,
            Number(p.quantity) || 1,
            executionStatus === 'replaced' && p.oldPart !== 'none' ? p.retrieved !== false : null,
            p.placementState === 'customer_stock' ? 'customer_stock' : 'installed',
            executionStatus === 'replaced' && p.oldPart==='left' ? p.noRetrievalReasonId ?? null : null,
            executionStatus === 'replaced' && p.oldPart==='left' ? p.noRetrievalReasonText ?? null : null,
            ['required', 'optional'].includes(p.recommendationStatus) ? p.recommendationStatus : 'required',
            customerDecision,
            executionStatus,
            p.customerRefusalReasonId ?? null,
            p.customerRefusalReasonText ?? null,
            visitTaskId,
          ],
        );
        links.push({id:Number(added.rows[0].id), source:p.sourceDeliveryId ?? null, ...(p.fromCustomerStock?{stock:true}:{}), old:p.oldPart ?? (p.retrieved === false ? "left" : "taken"), quantity:p.quantity});
      }

      // Phase 5: sync parts to device_installed_parts (device-centric history)
      const { rows: taskRows } = await db.query(
        'SELECT device_id FROM open_tasks WHERE id = $1',
        [taskId],
      );
      const deviceId: number | null = taskRows[0]?.device_id ?? null;
      if (deviceId) {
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
              visitTaskId,
            ],
          );
        }
      }

    }
    const {rows:[prior]}=await db.query('SELECT * FROM emergency_result_costs WHERE open_task_id=$1 FOR UPDATE',[taskId]);
    if(prior?.follow_up_task_id || Number(prior?.id??0)!==Number(meta.costsId??0)) throw new ResultValidationError('ارتباط سابق يحتاج مراجعة',409);
    const previous={parts:Number(prior?.parts_cost??0),total:Number(prior?.total_cost??0),paid:Number(prior?.collected_amount??0),
      transport:Number(prior?.transport_fee??0),assembly:Number(prior?.assembly_fee??0)};
    const {
      finalDecision, closingNotes,
      transportFee, assemblyFee,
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
      coveredPeriodicTaskId,
      directWorkshopRetrieval,
    } = draft.costs ?? {};

    if (!finalDecision) throw new ResultValidationError('finalDecision مطلوب');
    const emergencyFinalDecisions = ['resolved', 'unresolved', 'needs_followup', 'cancelled'];
    const periodicFinalDecisions = ['performed', 'partially_performed', 'not_performed'];
    const allowedFinalDecisions = meta.taskType === 'periodic_maintenance'
      ? periodicFinalDecisions
      : emergencyFinalDecisions;
    if (!allowedFinalDecisions.includes(finalDecision)) {
      throw new ResultValidationError('finalDecision غير صالح');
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
        throw new ResultValidationError('سبب القرار مطلوب');
      }
      const { rows: reasonRows } = await db.query(
        `SELECT id
           FROM system_lists
          WHERE id = $1
            AND category = $2
            AND is_active = TRUE
          LIMIT 1`,
        [parsedReasonId, requiredPeriodicReasonCategory],
      );
      if (reasonRows.length === 0) {
        throw new ResultValidationError('سبب القرار غير صالح');
      }
    }
    // A task is not done while one of its faults is open; the fault changes of this attempt are already applied.
    if (finalDecision === 'resolved' || finalDecision === 'performed') {
      const openFaults = countOpenFaults((await computeDerivedOutcome(taskId, db)).counts);
      if (openFaults > 0) {
        const [done, instead] = finalDecision === 'resolved' ? ['تمت المعالجة', 'تحتاج متابعة'] : ['نُفذت', 'نُفذت جزئياً'];
        throw new ResultValidationError(`لا يمكن اعتماد «${done}» لأن عدد الأعطال غير المحلولة على المهمة: ${openFaults}. اختر «${instead}» وحدد موعد المتابعة.`);
      }
    }


    // A periodic visit under an active service agreement charges no visit fees —
    // the agreement fee covers them; parts stay billable.
    const agreementCoversVisit = meta.taskType === 'periodic_maintenance'
      && (await findCoveringServiceAgreement(db, meta.installedDeviceId ?? null)) != null;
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
    const newTaskStatus = draft.costs.refuseRemainder ? 'completed' : statusMap[finalDecision] ?? 'needs_follow_up';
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
      const costsVals = [
        finalDecision, closingNotes ?? null,
        0, previous.parts + pCost, previous.total + total,
        paymentMethod ?? null, previous.paid, invoiceNotes ?? null,
        previous.transport + tFee, previous.assembly + aFee, discPct,
        discountReasonId ?? null, discountReasonText ?? null,
        decisionReasonId ?? null, decisionReasonText ?? null,
        // new payment fields
        paymentType ?? null, installmentMonths ? Number(installmentMonths) : null,
        paymentDelivery ?? null, transferCompanyId ? Number(transferCompanyId) : null,
        barterDescription ?? null, barterValueSyp ? Number(barterValueSyp) : null,
        pay1Currency ?? null, pay1Amount ? Number(pay1Amount) : null, pay1ExchangeRate ? Number(pay1ExchangeRate) : null,
        pay2Currency ?? null, pay2Amount ? Number(pay2Amount) : null, pay2ExchangeRate ? Number(pay2ExchangeRate) : null,
        closingNote ?? null,
        selectedCloser,
      ];

      let costsId = meta.costsId;
      // The result as saved before this request (an edit), read under lock.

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

    const follow=newTaskStatus==='needs_follow_up';
    if(follow&&!followUpExpectedDate) throw new ResultValidationError('تاريخ المتابعة مطلوب');
    await db.query(`UPDATE open_tasks SET status=$1,
      expected_date=CASE WHEN $3 THEN $4::date ELSE expected_date END,
      priority=CASE WHEN $3 THEN $5 ELSE priority END WHERE id=$2`,
      [newTaskStatus,taskId,follow,follow?followUpExpectedDate:null,normalizeFollowUpPriority(followUpPriority)]);
    await db.query('UPDATE emergency_result_costs SET follow_up_expected_date=$1,follow_up_priority=$2 WHERE id=$3',
      [follow?followUpExpectedDate:null,follow?normalizeFollowUpPriority(followUpPriority):null,costsId]);
    const {rows:[result]}=await db.query(`INSERT INTO visit_task_results
      (visit_task_id, final_decision, closing_notes, closed_at, closed_by)
      VALUES ($1,$2,$3,NOW(),$4) RETURNING id`,[visitTaskId,finalDecision,closingNotes??null,recordedBy]);
    const resultId=Number(result.id);
        await db.query(
          `UPDATE visit_tasks SET status = $1, updated_at = NOW() WHERE id = $2`,
          [finalDecision === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
        );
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
      let nextPeriodicTask: unknown = null;
      let supersededPeriodicTask: unknown = null;
      if (meta.taskType === 'emergency_maintenance' && coveredPeriodicTaskId) {
        if (countOpenFaults((await computeDerivedOutcome(Number(coveredPeriodicTaskId), db)).counts) > 0) {
          throw new ResultValidationError('لا يمكن اعتبار الدورية منجزة ضمن هذه الطارئة، لأن عليها أعطالاً غير محلولة.');
        }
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


    const hasFirstPayment=entries.length>0;
    meta.costsId=costsId;
      let totalSyp = 0;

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
        const rate = isUsd ? central!.rate : 1;
        const amtSyp = isUsd ? Math.round(amtVal * rate) : amtVal;
        if(amtSyp<=0) throw new ResultValidationError('دفعة غير صالحة');
        totalSyp += amtSyp;
        const { rows } = await db.query(
          `INSERT INTO emergency_payment_entries
             (costs_id, method, amount_value, currency, exchange_rate, amount_syp,
              transfer_company_id, barter_description, sort_order, visit_task_result_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
          [meta.costsId, e.method, amtVal, e.currency || 'syp', e.currency === 'usd' ? rate : null,
           amtSyp, e.transferCompanyId ? Number(e.transferCompanyId) : null,
           e.barterDescription ?? null, i, resultId],
        );

      }

    if(totalSyp>total) throw new ResultValidationError('القبض يتجاوز قيمة المحاولة، يلزم قرار المالية');
    await db.query('UPDATE emergency_result_costs SET collected_amount=$1 WHERE id=$2',[previous.paid+totalSyp,costsId]);
    // An immutable charge may already own the visit key after a revert.
    const reentry=await db.query('SELECT id FROM visit_task_results WHERE visit_task_id=$1 AND reverted_at IS NOT NULL',[visitTaskId]);
    const chargeRef=reentry.rowCount?-resultId:visitTaskId;
    const move={taskId,taskType:meta.taskType,visitTaskId:chargeRef,recordedBy};
    if(totalSyp) await recordMaintenanceMovement(db,{...move,kind:'payment',attemptSyp:totalSyp});
    let usdRate:number|null=null;
    const installmentIds:number[]=[];
    if(installments.length){
      const {rows:[group]}=await db.query(`SELECT max(installment_number) last_number, bool_or(NOT confirmed) pending
        FROM emergency_installments WHERE open_task_id=$1`,[taskId]);
      if(group.pending) throw new ResultValidationError('جدول سابق غير معتمد يحتاج مراجعة',409);
      let lastNumber=Number(group.last_number??0);
      if(installments.reduce((s:number,i:any)=>s+Number(i.amountSyp),0)!==total-totalSyp)
        throw new ResultValidationError('مجموع الأقساط لا يطابق المتبقي');
      for (const inst of installments) {
        const amount = Number(inst.amountSyp) || 0;
        await db.query(
          `INSERT INTO emergency_installments
             (costs_id, open_task_id, installment_number, due_date, amount_syp, remaining_balance)
           VALUES ($1,$2,$3,$4,$5,$5)`,
          [meta.costsId, taskId, ++lastNumber, inst.dueDate, amount],
        );
      }
      await db.query(
        `UPDATE emergency_result_costs
            SET has_first_payment = $1, installments_count = $2, installments_confirmed = FALSE
          WHERE id = $3`,
        [!!hasFirstPayment, lastNumber, meta.costsId],
      );
    const { rows: instRows } = await db.query(
      `SELECT id, installment_number AS "installmentNumber", due_date AS "dueDate", amount_syp AS "amountSyp"
         FROM emergency_installments WHERE costs_id = $1 AND confirmed = FALSE
         ORDER BY installment_number`,
      [meta.costsId],
    );
      if(instRows.length!==installments.length) throw new ResultValidationError('جدول الأقساط غير متطابق',409);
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
      installmentIds.push(...instRows.map(i=>Number(i.id)));
      usdRate=await snapshotMaintenanceUsdRate(db, Number(meta.costsId), instRows.map((r: any) => Number(r.id)), true);
      await recordMaintenanceInstallmentCharges(db, { taskId, taskType: meta.taskType, installmentIds: instRows.map((r: any) => Number(r.id)), recordedBy });
      // One collection task per installment, in the same queue as contract installments.
      const collection = await createInstallmentCollectionTasksForMaintenance(
        db, instRows.map((r: any) => Number(r.id)), recordedBy,
      );

    }
    const charge=installments.length?totalSyp:total;
    if(charge) await recordMaintenanceMovement(db,{...move,kind:'charge',attemptSyp:charge});
    const followUpTaskId=null;
      // A task without a request and without faults is judged by the decision alone.
      const faultsAllowRestore = async () => {
        const faults = await computeDerivedOutcome(taskId, db);
        return faults.outcome === 'fully_resolved' || (problemRequestId == null && faults.total === 0);
      };
      if (draft.costs.operationRestored === true && finalDecision === 'resolved' && !directWorkshopRetrievalResult
          && visitTaskId && recordedBy && meta.installedDeviceId && meta.taskType === 'emergency_maintenance'
          && await faultsAllowRestore()) {
        await confirmRestoredOperation(db, taskId, visitTaskId, meta.installedDeviceId, recordedBy);
      }

      // D2: the attempt journal, with what this save created that the task state does not show.
      const createdId = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? [Number(v)] : []);
      await writeMaintenanceJournal(db, {
        ...attemptOf(req), detail:{version:1,installmentIds,paymentType,usdRate,chargeRef,operational,links,follow,decision:finalDecision,refusal:draft.costs.refuseRemainder?closingNotes:null,parts:pCost,transport:tFee,assembly:aFee,discount:discAmt,total,paid:totalSyp},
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

    await issueTaskResultReceipt(db, resultId);
    const visitCompletion=await checkAndCompleteVisit(context.visitId,recordedBy,db);
    await db.query('COMMIT');
    return res.json({resultId,costsId,taskStatus:newTaskStatus,visitCompletion,nextPeriodicTask,supersededPeriodicTask,directWorkshopRetrieval:directWorkshopRetrievalResult});
  }catch(err:any){
    await db.query('ROLLBACK');
    if(err?.name==="VisitResultRevertError")return res.status(409).json({error:err.message});
    if(err instanceof ResultValidationError || err instanceof DeviceTaskEligibilityError || err instanceof FxRateMissingError || err instanceof MaintenanceInputError)
      return res.status(err.status??400).json({error:err.message});
    if(['40001','23505','40P01'].includes(err.code)) return res.status(409).json({error:'تغيرت البيانات أثناء الاعتماد، أعد تحميل الزيارة'});
    console.error('maintenance approval',err);
    return res.status(500).json({error:'تعذر اعتماد النتيجة'});
  }finally{db.release()}
});

router.get('/:taskId/deliveries',requirePermission(...MAINTENANCE_RESULT_READ_KEYS),requireMaintenanceTaskRead,async(req,res)=>{
  try{res.json(await mountableCustomerParts(pool,Number(req.params.taskId),false))}
  catch(err){console.error('customer parts for maintenance',err);res.status(500).json({error:'تعذر تحميل قطع الزبون'})}
});
router.get('/:taskId/parts', requirePermission(...MAINTENANCE_RESULT_READ_KEYS), requireMaintenanceTaskRead, async (req, res) => {
  try {
    res.json(await listTaskParts(pool, Number(req.params.taskId)));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});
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
export default router;
