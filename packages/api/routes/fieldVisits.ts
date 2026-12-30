import {allowsMaintenanceVisit} from '../policies/maintenanceResultPolicy.js';
import {inspectMaintenance,isMaintenance,MaintenanceReversalError} from '../services/maintenanceReversal.js';
import { buildClientSnapshot, canReadServiceCard } from '../lib/clientSnapshot.js';
import { Router } from 'express';
import pool from '../db.js';
import { runWithChangeContext } from '../auditContext.js';
import { resolveResultReason, ResultReasonError, useResultReason, type ResolvedResultReason } from '../services/resultReason.js';
import {
  getTeamReassignmentOptions,
  listVisitTeamChanges,
  reassignVisitTeam,
  TeamReassignmentError,
} from '../services/visitTeamReassignment.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permission.js';
import { authorize, resolveListAccessScope } from '../services/authorizationService.js';
import { loadClientSubject } from '../services/customerOwnership.js';
import { eligibleHrUserWithPermissionCondition } from '../services/assigneeEligibility.js';
import { HIDDEN_OPERATIONAL_TASK_TYPES, taskStatusLabel, taskTypeLabel, visitStatusLabel } from '@golden-crm/shared';
import type { AuthContext, VisitResultTaskType } from '@golden-crm/shared';
import {
  canEditFieldVisit,
  canViewFieldVisitOrOwn,
  getFieldVisitListAccessPlan,
} from '../policies/fieldVisitPolicy.js';
import { supervisorAlertAccessPlan } from '../policies/supervisorAlertPolicy.js';
import { checkAndCompleteVisit } from '../services/visitCompletion.js';
import { refuseNewWorkOnClosedTeam } from '../services/closedTeamGuard.js';
import {
  assertVisitEditable, finishVisitEditSession, loadRevertChain, loadVisitEditState, revertVisitTaskResult,
  VISIT_REVERTIBLE_TASK_TYPES, VisitResultRevertError,
} from '../services/visitResultRevert.js';
import { hasBlockingUndocumentedVisit } from '../services/visitEscalationJob.js';
import { applyDeviceActivationResult, applyDeviceCheckupResult, applyDeviceDeliveryResult, applyDeviceDemoResult, applyDeviceDisconnectionResult, applyDeviceInstallationResult, applyDeviceRetrievalResult, applyDeviceReturnResult, applyDeviceTransferResult, applyEmergencyMaintenanceLifecycleResult, applyGiftDeliveryResult, applyGoldenWarrantyOfferResult, applyGoldenWarrantyCardDeliveryResult, applyInstallmentCollectionResult, ResultValidationError } from '../services/visitTaskResultReflection.js';
import { GoldenWarrantyCardDeliveryError } from '../services/goldenWarrantyCardDelivery.js';
import { DeviceTaskEligibilityError } from '../services/deviceTaskEligibilityGuard.js';
import {
  buildClientLifecycleStatusSql,
  buildCustomerOwnershipSql,
  eligiblePersonalOwnerCondition,
  mapCustomerOwnership,
} from '../services/customerOwnership.js';
import { createInstantVisit, getInstantVisitOptions, BookingError } from '../services/visitBooking.js';
import { refreshVisitType } from '../services/visitClassification.js';
import { ReferralSheetCapacityError, setVisitSheetTarget } from '../services/referralSheetCapacity.js';
import { getOpenTaskLinkageIssue } from '../services/openTaskLinkagePolicy.js';
import { loadVisitMaintenanceFinance } from '../services/visitMaintenanceFinance.js';
import { attachReceivableUsdDues, getRateOn, getVisitCollectionDay } from '../services/fxRates.js';
import { loadTeamTypeCatalog } from '../services/daySchedule.js';
import { describeTeamSnapshot, describeTeamSnapshots, loadEmployeeNames, teamSnapshotEmployeeIds } from '../services/teamDisplay.js';
import { FINISHED_VISIT_STATUSES_SQL } from '../services/currentTaskLocation.js';
import { contactScope } from '../services/contactTabScope.js';

const router = Router();
router.use(requireAuth);

// Installed devices a visit touches, for the list cards. The device lives on the task:
// visit_tasks.device_id is only filled for migrated visits, new ones carry it on the
// source open_task — so read either.
const VISIT_DEVICES_SELECT = `
         (SELECT COALESCE(json_agg(json_build_object(
                   'id', d.id,
                   'serialNumber', COALESCE(d.serial_number, d.external_device_serial),
                   'modelName', COALESCE(d.device_model_name, d.external_device_name)
                 ) ORDER BY d.id), '[]'::json)
            FROM installed_devices d
           WHERE d.id IN (
             SELECT COALESCE(vtd.device_id, otd.device_id)
               FROM visit_tasks vtd
               LEFT JOIN open_tasks otd ON otd.id = vtd.source_open_task_id
              WHERE vtd.field_visit_id = fv.id
           )) AS "devices"`;

type VisitTaskResultApplier = (
  visitTaskId: number,
  body: any,
  performedByUserId: number,
) => Promise<any>;

export const VISIT_TASK_RESULT_APPLIERS = {
  device_demo: (taskId, body, userId) => applyDeviceDemoResult(taskId, body, userId),
  device_checkup: (taskId, body, userId) => applyDeviceCheckupResult(taskId, body, userId),
  device_delivery: (taskId, body, userId) => applyDeviceDeliveryResult(taskId, body, userId),
  device_installation: (taskId, body, userId) => applyDeviceInstallationResult(taskId, body, userId),
  device_activation: (taskId, body, userId) => applyDeviceActivationResult(taskId, body, userId),
  device_disconnection: (taskId, body, userId) => applyDeviceDisconnectionResult(taskId, body, userId),
  device_retrieval: (taskId, body, userId) => applyDeviceRetrievalResult(taskId, body, userId),
  device_return: (taskId, body, userId) => applyDeviceReturnResult(taskId, body, userId),
  device_transfer: (taskId, body, userId) => applyDeviceTransferResult(taskId, body, userId),
  emergency_maintenance: (taskId, body, userId) => applyEmergencyMaintenanceLifecycleResult(taskId, body, userId),
  periodic_maintenance: (taskId, body, userId) => applyEmergencyMaintenanceLifecycleResult(taskId, body, userId),
  golden_warranty_offer: (taskId, body, userId) => applyGoldenWarrantyOfferResult(taskId, body, userId),
  golden_warranty_card_delivery: (taskId, body, userId) => applyGoldenWarrantyCardDeliveryResult(taskId, body, userId),
  installment_collection: (taskId, body, userId) => applyInstallmentCollectionResult(taskId, body, userId),
  gift_delivery: (taskId, body, userId) => applyGiftDeliveryResult(taskId, body, userId),
} satisfies Record<VisitResultTaskType, VisitTaskResultApplier>;

function getAuthContext(req: any) {
  if (!req.authContext) throw new Error('AuthContext is required');
  return req.authContext as AuthContext;
}

function toPositiveInteger(value: unknown): number | null {
  const numeric = typeof value === 'string' ? Number(value) : value;
  return Number.isInteger(numeric) && (numeric as number) > 0 ? (numeric as number) : null;
}

async function getActorEmployeeId(authContext: AuthContext): Promise<number | null> {
  const { rows } = await pool.query(
    `SELECT employee_id AS "employeeId"
       FROM hr_users
      WHERE id = $1
        AND is_active = TRUE
      LIMIT 1`,
    [authContext.userId],
  );
  return toPositiveInteger(rows[0]?.employeeId);
}

async function canReadFieldVisitWorkspace(authContext: AuthContext, visit: any): Promise<boolean> {
  const actorEmployeeId = await getActorEmployeeId(authContext);
  return canViewFieldVisitOrOwn(authContext, visit, actorEmployeeId).allowed;
}

const VISIT_TEAM_SELECT = `SELECT branch_id, team_snapshot, reassigned_team_snapshot, reassigned_supervisor_id,
        reassigned_technician_id, reassigned_trainee_id FROM field_visits WHERE id = $1`;

/** Start, end, survey, names, pulls: the whole branch, or only the visits of the actor's own team. */
async function canEditVisit(
  authContext: AuthContext,
  visitId: number,
  db: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
): Promise<boolean> {
  const { rows: [visit] } = await db.query(VISIT_TEAM_SELECT, [visitId]);
  return visit != null && canEditFieldVisit(authContext, visit, await getActorEmployeeId(authContext)).allowed;
}

/** Side reads of a visit follow the same rule as the visit page itself. */
async function canReadVisitById(authContext: AuthContext, visitId: number): Promise<boolean> {
  const { rows: [visit] } = await pool.query(VISIT_TEAM_SELECT, [visitId]);
  return visit != null && canReadFieldVisitWorkspace(authContext, visit);
}

// Haversine distance in metres between two lat/lng points
function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

async function isActiveSystemListItem(
  db: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> },
  itemId: number,
  category: string,
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM system_lists
      WHERE id = $1 AND category = $2 AND is_active = TRUE
      LIMIT 1`,
    [itemId, category],
  );
  return rows.length > 0;
}

async function hasOpenTaskColumn(columnName: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'open_tasks'
          AND column_name = $1
     ) AS present`,
    [columnName],
  );
  return rows[0]?.present === true;
}

// Resolve visit source from client ownership + team_snapshot stored on field_visit
async function resolveVisitSource(visitId: number): Promise<{
  source_type: string;
  source_label: string;
  actor_employee_ids: number[];
} | null> {
  const { rows: fvRows } = await pool.query(
    `SELECT fv.client_id, fv.branch_id, fv.team_snapshot,
            b.name AS branch_name
     FROM field_visits fv
     JOIN clients c ON c.id = fv.client_id
     LEFT JOIN branches b ON b.id = fv.branch_id
     WHERE fv.id = $1`,
    [visitId],
  );
  if (!fvRows[0]) return null;

  const fv = fvRows[0];
  const teamSnap = fv.team_snapshot as any;

  // Check personal assignments
  const { rows: assignRows } = await pool.query(
    `SELECT u.id AS hr_user_id,
            u.name,
            u.employee_id,
            r.team_slot_type,
            COALESCE(r.display_name, u.role) AS role_display_name
     FROM client_assignments ca
     JOIN hr_users u ON u.id = ca.hr_user_id
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN employees e ON e.id = u.employee_id
     WHERE ca.client_id = $1
       AND ${eligiblePersonalOwnerCondition('u', 'r', 'e')}`,
    [fv.client_id],
  );

  // Personal owners stay through FOP/OP (2026-10-20); none → the branch.
  if (assignRows.length === 0) {
    return {
      source_type: fv.branch_id ? 'company_branch' : 'company_global',
      source_label: fv.branch_id
        ? `فرع: ${fv.branch_name ?? fv.branch_id}`
        : 'الشركة',
      actor_employee_ids: [],
    };
  }

  // Match assignments to team snapshot
  let hasSup = false;
  let hasTech = false;
  let hasEmployee = false;
  const actorIds: number[] = [];
  const labels: string[] = [];

  for (const a of assignRows) {
    actorIds.push(a.employee_id);
    if (a.team_slot_type === 'SUPERVISOR') {
      hasSup = true;
      labels.push(`مشرف: ${a.name}`);
    } else if (a.team_slot_type === 'TECHNICIAN') {
      hasTech = true;
      labels.push(`فني: ${a.name}`);
    } else {
      hasEmployee = true;
      labels.push(`${a.role_display_name ?? 'موظف'}: ${a.name}`);
    }
  }

  // Fall back to team_snapshot names if assignment list is empty
  if (labels.length === 0 && teamSnap) {
    if (teamSnap.supervisor?.name) labels.push(`مشرف: ${teamSnap.supervisor.name}`);
    if (teamSnap.technician?.name) labels.push(`فني: ${teamSnap.technician.name}`);
  }

  const sourceType = hasSup && hasTech
    ? 'both'
    : hasSup
      ? 'supervisor'
      : hasTech
        ? 'technician'
        : hasEmployee
          ? 'employee'
          : 'both';
  return {
    source_type: sourceType,
    source_label: labels.join(' + ') || 'غير محدد',
    actor_employee_ids: actorIds,
  };
}

// ─── GEO TRACKING ────────────────────────────────────────────────────────────

// POST /api/field-visits/:id/start
/**
 * @swagger
 * components:
 *   schemas:
 *     FieldVisit:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         visitType:
 *           type: string
 *         visitFamily:
 *           type: string
 *         status:
 *           type: string
 *         scheduledDate:
 *           type: string
 *         scheduledTime:
 *           type: string
 *         clientId:
 *           type: integer
 *         branchId:
 *           type: integer
 *         teamSnapshot:
 *           type: object
 *         customerSnapshot:
 *           type: object
 *         fieldNotes:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *     VisitGeoLog:
 *       type: object
 *       properties:
 *         visit_id:
 *           type: integer
 *         actual_start_time:
 *           type: string
 *           format: date-time
 *         actual_start_lat:
 *           type: number
 *         actual_start_lng:
 *           type: number
 *         actual_start_accuracy:
 *           type: number
 *         actual_end_time:
 *           type: string
 *           format: date-time
 *         actual_end_lat:
 *           type: number
 *         actual_end_lng:
 *           type: number
 *         actual_end_accuracy:
 *           type: number
 *         duration_minutes:
 *           type: integer
 *         distance_meters:
 *           type: number
 *         location_missing:
 *           type: boolean
 *     VisitSource:
 *       type: object
 *       properties:
 *         visit_id:
 *           type: integer
 *         source_type:
 *           type: string
 *         source_label:
 *           type: string
 *         actor_employee_ids:
 *           type: array
 *           items:
 *             type: integer
 *     VisitNameCollection:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         visit_task_id:
 *           type: integer
 *         client_id:
 *           type: integer
 *         proposed_count:
 *           type: integer
 *         actual_count:
 *           type: integer
 *         referral_sheet_id:
 *           type: integer
 *         status:
 *           type: string
 *         notes:
 *           type: string
 *     DirectSuggestion:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         visit_task_id:
 *           type: integer
 *         client_id:
 *           type: integer
 *         name:
 *           type: string
 *         phone:
 *           type: string
 *         is_direct:
 *           type: boolean
 *         notes:
 *           type: string
 */

/**
 * @swagger
 * /api/field-visits/{id}/start:
 *   post:
 *     tags: [Field Visits]
 *     summary: Start a field visit
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Field Visit ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               lat:
 *                 type: number
 *               lng:
 *                 type: number
 *               accuracy:
 *                 type: number
 *     responses:
 *       200:
 *         description: Start recorded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 geo:
 *                   $ref: '#/components/schemas/VisitGeoLog'
 *       400:
 *         description: Invalid visit ID
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Visit not found
 *       500:
 *         description: Server error
 */
// DEC-011: field-initiated instant visit — created already in_progress for a
// customer in the team's branch + today's route zones. Starts empty (tasks via
// the pull flow, DEC-010). Guards (branch/zone/cooldown/D18) live in the service.
router.get('/instant/options', requirePermission('field_visits.create_instant'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    if (authContext.userId == null) {
      return res.status(401).json({ error: 'مستخدم غير معروف' });
    }
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const result = await getInstantVisitOptions(authContext.userId, search);
    return res.json(result);
  } catch (err: any) {
    if (err instanceof BookingError) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: 'INSTANT_VISIT_UNAVAILABLE',
      });
    }
    console.error('[field-visits] GET /instant/options error:', err);
    return res.status(500).json({ error: 'فشل تحميل الزبائن المؤهلين للزيارة الفورية' });
  }
});

router.post('/instant', requirePermission('field_visits.create_instant'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const clientId = Number(req.body?.clientId);
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ error: 'clientId مطلوب' });
    }
    if (authContext.userId == null) {
      return res.status(401).json({ error: 'مستخدم غير معروف' });
    }
    const result = await createInstantVisit({
      performedByUserId: authContext.userId,
      clientId,
      lat: req.body?.lat != null ? Number(req.body.lat) : null,
      lng: req.body?.lng != null ? Number(req.body.lng) : null,
      accuracy: req.body?.accuracy != null ? Number(req.body.accuracy) : null,
      locationMissingReasonId: Number(req.body?.locationMissingReasonId) || null,
    });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof BookingError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[field-visits] POST /instant error:', err);
    return res.status(500).json({ error: 'فشل إنشاء الزيارة الفورية' });
  }
});

router.post('/:id/start', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    const { rows: fvRows } = await pool.query(
      'SELECT id, branch_id, status, team_responsible_user_id FROM field_visits WHERE id = $1',
      [visitId],
    );
    if (!fvRows[0]) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canEditVisit(authContext, visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    if (fvRows[0].status !== 'scheduled') {
      return res.status(409).json({ error: 'يمكن بدء الزيارة فقط عندما تكون بحالة مجدولة.' });
    }

    // DEC-006 D38 L2: a technician with an undocumented visit older than L2 hours
    // is barred from starting new visits. They must close out the previous one first.
    if (authContext.userId != null) {
      const block = await hasBlockingUndocumentedVisit(authContext.userId);
      if (block.blocked) {
        return res.status(409).json({
          error: `لا يمكن بدء زيارة جديدة — لديك زيارة #${block.visitId} بدأت منذ ${block.hoursSinceStart} ساعة بدون توثيق. وثّق نتيجتها أولاً.`,
          blockingVisitId: block.visitId,
        });
      }
    }

    const lat = req.body?.lat != null ? Number(req.body.lat) : null;
    const lng = req.body?.lng != null ? Number(req.body.lng) : null;
    const accuracy = req.body?.accuracy != null ? Number(req.body.accuracy) : null;
    const locationMissingReasonId = Number(req.body?.locationMissingReasonId) || null;
    const locationMissing = lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng);

    // DEC-004 D17: when location_missing, a reason from system_lists is required.
    if (locationMissing && (!locationMissingReasonId || locationMissingReasonId <= 0)) {
      return res.status(400).json({
        error: 'GPS غير متاح — يجب اختيار سبب من القائمة (locationMissingReasonId).',
      });
    }
    if (locationMissing && !await isActiveSystemListItem(pool, locationMissingReasonId!, 'location_missing_reasons')) {
      return res.status(400).json({ error: 'سبب غياب GPS غير صالح أو غير فعال.' });
    }

    const now = new Date();

    const startDb = await pool.connect();
    try {
      await startDb.query('BEGIN');
      // Serialize start with removing a scheduled task during office collection.
      const started = await startDb.query(
        `UPDATE field_visits SET status = 'in_progress', updated_at = NOW()
          WHERE id = $1 AND status = 'scheduled' RETURNING id`,
        [visitId],
      );
      if (!started.rowCount) {
        await startDb.query('ROLLBACK');
        return res.status(409).json({ error: 'تغيّرت حالة الزيارة ولم تعد مجدولة.' });
      }
      await startDb.query(
      `INSERT INTO visit_geo_logs (visit_id, actual_start_time, actual_start_lat, actual_start_lng,
         actual_start_accuracy, location_missing, location_missing_reason, started_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
       ON CONFLICT (visit_id) DO UPDATE SET
         actual_start_time       = EXCLUDED.actual_start_time,
         actual_start_lat        = EXCLUDED.actual_start_lat,
         actual_start_lng        = EXCLUDED.actual_start_lng,
         actual_start_accuracy   = EXCLUDED.actual_start_accuracy,
         location_missing        = EXCLUDED.location_missing,
         location_missing_reason = COALESCE(EXCLUDED.location_missing_reason, visit_geo_logs.location_missing_reason),
         started_by              = COALESCE(EXCLUDED.started_by, visit_geo_logs.started_by),
         updated_at              = NOW()`,
      [
        visitId,
        now,
        locationMissing ? null : lat,
        locationMissing ? null : lng,
        accuracy && Number.isFinite(accuracy) ? Math.round(accuracy) : null,
        locationMissing,
        locationMissing ? locationMissingReasonId : null,
        authContext.userId ?? null,
      ],
    );

    await startDb.query(
      `UPDATE visit_scheduled_alerts SET resolved_at = NOW()
        WHERE visit_id = $1 AND resolved_at IS NULL`,
      [visitId],
    );

    // Propagate to linked open_tasks: scheduled → in_execution so the
    // group page derives the correct phase (execution, not planning).
    await startDb.query(
      `UPDATE open_tasks SET status = 'in_execution', updated_at = NOW()
         WHERE id IN (
           SELECT source_open_task_id FROM visit_tasks
            WHERE field_visit_id = $1 AND status = 'pending' AND source_open_task_id IS NOT NULL
         )
           AND status IN ('scheduled', 'waiting_execution')`,
      [visitId],
    );
      await startDb.query('COMMIT');
    } catch (error) {
      await startDb.query('ROLLBACK');
      throw error;
    } finally {
      startDb.release();
    }

    // Auto-create visit_source if not yet present
    const src = await resolveVisitSource(visitId);
    if (src) {
      await pool.query(
        `INSERT INTO visit_sources (visit_id, source_type, source_label, actor_employee_ids)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (visit_id) DO NOTHING`,
        [visitId, src.source_type, src.source_label, src.actor_employee_ids],
      );
    }

    const { rows: geoRows } = await pool.query(
      'SELECT * FROM visit_geo_logs WHERE visit_id = $1',
      [visitId],
    );
    res.json({ success: true, geo: geoRows[0] ?? null });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/start error:', err);
    res.status(500).json({ error: 'فشل في تسجيل بداية الزيارة' });
  }
});

// POST /api/field-visits/:id/end
/**
 * @swagger
 * /api/field-visits/{id}/end:
 *   post:
 *     tags: [Field Visits]
 *     summary: End a field visit
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Field Visit ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               lat:
 *                 type: number
 *               lng:
 *                 type: number
 *               accuracy:
 *                 type: number
 *     responses:
 *       200:
 *         description: End recorded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 geo:
 *                   $ref: '#/components/schemas/VisitGeoLog'
 *       400:
 *         description: Invalid visit ID
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Visit not found
 *       500:
 *         description: Server error
 */
router.post('/:id/end', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    const { rows: fvRows } = await pool.query(
      'SELECT id, branch_id, status, team_responsible_user_id FROM field_visits WHERE id = $1',
      [visitId],
    );
    if (!fvRows[0]) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canEditVisit(authContext, visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    if (fvRows[0].status !== 'in_progress') {
      return res.status(409).json({ error: 'يمكن إنهاء الزيارة فقط عندما تكون قيد التنفيذ.' });
    }

    const lat = req.body?.lat != null ? Number(req.body.lat) : null;
    const lng = req.body?.lng != null ? Number(req.body.lng) : null;
    const accuracy = req.body?.accuracy != null ? Number(req.body.accuracy) : null;
    const locationMissingReasonId = Number(req.body?.locationMissingReasonId) || null;
    const locationMissing = lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng);

    if (locationMissing && (!locationMissingReasonId || locationMissingReasonId <= 0)) {
      return res.status(400).json({
        error: 'GPS غير متاح — يجب اختيار سبب من القائمة (locationMissingReasonId).',
      });
    }
    if (locationMissing && !await isActiveSystemListItem(pool, locationMissingReasonId!, 'location_missing_reasons')) {
      return res.status(400).json({ error: 'سبب غياب GPS غير صالح أو غير فعال.' });
    }

    const now = new Date();

    // Fetch existing geo log for duration/distance computation
    const { rows: geoRows } = await pool.query(
      'SELECT actual_start_time, actual_start_lat, actual_start_lng FROM visit_geo_logs WHERE visit_id = $1',
      [visitId],
    );
    const existing = geoRows[0];

    let durationMinutes: number | null = null;
    let distanceMeters: number | null = null;

    if (existing?.actual_start_time) {
      const startMs = new Date(existing.actual_start_time).getTime();
      durationMinutes = Math.round((now.getTime() - startMs) / 60000);
    }

    if (!locationMissing && existing?.actual_start_lat != null && existing?.actual_start_lng != null) {
      distanceMeters = haversineMeters(
        Number(existing.actual_start_lat), Number(existing.actual_start_lng),
        lat!, lng!,
      );
    }

    await pool.query(
      `INSERT INTO visit_geo_logs (visit_id, actual_end_time, actual_end_lat, actual_end_lng,
         actual_end_accuracy, duration_minutes, distance_meters, location_missing, location_missing_reason, ended_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
       ON CONFLICT (visit_id) DO UPDATE SET
         actual_end_time         = EXCLUDED.actual_end_time,
         actual_end_lat          = EXCLUDED.actual_end_lat,
         actual_end_lng          = EXCLUDED.actual_end_lng,
         actual_end_accuracy     = EXCLUDED.actual_end_accuracy,
         duration_minutes        = EXCLUDED.duration_minutes,
         distance_meters         = EXCLUDED.distance_meters,
         location_missing        = visit_geo_logs.location_missing OR EXCLUDED.location_missing,
         location_missing_reason = COALESCE(EXCLUDED.location_missing_reason, visit_geo_logs.location_missing_reason),
         ended_by                = COALESCE(EXCLUDED.ended_by, visit_geo_logs.ended_by),
         updated_at              = NOW()`,
      [
        visitId,
        now,
        locationMissing ? null : lat,
        locationMissing ? null : lng,
        accuracy && Number.isFinite(accuracy) ? Math.round(accuracy) : null,
        durationMinutes,
        distanceMeters,
        locationMissing,
        locationMissing ? locationMissingReasonId : null,
        authContext.userId ?? null,
      ],
    );

    await pool.query(
      `UPDATE field_visits SET status = 'ended', updated_at = NOW()
       WHERE id = $1 AND status = 'in_progress'`,
      [visitId],
    );

    // Propagate to linked open_tasks: in_execution → ended.
    // (completed/closed/cancelled are reached only after result is recorded.)
    await pool.query(
      `UPDATE open_tasks SET status = 'ended', updated_at = NOW()
         WHERE id IN (
           SELECT source_open_task_id FROM visit_tasks
            WHERE field_visit_id = $1 AND source_open_task_id IS NOT NULL
         )
           AND status = 'in_execution'`,
      [visitId],
    );

    // DEC-007: completion is calculated, never a separate field action. If
    // documentation was already finished during in_progress, ending the visit
    // now promotes it immediately; otherwise later result/survey saves do it.
    const completion = await checkAndCompleteVisit(visitId, authContext.userId ?? null);

    const { rows: updatedGeoRows } = await pool.query(
      'SELECT * FROM visit_geo_logs WHERE visit_id = $1',
      [visitId],
    );
    res.json({ success: true, geo: updatedGeoRows[0] ?? null, completed: completion.completed });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/end error:', err);
    res.status(500).json({ error: 'فشل في تسجيل نهاية الزيارة' });
  }
});

// DEC-004 D8/D10: cancellation exists only before execution. Visit-task rows
// stay as attempt history; their open tasks return to the waiting phase.
router.post('/:id/cancel', requirePermission('field_visits.edit'), async (req, res) => {
  const authContext = getAuthContext(req);
  const visitId = Number(req.params.id);
  const cancellationReasonId = Number(req.body?.cancellationReasonId);
  const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() || null : null;
  if (!Number.isInteger(visitId) || visitId <= 0) {
    return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
  }
  if (!Number.isInteger(cancellationReasonId) || cancellationReasonId <= 0) {
    return res.status(400).json({ error: 'سبب إلغاء الزيارة مطلوب.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, branch_id, status, team_responsible_user_id
         FROM field_visits WHERE id = $1 FOR UPDATE`,
      [visitId],
    );
    const visit = rows[0];
    if (!visit) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الزيارة غير موجودة' });
    }
    if (!(await canEditVisit(authContext, visitId, client))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    if (visit.status !== 'scheduled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'يمكن إلغاء الزيارة فقط قبل بدء التنفيذ.' });
    }
    if (!await isActiveSystemListItem(client, cancellationReasonId, 'visit_cancellation_reasons')) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'سبب إلغاء الزيارة غير صالح أو غير فعال.' });
    }

    await client.query(
      `UPDATE open_tasks ot
          SET status = COALESCE(ot.last_waiting_status, 'open'), updated_at = NOW()
        WHERE ot.id IN (
          SELECT vt.source_open_task_id FROM visit_tasks vt
           WHERE vt.field_visit_id = $1 AND vt.source_open_task_id IS NOT NULL
        )
          AND ot.status IN ('assigned', 'in_scheduling', 'scheduled', 'waiting_execution')`,
      [visitId],
    );
    await client.query(
      `UPDATE visit_tasks SET status = 'cancelled', updated_at = NOW()
        WHERE field_visit_id = $1 AND status = 'pending'`,
      [visitId],
    );
    await client.query(
      `UPDATE field_visits
          SET status = 'cancelled', cancellation_reason_id = $2,
              cancellation_notes = $3, updated_at = NOW()
        WHERE id = $1`,
      [visitId, cancellationReasonId, notes],
    );
    await client.query(
      `UPDATE visit_scheduled_alerts SET resolved_at = NOW()
        WHERE visit_id = $1 AND resolved_at IS NULL`,
      [visitId],
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'cancelled' });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('[field-visits] POST /:id/cancel error:', err);
    return res.status(500).json({ error: err?.message ?? 'فشل إلغاء الزيارة' });
  } finally {
    client.release();
  }
});

// ── «الفريق الرديف»: replace part or all of a scheduled visit's crew (migration 478) ──

// GET /api/field-visits/:id/reassign-team/options
router.get('/:id/reassign-team/options', requirePermission('field_visits.reassign_team'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = toPositiveInteger(req.params.id);
    if (!visitId) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const { rows } = await pool.query('SELECT branch_id FROM field_visits WHERE id = $1', [visitId]);
    if (rows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!authorize(authContext, { permission: 'field_visits.reassign_team', branchId: rows[0].branch_id }).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية تغيير فريق زيارات هذا الفرع.' });
    }
    return res.json(await getTeamReassignmentOptions(visitId));
  } catch (err: any) {
    if (err instanceof TeamReassignmentError) return res.status(err.statusCode).json({ error: err.message });
    console.error('[field-visits] GET /:id/reassign-team/options error:', err);
    return res.status(500).json({ error: 'فشل تحميل خيارات تغيير الفريق' });
  }
});

// POST /api/field-visits/:id/reassign-team
// body: { slots: { <slotKey>: employeeId[] }, teamKey?, reasonId, note? }
// (legacy: supervisorEmployeeId / technicianEmployeeId instead of slots).
// The body is the full travelling crew wanted; members not replaced are sent unchanged.
router.post('/:id/reassign-team', requirePermission('field_visits.reassign_team'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = toPositiveInteger(req.params.id);
    if (!visitId) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const body = req.body ?? {};
    const reasonId = toPositiveInteger(body.reasonId);
    if (!reasonId) return res.status(400).json({ error: 'سبب تغيير الفريق مطلوب.' });

    const slots = body.slots && typeof body.slots === 'object' && !Array.isArray(body.slots)
      ? body.slots as Record<string, number[]>
      : null;
    const result = await reassignVisitTeam({
      visitId,
      slots,
      members: {
        supervisor: toPositiveInteger(body.supervisorEmployeeId),
        technician: toPositiveInteger(body.technicianEmployeeId),
        trainee: toPositiveInteger(body.traineeEmployeeId),
      },
      teamKey: typeof body.teamKey === 'string' ? body.teamKey : null,
      reasonId,
      note: typeof body.note === 'string' ? body.note : null,
      actorUserId: authContext.userId,
      canReassignInBranch: (branchId) =>
        authorize(authContext, { permission: 'field_visits.reassign_team', branchId }).allowed,
    });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof TeamReassignmentError) return res.status(err.statusCode).json({ error: err.message });
    console.error('[field-visits] POST /:id/reassign-team error:', err);
    return res.status(500).json({ error: 'فشل تغيير فريق الزيارة' });
  }
});

// GET /api/field-visits/:id/geo
/**
 * @swagger
 * /api/field-visits/{id}/geo:
 *   get:
 *     tags: [Field Visits]
 *     summary: Get geo log for a field visit
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Field Visit ID
 *     responses:
 *       200:
 *         description: Geo log retrieved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/VisitGeoLog'
 *       400:
 *         description: Invalid visit ID
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/:id/geo', requirePermission('field_visits.view'), async (req, res) => {
  try {
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    if (!(await canReadVisitById(getAuthContext(req), visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    const { rows } = await pool.query(
      'SELECT * FROM visit_geo_logs WHERE visit_id = $1',
      [visitId],
    );
    res.json(rows[0] ?? null);
  } catch (err: any) {
    console.error('[field-visits] GET /:id/geo error:', err);
    res.status(500).json({ error: 'فشل في تحميل بيانات الموقع' });
  }
});

// ─── VISIT SOURCE ─────────────────────────────────────────────────────────────

// GET /api/field-visits/:id/source
/**
 * @swagger
 * /api/field-visits/{id}/source:
 *   get:
 *     tags: [Field Visits]
 *     summary: Get source info for a field visit
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Field Visit ID
 *     responses:
 *       200:
 *         description: Visit source retrieved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/VisitSource'
 *       400:
 *         description: Invalid visit ID
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Visit not found
 *       500:
 *         description: Server error
 */
router.get('/:id/source', requirePermission('field_visits.view'), async (req, res) => {
  try {
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    if (!(await canReadVisitById(getAuthContext(req), visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }

    // Return cached record if exists
    const { rows: cached } = await pool.query(
      'SELECT * FROM visit_sources WHERE visit_id = $1',
      [visitId],
    );
    if (cached[0]) return res.json(cached[0]);

    // Lazily create
    const src = await resolveVisitSource(visitId);
    if (!src) return res.status(404).json({ error: 'الزيارة غير موجودة' });

    const { rows: inserted } = await pool.query(
      `INSERT INTO visit_sources (visit_id, source_type, source_label, actor_employee_ids)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (visit_id) DO UPDATE SET
         source_type = EXCLUDED.source_type,
         source_label = EXCLUDED.source_label,
         actor_employee_ids = EXCLUDED.actor_employee_ids
       RETURNING *`,
      [visitId, src.source_type, src.source_label, src.actor_employee_ids],
    );
    res.json(inserted[0]);
  } catch (err: any) {
    console.error('[field-visits] GET /:id/source error:', err);
    res.status(500).json({ error: 'فشل في تحميل مصدر الزيارة' });
  }
});

// ─── LIST ─────────────────────────────────────────────────────────────────────

// GET /api/field-visits/?clientId=X  — visits for a specific client
// GET /api/field-visits/?date=YYYY-MM-DD  — visits for a specific date
/**
 * @swagger
 * /api/field-visits:
 *   get:
 *     tags: [Field Visits]
 *     summary: Retrieve a list of field visits
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: query
 *         name: clientId
 *         schema:
 *           type: integer
 *         description: Filter by client ID
 *       - in: query
 *         name: date
 *         schema:
 *           type: string
 *         description: Filter by date (YYYY-MM-DD)
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         description: Optional branch ID filter
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Optional search query
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         description: Optional page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         description: Optional page size limit
 *     responses:
 *       200:
 *         description: List of field visits retrieved
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/FieldVisit'
 *       400:
 *         description: Must specify clientId or date
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/', requirePermission('clients.visits.view', 'field_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const clientId = req.query.clientId ? Number(req.query.clientId) : null;
    const date = typeof req.query.date === 'string' ? req.query.date : null;
    const branchId = req.query.branchId ? Number(req.query.branchId) : null;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const visitType = typeof req.query.visitType === 'string' ? req.query.visitType : null;
    const taskType = typeof req.query.taskType === 'string' ? req.query.taskType : null;
    const mineOnly = req.query.mineOnly === 'true';

    if (clientId === null && date === null) {
      return res.status(400).json({ error: 'يجب تحديد clientId أو date' });
    }

    if (clientId === null && !authorize(authContext as any, { permission: 'field_visits.view' }).allowed) {
      return res.status(403).json({ error: 'غير مسموح' });
    }

    // From a call-list contact: the list's own branch, whatever the client's branch.
    const scope = await contactScope(req, res, clientId ?? 0, ['clients.visits.view', 'field_visits.view']);
    if (scope === false) return;

    let employeeId: number | null = null;
    if (mineOnly) {
      const { rows: userRows } = await pool.query(
        `SELECT employee_id FROM hr_users WHERE id = $1 AND is_active = TRUE`,
        [authContext.userId],
      );
      const rawId = userRows[0]?.employee_id;
      employeeId = Number.isInteger(rawId) && rawId > 0 ? rawId : null;
    }

    const conditions: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (clientId !== null) {
      conditions.push(`fv.client_id = $${idx++}`);
      params.push(clientId);
    }
    if (date !== null) {
      conditions.push(`fv.scheduled_date = $${idx++}`);
      params.push(date);
    }
    if (status !== null) {
      conditions.push(`fv.status = $${idx++}`);
      params.push(status);
    }
    if (visitType !== null) {
      conditions.push(`fv.visit_type = $${idx++}`);
      params.push(visitType);
    }
    if (taskType !== null) {
      conditions.push(`EXISTS (
        SELECT 1 FROM visit_tasks vt_filter
        WHERE vt_filter.field_visit_id = fv.id
          AND vt_filter.task_type = $${idx++}
      )`);
      params.push(taskType);
    }
    // Branch predicate from grant scope: GLOBAL (or super-admin) sees every
    // branch, optionally narrowed by ?branchId; any narrower grant is confined
    // to the union of the actor's effective branch assignments.
    let fvPlan = getFieldVisitListAccessPlan(authContext);
    // The client file has its own key: without field_visits.view it still lists
    // this client's visits, an ASSIGNED grant only for the actor's own clients.
    if (!scope && clientId !== null && fvPlan.scope === 'NONE') {
      const filePlan = resolveListAccessScope(authContext, 'clients.visits.view');
      const own = filePlan.scope !== 'ASSIGNED'
        || (await loadClientSubject(clientId))?.assignedUserIds.includes(authContext.userId) === true;
      if (filePlan.scope === 'NONE' || !own) return res.json([]);
      fvPlan = filePlan;
    }
    if (scope) {
      conditions.push(`fv.branch_id = $${idx++}`);
      params.push(scope.branchId);
    } else if (fvPlan.scope === 'GLOBAL') {
      if (branchId !== null) {
        conditions.push(`fv.branch_id = $${idx++}`);
        params.push(branchId);
      }
    } else if (fvPlan.allowedBranchIds.length > 0) {
      const branchFilter = branchId !== null && fvPlan.allowedBranchIds.includes(branchId)
        ? [branchId]
        : fvPlan.allowedBranchIds;
      conditions.push(`fv.branch_id = ANY($${idx++}::int[])`);
      params.push(branchFilter);
    } else {
      return res.json([]);
    }
    if (mineOnly && employeeId != null) {
      // DEC-026: a member of any travelling slot of the team that goes (migr 507).
      conditions.push(`${idx++} = ANY(public.field_visit_member_ids(fv.team_snapshot, fv.reassigned_supervisor_id,
          fv.reassigned_technician_id, fv.reassigned_trainee_id, fv.reassigned_team_snapshot))`);
      params.push(employeeId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT
         fv.id,
         fv.visit_type AS "visitType",
         fv.visit_family AS "visitFamily",
         fv.status,
         -- DEC-023 D6: an open result-edit session.
         EXISTS (SELECT 1 FROM field_visit_edit_sessions es
                  WHERE es.field_visit_id = fv.id AND es.finished_at IS NULL) AS "inEditMode",
         fv.scheduled_date AS "scheduledDate",
         fv.scheduled_time AS "scheduledTime",
         fv.client_id AS "clientId",
         fv.branch_id AS "branchId",
         fv.team_snapshot AS "teamSnapshot",
         fv.reassigned_team_snapshot AS "reassignedTeamSnapshot",
         -- Resolved team (DEC-007 D47): combines names from team_snapshot IDs
         -- with reassignment overrides. teamName is "فريق + اسم المسؤول" -
         -- supervisor for standard teams, technician for emergency.
         jsonb_build_object(
           'supervisor', CASE
             WHEN COALESCE(fv.reassigned_supervisor_id, NULLIF((fv.team_snapshot->>'supervisorEmployeeId')::text, '')::int) IS NOT NULL
               THEN jsonb_build_object(
                 'id',   COALESCE(fv.reassigned_supervisor_id, NULLIF((fv.team_snapshot->>'supervisorEmployeeId')::text, '')::int),
                 'name', team_lookup.supervisor_name
               )
             ELSE NULL
           END,
           'technician', CASE
             WHEN COALESCE(fv.reassigned_technician_id, NULLIF((fv.team_snapshot->>'technicianEmployeeId')::text, '')::int) IS NOT NULL
               THEN jsonb_build_object(
                 'id',   COALESCE(fv.reassigned_technician_id, NULLIF((fv.team_snapshot->>'technicianEmployeeId')::text, '')::int),
                 'name', team_lookup.technician_name
               )
             ELSE NULL
           END,
           'trainee', CASE
             WHEN COALESCE(fv.reassigned_trainee_id, NULLIF((fv.team_snapshot->>'traineeEmployeeId')::text, '')::int) IS NOT NULL
               THEN jsonb_build_object(
                 'id',   COALESCE(fv.reassigned_trainee_id, NULLIF((fv.team_snapshot->>'traineeEmployeeId')::text, '')::int),
                 'name', team_lookup.trainee_name
               )
             ELSE NULL
           END,
           'teamName', CASE
             WHEN team_lookup.supervisor_name IS NOT NULL THEN 'فريق ' || team_lookup.supervisor_name
             WHEN team_lookup.technician_name IS NOT NULL THEN 'فريق ' || team_lookup.technician_name
             ELSE NULL
           END,
           'reassigned', (fv.reassigned_supervisor_id IS NOT NULL OR fv.reassigned_technician_id IS NOT NULL OR fv.reassigned_trainee_id IS NOT NULL)
         ) AS "team",
         fv.customer_snapshot AS "customerSnapshot",
         fv.field_notes AS "fieldNotes",
         fv.origin_type AS "originType",
         fv.origin_id AS "originId",
         fv.created_at AS "createdAt",
         fv.updated_at AS "updatedAt",
         c.name AS "clientName",
         c.mobile AS "clientMobile",
         c.gender AS "clientGender",
         c.data_quality AS "clientDataQuality",
         ${buildClientLifecycleStatusSql('c')} AS "clientClassification",
         b.name AS "branchName",
         CASE
           WHEN neigh.id IS NOT NULL AND neigh.level = 4 AND neigh_parent.id IS NOT NULL
             THEN neigh_parent.name || ' — ' || neigh.name
           WHEN neigh.id IS NOT NULL AND neigh.level = 3 AND district.id IS NOT NULL
             THEN district.name || ' — ' || neigh.name
           WHEN neigh.id IS NOT NULL
             THEN neigh.name
           WHEN district.id IS NOT NULL
             THEN district.name
           ELSE NULL
         END AS "addressShort",
         ownership."ownerType" AS "ownershipOwnerType",
         ownership."ownerLabel" AS "ownershipOwnerLabel",
         '[]'::json AS "ownershipPersonalAssignments",
         ownership."companyOwnershipScope" AS "ownershipCompanyOwnershipScope",
         ownership."effectiveOwnershipReason" AS "ownershipEffectiveOwnershipReason",
         -- Same rule as readVisitCompletionGuards: a task released by a
         -- revert (cancelled, no live result) left the visit (DEC-023 D4).
         COUNT(DISTINCT vt.id) FILTER (WHERE NOT (vt.status = 'cancelled' AND vtr.id IS NULL))::int AS "taskCount",
         COUNT(DISTINCT vtr.id) FILTER (WHERE vtr.final_decision IS NOT NULL)::int AS "documentedTaskCount",
         COALESCE(
           json_agg(DISTINCT jsonb_build_object('taskType', vt.task_type, 'taskFamily', vt.task_family, 'status', vt.status))
             FILTER (WHERE vt.id IS NOT NULL),
           '[]'::json
         ) AS "tasksSummary",
         ${VISIT_DEVICES_SELECT},
         (vs.id IS NOT NULL) AS "hasSurvey",
         COALESCE(vs.is_skipped, FALSE) AS "surveySkipped",
         (rs.id IS NOT NULL) AS "hasReferralSheet",
         vgl.actual_start_time AS "actualStartTime",
         vgl.actual_end_time AS "actualEndTime",
         vgl.location_missing AS "locationMissing",
         COALESCE(
           ARRAY_AGG(DISTINCT vea.tier) FILTER (WHERE vea.tier IS NOT NULL),
           ARRAY[]::int[]
         ) AS "escalationTiers"
       FROM field_visits fv
       JOIN clients c ON c.id = fv.client_id
       LEFT JOIN branches b ON b.id = fv.branch_id
       -- Client-address decision 5: a finished visit shows the place saved
       -- with its booking; an open one shows the client's current place.
       LEFT JOIN geo_units neigh ON neigh.id = COALESCE(
         (SELECT ct_saved.work_location_geo_unit_id FROM contact_targets ct_saved
                  WHERE ct_saved.latest_visit_id = fv.id AND fv.status IN (${FINISHED_VISIT_STATUSES_SQL})
                  ORDER BY ct_saved.id DESC LIMIT 1),
         CASE
           WHEN NULLIF(c.neighborhood::text, '') ~ '^[0-9]+$' THEN c.neighborhood::int
           ELSE NULL
         END)
       LEFT JOIN geo_units neigh_parent ON neigh_parent.id = neigh.parent_id
       LEFT JOIN geo_units district ON district.id = CASE
         WHEN NULLIF(c.district::text, '') ~ '^[0-9]+$' THEN c.district::int
         ELSE NULL
       END
       ${buildCustomerOwnershipSql({ clientAlias: 'c', branchNameExpression: 'b.name' })}
       LEFT JOIN visit_tasks vt ON vt.field_visit_id = fv.id
       LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
       LEFT JOIN visit_surveys vs ON vs.field_visit_id = fv.id
       LEFT JOIN referral_sheets rs ON rs.field_visit_id = fv.id
       LEFT JOIN visit_geo_logs vgl ON vgl.visit_id = fv.id
       LEFT JOIN visit_escalation_alerts vea ON vea.visit_id = fv.id
       LEFT JOIN LATERAL (
         SELECT
           sup.name   AS supervisor_name,
           tech.name  AS technician_name,
           train.name AS trainee_name
         FROM (SELECT 1) _
         LEFT JOIN employees sup   ON sup.id   = COALESCE(fv.reassigned_supervisor_id, NULLIF((fv.team_snapshot->>'supervisorEmployeeId')::text, '')::int)
         LEFT JOIN employees tech  ON tech.id  = COALESCE(fv.reassigned_technician_id, NULLIF((fv.team_snapshot->>'technicianEmployeeId')::text, '')::int)
         LEFT JOIN employees train ON train.id = COALESCE(fv.reassigned_trainee_id, NULLIF((fv.team_snapshot->>'traineeEmployeeId')::text, '')::int)
       ) team_lookup ON TRUE
       ${where}
       GROUP BY fv.id, c.id, b.name, neigh.id, neigh.name, neigh.level, neigh_parent.id, neigh_parent.name,
                district.id, district.name, ownership."ownerType", ownership."ownerLabel",
                ownership."companyOwnershipScope", ownership."effectiveOwnershipReason", vs.id, vs.is_skipped, rs.id,
                vgl.actual_start_time, vgl.actual_end_time, vgl.location_missing,
                team_lookup.supervisor_name, team_lookup.technician_name, team_lookup.trainee_name
       ORDER BY fv.scheduled_date DESC, fv.scheduled_time ASC, fv.created_at DESC`,
      params,
    );
    // DEC-026: the team that goes, by its own slots (teamDisplay.ts).
    const teamViews = await describeTeamSnapshots(rows.map((row: any) => row.reassignedTeamSnapshot ?? row.teamSnapshot));
    return res.json(rows.map((row: any, i: number) => ({ ...row, teamView: teamViews[i], ownership: mapCustomerOwnership(row) })));
  } catch (err: any) {
    console.error('[field-visits] GET / error:', err);
    res.status(500).json({ error: 'فشل في تحميل الزيارات' });
  }
});

/**
 * Standalone "زياراتي" — the field member's OWN visits, i.e. visits whose assigned
 * team includes them (reassignment override OR team_snapshot). Gated by the dedicated
 * `field_visits.my_visits.view` permission (ASSIGNED-only, migration 302); on top of
 * that the team-membership predicate (employee = the holder) is the row boundary, so
 * there is no management branch plan here. See branch-scope-and-visibility-standard.md §6.
 *
 * @swagger
 * /api/field-visits/my-visits:
 *   get:
 *     tags: [Field Visits]
 *     summary: The requester's own (team-assigned) visits for a date
 *     security: [ { bearerAuth: [] } ]
 *     parameters:
 *       - in: query
 *         name: date
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Success }
 *       401: { description: Unauthorized }
 *       500: { description: Internal Server Error }
 */
router.get('/my-visits', requirePermission('field_visits.my_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const date = typeof req.query.date === 'string' ? req.query.date : null;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (!date) {
      return res.status(400).json({ error: 'يجب تحديد التاريخ (date)' });
    }

    // Resolve the holder's employee id — the team-membership key. No employee
    // record ⇒ no team visits.
    const { rows: userRows } = await pool.query(
      `SELECT employee_id FROM hr_users WHERE id = $1 AND is_active = TRUE`,
      [authContext.userId],
    );
    const rawId = userRows[0]?.employee_id;
    const employeeId = Number.isInteger(rawId) && rawId > 0 ? rawId : null;
    if (employeeId == null) {
      return res.json([]);
    }

    const params: any[] = [date, employeeId, authContext.userId];
    let statusClause = '';
    if (status !== null) {
      params.push(status);
      statusClause = `AND fv.status = $${params.length}`;
    }

    const { rows } = await pool.query(
      `SELECT
         fv.id,
         fv.visit_type   AS "visitType",
         fv.visit_family AS "visitFamily",
         fv.status,
         fv.scheduled_date AS "scheduledDate",
         fv.scheduled_time AS "scheduledTime",
         fv.client_id    AS "clientId",
         c.name          AS "clientName",
         c.mobile        AS "clientMobile",
         CASE
           WHEN neigh.id IS NOT NULL AND neigh.level = 4 AND neigh_parent.id IS NOT NULL
             THEN neigh_parent.name || ' — ' || neigh.name
           WHEN neigh.id IS NOT NULL THEN neigh.name
           WHEN district.id IS NOT NULL THEN district.name
           ELSE NULL
         END AS "addressShort",
         sup.name   AS "supervisorName",
         tech.name  AS "technicianName",
         train.name AS "traineeName",
         fv.team_snapshot AS "teamSnapshot",
         fv.reassigned_team_snapshot AS "reassignedTeamSnapshot",
         (vsa.visit_id IS NOT NULL) AS "hasPendingStartAlert",
         COUNT(DISTINCT vt.id)::int AS "taskCount",
         COALESCE(
           json_agg(DISTINCT jsonb_build_object('taskType', vt.task_type, 'taskFamily', vt.task_family, 'status', vt.status))
             FILTER (WHERE vt.id IS NOT NULL),
           '[]'::json
         ) AS "tasksSummary",
         ${VISIT_DEVICES_SELECT}
       FROM field_visits fv
       JOIN clients c ON c.id = fv.client_id
       LEFT JOIN geo_units neigh ON neigh.id = COALESCE(
         (SELECT ct_saved.work_location_geo_unit_id FROM contact_targets ct_saved
                  WHERE ct_saved.latest_visit_id = fv.id AND fv.status IN (${FINISHED_VISIT_STATUSES_SQL})
                  ORDER BY ct_saved.id DESC LIMIT 1),
         CASE WHEN NULLIF(c.neighborhood::text, '') ~ '^[0-9]+$' THEN c.neighborhood::int ELSE NULL END)
       LEFT JOIN geo_units neigh_parent ON neigh_parent.id = neigh.parent_id
       LEFT JOIN geo_units district ON district.id = CASE
         WHEN NULLIF(c.district::text, '') ~ '^[0-9]+$' THEN c.district::int ELSE NULL END
       LEFT JOIN employees sup   ON sup.id   = COALESCE(fv.reassigned_supervisor_id, NULLIF((fv.team_snapshot->>'supervisorEmployeeId')::text, '')::int)
       LEFT JOIN employees tech  ON tech.id  = COALESCE(fv.reassigned_technician_id, NULLIF((fv.team_snapshot->>'technicianEmployeeId')::text, '')::int)
       LEFT JOIN employees train ON train.id = COALESCE(fv.reassigned_trainee_id, NULLIF((fv.team_snapshot->>'traineeEmployeeId')::text, '')::int)
       LEFT JOIN visit_scheduled_alerts vsa
         ON vsa.visit_id = fv.id
        AND vsa.responsible_user_id = $3
        AND vsa.resolved_at IS NULL
       LEFT JOIN visit_tasks vt ON vt.field_visit_id = fv.id
       WHERE fv.scheduled_date = $1
         -- DEC-026: a member of any travelling slot of the team that goes (migr 507).
         AND $2 = ANY(public.field_visit_member_ids(fv.team_snapshot, fv.reassigned_supervisor_id,
               fv.reassigned_technician_id, fv.reassigned_trainee_id, fv.reassigned_team_snapshot))
         -- A cancelled visit is no longer the team's work (2026-12-21): most are
         -- the legacy system's auto-closed plan entries imported by the sync.
         AND fv.status <> 'cancelled'
         ${statusClause}
       GROUP BY fv.id, c.id, neigh.id, neigh.name, neigh.level, neigh_parent.id, neigh_parent.name,
                district.id, district.name, sup.name, tech.name, train.name, vsa.visit_id
       ORDER BY fv.scheduled_date DESC, fv.scheduled_time ASC, fv.created_at DESC`,
      params,
    );
    const teamViews = await describeTeamSnapshots(rows.map((row: any) => row.reassignedTeamSnapshot ?? row.teamSnapshot));
    return res.json(rows.map((row: any, i: number) => ({ ...row, teamView: teamViews[i] })));
  } catch (err: any) {
    console.error('[field-visits] GET /my-visits error:', err);
    return res.status(500).json({ error: 'فشل في تحميل زياراتي' });
  }
});

// ─── FULL VISIT DETAILS ───────────────────────────────────────────────────────

// GET /api/field-visits/:id — full visit with tasks, geo, source
/**
 * @swagger
 * /api/field-visits/{id}:
 *   get:
 *     tags: [Field Visits]
 *     summary: Get full field visit details
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Field Visit ID
 *     responses:
 *       200:
 *         description: Full visit details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       400:
 *         description: Invalid visit ID
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Visit not found
 *       500:
 *         description: Server error
 */

// ============================================================================
// GET /field-visits/escalation-alerts — DEC-006 D38
// ============================================================================
// MUST be declared BEFORE /:id so Express does not match "escalation-alerts"
// as the visit id parameter (which previously caused HTTP 400).
router.get('/escalation-alerts', requirePermission('tasks.supervisor_alerts.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const access = supervisorAlertAccessPlan(authContext);
    if (access == null) return res.status(403).json({ error: 'ليس لديك نطاق صالح لعرض تنبيهات هذا الفرع' });
    const params = [access.branchId];
    const branchClause = 'AND fv.branch_id = $1';
    const assignedEscalationClause = access.scope === 'ASSIGNED' ? 'AND fv.team_responsible_user_id = $2' : '';
    const assignedScheduledClause = access.scope === 'ASSIGNED' ? 'AND vsa.responsible_user_id = $2' : '';
    if (access.scope === 'ASSIGNED') params.push(access.userId);

    const { rows } = await pool.query(
      `SELECT fv.id            AS "visitId",
              fv.status,
              fv.branch_id     AS "branchId",
              fv.client_id     AS "clientId",
              c.name           AS "clientName",
              fv.team_responsible_user_id AS "teamResponsibleUserId",
              EXTRACT(EPOCH FROM (NOW() - vgl.actual_start_time)) / 3600 AS "hoursSinceStart",
              ARRAY(
                SELECT tier FROM visit_escalation_alerts
                 WHERE visit_id = fv.id
                 ORDER BY tier
              ) AS "tiersAlerted"
         FROM field_visits fv
         LEFT JOIN visit_geo_logs vgl ON vgl.visit_id = fv.id
         LEFT JOIN clients c ON c.id = fv.client_id
        WHERE fv.status IN ('in_progress', 'ended')
          AND EXISTS (SELECT 1 FROM visit_escalation_alerts vea WHERE vea.visit_id = fv.id)
          ${branchClause}
          ${assignedEscalationClause}
        ORDER BY vgl.actual_start_time ASC NULLS LAST
        LIMIT 200`,
      params,
    );
    const { rows: scheduledRows } = await pool.query(
      `SELECT fv.id AS "visitId",
              fv.status,
              fv.branch_id AS "branchId",
              fv.client_id AS "clientId",
              c.name AS "clientName",
              fv.team_responsible_user_id AS "teamResponsibleUserId",
              vsa.responsible_user_id AS "responsibleUserId",
              responsible.name AS "teamResponsibleName",
              fv.scheduled_date AS "scheduledDate",
              fv.scheduled_time AS "scheduledTime",
              vsa.alerted_at AS "alertedAt",
              EXTRACT(EPOCH FROM (NOW() - vsa.alerted_at)) / 3600 AS "hoursSinceAlert"
         FROM visit_scheduled_alerts vsa
         JOIN field_visits fv ON fv.id = vsa.visit_id
         LEFT JOIN clients c ON c.id = fv.client_id
         LEFT JOIN hr_users responsible ON responsible.id = vsa.responsible_user_id
        WHERE vsa.resolved_at IS NULL
          AND fv.status = 'scheduled'
          ${branchClause}
          ${assignedScheduledClause}
        ORDER BY fv.scheduled_date ASC, fv.scheduled_time ASC
        LIMIT 200`,
      params,
    );
    return res.json({
      visibilityScope: access.scope,
      count: rows.length,
      items: rows,
      scheduledCount: scheduledRows.length,
      scheduledItems: scheduledRows,
    });
  } catch (err: any) {
    console.error('[field-visits] GET /escalation-alerts error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل تحميل التنبيهات' });
  }
});

// ─── EXECUTIVE BRANCH SUMMARY ────────────────────────────────────────────────
// Cross-branch aggregation for the executive view of the visits page. Returns
// one row per branch for a date range, with KPIs that let leadership compare
// performance side-by-side. Requires GLOBAL scope (super admin or admin with
// global field_visits.view) - branch-scoped users are restricted to their own
// branch and would not need this endpoint.
router.get('/branch-summary', requirePermission('field_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    // Default window: last 7 days inclusive. Caller may override via from/to.
    const today = new Date();
    const defaultTo = today.toISOString().slice(0, 10);
    const defaultFrom = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : defaultFrom;
    const to   = typeof req.query.to   === 'string' && req.query.to   ? req.query.to   : defaultTo;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return res.status(400).json({ error: 'صيغة التاريخ غير صحيحة (المتوقع YYYY-MM-DD)' });
    }
    if (from > to) {
      return res.status(400).json({ error: 'تاريخ البداية يجب أن يسبق تاريخ النهاية' });
    }

    // Branch-scoped callers only see their own branch in the summary - they
    // still get a "table" but it has one row. Super admins see all branches.
    const params: any[] = [from, to];
    let branchClause = '';
    const summaryPlan = getFieldVisitListAccessPlan(authContext);
    if (summaryPlan.scope !== 'GLOBAL') {
      if (summaryPlan.allowedBranchIds.length === 0) {
        return res.json({ from, to, branches: [] });
      }
      params.push(summaryPlan.allowedBranchIds);
      branchClause = `AND fv.branch_id = ANY($${params.length}::int[])`;
    }

    const { rows } = await pool.query(
      `WITH visit_summary AS (
         SELECT
           fv.id,
           fv.branch_id,
           fv.status,
           vgl.duration_minutes,
           vgl.location_missing,
           EXISTS (
             SELECT 1 FROM visit_escalation_alerts vea WHERE vea.visit_id = fv.id
           ) AS is_escalated
         FROM field_visits fv
         LEFT JOIN visit_geo_logs vgl ON vgl.visit_id = fv.id
         WHERE fv.scheduled_date BETWEEN $1::date AND $2::date
         ${branchClause}
       ),
       -- Device-demo pre-offer outcomes. Source of truth is the customer-level
       -- pre-offer record (customer_device_pre_offers.response_state), reached
       -- via: field_visit -> visit_task(device_demo) -> open_task ->
       -- open_task_pre_offers.source_customer_pre_offer_id ->
       -- customer_device_pre_offers. Pre-offers without a customer-level link
       -- are excluded (they have no recorded response yet).
       demo_offers AS (
         SELECT
           fv.branch_id,
           cdpo.response_state
         FROM field_visits fv
         JOIN visit_tasks vt ON vt.field_visit_id = fv.id AND vt.task_type = 'device_demo'
         JOIN open_task_pre_offers otpo ON otpo.open_task_id = vt.source_open_task_id
         JOIN customer_device_pre_offers cdpo ON cdpo.id = otpo.source_customer_pre_offer_id
         WHERE fv.scheduled_date BETWEEN $1::date AND $2::date
         ${branchClause}
       )
       SELECT
         b.id   AS "branchId",
         b.name AS "branchName",
         COUNT(vs.id)::int                                                            AS total,
         COUNT(vs.id) FILTER (WHERE vs.status = 'scheduled')::int                     AS scheduled,
         COUNT(vs.id) FILTER (WHERE vs.status = 'in_progress')::int                   AS "inProgress",
         COUNT(vs.id) FILTER (WHERE vs.status = 'ended')::int                         AS ended,
         COUNT(vs.id) FILTER (WHERE vs.status = 'completed')::int                     AS completed,
         COUNT(vs.id) FILTER (WHERE vs.status = 'not_completed')::int                 AS "notCompleted",
         COUNT(vs.id) FILTER (WHERE vs.status = 'cancelled')::int                     AS cancelled,
         COUNT(vs.id) FILTER (WHERE vs.is_escalated)::int                             AS "stuckEscalated",
         COUNT(vs.id) FILTER (WHERE vs.location_missing = TRUE)::int                  AS "locationMissing",
         COALESCE(ROUND(AVG(vs.duration_minutes) FILTER (WHERE vs.duration_minutes IS NOT NULL))::int, 0) AS "avgDurationMinutes",
         COALESCE((SELECT COUNT(*)::int FROM demo_offers d WHERE d.branch_id = b.id), 0)                                              AS "demoOffersPresented",
         COALESCE((SELECT COUNT(*)::int FROM demo_offers d WHERE d.branch_id = b.id AND d.response_state = 'accepted'), 0)            AS "demoOffersAccepted",
         COALESCE((SELECT COUNT(*)::int FROM demo_offers d WHERE d.branch_id = b.id AND d.response_state = 'rejected'), 0)            AS "demoOffersRejected",
         COALESCE((SELECT COUNT(*)::int FROM demo_offers d WHERE d.branch_id = b.id AND d.response_state = 'extension_requested'), 0) AS "demoOffersExtension",
         COALESCE((SELECT COUNT(*)::int FROM demo_offers d WHERE d.branch_id = b.id AND d.response_state = 'pending'), 0)             AS "demoOffersPending"
       FROM branches b
       LEFT JOIN visit_summary vs ON vs.branch_id = b.id
       ${summaryPlan.scope !== 'GLOBAL'
         ? `WHERE b.id = ANY($${params.length}::int[])` : ''}
       GROUP BY b.id, b.name
       ORDER BY total DESC, b.name ASC`,
      params,
    );

    return res.json({ from, to, branches: rows });
  } catch (err: any) {
    console.error('[field-visits] GET /branch-summary error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل تحميل ملخص الفروع' });
  }
});

// ─── TASK-TYPE ANALYTICS SUMMARY ─────────────────────────────────────────────
// Per-task-type aggregation over a date range for the executive "تحليل المهام"
// view. One row per active task type with universal KPIs (attempts, status
// breakdown, documentation rate) plus type-specific KPIs we can compute today
// (currently only device_demo pre-offer outcomes). Other task types are listed
// without their specialized KPIs - those will be added per ticket as the
// matching success criteria get nailed down.
router.get('/task-type-summary', requirePermission('field_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const today = new Date();
    const defaultTo = today.toISOString().slice(0, 10);
    const defaultFrom = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : defaultFrom;
    const to   = typeof req.query.to   === 'string' && req.query.to   ? req.query.to   : defaultTo;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return res.status(400).json({ error: 'صيغة التاريخ غير صحيحة (المتوقع YYYY-MM-DD)' });
    }
    if (from > to) {
      return res.status(400).json({ error: 'تاريخ البداية يجب أن يسبق تاريخ النهاية' });
    }

    const params: any[] = [from, to];
    let branchClause = '';
    const typeSummaryPlan = getFieldVisitListAccessPlan(authContext);
    if (typeSummaryPlan.scope !== 'GLOBAL') {
      if (typeSummaryPlan.allowedBranchIds.length === 0) {
        return res.json({ from, to, taskTypes: [] });
      }
      params.push(typeSummaryPlan.allowedBranchIds);
      branchClause = `AND fv.branch_id = ANY($${params.length}::int[])`;
    }
    params.push(Array.from(HIDDEN_OPERATIONAL_TASK_TYPES));
    const hiddenTaskTypesParam = params.length;

    const { rows } = await pool.query(
      `WITH visit_tasks_in_period AS (
         SELECT vt.id, vt.task_type, vt.status, vt.source_open_task_id, fv.branch_id
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         WHERE fv.scheduled_date BETWEEN $1::date AND $2::date
         ${branchClause}
       ),
       -- Device-demo pre-offer outcomes (the only type with a fully-wired
       -- success signal today). Linked via the same chain used by the branch
       -- summary endpoint.
       demo_offers AS (
         SELECT cdpo.response_state
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_task_pre_offers otpo ON otpo.open_task_id = vt.source_open_task_id
         JOIN customer_device_pre_offers cdpo ON cdpo.id = otpo.source_customer_pre_offer_id
         WHERE vt.task_type = 'device_demo'
           AND fv.scheduled_date BETWEEN $1::date AND $2::date
           ${branchClause}
       )
       SELECT
         ttc.task_type                                                                    AS "taskType",
         ttc.task_family                                                                  AS "taskFamily",
         ttc.arabic_label                                                                 AS "arabicLabel",
         ttc.display_order                                                                AS "displayOrder",
         COALESCE(COUNT(vtp.id)::int, 0)                                                  AS "totalAttempts",
         COALESCE(COUNT(vtp.id) FILTER (WHERE vtp.status = 'completed')::int, 0)          AS completed,
         COALESCE(COUNT(vtp.id) FILTER (WHERE vtp.status = 'not_completed')::int, 0)      AS "notCompleted",
         COALESCE(COUNT(vtp.id) FILTER (WHERE vtp.status = 'cancelled')::int, 0)          AS cancelled,
         COALESCE(COUNT(vtp.id) FILTER (WHERE vtp.status = 'in_progress')::int, 0)        AS "inProgress",
         COALESCE(COUNT(vtp.id) FILTER (WHERE vtp.status = 'pending')::int, 0)            AS pending,
         COALESCE(COUNT(vtp.id) FILTER (WHERE EXISTS (
           SELECT 1 FROM visit_task_results vtr
           WHERE vtr.visit_task_id = vtp.id AND vtr.final_decision IS NOT NULL AND vtr.reverted_at IS NULL
         ))::int, 0)                                                                     AS documented,
         CASE WHEN ttc.task_type = 'device_demo'
           THEN COALESCE((SELECT COUNT(*)::int FROM demo_offers), 0)
           ELSE NULL END                                                                  AS "demoOffersPresented",
         CASE WHEN ttc.task_type = 'device_demo'
           THEN COALESCE((SELECT COUNT(*)::int FROM demo_offers WHERE response_state = 'accepted'), 0)
           ELSE NULL END                                                                  AS "demoOffersAccepted",
         CASE WHEN ttc.task_type = 'device_demo'
           THEN COALESCE((SELECT COUNT(*)::int FROM demo_offers WHERE response_state = 'rejected'), 0)
           ELSE NULL END                                                                  AS "demoOffersRejected",
         CASE WHEN ttc.task_type = 'device_demo'
           THEN COALESCE((SELECT COUNT(*)::int FROM demo_offers WHERE response_state = 'extension_requested'), 0)
           ELSE NULL END                                                                  AS "demoOffersExtension",
         CASE WHEN ttc.task_type = 'device_demo'
           THEN COALESCE((SELECT COUNT(*)::int FROM demo_offers WHERE response_state = 'pending'), 0)
           ELSE NULL END                                                                  AS "demoOffersPending"
       FROM task_type_config ttc
       LEFT JOIN visit_tasks_in_period vtp ON vtp.task_type = ttc.task_type
       WHERE ttc.is_active = TRUE
         AND ttc.task_type <> ALL($${hiddenTaskTypesParam}::text[])
       GROUP BY ttc.task_type, ttc.task_family, ttc.arabic_label, ttc.display_order
       ORDER BY ttc.display_order ASC, ttc.task_type ASC`,
      params,
    );

    return res.json({ from, to, taskTypes: rows });
  } catch (err: any) {
    console.error('[field-visits] GET /task-type-summary error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل تحميل ملخص المهام' });
  }
});

router.get('/:id', requirePermission('field_visits.view', 'field_visits.my_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    const hasDeliveryAddressColumn = await hasOpenTaskColumn('delivery_address');

    // ── Visit header + live customer snapshot (VDP §1, §2, §7) ──────────────
    // Customer name/address/contact are read live from `clients` for display
    // completeness (the stored customer_snapshot is intentionally sparse).
    const { rows: fvRows } = await pool.query(
      `SELECT fv.*,
              c.name AS client_name, c.mobile AS client_mobile,
              ${buildClientLifecycleStatusSql('c')} AS candidate_status,
              c.first_name        AS client_first_name,
              c.father_name       AS client_father_name,
              c.last_name         AS client_last_name,
              c.nickname          AS client_nickname,
              c.gender            AS client_gender,
              c.data_quality      AS client_data_quality,
              c.source_channel    AS client_source_channel,
              c.notes             AS client_notes,
              c.contacts          AS client_contacts,
              c.gps_coordinates   AS client_gps,
              c.detailed_address  AS client_detailed_address,
              -- Decision 5: the visit's own address — saved at booking once
              -- the visit finished, the client's current one while it is open.
              (fv.status IN (${FINISHED_VISIT_STATUSES_SQL})
                AND NULLIF(fv.customer_snapshot->>'addressText', '') IS NOT NULL) AS visit_address_saved,
              CASE WHEN fv.status IN (${FINISHED_VISIT_STATUSES_SQL})
                THEN COALESCE(NULLIF(fv.customer_snapshot->>'addressText', ''), c.detailed_address)
                ELSE c.detailed_address
              END AS visit_address_text,
              c.occupation        AS client_occupation,
              c.spouse_occupation AS client_spouse_occupation,
              c.rating            AS client_rating,
              c.referrers         AS client_referrers,
              c.referrer_type     AS client_referrer_type,
              c.referrer_name     AS client_referrer_name,
              COALESCE(
                NULLIF(fv.customer_snapshot->>'waterSource', ''),
                NULLIF(fv.customer_snapshot->>'water_source', ''),
                c.water_source
              ) AS client_water_source,
              c.governorate       AS client_governorate_id,
              c.district          AS client_district_id,
              c.neighborhood      AS client_neighborhood_id,
              gg.name AS governorate_name,
              gd.name AS district_name,
              gn.name AS neighborhood_name,
              b.name  AS branch_name,
              tm.name AS telemarketer_name,
              sl.value AS cancellation_reason_label
       FROM field_visits fv
       JOIN clients c ON c.id = fv.client_id
       LEFT JOIN branches b   ON b.id  = fv.branch_id
       LEFT JOIN hr_users tm  ON tm.id = fv.booked_by_telemarketer_id
       LEFT JOIN geo_units gg ON gg.id = c.governorate
       LEFT JOIN geo_units gd ON gd.id = c.district
       LEFT JOIN geo_units gn ON gn.id = c.neighborhood
       LEFT JOIN system_lists sl ON sl.id = fv.cancellation_reason_id
       WHERE fv.id = $1`,
      [visitId],
    );
    if (!fvRows[0]) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canReadFieldVisitWorkspace(authContext, fvRows[0]))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    const fv = fvRows[0];
  if (req.query.view === 'client-card') {
    if (!await canReadServiceCard(pool, authContext, 'visit', visitId, Number(fv.client_id), fv.branch_id)) {
      return res.sendStatus(403);
    }
    const snapshot = await buildClientSnapshot(pool, Number(fv.client_id), true);
    if (!snapshot) return res.sendStatus(404);
    return res.set('Cache-Control', 'no-store').json({ snapshot });
  }

    const [tasksRes, geoRes, sourceRes, stationRes, sheetRes, surveyRes, clientGeoRes, ownershipRes] = await Promise.all([
      // Tasks: arabic label + location basis + general result + linked contract.
      // DEC-007 D40: name-collection columns dropped — list moved to referral_sheets.
      pool.query(
        `SELECT vt.*,
                ttc.arabic_label, ttc.location_basis,
                vtr.id AS result_id, vtr.final_decision, vtr.reason_code,
                vtr.closing_notes, vtr.closed_at,
                result_reason.value AS reason_label,
                ot.reason,
                gift_info.gift_name,
                gift_info.approved_quantity,
                gift_info.unit_label,
                gift_info.gift_beneficiary_name,
                ${hasDeliveryAddressColumn ? 'ot.delivery_address' : 'idev.installation_address_text'} AS delivery_address,
                ot.device_id, ot.service_branch_id, ot.retrieval_purpose,
                ot.installment_id AS "installmentId",
                ot.maintenance_installment_id AS "maintenanceInstallmentId",
                ot.expected_amount_syp::float AS "expectedAmountSyp",
                ot.receivable_source_type AS "receivableSourceType",
                ot.receivable_source_id AS "receivableSourceId",
                ot.receivable_source_label AS "receivableSourceLabel",
                ot.transfer_kind, ot.target_client_id,
                ot.planned_transfer_geo_unit_id, ot.planned_transfer_address_text,
                ot.planned_transfer_lat, ot.planned_transfer_lng,
                service_branch.name AS service_branch_name,
                target_client.name AS target_client_name,
                ot.contract_snapshot AS "contractSnapshot",
                idev.installation_address_text AS current_device_address,
                idev.installation_geo_unit_id AS current_device_geo_unit_id,
                ct.contract_number, ct.device_model_name,
                COALESCE(task_dev.serial_number, task_dev.external_device_serial) AS device_serial_number,
                -- Only a flag: GET /open-tasks/:id/receipts decides what the user may read.
                EXISTS (SELECT 1 FROM result_receipts rr
                          JOIN visit_task_results receipt_result ON receipt_result.id = rr.visit_task_result_id
                         WHERE receipt_result.visit_task_id = vt.id) AS "hasIssuedReceipts"
         FROM visit_tasks vt
         LEFT JOIN task_type_config ttc ON ttc.task_type = vt.task_type
         LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
         -- reason_code holds a system_lists id for list-driven reasons, a fixed code otherwise.
         LEFT JOIN system_lists result_reason ON result_reason.id::text = vtr.reason_code
         LEFT JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN LATERAL (
           SELECT
             STRING_AGG(DISTINCT gd.name, '، ' ORDER BY gd.name) AS gift_name,
             SUM(gr.approved_quantity)::int AS approved_quantity,
             STRING_AGG(DISTINCT gd.default_unit_label, '، ' ORDER BY gd.default_unit_label) AS unit_label,
             STRING_AGG(DISTINCT gr.beneficiary_name_snapshot, '، ' ORDER BY gr.beneficiary_name_snapshot) AS gift_beneficiary_name
           FROM gift_delivery_task_records gift_link
           JOIN gift_records gr ON gr.id = gift_link.gift_record_id
           JOIN gift_definitions gd ON gd.id = gr.gift_definition_id
           WHERE ot.task_type = 'gift_delivery'
             AND gift_link.open_task_id = ot.id
         ) gift_info ON true
         LEFT JOIN branches service_branch ON service_branch.id = ot.service_branch_id
         LEFT JOIN clients target_client ON target_client.id = ot.target_client_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
         LEFT JOIN installed_devices task_dev ON task_dev.id = COALESCE(vt.device_id, ot.device_id)
         LEFT JOIN contracts ct ON ct.id = COALESCE(vt.contract_id, ot.contract_id)
         WHERE vt.field_visit_id = $1
           AND vt.task_type <> ALL($2::text[])
         ORDER BY vt.sequence_no`,
        [visitId, Array.from(HIDDEN_OPERATIONAL_TASK_TYPES)],
      ),
      pool.query(
        `SELECT vgl.*, missing.value AS location_missing_reason_label
           FROM visit_geo_logs vgl
           LEFT JOIN system_lists missing ON missing.id::text = vgl.location_missing_reason::text
          WHERE vgl.visit_id = $1`,
        [visitId],
      ),
      pool.query('SELECT * FROM visit_sources WHERE visit_id = $1', [visitId]),
      // Station (VDP §3): geo unit of the contract-based task if any, else the
      // client's neighborhood — returned with its full ancestor hierarchy.
      pool.query(
        `WITH RECURSIVE station AS (
           SELECT COALESCE(
             -- Decision 5: a finished visit keeps the place saved with its booking.
             (SELECT ct_saved.work_location_geo_unit_id
                FROM contact_targets ct_saved
               WHERE ct_saved.latest_visit_id = $1
                 AND $4::text IN (${FINISHED_VISIT_STATUSES_SQL})
               ORDER BY ct_saved.id DESC LIMIT 1),
             (SELECT idev.installation_geo_unit_id
                FROM visit_tasks vt
                JOIN task_type_config ttc ON ttc.task_type = vt.task_type
                LEFT JOIN open_tasks ot ON ot.id = vt.source_open_task_id
                LEFT JOIN contracts ct ON ct.id = COALESCE(vt.contract_id, ot.contract_id)
               JOIN installed_devices idev ON idev.id = COALESCE(ot.device_id, ct.installed_device_id)
               WHERE vt.field_visit_id = $1
                 AND vt.task_type <> ALL($3::text[])
                 AND ttc.location_basis IN ('contract', 'device')
                 AND idev.installation_geo_unit_id IS NOT NULL
               LIMIT 1),
             (SELECT neighborhood FROM clients WHERE id = $2)
           ) AS geo_id
         ),
         ancestors AS (
           SELECT g.id, g.name, g.level, g.parent_id
             FROM geo_units g WHERE g.id = (SELECT geo_id FROM station)
           UNION ALL
           SELECT p.id, p.name, p.level, p.parent_id
             FROM geo_units p JOIN ancestors a ON p.id = a.parent_id
         )
         SELECT id, name, level FROM ancestors ORDER BY level`,
        [visitId, fv.client_id, Array.from(HIDDEN_OPERATIONAL_TASK_TYPES), String(fv.status)],
      ),
      pool.query(
        `SELECT id, status, target_candidates, total_candidates, owner_user_id
           FROM referral_sheets WHERE field_visit_id = $1`,
        [visitId],
      ),
      pool.query(
        `SELECT vs.id, vs.is_skipped, vs.skip_reason, vs.filled_at,
                u.name AS filled_by_name
           FROM visit_surveys vs
           LEFT JOIN hr_users u ON u.id = vs.filled_by_user_id
          WHERE vs.field_visit_id = $1`,
        [visitId],
      ),
      // Client address hierarchy (ClientSnapshot §ج): full ancestor path of the
      // client's own neighborhood — gov(1) → district(2) → subArea(3) → neighborhood(4).
      pool.query(
        `WITH RECURSIVE ancestors AS (
           SELECT g.id, g.name, g.level, g.parent_id
             FROM geo_units g
             WHERE g.id = (SELECT neighborhood FROM clients WHERE id = $1)
           UNION ALL
           SELECT p.id, p.name, p.level, p.parent_id
             FROM geo_units p JOIN ancestors a ON p.id = a.parent_id
         )
         SELECT id, name, level FROM ancestors ORDER BY level`,
        [fv.client_id],
      ),
      // Ownership (ClientSnapshot §ز): assignees with role display name.
      pool.query(
        `SELECT u.name AS user_name, COALESCE(r.display_name, r.name) AS role_display
           FROM client_assignments ca
           JOIN hr_users u ON u.id = ca.hr_user_id
           LEFT JOIN roles r ON r.id = u.role_id
          WHERE ca.client_id = $1 AND u.is_active = TRUE
          ORDER BY ca.assigned_at ASC`,
        [fv.client_id],
      ),
    ]);

    // Fetch direct suggestions per task
    const taskIds = tasksRes.rows.map((t: any) => t.id);
    const { rows: suggestRows } = taskIds.length > 0
      ? await pool.query(
          'SELECT * FROM direct_suggestions WHERE visit_task_id = ANY($1::bigint[]) ORDER BY created_at',
          [taskIds],
        )
      : { rows: [] as any[] };

    const suggestByTask = new Map<string, any[]>();
    suggestRows.forEach((s: any) => {
      const key = String(s.visit_task_id);
      if (!suggestByTask.has(key)) suggestByTask.set(key, []);
      suggestByTask.get(key)!.push(s);
    });

    const sourceOpenTaskIds = tasksRes.rows
      .map((t: any) => Number(t.source_open_task_id))
      .filter((id: number) => Number.isInteger(id) && id > 0);
    const { rows: preOfferRows } = sourceOpenTaskIds.length > 0
      ? await pool.query(
          `SELECT
             otpo.open_task_id,
             otpo.id AS id,
             otpo.device_model_id AS "deviceModelId",
             COALESCE(dm.name_ar, dm.name) AS "deviceName",
             otpo.offer_type AS "offerType",
             otpo.quantity,
             otpo.total_amount::float AS "totalAmount",
             otpo.first_payment_amount::float AS "firstPaymentAmount",
             otpo.installment_months AS "installmentMonths",
             otpo.currency,
             otpo.discount_percentage::float AS "discountPercentage",
             otpo.applied_device_discount_id AS "appliedDeviceDiscountId",
             otpo.closed_by_employee_id AS "closedByEmployeeId",
             otpo.no_closing_reason AS "noClosingReason",
             otpo.source_customer_pre_offer_id AS "sourceCustomerPreOfferId",
             otpo.sale_reference_number AS "saleReferenceNumber",
             linked_spo.response_state AS "customerResponse"
           FROM open_task_pre_offers otpo
           LEFT JOIN device_models dm ON dm.id = otpo.device_model_id
           LEFT JOIN customer_device_pre_offers linked_spo ON linked_spo.id = otpo.source_customer_pre_offer_id
           WHERE otpo.open_task_id = ANY($1::int[])
           ORDER BY otpo.id`,
          [sourceOpenTaskIds],
        )
      : { rows: [] as any[] };

    const preOffersByOpenTask = new Map<number, any[]>();
    preOfferRows.forEach((offer: any) => {
      const key = Number(offer.open_task_id);
      if (!preOffersByOpenTask.has(key)) preOffersByOpenTask.set(key, []);
      preOffersByOpenTask.get(key)!.push(offer);
    });

    // Parts and money of each maintenance task in THIS visit (live + migrated paths).
    const maintenanceFinance = await loadVisitMaintenanceFinance(pool, tasksRes.rows);
    // USD-linked installments (migr 493): the frozen expected_amount_syp is not
    // the amount due — attach today's computed due (usdDue) instead.
    // D5: the due is priced at the visit's collection day (its execution date).
    const visitCollectionDay = await getVisitCollectionDay(pool, Number(fv.id));
    const tasksWithUsd = await attachReceivableUsdDues(pool, tasksRes.rows, 'installmentId', 'maintenanceInstallmentId', visitCollectionDay);
    // DEC-023 D5: reverted results stay visible under their task.
    const { rows: revertedRows } = await pool.query(
      `SELECT r.id, r.visit_task_id, r.final_decision, r.closed_at, r.reverted_at, r.revert_reason,
              r.revert_operation_id, u.name AS reverted_by_name
         FROM visit_task_results r
         JOIN visit_tasks vt ON vt.id = r.visit_task_id
         LEFT JOIN hr_users u ON u.id = r.reverted_by
        WHERE vt.field_visit_id = $1 AND r.reverted_at IS NOT NULL
        ORDER BY r.reverted_at`,
      [visitId],
    );
    const revertedByTask = new Map<number, any[]>();
    for (const row of revertedRows) {
      const list = revertedByTask.get(Number(row.visit_task_id)) ?? [];
      list.push({
        id: Number(row.id), finalDecision: row.final_decision, closedAt: row.closed_at,
        revertedAt: row.reverted_at, reason: row.revert_reason, operationId: row.revert_operation_id == null ? null : Number(row.revert_operation_id),
        revertedBy: row.reverted_by_name ?? null,
      });
      revertedByTask.set(Number(row.visit_task_id), list);
    }
    const tasks = tasksWithUsd.map((t: any) => ({
      ...t,
      revertedResults: revertedByTask.get(Number(t.id)) ?? [],
      directSuggestions: suggestByTask.get(String(t.id)) ?? [],
      preOffers: preOffersByOpenTask.get(Number(t.source_open_task_id)) ?? [],
      maintenanceFinance: maintenanceFinance.get(Number(t.id)) ?? null,
    }));

    // ── Resolve team member names (VDP §4) ─────────────────────────────────
    // team_snapshot / reassigned_team_snapshot store employee IDs by slot
    // (DEC-026); each team is shown by its own slots (teamDisplay.ts).
    // History of «الفريق الرديف» changes (migration 478) is shown the same way.
    const teamChangeRows = await listVisitTeamChanges(Number(fv.id));
    const teamSnapshots = [fv.team_snapshot, fv.reassigned_team_snapshot,
      ...teamChangeRows.flatMap((c: any) => [c.fromTeam, c.toTeam])];
    const [teamCatalog, empNames] = await Promise.all([
      loadTeamTypeCatalog(pool),
      loadEmployeeNames(pool, teamSnapshots.flatMap(teamSnapshotEmployeeIds)),
    ]);
    const buildTeam = (snap: any) => {
      const view = describeTeamSnapshot(snap, teamCatalog, empNames);
      if (!view) return null;
      const member = (id: any) =>
        id ? { id: Number(id), name: empNames.get(Number(id)) ?? `#${id}` } : null;
      return {
        ...view,
        // The fixed roles, kept for readers of the old shape.
        supervisor: member(snap.supervisorEmployeeId),
        technician: member(snap.technicianEmployeeId),
        trainee: member(snap.traineeEmployeeId),
      };
    };
    const team = {
      original: buildTeam(fv.team_snapshot),
      reassigned: buildTeam(fv.reassigned_team_snapshot),
      reassigned_at: fv.reassigned_at,
      changes: teamChangeRows.map((c: any) => ({
        id: Number(c.id),
        from: buildTeam(c.fromTeam),
        to: buildTeam(c.toTeam),
        reasonLabel: c.reasonLabel,
        note: c.note,
        changedAt: c.changedAt,
        changedByName: c.changedByName,
      })),
    };

    // ── Standard ClientSnapshot (Level 2) per docs/constitution/components/client-snapshot.md ────
    const geoPath: any[] = clientGeoRes.rows;
    const byLevel = (lvl: number) => geoPath.find((g: any) => g.level === lvl)?.name ?? null;
    const assignees = ownershipRes.rows.map((a: any) => ({
      userName: a.user_name,
      roleDisplay: a.role_display ?? null,
    }));
    // Referrers (ClientSnapshot §ه): prefer the JSONB array; fall back to the
    // legacy single-referrer flat columns (referrer_type / referrer_name).
    let referrersArr: any[] = Array.isArray(fv.client_referrers) ? fv.client_referrers : [];
    if (referrersArr.length === 0 && (fv.client_referrer_name || fv.client_referrer_type)) {
      referrersArr = [{ type: fv.client_referrer_type ?? null, name: fv.client_referrer_name ?? null }];
    }
    // Classification: candidate_status holds OP/FOP once promoted; an unset
    // status means the client is still a LEAD.
    const candStatus = String(fv.candidate_status ?? '').toUpperCase();
    const classification = ['OP', 'FOP'].includes(candStatus) ? candStatus : 'LEAD';
    const clientSnapshot = {
      gender: fv.client_gender ?? null,
      dataQuality: fv.client_data_quality ?? null,
      firstName: fv.client_first_name ?? null,
      fatherName: fv.client_father_name ?? null,
      lastName: fv.client_last_name ?? null,
      nickname: fv.client_nickname ?? null,
      fullName: fv.client_name,
      classification, // LEAD / OP / FOP
      primaryMobile: fv.client_mobile ?? null,
      contacts: Array.isArray(fv.client_contacts) ? fv.client_contacts : [],
      address: {
        governorate: byLevel(1),
        district: byLevel(2),
        subArea: byLevel(3),
        neighborhood: byLevel(4),
        detailedAddress: fv.client_detailed_address ?? null,
        gps: fv.client_gps ?? null,
        geoPath,
      },
      occupation: fv.client_occupation ?? null,
      spouseOccupation: fv.client_spouse_occupation ?? null,
      // waterSource intentionally omitted here — it is shown in the appointment
      // section (معلومات الموعد) to avoid duplicating it in the customer card.
      committed: fv.client_rating ?? null, // shown only when classification === 'OP'
      referrers: referrersArr.map((r: any) => ({ type: r?.type ?? null, name: r?.name ?? null })),
      referrersCount: referrersArr.length,
      notes: fv.client_notes ?? null,
      sourceChannel: fv.client_source_channel ?? null,
      ownership: {
        assignees,
        branchName: fv.branch_name ?? null,
      },
    };

    // Lazily resolve source if missing
    let source = sourceRes.rows[0] ?? null;
    if (!source) {
      const src = await resolveVisitSource(visitId);
      if (src) {
        const { rows: ins } = await pool.query(
          `INSERT INTO visit_sources (visit_id, source_type, source_label, actor_employee_ids)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (visit_id) DO UPDATE SET
             source_type = EXCLUDED.source_type,
             source_label = EXCLUDED.source_label,
             actor_employee_ids = EXCLUDED.actor_employee_ids
           RETURNING *`,
          [visitId, src.source_type, src.source_label, src.actor_employee_ids],
        );
        source = ins[0] ?? null;
      }
    }

    // DEC-023: who may revert results here, until when, and whether an edit
    // session is open. Results of other types are not revertible yet.
    const editState = await loadVisitEditState(pool, visitId);
    let editBlockedReason: string | null = null;
    try { assertVisitEditable(editState); } catch (error) { editBlockedReason = (error as Error).message; }
    const resultEdit = editState ? {
      allowed: authorize(authContext, { permission: 'field_visits.edit_results', branchId: editState.branchId }).allowed,
      open: editBlockedReason == null,
      // Past the window an open session may still be completed (no new revert).
      sessionOpen: editState.editSessionId != null && editState.status === 'completed',
      blockedReason: editBlockedReason,
      windowEndsAt: editState.windowEndsAt,
      editSessionId: editState.editSessionId,
      revertibleTaskTypes: Object.keys(VISIT_REVERTIBLE_TASK_TYPES),
    } : null;

    res.json({
      ...fv,
      tasks,
      // Whether this user may start, end, cancel, close, pull into or fill in this visit.
      canExecute: canEditFieldVisit(authContext, fv, await getActorEmployeeId(authContext)).allowed,
      resultEdit,
      geo: geoRes.rows[0] ?? null,
      source,
      station: stationRes.rows,
      team,
      clientSnapshot,
      referralSheet: sheetRes.rows[0] ?? null,
      survey: surveyRes.rows[0] ?? null,
    });
  } catch (err: any) {
    console.error('[field-visits] GET /:id error:', err);
    res.status(500).json({ error: 'فشل في تحميل تفاصيل الزيارة' });
  }
});

// ─── NAME COLLECTION (LEGACY — retired 2026-06-10) ────────────────────────────
//
// DEC-007 D40/D41 replaced this workflow with referral_sheets. The three
// endpoints below are kept registered so any unexpected caller gets a clear
// 410 Gone instead of a 404 mystery. The legacy table visit_name_collections
// will be dropped after the 14-day staging soak window.
//
// Original handlers were removed in the same change; git history at
// commit BEFORE this paragraph preserves the full implementation.

router.post('/visit-tasks/:taskId/name-collection', requirePermission('field_visits.edit'), async (_req, res) => {
  res.status(410).json({ error: 'هذا المسار مُعطَّل — استخدم لائحة الإحالات (referral sheets) بدلاً عنه' });
});

router.put('/name-collections/:id/record-names', requirePermission('field_visits.edit'), async (_req, res) => {
  res.status(410).json({ error: 'هذا المسار مُعطَّل — تسجيل الأسماء انتقل إلى referral_sheets' });
});

router.get('/name-collections/:id', requirePermission('field_visits.view'), async (_req, res) => {
  res.status(410).json({ error: 'هذا المسار مُعطَّل — استخدم GET /api/field-visits/:visitId لمعلومات الإحالة' });
});


// ─── DIRECT SUGGESTIONS ───────────────────────────────────────────────────────

// POST /api/field-visits/visit-tasks/:taskId/direct-suggestions
/**
 * @swagger
 * /api/field-visits/visit-tasks/:taskId/direct-suggestions:
 *   post:
 *     tags: [Field Visits]
 *     summary: Create a direct suggestion
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: taskId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               phone:
 *                 type: string
 *               notes:
 *                 type: string
 *     responses:
 *       201:
 *         description: Direct suggestion created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DirectSuggestion'
 *       400:
 *         description: Invalid input or taskId
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Task not found
 *       500:
 *         description: Server error
 */
router.post('/visit-tasks/:taskId/direct-suggestions', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const taskId = Number(req.params.taskId);
    if (!Number.isFinite(taskId)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const name = String(req.body?.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'الاسم مطلوب' });

    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() || null : null;
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() || null : null;

    // Validate task belongs to caller's branch
    const { rows: taskRows } = await pool.query(
      `SELECT vt.id, vt.field_visit_id, fv.branch_id, fv.client_id
       FROM visit_tasks vt
       JOIN field_visits fv ON fv.id = vt.field_visit_id
       WHERE vt.id = $1`,
      [taskId],
    );
    if (!taskRows[0]) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!(await canEditVisit(authContext, Number(taskRows[0].field_visit_id)))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }

    const { rows } = await pool.query(
      `INSERT INTO direct_suggestions (visit_task_id, name, phone, is_direct, notes, client_id)
       VALUES ($1, $2, $3, TRUE, $4, $5)
       RETURNING *`,
      [taskId, name, phone, notes, taskRows[0].client_id],
    );

    res.status(201).json(rows[0]);
  } catch (err: any) {
    console.error('[field-visits] POST /visit-tasks/:taskId/direct-suggestions error:', err);
    res.status(500).json({ error: 'فشل في إضافة الاقتراح المباشر' });
  }
});

// GET /api/field-visits/visit-tasks/:taskId/direct-suggestions
/**
 * @swagger
 * /api/field-visits/visit-tasks/{taskId}/direct-suggestions:
 *   get:
 *     tags: [Field Visits]
 *     summary: Get all direct suggestions for a visit task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: taskId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Task ID
 *     responses:
 *       200:
 *         description: Direct suggestions retrieved
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/DirectSuggestion'
 *       400:
 *         description: Invalid taskId
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/visit-tasks/:taskId/direct-suggestions', requirePermission('field_visits.view'), async (req, res) => {
  try {
    const taskId = Number(req.params.taskId);
    if (!Number.isFinite(taskId)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: [task] } = await pool.query('SELECT field_visit_id FROM visit_tasks WHERE id = $1', [taskId]);
    if (!task) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!(await canReadVisitById(getAuthContext(req), Number(task.field_visit_id)))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    const { rows } = await pool.query(
      'SELECT * FROM direct_suggestions WHERE visit_task_id = $1 ORDER BY created_at',
      [taskId],
    );
    res.json(rows);
  } catch (err: any) {
    console.error('[field-visits] GET /visit-tasks/:taskId/direct-suggestions error:', err);
    res.status(500).json({ error: 'فشل في تحميل الاقتراحات' });
  }
});

// ─── COMPLETION GUARD ─────────────────────────────────────────────────────────

// POST /api/field-visits/:id/complete
/**
 * @swagger
 * /api/field-visits/{id}/complete:
 *   post:
 *     tags: [Field Visits]
 *     summary: Complete a field visit
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Branch ID
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Field Visit ID
 *     responses:
 *       200:
 *         description: Visit completed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       400:
 *         description: Guard checks failed (e.g. pending tasks or incomplete name collection)
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Visit not found
 *       500:
 *         description: Server error
 */
router.post('/:id/complete', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    const { rows: fvRows } = await pool.query(
      'SELECT id, branch_id, status FROM field_visits WHERE id = $1',
      [visitId],
    );
    if (!fvRows[0]) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canEditVisit(authContext, visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }

    // DEC-007 D44/D45 + P-DEC007-04: delegate to the shared completion service.
    // Guards enforced: (1) every visit_task has a result with final_decision,
    // (2) visit_surveys row exists (filled OR skipped). Referral sheet is NOT
    // a guard — the legacy visit_name_collections check is dropped (D45).
    const result = await checkAndCompleteVisit(visitId, authContext.userId ?? null);
    if (result.completed) {
      return res.json({ success: true, alreadyCompleted: result.alreadyCompleted === true });
    }

    if (result.reason === 'guards_failed') {
      const parts: string[] = [];
      if (result.missing?.includes('tasks')) {
        parts.push(`${result.pendingTaskCount ?? 0} مهمة لم تُسجَّل نتيجتها`);
      }
      if (result.missing?.includes('survey')) {
        parts.push('الاستبيان (visit_survey) غير موجود — تعبئة كاملة أو سبب تخطٍ مطلوب');
      }
      return res.status(400).json({ error: `لا يمكن إتمام الزيارة: ${parts.join(' و ')}` });
    }
    if (result.reason?.startsWith('status_not_eligible')) {
      const current = result.reason.split(':')[1] ?? '';
      return res.status(409).json({ error: `حالة الزيارة الحالية (${current}) لا تسمح بالإكمال` });
    }
    return res.status(400).json({ error: result.reason ?? 'فشل غير معروف' });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/complete error:', err);
    res.status(500).json({ error: 'فشل في إتمام الزيارة' });
  }
});

// ============================================================================
// POST /field-visits/:id/close
// ============================================================================
// Administrative closure after completion. Once closed, ordinary result edits
// stop; privileged users can reopen via /:id/reopen if a correction is needed.
router.post('/:id/close', requirePermission('field_visits.edit'), async (req, res) => {
  const pgClient = await pool.connect();
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });

    await pgClient.query('BEGIN');

    const { rows: fvRows } = await pgClient.query(
      `SELECT id, branch_id, status
         FROM field_visits
        WHERE id = $1
        FOR UPDATE`,
      [visitId],
    );
    if (!fvRows[0]) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'الزيارة غير موجودة' });
    }
    if (!(await canEditVisit(authContext, visitId, pgClient))) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    if (fvRows[0].status !== 'completed') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({ error: `لا يمكن إقفال الزيارة قبل أن تكون مكتملة (الحالة: «${visitStatusLabel(fvRows[0].status)}»)` });
    }

    const { rows: guardRows } = await pgClient.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(vtr.id)::int AS documented
       FROM visit_tasks vt
       LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL AND vtr.final_decision IS NOT NULL
       WHERE vt.field_visit_id = $1
         -- A task released by a revert left the visit (DEC-023 D4).
         AND NOT (vt.status = 'cancelled' AND vtr.id IS NULL)`,
      [visitId],
    );
    const total = Number(guardRows[0]?.total ?? 0);
    const documented = Number(guardRows[0]?.documented ?? 0);
    if (total === 0 || documented !== total) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({ error: 'لا يمكن الإقفال قبل تسجيل نتيجة كل مهام الزيارة' });
    }

    // DEC-023 D9: only completed tasks become closed, so a reopen can bring
    // them back without turning cancelled / not-completed tasks into completed.
    await pgClient.query(
      `UPDATE visit_tasks
          SET status = 'closed',
              updated_at = NOW()
        WHERE field_visit_id = $1 AND status = 'completed'`,
      [visitId],
    );

    await pgClient.query(
      `UPDATE field_visits
          SET status = 'closed',
              closed_by = $2,
              closed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [visitId, authContext.userId ?? null],
    );

    await pgClient.query('COMMIT');
    return res.json({ success: true });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    console.error('[field-visits] POST /:id/close error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل إقفال الزيارة' });
  } finally {
    pgClient.release();
  }
});

// ============================================================================
// POST /field-visits/:id/tasks — DEC-003 D7 expanded (cascading)
// ============================================================================
// Adds a visit_task to a field_visit currently in_progress, optionally creating
// the underlying open_task in the same call (creation_origin = 'cascading_during_visit').
//
// Constraint (D7 expanded): the open_task must belong to the same client_id.
// No task-type whitelist, no N-window check.
router.post('/:id/tasks', requirePermission('field_visits.edit', 'field_visits.edit_results'), async (req, res) => {
  const fieldVisitId = Number(req.params.id);
  if (!Number.isInteger(fieldVisitId) || fieldVisitId <= 0) {
    return res.status(400).json({ error: 'fieldVisitId غير صالح' });
  }
  const authContext = getAuthContext(req);
  const performedByUserId = authContext.userId;
  const body = req.body ?? {};
  const taskType = typeof body.taskType === 'string' ? body.taskType : null;
  if (!taskType) {
    return res.status(400).json({ error: 'taskType مطلوب' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Load and verify the field_visit is in_progress
    const { rows: visitRows } = await client.query(
      `SELECT id, client_id, branch_id, status, team_responsible_user_id,
              to_char(scheduled_date, 'YYYY-MM-DD') AS "scheduledDate",
              NULLIF(COALESCE(reassigned_team_snapshot->>'teamKey', team_snapshot->>'teamKey'), '') AS "teamKey"
         FROM field_visits
        WHERE id = $1
        LIMIT 1`,
      [fieldVisitId],
    );
    if (visitRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الزيارة غير موجودة' });
    }
    const visit = visitRows[0];
    // DEC-028 D5/D6: no task is pulled into a visit of a team whose plan ended
    // (emergency excepted). Pulls inside a result-edit session are corrections.
    if (visit.status === 'in_progress' && visit.scheduledDate) {
      const closedRefusal = await refuseNewWorkOnClosedTeam(client, {
        date: visit.scheduledDate,
        teamKey: visit.teamKey,
        taskTypes: [taskType],
      });
      if (closedRefusal) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: closedRefusal, code: 'TEAM_PLAN_ENDED' });
      }
    }
    // DEC-023 D4/D6: inside an edit session the editor pulls into THIS visit
    // the task a re-entered result created, then records its result.
    const editPull = visit.status !== 'in_progress';
    if (editPull) {
      const editState = await loadVisitEditState(client, fieldVisitId, true);
      if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: visit.branch_id }).allowed) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'السحب أثناء تعديل النتائج يحتاج صلاحية تعديل نتائج الزيارة' });
      }
      try {
        assertVisitEditable(editState, { completingSession: true });
      } catch (error) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: (error as Error).message });
      }
      if (editState.editSessionId == null) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `إضافة مهمة متاحة لزيارة جارية، أو لزيارة في وضع التعديل (الحالة الحالية: «${visitStatusLabel(visit.status)}»)`,
        });
      }
    } else if (!(await canEditVisit(authContext, fieldVisitId, client))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح بتعديل هذه الزيارة ضمن نطاق صلاحيتك' });
    }

    // 2. Verify task_type is active and resolve task_family
    const { rows: configRows } = await client.query(
      `SELECT task_type, task_family
         FROM task_type_config
        WHERE task_type = $1 AND is_active = TRUE
        LIMIT 1`,
      [taskType],
    );
    if (configRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `نوع المهمة «${taskTypeLabel(String(taskType))}» غير معروف أو معطّل.` });
    }
    const taskFamily = configRows[0].task_family;

    // 3. Resolve the source open_task — DEC-010: pull-only.
    //    Creation-from-visit (D-PB1) is deferred; only an existing task in the
    //    waiting phase (D-PB2) of the visit's own branch (D-PB4) may be pulled.
    const PULLABLE_STATUSES = ['open', 'needs_follow_up'];
    const openTaskId: number | null = Number(body.openTaskId) || null;
    if (!(openTaskId != null && openTaskId > 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'إنشاء مهمة جديدة من داخل الزيارة غير مدعوم حالياً — اسحب مهمة قائمة (DEC-010 D-PB1).',
      });
    }
    const { rows: existingRows } = await client.query(
      `SELECT ot.id, ot.client_id, ot.branch_id, ot.task_type AS "taskType", ot.status,
              ot.device_id AS "deviceId", ot.installment_id AS "installmentId",
              ot.maintenance_installment_id AS "maintenanceInstallmentId",
              ot.warranty_installment_id AS "warrantyInstallmentId",
              EXISTS (
                SELECT 1
                  FROM gift_delivery_task_records gift_link
                  JOIN gift_records gr ON gr.id = gift_link.gift_record_id
                 WHERE gift_link.open_task_id = ot.id
                   AND gift_link.is_active = TRUE
                   AND gr.status = 'delivery_task_created'
              ) AS "hasGiftDeliveryLink",
              EXISTS (
                SELECT 1
                  FROM open_task_golden_warranties warranty_link
                  JOIN device_warranties dw ON dw.id = warranty_link.warranty_id
                 WHERE warranty_link.task_id = ot.id
                   AND warranty_link.link_status = 'active'
                   AND dw.warranty_type = 'golden'
                   AND dw.status = 'active'
                   AND dw.card_delivery_task_id IS NULL
              ) AS "hasGoldenWarrantyLink"
         FROM open_tasks ot
        WHERE ot.id = $1
        LIMIT 1 FOR UPDATE OF ot`,
      [openTaskId],
    );
    if (existingRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `open_task #${openTaskId} غير موجودة` });
    }
    const ot = existingRows[0];
    if (Number(ot.client_id) !== Number(visit.client_id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يجوز سحب مهمة لزبون مختلف عن زبون الزيارة (DEC-003 D7).',
      });
    }
    if (ot.taskType !== taskType) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `نوع المهمة المطلوب («${taskTypeLabel(String(taskType))}») لا يطابق نوع المهمة #${openTaskId} («${taskTypeLabel(ot.taskType)}»).`,
      });
    }
    if (Number(ot.branch_id) !== Number(visit.branch_id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يجوز سحب مهمة من فرع مختلف عن فرع الزيارة (DEC-010 D-PB4).',
      });
    }
    if (!PULLABLE_STATUSES.includes(ot.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `لا يمكن سحب المهمة — حالتها «${taskStatusLabel(ot.status)}». يُسمح فقط بمهام قيد الانتظار («${taskStatusLabel('open')}» أو «${taskStatusLabel('needs_follow_up')}»).`,
      });
    }
    const linkageIssue = getOpenTaskLinkageIssue(ot);
    if (linkageIssue) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: linkageIssue.message, code: linkageIssue.code });
    }

    // 4. Insert the visit_task (marked as pulled — DEC-010 D-PB7).
    const { rows: vtRows } = await client.query(
      `INSERT INTO visit_tasks (
         field_visit_id, source_open_task_id,
         task_type, task_family,
         sequence_no, status, added_via
       )
       SELECT $1, $2, $3, $4,
              COALESCE(MAX(sequence_no), 0) + 1,
              'pending', 'pull'
         FROM visit_tasks WHERE field_visit_id = $1
       RETURNING id, sequence_no`,
      [fieldVisitId, openTaskId, taskType, taskFamily],
    );

    // 5. Move the open_task to scheduled, preserving the waiting status so
    //    undo-pull (D-PB8) can restore it.
    await client.query(
      `UPDATE open_tasks
          SET last_waiting_status = CASE
                WHEN status IN ('open', 'needs_follow_up') THEN status
                ELSE last_waiting_status
              END,
              status = 'scheduled',
              updated_at = NOW()
        WHERE id = $1 AND status IN ('open', 'needs_follow_up')`,
      [openTaskId],
    );

    await refreshVisitType(client, fieldVisitId);

    await client.query('COMMIT');
    return res.json({
      visitTaskId: vtRows[0].id,
      sequenceNo: vtRows[0].sequence_no,
      openTaskId,
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('[field-visits] POST /:id/tasks error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل إضافة المهمة' });
  } finally {
    client.release();
  }
});

// ============================================================================
// DEC-010 — Visit Task Pull
// ============================================================================

/**
 * GET /api/field-visits/:id/pullable-tasks
 * The customer's waiting-phase open_tasks (open / needs_follow_up) in the
 * visit's branch, that the team can pull into the in_progress visit.
 *   - D-PB2: status restricted to the waiting phase (also the duplicate guard —
 *            a task already pulled is `scheduled` and never appears here).
 *   - D-PB3: constrained by client only, location-agnostic.
 *   - D-PB4: branch restricted to the visit's branch.
 *   - D-PB5: no N-Window, no eligibility filter.
 *   - D-PB6: oldest-first, information-dense.
 */
router.get('/:id/pullable-tasks', requirePermission('field_visits.view', 'field_visits.my_visits.view'), async (req, res) => {
  const fieldVisitId = Number(req.params.id);
  if (!Number.isInteger(fieldVisitId) || fieldVisitId <= 0) {
    return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
  }
  try {
    const authContext = getAuthContext(req);
    const { rows: visitRows } = await pool.query(
      `SELECT id, client_id, branch_id, team_snapshot,
              reassigned_supervisor_id, reassigned_technician_id, reassigned_trainee_id
         FROM field_visits
        WHERE id = $1
        LIMIT 1`,
      [fieldVisitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    const visit = visitRows[0];
    if (!(await canReadFieldVisitWorkspace(authContext, visit))) {
      return res.status(403).json({ error: 'غير مسموح بعرض مهام هذه الزيارة ضمن نطاق صلاحيتك' });
    }

    const { rows } = await pool.query(
      `SELECT ot.id                       AS "openTaskId",
              ot.task_type                AS "taskType",
              ttc.arabic_label            AS "arabicLabel",
              ot.task_family              AS "taskFamily",
              ot.status,
              ot.reason,
              ot.priority,
              ot.creation_origin          AS "creationOrigin",
              ot.created_at               AS "createdAt",
              ot.expected_date            AS "expectedDate",
              ot.expected_time            AS "expectedTime",
              ot.contract_id              AS "contractId",
              ot.device_id                AS "deviceId",
              ct.contract_number          AS "contractNumber",
              ct.device_model_name        AS "deviceModelName",
              ot.installment_id           AS "installmentId",
              ot.maintenance_installment_id AS "maintenanceInstallmentId",
              ot.warranty_installment_id  AS "warrantyInstallmentId",
              COALESCE(ci.installment_number, mi.installment_number, wi.installment_number) AS "installmentNumber",
              COALESCE(ci.amount_syp, mi.amount_syp, wi.amount_syp)                         AS "installmentAmount",
              COALESCE(ci.remaining_balance, mi.remaining_balance, wi.remaining_balance)    AS "installmentRemaining",
              ot.expected_amount_syp      AS "expectedAmount",
              ot.receivable_source_label  AS "receivableLabel",
              EXISTS (
                SELECT 1
                  FROM gift_delivery_task_records gift_link
                  JOIN gift_records gr ON gr.id = gift_link.gift_record_id
                 WHERE gift_link.open_task_id = ot.id
                   AND gift_link.is_active = TRUE
                   AND gr.status = 'delivery_task_created'
              ) AS "hasGiftDeliveryLink",
              EXISTS (
                SELECT 1
                  FROM open_task_golden_warranties warranty_link
                  JOIN device_warranties dw ON dw.id = warranty_link.warranty_id
                 WHERE warranty_link.task_id = ot.id
                   AND warranty_link.link_status = 'active'
                   AND dw.warranty_type = 'golden'
                   AND dw.status = 'active'
                   AND dw.card_delivery_task_id IS NULL
              ) AS "hasGoldenWarrantyLink",
              idev.installation_address_text AS "taskAddress",
              idev.installation_geo_unit_id  AS "taskGeoUnitId"
         FROM open_tasks ot
         LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
         LEFT JOIN contracts ct ON ct.id = ot.contract_id
         LEFT JOIN contract_installments ci ON ci.id = ot.installment_id
         LEFT JOIN emergency_installments mi ON mi.id = ot.maintenance_installment_id
         LEFT JOIN device_warranty_installments wi ON wi.id = ot.warranty_installment_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
        WHERE ot.client_id = $1
          AND ot.branch_id = $2
          AND ot.status IN ('open', 'needs_follow_up')
        ORDER BY ot.created_at ASC`,
      [visit.client_id, visit.branch_id],
    );
    const pullableRows = rows
      .filter((row: any) => getOpenTaskLinkageIssue(row) == null)
      .map(({ hasGiftDeliveryLink: _giftLink, hasGoldenWarrantyLink: _warrantyLink, ...row }: any) => row);
    // USD-linked contract installments carry today's due (migr 493).
    return res.json(await attachReceivableUsdDues(pool, pullableRows));
  } catch (err: any) {
    console.error('[field-visits] GET /:id/pullable-tasks error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل جلب المهام القابلة للسحب' });
  }
});

/**
 * DELETE /api/field-visits/:id/tasks/:visitTaskId
 * Undo a pull (DEC-010 D-PB8). Allowed only when the visit_task:
 *   1. was added via pull (added_via = 'pull') — never an original booked task, and
 *   2. has no result yet (still pending).
 * Effect: delete the visit_task, restore the open_task to its last_waiting_status.
 */
router.delete('/:id/tasks/:visitTaskId', requirePermission('field_visits.edit', 'field_visits.edit_results'), async (req, res) => {
  const fieldVisitId = Number(req.params.id);
  const visitTaskId = Number(req.params.visitTaskId);
  if (!Number.isInteger(fieldVisitId) || fieldVisitId <= 0 ||
      !Number.isInteger(visitTaskId) || visitTaskId <= 0) {
    return res.status(400).json({ error: 'معرّف غير صالح' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT vt.id, vt.source_open_task_id, vt.added_via,
              fv.status AS visit_status, fv.branch_id, fv.team_responsible_user_id,
              vtr.id AS result_id,
              EXISTS (SELECT 1 FROM visit_task_results old WHERE old.visit_task_id = vt.id) AS had_result
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
        WHERE vt.id = $1 AND vt.field_visit_id = $2
        LIMIT 1`,
      [visitTaskId, fieldVisitId],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'المهمة غير موجودة ضمن هذه الزيارة' });
    }
    const row = rows[0];
    const authContext = getAuthContext(req);
    if (row.visit_status !== 'in_progress') {
      // DEC-023 D6: inside an edit session, a task pulled by mistake can be taken back out.
      const editState = await loadVisitEditState(client, fieldVisitId, true);
      let editable = true;
      try { assertVisitEditable(editState, { completingSession: true }); } catch { editable = false; }
      if (!editable || editState?.editSessionId == null) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'إلغاء السحب متاح أثناء سير الزيارة، أو في وضع التعديل.' });
      }
      if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: row.branch_id }).allowed) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'ليس لديك صلاحية تعديل نتائج زيارات هذا الفرع' });
      }
    } else if (!(await canEditVisit(authContext, fieldVisitId, client))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح بتعديل هذه الزيارة ضمن نطاق صلاحيتك' });
    }
    // A visit task that ever carried a result keeps its history (DEC-023 D5).
    if (row.had_result && row.result_id == null) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'لهذه المهمة نتيجة متراجَع عنها في هذه الزيارة — أعد إدخال نتيجتها بدل إلغاء السحب.' });
    }
    if (row.added_via !== 'pull') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'لا يمكن إلغاء سحب مهمة أصلية من حجز الزيارة — تُلغى عبر إلغاء/عدم إتمام (DEC-010 D-PB8).' });
    }
    if (row.result_id != null) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'لا يمكن إلغاء السحب بعد تسجيل نتيجة — عدّل النتيجة بدلاً من ذلك (DEC-010 D-PB8).' });
    }

    await client.query(`DELETE FROM visit_tasks WHERE id = $1`, [visitTaskId]);
    await refreshVisitType(client, fieldVisitId);
    if (row.source_open_task_id) {
      await client.query(
        `UPDATE open_tasks
            SET status = COALESCE(last_waiting_status, 'open'),
                updated_at = NOW()
          WHERE id = $1 AND status = 'scheduled'`,
        [row.source_open_task_id],
      );
    }
    await client.query('COMMIT');
    return res.json({
      success: true,
      removedVisitTaskId: visitTaskId,
      restoredOpenTaskId: row.source_open_task_id ?? null,
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('[field-visits] DELETE /:id/tasks/:visitTaskId error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل إلغاء سحب المهمة' });
  } finally {
    client.release();
  }
});

// ============================================================================
// Referral sheet endpoints — DEC-007 D40, D41
// ============================================================================

/**
 * GET /api/field-visits/:id/referral-sheet
 * Returns the referral_sheet bound to this visit (if any). Frontend uses this
 * to decide whether to show "إضافة لائحة جديدة" or "تعديل عدد اللائحة".
 */
router.get('/:id/referral-sheet', requirePermission('field_visits.view', 'field_visits.my_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const { rows: visitRows } = await pool.query(
      `SELECT id, branch_id, team_snapshot,
              reassigned_supervisor_id, reassigned_technician_id, reassigned_trainee_id
         FROM field_visits
        WHERE id = $1
        LIMIT 1`,
      [visitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canReadFieldVisitWorkspace(authContext, visitRows[0]))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    const { rows } = await pool.query(
      `SELECT id,
              field_visit_id  AS "fieldVisitId",
              target_candidates AS "targetCandidates",
              owner_user_id   AS "ownerUserId",
              status,
              referral_name_snapshot AS "referralNameSnapshot",
              referral_address_text  AS "referralAddressText"
         FROM referral_sheets
        WHERE field_visit_id = $1
        LIMIT 1`,
      [visitId],
    );
    return res.json(rows[0] ?? null);
  } catch (err: any) {
    console.error('[field-visits] GET /:id/referral-sheet error:', err);
    res.status(500).json({ error: 'فشل تحميل اللائحة' });
  }
});

/**
 * POST /api/field-visits/:id/referral-sheet  (DEC-007 D41)
 *
 * Creates a referral_sheet bound to this visit. Only allowed while the visit
 * is in_progress or ended (D46). The team_responsible_user_id snapshot decides
 * the owner_user_id (D47).
 */
router.post('/:id/referral-sheet', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const authContext = getAuthContext(req);
    const body = req.body ?? {};
    const targetCandidates = Number.isFinite(body.targetCandidates) && body.targetCandidates >= 0
      ? Math.floor(body.targetCandidates)
      : 0;

    const { rows: visitRows } = await pool.query(
      `SELECT fv.id, fv.client_id, fv.branch_id, fv.status,
              fv.scheduled_date, fv.team_responsible_user_id,
              c.name AS client_name,
              c.detailed_address AS client_address
         FROM field_visits fv
         LEFT JOIN clients c ON c.id = fv.client_id
        WHERE fv.id = $1
        LIMIT 1`,
      [visitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    const visit = visitRows[0];
    if (!(await canEditVisit(authContext, visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    }
    if (visit.status !== 'in_progress' && visit.status !== 'ended') {
      return res.status(409).json({
        error: `إنشاء اللائحة مسموح فقط بعد بدء الزيارة (الحالة الحالية: «${visitStatusLabel(visit.status)}») — DEC-007 D46`,
      });
    }

    // DEC-007 D40: enforce one referral_sheet per field_visit
    const { rows: existing } = await pool.query(
      'SELECT id FROM referral_sheets WHERE field_visit_id = $1 LIMIT 1',
      [visitId],
    );
    if (existing.length > 0) {
      return res.status(409).json({ error: 'يوجد لائحة لهذه الزيارة سابقاً — استخدم تعديل target_candidates' });
    }

    const ownerUserId = visit.team_responsible_user_id ?? authContext.userId ?? null;
    const creatorUserId = authContext.userId ?? ownerUserId;

    // DEF-047: assign the list to its owner (D47 team snapshot), as a list made
    // on the name-lists page is assigned to its owner. ASSIGNED-scope view/edit
    // read assigned_hr_user_id only, so an empty assignee hid the list from its
    // own supervisor. Same eligibility rule as the page; an ineligible owner
    // leaves the list unassigned for manual assignment.
    let assignedHrUserId: number | null = null;
    if (ownerUserId != null) {
      const { rows: eligibleRows } = await pool.query(
        `SELECT u.id
           FROM hr_users u
           LEFT JOIN roles r ON r.id = u.role_id
           LEFT JOIN employees e ON e.id = u.employee_id
          WHERE u.id = $1
            AND ${eligibleHrUserWithPermissionCondition('u', 'r', 'e', 'candidates.name_lists.can_be_assigned')}`,
        [ownerUserId],
      );
      assignedHrUserId = eligibleRows[0] ? Number(eligibleRows[0].id) : null;
    }

    const { rows: created } = await pool.query(
      `INSERT INTO referral_sheets (
         referral_type, referral_entity_id,
         referral_name_snapshot, referral_address_text,
         referral_origin_channel,
         field_visit_id,
         owner_user_id,
         branch_id,
         target_candidates,
         status,
         referral_date,
         created_by,
         assigned_hr_user_id
       ) VALUES (
         'client', $1,
         $2, $3,
         'visit',
         $4,
         $5,
         $6,
         $7,
         'New',
         $8,
         $9,
         $10
       )
       RETURNING id, target_candidates AS "targetCandidates", status, owner_user_id AS "ownerUserId",
                 assigned_hr_user_id AS "assignedHrUserId"`,
      [
        visit.client_id,
        visit.client_name ?? null,
        visit.client_address ?? null,
        visitId,
        ownerUserId,
        visit.branch_id,
        targetCandidates,
        String(visit.scheduled_date ?? '').slice(0, 10),
        creatorUserId,
        assignedHrUserId,
      ],
    );

    return res.json({ fieldVisitId: visitId, ...created[0] });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/referral-sheet error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل إنشاء اللائحة' });
  }
});

/**
 * PATCH /api/field-visits/:id/referral-sheet/target  (DEC-007 D41)
 * Updates target_candidates on the visit's referral_sheet. The count is the
 * ceiling for the sheet's names, so it is open only while the visit is
 * in progress or ended (D46), and is fixed from the first name entered.
 */
router.patch('/:id/referral-sheet/target', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const targetCandidates = Number(req.body?.targetCandidates);
    if (!Number.isFinite(targetCandidates) || targetCandidates < 0) {
      return res.status(400).json({ error: 'targetCandidates يجب أن يكون رقماً ≥ 0' });
    }
    const { rows: visitRows } = await pool.query(
      'SELECT branch_id, status FROM field_visits WHERE id = $1 LIMIT 1',
      [visitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canEditVisit(getAuthContext(req), visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    }
    if (visitRows[0].status !== 'in_progress' && visitRows[0].status !== 'ended') {
      return res.status(409).json({
        error: `تعديل عدد الأسماء مسموح فقط خلال الزيارة أو بعد إنهائها وقبل اكتمالها (الحالة الحالية: «${visitStatusLabel(visitRows[0].status)}»)`,
      });
    }
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const sheet = await setVisitSheetTarget(db, visitId, Math.floor(targetCandidates));
      await db.query('COMMIT');
      return res.json(sheet);
    } catch (err) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      db.release();
    }
  } catch (err: any) {
    if (err instanceof ReferralSheetCapacityError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error('[field-visits] PATCH /:id/referral-sheet/target error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل التحديث' });
  }
});

// ============================================================================
// Visit survey endpoints — DEC-007 D42, D43, D44
// ============================================================================

/**
 * GET /api/field-visits/:id/survey
 * Returns the visit's survey row if it exists.
 */
router.get('/:id/survey', requirePermission('field_visits.view', 'field_visits.my_visits.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const { rows: visitRows } = await pool.query(
      `SELECT id, branch_id, team_snapshot,
              reassigned_supervisor_id, reassigned_technician_id, reassigned_trainee_id
         FROM field_visits
        WHERE id = $1
        LIMIT 1`,
      [visitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canReadFieldVisitWorkspace(authContext, visitRows[0]))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }
    const { rows } = await pool.query(
      `SELECT id,
              field_visit_id                    AS "fieldVisitId",
              is_skipped                        AS "isSkipped",
              skip_reason                       AS "skipReason",
              filled_by_user_id                 AS "filledByUserId",
              filled_at                         AS "filledAt",
              household_members_count           AS "householdMembersCount",
              drinking_water_source             AS "drinkingWaterSource",
              tds_test_result                   AS "tdsTestResult",
              hardness_test_drops               AS "hardnessTestDrops",
              demo_kit_tds_result               AS "demoKitTdsResult",
              customer_opinion_water_source     AS "customerOpinionWaterSource",
              customer_opinion_demo_kit         AS "customerOpinionDemoKit",
              customer_opinion_purification_idea AS "customerOpinionPurificationIdea",
              customer_purchase_intent          AS "customerPurchaseIntent",
              expected_payment_method           AS "expectedPaymentMethod",
              area_evaluation                   AS "areaEvaluation"
         FROM visit_surveys
        WHERE field_visit_id = $1
        LIMIT 1`,
      [visitId],
    );
    return res.json(rows[0] ?? null);
  } catch (err: any) {
    console.error('[field-visits] GET /:id/survey error:', err);
    res.status(500).json({ error: 'فشل تحميل الاستبيان' });
  }
});

const SURVEY_REQUIRED_FIELDS = [
  'householdMembersCount',
  'drinkingWaterSource',
  'tdsTestResult',
  'hardnessTestDrops',
  'demoKitTdsResult',
  'customerOpinionWaterSource',
  'customerOpinionDemoKit',
  'customerOpinionPurificationIdea',
  'customerPurchaseIntent',
  'expectedPaymentMethod',
  'areaEvaluation',
] as const;

/**
 * POST /api/field-visits/:id/survey  (DEC-007 D42, D43)
 *
 * Upserts a filled visit_survey. All 11 fields must be present. Triggers
 * checkAndCompleteVisit on success.
 */
router.post('/:id/survey', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const authContext = getAuthContext(req);
    const body = req.body ?? {};

    // 1. Verify visit status allows survey edit (DEC-007 D46)
    const { rows: visitRows } = await pool.query(
      'SELECT id, branch_id, status FROM field_visits WHERE id = $1 LIMIT 1',
      [visitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canEditVisit(authContext, visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    }
    if (visitRows[0].status !== 'in_progress' && visitRows[0].status !== 'ended') {
      return res.status(409).json({
        error: `تعبئة الاستبيان مسموحة فقط بعد بدء الزيارة (الحالة الحالية: «${visitStatusLabel(visitRows[0].status)}») — DEC-007 D46`,
      });
    }

    // 2. Validate every required field present
    const missing = SURVEY_REQUIRED_FIELDS.filter((k) => body[k] === undefined || body[k] === null || body[k] === '');
    if (missing.length > 0) {
      return res.status(400).json({ error: `حقول مفقودة: ${missing.join(', ')}` });
    }

    const filledByUserId = authContext.userId ?? null;

    // 3. Upsert (insert or update if a row already exists)
    const { rows: upserted } = await pool.query(
      `INSERT INTO visit_surveys (
         field_visit_id,
         is_skipped, skip_reason,
         filled_by_user_id, filled_at,
         household_members_count, drinking_water_source,
         tds_test_result, hardness_test_drops, demo_kit_tds_result,
         customer_opinion_water_source, customer_opinion_demo_kit,
         customer_opinion_purification_idea, customer_purchase_intent,
         expected_payment_method, area_evaluation
       ) VALUES (
         $1,
         FALSE, NULL,
         $2, NOW(),
         $3, $4,
         $5, $6, $7,
         $8, $9,
         $10, $11,
         $12, $13
       )
       ON CONFLICT (field_visit_id) DO UPDATE SET
         is_skipped                          = FALSE,
         skip_reason                         = NULL,
         filled_by_user_id                   = EXCLUDED.filled_by_user_id,
         filled_at                           = NOW(),
         household_members_count             = EXCLUDED.household_members_count,
         drinking_water_source               = EXCLUDED.drinking_water_source,
         tds_test_result                     = EXCLUDED.tds_test_result,
         hardness_test_drops                 = EXCLUDED.hardness_test_drops,
         demo_kit_tds_result                 = EXCLUDED.demo_kit_tds_result,
         customer_opinion_water_source       = EXCLUDED.customer_opinion_water_source,
         customer_opinion_demo_kit           = EXCLUDED.customer_opinion_demo_kit,
         customer_opinion_purification_idea  = EXCLUDED.customer_opinion_purification_idea,
         customer_purchase_intent            = EXCLUDED.customer_purchase_intent,
         expected_payment_method             = EXCLUDED.expected_payment_method,
         area_evaluation                     = EXCLUDED.area_evaluation,
         updated_at                          = NOW()
       RETURNING id, field_visit_id AS "fieldVisitId"`,
      [
        visitId,
        filledByUserId,
        Number(body.householdMembersCount),
        String(body.drinkingWaterSource),
        Number(body.tdsTestResult),
        Number(body.hardnessTestDrops),
        Number(body.demoKitTdsResult),
        String(body.customerOpinionWaterSource),
        String(body.customerOpinionDemoKit),
        String(body.customerOpinionPurificationIdea),
        Boolean(body.customerPurchaseIntent),
        String(body.expectedPaymentMethod),
        String(body.areaEvaluation),
      ],
    );

    // 4. Trigger auto-completion check (DEC-007 P-DEC007-04)
    const completion = await checkAndCompleteVisit(visitId, filledByUserId);

    return res.json({ survey: upserted[0], completion });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/survey error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل حفظ الاستبيان' });
  }
});

/**
 * POST /api/field-visits/:id/survey/skip  (DEC-007 D42)
 *
 * Records that the survey was skipped with a reason from system_lists.
 * Body: { skipReason: string }. Triggers checkAndCompleteVisit on success.
 */
router.post('/:id/survey/skip', requirePermission('field_visits.edit'), async (req, res) => {
  try {
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const authContext = getAuthContext(req);
    const skipReason = String(req.body?.skipReason ?? '').trim();
    if (!skipReason) return res.status(400).json({ error: 'skipReason مطلوب' });

    const { rows: visitRows } = await pool.query(
      'SELECT id, branch_id, status FROM field_visits WHERE id = $1 LIMIT 1',
      [visitId],
    );
    if (visitRows.length === 0) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!(await canEditVisit(authContext, visitId))) {
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    }
    if (visitRows[0].status !== 'in_progress' && visitRows[0].status !== 'ended') {
      return res.status(409).json({
        error: `تسجيل التخطي مسموح فقط بعد بدء الزيارة — DEC-007 D46`,
      });
    }

    // Insert OR overwrite an existing row with the skipped form
    const { rows: upserted } = await pool.query(
      `INSERT INTO visit_surveys (
         field_visit_id, is_skipped, skip_reason
       ) VALUES ($1, TRUE, $2)
       ON CONFLICT (field_visit_id) DO UPDATE SET
         is_skipped                          = TRUE,
         skip_reason                         = EXCLUDED.skip_reason,
         filled_by_user_id                   = NULL,
         filled_at                           = NULL,
         household_members_count             = NULL,
         drinking_water_source               = NULL,
         tds_test_result                     = NULL,
         hardness_test_drops                 = NULL,
         demo_kit_tds_result                 = NULL,
         customer_opinion_water_source       = NULL,
         customer_opinion_demo_kit           = NULL,
         customer_opinion_purification_idea  = NULL,
         customer_purchase_intent            = NULL,
         expected_payment_method             = NULL,
         area_evaluation                     = NULL,
         updated_at                          = NOW()
       RETURNING id, field_visit_id AS "fieldVisitId", skip_reason AS "skipReason"`,
      [visitId, skipReason],
    );

    const completion = await checkAndCompleteVisit(visitId, authContext.userId ?? null);
    return res.json({ survey: upserted[0], completion });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/survey/skip error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل تسجيل التخطي' });
  }
});

// ============================================================================
// POST /field-visits/:id/reopen — DEC-004 D11
// ============================================================================
// Reopens a `closed` visit. Gated by the new field_visits.reopen_closed
// permission (migration 219). A reason is mandatory and stored as a closing
// note for audit. The visit returns to `ended` (the last pre-close state),
// since post-close edits go through the standard "update_result" flow.
router.post('/:id/reopen', requirePermission('field_visits.reopen_closed'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.id);
    if (!Number.isFinite(visitId)) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason) return res.status(400).json({ error: 'سبب الفتح مطلوب' });

    const { rows: fvRows } = await pool.query(
      'SELECT id, branch_id, status, completed_at FROM field_visits WHERE id = $1',
      [visitId],
    );
    if (!fvRows[0]) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!authorize(authContext, { permission: 'field_visits.reopen_closed', branchId: fvRows[0].branch_id }).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    }
    if (fvRows[0].status !== 'closed') {
      return res.status(409).json({ error: `الزيارة ليست مُقفلة (الحالة: «${visitStatusLabel(fvRows[0].status)}»)` });
    }

    // DEC-023 D9: a visit with a completion stamp reopens to completed, and
    // only while its edit window is open. Older visits keep the old path.
    const editState = fvRows[0].completed_at ? await loadVisitEditState(pool, visitId) : null;
    if (editState && !editState.windowOpen) {
      return res.status(409).json({ error: 'انتهت مهلة تعديل هذه الزيارة — لا يمكن فتحها' });
    }
    await pool.query(
      `UPDATE field_visits
          SET status     = ${editState ? "'completed'" : "'ended'"},
              closed_by  = NULL,
              closed_at  = NULL,
              field_notes = COALESCE(field_notes || E'\n\n', '') || $2,
              updated_at = NOW()
        WHERE id = $1`,
      [visitId, `[reopen by user #${authContext.userId} at ${new Date().toISOString()}] ${reason}`],
    );
    await pool.query(
      `UPDATE visit_tasks
          SET status = 'completed',
              updated_at = NOW()
        WHERE field_visit_id = $1
          AND status = 'closed'`,
      [visitId],
    );

    return res.json({ success: true });
  } catch (err: any) {
    console.error('[field-visits] POST /:id/reopen error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل فتح الزيارة' });
  }
});

// ============================================================================
// POST /field-visits/:visitId/tasks/:taskId/result
// ============================================================================
// Unified task-result entrypoint. Routes by visit_tasks.task_type to the
// exhaustive shared registry. Each reflection service writes visit_task_results
// plus its side tables, reflects onto open_tasks, and invokes the visit
// completion guard in one transaction.
// GET /api/field-visits/:visitId/tasks/:taskId/usd-due — D5: the collection
// modal re-reads the USD-linked due (priced at the visit day) right before it
// submits, so a changed rate shows the new amount instead of a rejection.
router.get('/:visitId/tasks/:taskId/usd-due', requirePermission('tasks.results.record', 'field_visits.edit_results'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.visitId);
    const taskId = Number(req.params.taskId);
    const { rows } = await pool.query(
      `SELECT vt.id, fv.branch_id, ot.installment_id AS "installmentId",
              ot.maintenance_installment_id AS "maintenanceInstallmentId"
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         LEFT JOIN open_tasks ot ON ot.id = vt.source_open_task_id
        WHERE vt.id = $1 AND vt.field_visit_id = $2 LIMIT 1`,
      [taskId, visitId],
    );
    if (!rows[0]) return res.status(404).json({ error: 'المهمة غير موجودة ضمن هذه الزيارة' });
    if (!['tasks.results.record', 'field_visits.edit_results'].some(permission =>
      authorize(authContext, { permission, branchId: rows[0].branch_id }).allowed)) {
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    }
    const collectionDay = await getVisitCollectionDay(pool, visitId);
    const [withDue] = await attachReceivableUsdDues(pool, [rows[0]], 'installmentId', 'maintenanceInstallmentId', collectionDay);
    const dayRate = await getRateOn(pool, collectionDay);
    return res.json({ collectionDay, rate: dayRate?.rate ?? null, usdDue: withDue.usdDue });
  } catch (err: any) {
    console.error('[field-visits] GET usd-due error:', err);
    return res.status(500).json({ error: err?.message ?? 'فشل حساب المستحق' });
  }
});

// ============================================================================
// DEC-023 phase 1: «تراجع من هنا» on one task of a completed visit, and the
// end of the edit session it opens. See services/visitResultRevert.ts.
// ============================================================================
// D1/D2: what «تراجع من هنا» will revert, for the confirmation dialog.
router.get('/:visitId/tasks/:taskId/revert-chain', requirePermission('field_visits.edit_results'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.visitId);
    const taskId = Number(req.params.taskId);
    if (![visitId, taskId].every(id => Number.isSafeInteger(id) && id > 0)) {
      return res.status(400).json({ error: 'معرف الزيارة أو المهمة غير صالح' });
    }
    const state = await loadVisitEditState(pool, visitId);
    if (!state) return res.status(404).json({ error: 'الزيارة غير موجودة' });
    if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: state.branchId }).allowed) {
      return res.status(403).json({ error: 'ليست لديك صلاحية تعديل نتائج زيارات هذا الفرع' });
    }
    const chain = await loadRevertChain(pool, visitId, taskId);
    const paidByResult=new Map<number,number>();
    for(const link of chain) if(isMaintenance(link.taskType)){
      if(!await allowsMaintenanceVisit(pool,authContext,visitId,'field_visits.edit_results'))return res.status(403).json({error:'الزيارة خارج نطاق صلاحيتك'});
      assertVisitEditable(state);
      const {detail}=await inspectMaintenance(pool,link.openTaskId,link.resultId,false,true);
      paidByResult.set(link.resultId,Number(detail.paid??0));
    }
    return res.json({
      chain: chain.map(link => ({
        ...link,
        revertible: Boolean(VISIT_REVERTIBLE_TASK_TYPES[link.taskType]) && link.journaled,
        // The payment recorded inside a maintenance result: the revert reverses it.
        reversedPaidSyp: paidByResult.get(link.resultId) ?? 0,
      })),
    });
  } catch (error) {
    if(error instanceof MaintenanceReversalError)
      return res.status(error.status).json(await error.publicResponse(pool, getAuthContext(req)));
    if(error instanceof VisitResultRevertError) return res.status(error.status).json({error:error.message});
    console.error('[field-visits] revert chain failed', error);
    return res.status(500).json({ error: 'فشل تحميل سلسلة التراجع' });
  }
});

router.post('/:visitId/tasks/:taskId/revert', requirePermission('field_visits.edit_results'), async (req, res) => {
  const authContext = getAuthContext(req);
  const visitId = Number(req.params.visitId);
  const taskId = Number(req.params.taskId);
  if (![visitId, taskId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف الزيارة أو المهمة غير صالح' });
  }
  // Owner decision 2026-12-02 (migr 521): the reason comes from its list.
  let revertReason: ResolvedResultReason;
  try {
    revertReason = await resolveResultReason(pool, 'revert', req.body);
  } catch (error) {
    if (error instanceof ResultReasonError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const selected=await db.query('SELECT task_type FROM visit_tasks WHERE id=$1 AND field_visit_id=$2',[taskId,visitId]);
    if(isMaintenance(selected.rows[0]?.task_type)&&!await allowsMaintenanceVisit(db,authContext,visitId,'field_visits.edit_results',true))
      throw new VisitResultRevertError('الزيارة خارج نطاق صلاحيتك',403);
    await useResultReason(db, revertReason);
    const result = await revertVisitTaskResult(db, visitId, taskId, revertReason.text, authContext.userId,
      branchId => authorize(authContext, { permission: 'field_visits.edit_results', branchId }).allowed);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error: any) {
    await db.query('ROLLBACK');
    if(error instanceof MaintenanceReversalError)
      return res.status(error.status).json(await error.publicResponse(db, authContext));
    if (error instanceof VisitResultRevertError || (Number.isInteger(error?.status) && /ReversalError$/.test(String(error?.name)))) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('[field-visits] revert result failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن النتيجة' });
  } finally {
    db.release();
  }
});

router.post('/:id/edit-session/finish', requirePermission('field_visits.edit_results'), async (req, res) => {
  const authContext = getAuthContext(req);
  const visitId = Number(req.params.id);
  if (!Number.isSafeInteger(visitId) || visitId <= 0) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await finishVisitEditSession(db, visitId, authContext.userId,
      branchId => authorize(authContext, { permission: 'field_visits.edit_results', branchId }).allowed);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error: any) {
    await db.query('ROLLBACK');
    if (error instanceof VisitResultRevertError) return res.status(error.status).json({ error: error.message });
    console.error('[field-visits] finish edit session failed', error);
    return res.status(500).json({ error: 'فشل إنهاء التعديل' });
  } finally {
    db.release();
  }
});

router.post('/:visitId/tasks/:taskId/result', requirePermission('tasks.results.record', 'field_visits.edit_results'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const visitId = Number(req.params.visitId);
    const taskId  = Number(req.params.taskId);
    if (!Number.isInteger(visitId) || visitId <= 0) return res.status(400).json({ error: 'معرف الزيارة غير صالح' });
    if (!Number.isInteger(taskId)  || taskId  <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    // Verify the visit_task belongs to the requested visit and resolve task_type.
    const { rows: vtRows } = await pool.query(
      `SELECT vt.id, vt.task_type, vt.field_visit_id, fv.branch_id, fv.completed_at, fv.status AS visit_status
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.id = $1 AND vt.field_visit_id = $2 LIMIT 1`,
      [taskId, visitId],
    );
    if (vtRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة ضمن هذه الزيارة' });
    // DEC-023 D4/D6/D7: once the visit has completed, a missing result can only
    // be one that was reverted, entered again by the editor inside the edit
    // session and the window.
    const { rowCount: activeResults } = await pool.query(
      'SELECT 1 FROM visit_task_results WHERE visit_task_id = $1 AND reverted_at IS NULL LIMIT 1', [taskId],
    );
    const redo = vtRows[0].completed_at != null && !activeResults;
    if (redo) {
      if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: vtRows[0].branch_id }).allowed) {
        return res.status(403).json({ error: 'إعادة إدخال النتيجة بعد اكتمال الزيارة تحتاج صلاحية تعديل نتائج الزيارة' });
      }
      const editState = await loadVisitEditState(pool, visitId);
      try {
        assertVisitEditable(editState, { completingSession: true });
      } catch (error) {
        return res.status(409).json({ error: (error as Error).message });
      }
      if (editState.editSessionId == null) {
        return res.status(409).json({ error: 'الزيارة ليست في وضع التعديل — تراجع عن النتيجة أولاً' });
      }
    } else if (
      // The editor's maintenance edit is checked below (owner decision 2026-12-03).
      !(vtRows[0].visit_status === 'completed' && activeResults && !VISIT_REVERTIBLE_TASK_TYPES[vtRows[0].task_type])
      && !authorize(authContext, { permission: 'tasks.results.record', branchId: vtRows[0].branch_id }).allowed
    ) {
      // Unified result gate: one permission records results for every task type.
      return res.status(403).json({ error: 'ليس لديك صلاحية تسجيل نتائج المهام' });
    }

    const taskType = vtRows[0].task_type;
    if(isMaintenance(taskType)&&!await allowsMaintenanceVisit(pool,authContext,visitId,redo?'field_visits.edit_results':'tasks.results.record'))
      return res.status(403).json({error:'الزيارة خارج نطاق صلاحيتك'});
    const body = req.body ?? {};
    const applyResult = VISIT_TASK_RESULT_APPLIERS[taskType as VisitResultTaskType];
    if (applyResult) {
      // A second submission is an edit of the recorded result: the previous
      // version is kept in visit_task_result_revisions (migration 475) and
      // the task log marks the resulting changes as 'result_edit'.
      const { rows: existingResult } = await pool.query(
        `SELECT 1 FROM visit_task_results WHERE visit_task_id = $1 AND reverted_at IS NULL LIMIT 1`,
        [taskId],
      );
      const isEdit = existingResult.length > 0;
      // DEC-023 §3: a type that can be reverted is corrected only by reverting.
      if (isEdit && VISIT_REVERTIBLE_TASK_TYPES[taskType]) {
        return res.status(409).json({
          error: 'لهذه المهمة نتيجة مسجّلة. لتعديلها استخدم «تراجع من هنا» بعد اكتمال الزيارة',
        });
      }
      // D11: the new result is tied to the revert operation it replaces.
      const { rows: [lastRevert] } = redo ? await pool.query(
        `SELECT revert_operation_id FROM visit_task_results
          WHERE visit_task_id = $1 AND reverted_at IS NOT NULL ORDER BY reverted_at DESC LIMIT 1`,
        [taskId],
      ) : { rows: [] as any[] };
      let editReason = typeof body.edit_reason === 'string' && body.edit_reason.trim()
        ? body.edit_reason.trim()
        : null;
      // Owner decision 2026-12-03 (until the maintenance revert exists, DEC-027 §3):
      // after completion a maintenance result is saved again only by the results
      // editor (D7), inside the window (D8), with a reason from the revert list (D18).
      if (isEdit && vtRows[0].visit_status === 'completed') {
        if (!authorize(authContext, { permission: 'field_visits.edit_results', branchId: vtRows[0].branch_id }).allowed) {
          return res.status(403).json({ error: 'تعديل النتيجة بعد اكتمال الزيارة يحتاج صلاحية تعديل نتائج الزيارة' });
        }
        try {
          assertVisitEditable(await loadVisitEditState(pool, visitId), { completingSession: true });
        } catch (error) {
          return res.status(409).json({ error: (error as Error).message });
        }
        try {
          editReason = (await resolveResultReason(pool, 'revert', body)).text;
        } catch (error) {
          if (error instanceof ResultReasonError) return res.status(error.status).json({ error: error.message });
          throw error;
        }
      }
      const result = await runWithChangeContext(
        {
          changeContext: isEdit ? 'result_edit' : redo ? 'result_redo' : 'visit_result',
          changeReason: isEdit ? editReason : null,
          referenceId: lastRevert?.revert_operation_id != null ? Number(lastRevert.revert_operation_id) : undefined,
          // Lets the device activity log (498) name the task behind a status move.
          visitTaskId: taskId,
        },
        () => applyResult(taskId, body, authContext.userId),
      );
      return res.json({ success: true, ...result });
    }

    return res.status(501).json({
      error: `تسجيل نتيجة موحَّد غير مدعوم بعد لنوع المهمة «${taskTypeLabel(String(taskType))}»`,
    });
  } catch (err: any) {
    if (
      err instanceof ResultValidationError
      || err instanceof DeviceTaskEligibilityError
      || err instanceof GoldenWarrantyCardDeliveryError
    ) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[field-visits] POST /:visitId/tasks/:taskId/result error:', err);
    res.status(500).json({ error: err?.message ?? 'فشل تسجيل النتيجة' });
  }
});

export default router;
