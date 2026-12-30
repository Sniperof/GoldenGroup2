import { sameStoredAcceptedTerms, sameStoredOfferPrice, validateOfferPaymentTerms, validateNewOfferPrice } from '../services/deviceOfferPricing.js';
import { activeSameTypeTaskMessage, findActiveSameTypeTask } from '../services/activeSameTypeTask.js';
import { lockMaintenanceDevice } from '../services/maintenanceDevice.js';
import { FollowUpDateError, parseFollowUpDate, setFollowUpDate } from '../services/followUpDate.js';
import { logger } from '../logger.js';
import {allowsMaintenanceVisit} from '../policies/maintenanceResultPolicy.js';
import { buildClientSnapshot, canReadServiceCard } from '../lib/clientSnapshot.js';
import { Router } from 'express';
import pool from '../db.js';
import { runWithChangeContext } from '../auditContext.js';
import { describeTeamSnapshots } from '../services/teamDisplay.js';
import { labelDeviceChange } from '../services/deviceActivityContext.js';
import {
  HIDDEN_OPERATIONAL_TASK_TYPES,
  canCancelOpenTaskBeforeScheduling,
  evaluateDeviceTaskEligibility,
  getTaskPhase,
  isHiddenOperationalTaskType,
  taskCreatePermissionKey,
  taskStatusLabel,
  taskTypeLabel,
  type OpenTaskStatus,
  type AuthContext,
} from '@golden-crm/shared';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission, getOrBuildAuthContext } from '../middleware/permission.js';
import { readRequestedBranchId, resolveBranchView, sendBranchViewRefusal } from '../services/branchViewService.js';
import { authorize, resolveListAccessScope } from '../services/authorizationService.js';
import { CollectionReversalError, loadReversalTarget, reverseOfficeInstallmentCollection } from '../services/collectionReversal.js';
import { applyCustomerSelfActivationResult, applyOfficeDeviceDemoResult, applyOfficeDeviceDeliveryResult, applyOfficeGiftDeliveryResult, applyOfficeGoldenWarrantyCardDeliveryResult, applyOfficeGoldenWarrantyOfferResult, applyOfficeInstallmentCollectionResult, ResultValidationError } from '../services/visitTaskResultReflection.js';
import { GoldenOfferReversalError, reverseOfficeGoldenOffer } from '../services/goldenOfferReversal.js';
import { DeviceDemoReversalError, reverseOfficeDeviceDemo } from '../services/deviceDemoReversal.js';
import { DeviceStageReversalError, reverseVisitDeviceActivation } from '../services/installationActivationReversal.js';
import { GoldenCardReversalError, reverseOfficeGoldenCardDelivery } from '../services/goldenCardDeliveryReversal.js';
import { GiftDeliveryReversalError, reverseOfficeGiftDelivery } from '../services/giftDeliveryReversal.js';
import { canRecordOfficeCollection, canRecordOfficeTaskResult, canReverseOfficeCollection } from '../policies/officeCollectionPolicy.js';
import { DeliveryReversalError, reverseOfficeDeviceDelivery } from '../services/deliveryReversal.js';
import { getTaskResultEditWindowHours, isWithinEditWindow } from '../services/taskResultEditWindow.js';
import { canViewOpenTask, canEditOpenTask, getOpenTaskListAccessPlan } from '../policies/openTaskPolicy.js';
import { canViewClient } from '../policies/clientPolicy.js';
import { supervisorAlertAccessPlan } from '../policies/supervisorAlertPolicy.js';
import { bookVisit, BookingError } from '../services/visitBooking.js';
import {
  buildCustomerOwnershipSelectColumns,
  buildCustomerOwnershipSql,
  buildClientLifecycleStatusSql,
  loadClientSubject,
  mapCustomerOwnership,
  personalOwnershipPredicate,
  redactPersonalAssignments,
} from '../services/customerOwnership.js';
import { claimContactTarget, ContactTargetLockError } from '../services/contactTargetLocks.js';
import {
  catalogUnavailablePayload,
  findUnavailableDeviceModelsForNewCommercialUse,
} from '../services/catalogActiveStateService.js';
import {
  OpenTaskCancellationError,
  cancelLockedOpenTaskBeforeScheduling,
  loadOpenTaskCancellationSubject,
} from '../services/openTaskCancellation.js';
import { OPEN_TASK_CLIENT_DEVICE_LIFECYCLE_SELECT } from '../services/openTaskClientProjection.js';
import {
  GoldenWarrantyCardDeliveryError,
  linkGoldenWarrantyCardsToTask,
  lockEligibleGoldenWarrantyCards,
  parseGoldenWarrantyIds,
} from '../services/goldenWarrantyCardDelivery.js';
import { findPlanningTeamLabel, lockPlanningDayMutation } from '../services/planningTaskCuration.js';
import { isInstallationGeoLevel, INSTALLATION_GEO_LEVEL_ERROR } from '../lib/installationGeoLevel.js';
import { attachReceivableUsdDues, attachUsdDues, getRateOn, getVisitCollectionDay } from '../services/fxRates.js';
import {
  INSTALLMENT_FK_COLUMN,
  loadCollectableInstallment,
  type InstallmentKind,
} from '../services/installmentCollectionTasks.js';

const router = Router();
router.use(requireAuth);

const VALID_TASK_STATUSES = [
  'open', 'needs_follow_up',
  'assigned', 'in_scheduling', 'scheduled',
  'waiting_execution', 'in_execution', 'ended',
  'completed', 'closed', 'cancelled',
] as const;

// Default planning window per task type (in days). Tasks with due_date > today + N are excluded from load.
// TODO: move to task_type_config table when implemented (G04/T04).
const PLANNING_WINDOW_DAYS: Record<string, number> = {
  device_demo: 7,
  emergency_maintenance: 0, // always urgent — no future-tasks expected
  device_delivery: 3,
  device_installation: 3,
  device_activation: 3,
  device_disconnection: 3,
  device_retrieval: 3,
  device_return: 3,
  device_transfer: 3,
};
const DEFAULT_PLANNING_WINDOW = 7;

function parseRequiredPlanningDate(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value
    : null;
}

async function lockPlanningBranchesForDate(
  db: { query: typeof pool.query },
  branchIds: number[],
  date: string,
) {
  for (const branchId of Array.from(new Set(branchIds)).sort((a, b) => a - b)) {
    await lockPlanningDayMutation(db, branchId, date);
  }
}

// Each operations task table is a filtered open_tasks view by task_type set,
// gated by its own `permission` (migration 288) so a role can be granted some
// tables and denied others. Editing stays on the unified open_tasks.edit.
const TASK_GROUP_CONFIG: Record<string, { taskTypes: string[]; emptyLabel: string; permission: string }> = {
  'device-demo': {
    taskTypes: ['device_demo'],
    emptyLabel: 'مهام عروض الأجهزة',
    permission: 'tasks.demo.view',
  },
  // Phase 6 follow-up — surface emergency tasks via the unified group page.
  // periodic_maintenance is included per the constitution but is cron-generated
  // (V2 scope), so it just appears here when present.
  'maintenance': {
    taskTypes: ['emergency_maintenance', 'periodic_maintenance'],
    emptyLabel: 'مهام الصيانة',
    permission: 'tasks.maintenance.view',
  },
  'collection': {
    taskTypes: ['installment_collection'],
    emptyLabel: 'مهام تحصيل الأقساط',
    permission: 'tasks.collection.view',
  },
  // After-sales = post-delivery service tasks. Device delivery/installation/
  // activation are their own tables below (product decision 2026-06-15).
  'after-sale-services': {
    taskTypes: ['device_checkup', 'device_retrieval', 'device_return', 'device_transfer'],
    emptyLabel: 'مهام خدمات ما بعد البيع',
    permission: 'tasks.after_sales.view',
  },
  'gift-delivery': {
    taskTypes: ['gift_delivery'],
    emptyLabel: 'مهام تسليم الهدايا',
    permission: 'tasks.gifts.view',
  },
  'warranty-services': {
    taskTypes: ['golden_warranty_offer', 'golden_warranty_card_delivery'],
    emptyLabel: 'مهام خدمات الكفالة',
    permission: 'tasks.warranty.view',
  },
  'device-delivery': {
    taskTypes: ['device_delivery'],
    emptyLabel: 'مهام تسليم الجهاز',
    permission: 'tasks.delivery.view',
  },
  'device-installation': {
    taskTypes: ['device_installation'],
    emptyLabel: 'مهام تركيب الجهاز',
    permission: 'tasks.installation.view',
  },
  'device-activation': {
    taskTypes: ['device_activation'],
    emptyLabel: 'مهام تشغيل الجهاز',
    permission: 'tasks.activation.view',
  },
  'device-disconnection': {
    taskTypes: ['device_disconnection'],
    emptyLabel: 'مهام فك الجهاز',
    permission: 'tasks.disconnection.view',
  },
  // Retrieval / return / transfer each get their own table (2026-10-29); they
  // share the after-sales view permission they had inside «ما بعد البيع».
  'device-retrieval': {
    taskTypes: ['device_retrieval'],
    emptyLabel: 'مهام سحب الجهاز',
    permission: 'tasks.after_sales.view',
  },
  'device-return': {
    taskTypes: ['device_return'],
    emptyLabel: 'مهام إرجاع الجهاز',
    permission: 'tasks.after_sales.view',
  },
  'device-transfer': {
    taskTypes: ['device_transfer'],
    emptyLabel: 'مهام نقل الجهاز',
    permission: 'tasks.after_sales.view',
  },
};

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

function shouldUseDeviceBranch(taskFamily: string, taskType: string): boolean {
  if (['installment_collection', 'maintenance_collection', 'dues_collection'].includes(taskType)) {
    return false;
  }
  return ['delivery', 'service', 'maintenance', 'emergency', 'warranty'].includes(taskFamily);
}

const GIFT_DELIVERY_INFO_COLUMNS = `
    gift_info.gift_record_id AS "giftRecordId",
    gift_info.gift_records_count AS "giftRecordsCount",
    gift_info.gift_name AS "giftName",
    gift_info.approved_quantity AS "approvedQuantity",
    gift_info.unit_label AS "unitLabel",
    gift_info.gift_beneficiary_name AS "giftBeneficiaryName",
`;

const GIFT_DELIVERY_INFO_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT
      MIN(gr.id) AS gift_record_id,
      COUNT(*)::int AS gift_records_count,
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
`;

// DEC-027 D3: attempts come from every channel. A visit attempt is a
// visit_task; an office / customer-self attempt is its result row itself.
// Reverted results stay attempts in the count but are never the last result.
const TASK_LAST_ATTEMPT_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT * FROM (
      SELECT fv.id AS visit_id, vt.id AS visit_task_id, fv.scheduled_date, fv.scheduled_time,
             vtr.final_decision, vtr.closed_at, vtr.execution_channel::text AS channel
        FROM visit_tasks vt
        JOIN field_visits fv ON fv.id = vt.field_visit_id
        JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
       WHERE vt.source_open_task_id = ot.id AND vtr.reverted_at IS NULL
      UNION ALL
      SELECT NULL::bigint, NULL::bigint, r.closed_at::date, to_char(r.closed_at, 'HH24:MI')::varchar,
             r.final_decision, r.closed_at, r.execution_channel::text
        FROM visit_task_results r
       WHERE r.open_task_id = ot.id AND r.execution_channel <> 'field_visit' AND r.reverted_at IS NULL
    ) attempt
    ORDER BY attempt.closed_at DESC NULLS LAST, attempt.visit_task_id DESC NULLS FIRST
    LIMIT 1
  ) last_attempt ON true`;

const TASK_ATTEMPTS_COUNT_LATERAL = `
  LEFT JOIN LATERAL (
    -- A visit is one attempt whatever its results; an office result is its own
    -- attempt unless it was reverted. A reverted result stays visible in the
    -- attempts list but is not counted (owner rule 2026-11-29, visit and office).
    SELECT ((SELECT COUNT(*) FROM visit_tasks vt WHERE vt.source_open_task_id = ot.id)
          + (SELECT COUNT(*) FROM visit_task_results r
              WHERE r.open_task_id = ot.id AND r.execution_channel <> 'field_visit'
                AND r.reverted_at IS NULL))::int AS count
  ) attempts_agg ON true`;

const OPEN_TASK_SELECT = `
  SELECT
    ot.*, 
    COALESCE(
      (SELECT ci.installment_number FROM contract_installments ci WHERE ci.id = ot.installment_id),
      (SELECT mi.installment_number FROM emergency_installments mi WHERE mi.id = ot.maintenance_installment_id)
    ) AS "installmentNumber",
    ot.client_snapshot AS "clientSnapshot",
    ot.contract_snapshot AS "contractSnapshot",
    ot.device_snapshot AS "deviceSnapshot",
    ot.team_snapshot AS "teamSnapshot",
    c.name AS "clientName",
    c.first_name AS "clientFirstName",
    c.father_name AS "clientFatherName",
    c.last_name AS "clientLastName",
    c.nickname AS "clientNickname",
    c.mobile AS "clientMobile",
    c.contacts AS "clientContacts",
    c.neighborhood AS "clientNeighborhood",
    c.governorate AS "clientGovernorate",
    c.district AS "clientDistrict",
    c.detailed_address AS "clientDetailedAddress",
    c.gps_coordinates AS "clientGps",
    c.occupation AS "clientOccupation",
    c.spouse_occupation AS "clientSpouseOccupation",
    c.water_source AS "clientWaterSource",
    c.rating AS "clientRating",
    c.referrers AS "clientReferrers",
    c.referrer_type AS "clientReferrerType",
    c.referrer_id AS "clientReferrerId",
    c.referrer_name AS "clientReferrerName",
    c.referral_notes AS "clientReferralNotes",
    c.notes AS "clientNotes",
    c.source_channel AS "clientSourceChannel",
    -- Level 2 §أ — lifecycle classification: LEAD / FOP / OP (computed live).
    ${buildClientLifecycleStatusSql('c')} AS "clientClassification",
    b.name AS "branchName",
    service_branch.name AS "serviceBranchName",
    creator.name AS "createdByName",
    ${GIFT_DELIVERY_INFO_COLUMNS}
    -- Active visit: a booked visit not yet resulted (story is "live"). Null otherwise.
    CASE WHEN active_visit.id IS NOT NULL THEN json_build_object(
      'id',            active_visit.id,
      'status',        active_visit.status,
      'scheduledDate', active_visit.scheduled_date,
      'scheduledTime', active_visit.scheduled_time,
      'visitTaskId',   active_visit.visit_task_id
    ) END AS "activeVisit",
    -- Last completed attempt (final_decision recorded). Null if no attempts have results yet.
    CASE WHEN last_attempt.final_decision IS NOT NULL THEN json_build_object(
      'channel',       last_attempt.channel,
      'visitId',       last_attempt.visit_id,
      'visitTaskId',   last_attempt.visit_task_id,
      'scheduledDate', last_attempt.scheduled_date,
      'scheduledTime', last_attempt.scheduled_time,
      'finalDecision', last_attempt.final_decision,
      'closedAt',      last_attempt.closed_at
    ) END AS "lastAttempt",
    COALESCE(attempts_agg.count, 0) AS "attemptsCount",
    completed_activity.completed_at AS "completedAt",
    CASE WHEN otp.superseded_reason IS NOT NULL THEN json_build_object(
      'reason',       otp.superseded_reason,
      'byOpenTaskId', otp.superseded_by_open_task_id,
      'at',           otp.superseded_at,
      'byUserId',     otp.superseded_by_user_id
    ) END AS "periodicSupersession",
    COALESCE(
      (SELECT json_agg(json_build_object(
         'userId', u2.id,
         'userName', u2.name,
         'roleDisplayName', COALESCE(r2.display_name, u2.role)
       ) ORDER BY ca.assigned_at)
       FROM client_assignments ca
       JOIN hr_users u2 ON u2.id = ca.hr_user_id
       LEFT JOIN roles r2 ON r2.id = u2.role_id
       WHERE ca.client_id = c.id),
      '[]'::json
    ) AS "assignments",
    ${buildCustomerOwnershipSelectColumns()}
  FROM open_tasks ot
  JOIN clients c ON c.id = ot.client_id
  LEFT JOIN branches b ON b.id = ot.branch_id
  LEFT JOIN branches service_branch ON service_branch.id = ot.service_branch_id
  LEFT JOIN branches cb ON cb.id = c.branch_id
  LEFT JOIN hr_users creator ON creator.id = ot.created_by
  LEFT JOIN open_task_periodic_payload otp ON otp.open_task_id = ot.id
  ${GIFT_DELIVERY_INFO_LATERAL}
  -- Active visit: at most one booking that hasn't been resulted yet.
  -- A booking is "scheduled" before start, "in_progress" during the field, "ended" after end
  -- but before result is saved. Once final_decision lands, the booking is no longer "active".
  LEFT JOIN LATERAL (
    SELECT
      fv.id,
      fv.status,
      fv.scheduled_date,
      fv.scheduled_time,
      vt.id AS visit_task_id
    FROM visit_tasks vt
    JOIN field_visits fv ON fv.id = vt.field_visit_id
    LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
    WHERE vt.source_open_task_id = ot.id
      AND vt.status <> 'cancelled'
      AND fv.status IN ('scheduled', 'in_progress', 'ended')
      AND vtr.final_decision IS NULL
    ORDER BY fv.scheduled_date ASC, fv.scheduled_time ASC, vt.id ASC
    LIMIT 1
  ) active_visit ON true
  -- Last attempt: most recent recorded result across all attempts for this open_task.
  ${TASK_LAST_ATTEMPT_LATERAL}
  LEFT JOIN LATERAL (
    SELECT tal.created_at AS completed_at
    FROM task_activity_log tal
    WHERE tal.task_id = ot.id
      AND tal.event_type = 'status_change'
      AND tal.new_value = 'completed'
    ORDER BY tal.created_at ASC, tal.id ASC
    LIMIT 1
  ) completed_activity ON true
  ${TASK_ATTEMPTS_COUNT_LATERAL}
  ${buildCustomerOwnershipSql({ clientAlias: 'c', branchNameExpression: 'cb.name' })}
`;

type Queryable = {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
};

function getAuthContext(req: any) {
  if (!req.authContext) {
    throw new Error('AuthContext is required');
  }
  return req.authContext as AuthContext;
}

async function resolveCreationReasonFromList(
  db: Queryable,
  category: string,
  creationReason: string | null,
  systemReason: string,
) {
  const { rows } = await db.query(
    `SELECT value
       FROM system_lists
      WHERE category = $1
        AND is_active = TRUE
        AND (
          ($2::text IS NOT NULL AND value = $2 AND COALESCE(metadata->>'systemReason', $3) = $3)
          OR ($2::text IS NULL AND metadata->>'systemReason' = $3)
        )
      ORDER BY
        CASE WHEN value = $2 THEN 0 ELSE 1 END,
        display_order ASC,
        id ASC
      LIMIT 1`,
    [category, creationReason, systemReason],
  );
  return rows.length > 0 ? String(rows[0].value) : null;
}

/** DEC-026: list rows with the team by its own slots (teamDisplay.ts). */
async function mapOpenTaskRowsWithTeam(rows: any[]) {
  const views = await describeTeamSnapshots(rows.map(row => row.teamSnapshot ?? null));
  return rows.map((row, i) => ({ ...mapOpenTaskRow(row), teamView: views[i] }));
}

function mapOpenTaskRow(row: any) {
  return {
    id: row.id,
    clientId: row.client_id,
    branchId: row.branch_id,
    contractId: row.contract_id ?? null,
    deviceId: row.device_id ?? null,
    installmentId: row.installment_id ?? null, // DEC-CT-07
    maintenanceInstallmentId: row.maintenance_installment_id ?? null, // migr 484/495
    // Receivable (collection) tasks: what the debt is and which installment.
    receivableSourceType: row.receivable_source_type ?? null,
    receivableSourceId: row.receivable_source_id ?? null,
    receivableSourceLabel: row.receivable_source_label ?? null,
    expectedAmountSyp: row.expected_amount_syp != null ? Number(row.expected_amount_syp) : null,
    installmentNumber: row.installmentNumber ?? null,
    branchName: row.branchName ?? null,
    displayBranchName: row.branchName ?? row.clientBranchName ?? row.taskBranchName ?? null,
    displayCreatedByName: row.createdByName ?? row.createdBy?.name ?? row.createdBy?.username ?? null,
    taskType: row.task_type,
    taskFamily: row.task_family,
    reason: row.reason,
    status: row.status,
    phase: getTaskPhase(row.status as OpenTaskStatus),
    dueDate: row.due_date,
    expectedDate: row.expected_date ?? null,
    lastWaitingStatus: row.last_waiting_status ?? null,
    waitingReasonId: row.waiting_reason_id ?? null,
    waitingReasonText: row.waiting_reason_text ?? null,
    attemptCount: row.attempt_count ?? 0,
    lastAttemptAt: row.last_attempt_at ?? null,
    priority: row.priority,
    source: row.source,
    creationOrigin: row.creation_origin ?? null,
    creationReason: row.creation_reason ?? null,
    assignedBy: row.assigned_by ?? null,
    assignedVia: row.assigned_via ?? null,
    expectedTime: row.expected_time ?? null,
    marketingVisitTaskId: row.marketing_visit_task_id,
    contactTargetId: row.contact_target_id,
    notes: row.notes,
    deliveryAddress: row.delivery_address ?? null,
    serviceBranchId: row.service_branch_id ?? null,
    serviceBranchName: row.serviceBranchName ?? null,
    retrievalPurpose: row.retrieval_purpose ?? null,
    transferKind: row.transfer_kind ?? null,
    targetClientId: row.target_client_id ?? null,
    plannedTransferGeoUnitId: row.planned_transfer_geo_unit_id ?? null,
    plannedTransferAddressText: row.planned_transfer_address_text ?? null,
    plannedTransferLat: row.planned_transfer_lat == null ? null : Number(row.planned_transfer_lat),
    plannedTransferLng: row.planned_transfer_lng == null ? null : Number(row.planned_transfer_lng),
    sourceContextType: row.source_context_type ?? null,
    sourceContextId: row.source_context_id ?? null,
    giftRecordId: row.giftRecordId ?? null,
    giftRecordsCount: row.giftRecordsCount == null ? null : Number(row.giftRecordsCount),
    giftName: row.giftName ?? null,
    approvedQuantity: row.approvedQuantity == null ? null : Number(row.approvedQuantity),
    unitLabel: row.unitLabel ?? null,
    giftBeneficiaryName: row.giftBeneficiaryName ?? null,
    dispatchOriginType: row.dispatch_origin_type ?? null,
    dispatchOriginLabel: row.dispatch_origin_label ?? null,
    cancellationReasonId: row.cancellation_reason_id ?? null,
    cancellationReason: row.cancellation_reason ?? null,
    sourceServiceRequestId: row.source_service_request_id ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completedAt ?? null,
    periodicSupersession: row.periodicSupersession ?? null,
    clientSnapshot: row.clientSnapshot ?? null,
    contractSnapshot: row.contractSnapshot ?? null,
    deviceSnapshot: row.deviceSnapshot ?? null,
    teamSnapshot: row.teamSnapshot ?? null,
    clientName: row.clientName ?? null,
    clientFirstName: row.clientFirstName ?? null,
    clientFatherName: row.clientFatherName ?? null,
    clientLastName: row.clientLastName ?? null,
    clientNickname: row.clientNickname ?? null,
    clientMobile: row.clientMobile ?? null,
    clientContacts: row.clientContacts ?? [],
    clientNeighborhood: row.clientNeighborhood ?? null,
    clientGovernorate: row.clientGovernorate ?? null,
    clientDistrict: row.clientDistrict ?? null,
    clientDetailedAddress: row.clientDetailedAddress ?? null,
    clientGps: row.clientGps ?? null,
    clientOccupation: row.clientOccupation ?? null,
    clientSpouseOccupation: row.clientSpouseOccupation ?? null,
    clientWaterSource: row.clientWaterSource ?? null,
    clientRating: row.clientRating ?? null,
    clientReferrers: row.clientReferrers ?? [],
    clientReferrerType: row.clientReferrerType ?? null,
    clientReferrerId: row.clientReferrerId ?? null,
    clientReferrerName: row.clientReferrerName ?? null,
    clientReferralNotes: row.clientReferralNotes ?? null,
    clientNotes: row.clientNotes ?? null,
    clientSourceChannel: row.clientSourceChannel ?? null,
    clientClassification: row.clientClassification ?? null,
    taskBranchName: row.taskBranchName ?? null,
    clientBranchName: row.clientBranchName ?? null,
    createdByName: row.createdByName ?? null,
    // New shape (post-diagnosis): activeVisit reflects a live booking only;
    // lastAttempt reflects the most recent attempt that has a result; attemptsCount
    // is the total number of visit_tasks under this open_task's story.
    activeVisit: row.activeVisit ?? null,
    lastAttempt: row.lastAttempt ?? null,
    attemptsCount: row.attemptsCount ?? 0,
    // Legacy aliases — kept so existing consumers keep working during the
    // gradual migration. Visit identifiers come from the active booking only;
    // an attempt-only past visit no longer surfaces here. latestFinalDecision
    // / latestVisitTaskId mirror lastAttempt for read-back of historical rows.
    marketingVisitId: row.activeVisit?.id ?? null,
    visitStatus: row.activeVisit?.status ?? null,
    scheduledDate: row.activeVisit?.scheduledDate ?? null,
    scheduledTime: row.activeVisit?.scheduledTime ?? null,
    latestVisitTaskId: row.lastAttempt?.visitTaskId ?? null,
    latestFinalDecision: row.lastAttempt?.finalDecision ?? null,
    assignments: row.assignments ?? [],
    ownership: mapCustomerOwnership(row),
  };
}

async function loadOpenTaskById(db: Queryable, id: number) {
  const { rows } = await db.query(
    `${OPEN_TASK_SELECT}
     WHERE ot.id = $1
       AND ot.task_type <> ALL($2::text[])`,
    [id, Array.from(HIDDEN_OPERATIONAL_TASK_TYPES)],
  );
  return rows[0] ? mapOpenTaskRow(rows[0]) : null;
}

function resolveGeoName(value: unknown, geoMap: Map<number, { name: string; level: number; parentId: number | null }>) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (Number.isNaN(parsed)) {
    return String(value);
  }

  return geoMap.get(parsed)?.name ?? String(value);
}

/**
 * Build a DeviceSnapshot for a specific installed device.
 * Constitution: docs/constitution/components/device-snapshot.md §3.2
 */
export async function buildDeviceSnapshot(db: Queryable, installedDeviceId: number | null | undefined) {
  if (!installedDeviceId) return null;
  const { rows } = await db.query(
    `SELECT
      d.id, d.contract_id, c.contract_number, c.customer_name,
      d.customer_id, d.branch_id, b.name AS branch_name,
      d.device_model_id,
      COALESCE(NULLIF(d.device_model_name, ''), dm.name_ar, dm.name) AS device_model_name,
      d.serial_number,
      d.status, d.delivery_date, d.installation_date, d.activated_at,
      d.installation_geo_unit_id, gu.name AS installation_geo_unit_name,
      d.installation_address_text, d.installation_lat, d.installation_lng,
      d.contract_warranty_end_date, d.golden_warranty_end_date,
      d.warranty_months, d.warranty_visits
     FROM installed_devices d
     LEFT JOIN contracts c   ON c.id  = d.contract_id
     LEFT JOIN branches  b   ON b.id  = d.branch_id
     LEFT JOIN geo_units gu  ON gu.id = d.installation_geo_unit_id
     LEFT JOIN device_models dm ON dm.id = d.device_model_id
     WHERE d.id = $1`,
    [installedDeviceId],
  );
  const r = rows[0];
  if (!r) return null;

  // Resolve the full geo hierarchy (governorate → district → neighborhood)
  // via recursive CTE so we can display the full address per geo-units.md BR-4.
  let geoPath: Array<{ id: number; name: string; level: number }> = [];
  if (r.installation_geo_unit_id) {
    const { rows: pathRows } = await db.query(
      `WITH RECURSIVE chain AS (
         SELECT id, name, level, parent_id, 0 AS depth
           FROM geo_units WHERE id = $1
         UNION ALL
         SELECT g.id, g.name, g.level, g.parent_id, c.depth + 1
           FROM geo_units g JOIN chain c ON g.id = c.parent_id
       )
       SELECT id, name, level FROM chain ORDER BY depth DESC`,
      [r.installation_geo_unit_id],
    );
    geoPath = pathRows.map((p: any) => ({ id: p.id, name: p.name, level: p.level }));
  }

  return {
    id: r.id,
    contractId: r.contract_id,
    contractNumber: r.contract_number ?? null,
    customerId: r.customer_id,
    customerName: r.customer_name ?? null,
    branchId: r.branch_id ?? null,
    branchName: r.branch_name ?? null,
    identity: {
      modelId: r.device_model_id ?? null,
      modelName: r.device_model_name ?? '',
      serialNumber: r.serial_number ?? null,
    },
    lifecycle: {
      status: r.status ?? null,
      deliveryDate: r.delivery_date ?? null,
      installationDate: r.installation_date ?? null,
      activatedAt: r.activated_at ?? null,
    },
    location: {
      geoUnitId: r.installation_geo_unit_id ?? null,
      geoUnitName: r.installation_geo_unit_name ?? null,
      geoPath, // [{id,name,level}] root → leaf
      addressText: r.installation_address_text ?? null,
      lat: r.installation_lat ? Number(r.installation_lat) : null,
      lng: r.installation_lng ? Number(r.installation_lng) : null,
    },
    warranty: {
      contractWarrantyEndDate: r.contract_warranty_end_date ?? null,
      goldenWarrantyEndDate: r.golden_warranty_end_date ?? null,
      warrantyMonths: r.warranty_months ? Number(r.warranty_months) : null,
      warrantyVisits: r.warranty_visits ? Number(r.warranty_visits) : null,
    },
  };
}

export async function buildOpenTaskSnapshots(db: Queryable, clientId: number, contractId?: number | null, installedDeviceId?: number | null) {
  const { rows: clientRows } = await db.query(
    `SELECT
      c.name,
      c.mobile,
      c.contacts,
      c.detailed_address,
      c.governorate,
      c.district,
      c.neighborhood,
      c.rating,
      c.is_candidate
     FROM clients c
     WHERE c.id = $1`,
    [clientId],
  );

  const clientRow = clientRows[0];
  if (!clientRow) {
    return { clientSnapshot: null, contractSnapshot: null, deviceSnapshot: null };
  }

  const geoIds = [
    clientRow.governorate,
    clientRow.district,
    clientRow.neighborhood,
  ].filter(Boolean);

  const { rows: baseGeoRows } = geoIds.length > 0
    ? await db.query(
      `SELECT id, name, level, parent_id
       FROM geo_units
       WHERE id = ANY($1::int[])`,
      [geoIds],
    )
    : { rows: [] as any[] };

  const geoMap = new Map<number, { name: string; level: number; parentId: number | null }>(
    baseGeoRows.map((geo: any) => [geo.id, { name: geo.name, level: geo.level, parentId: geo.parent_id }]),
  );

  const missingParentIds = Array.from(
    new Set(
      baseGeoRows
        .map((geo: any) => geo.parent_id)
        .filter((parentId: number | null) => parentId && !geoMap.has(parentId)),
    ),
  );

  if (missingParentIds.length > 0) {
    const { rows: parentGeoRows } = await db.query(
      `SELECT id, name, level, parent_id
       FROM geo_units
       WHERE id = ANY($1::int[])`,
      [missingParentIds],
    );

    for (const geo of parentGeoRows) {
      geoMap.set(geo.id, { name: geo.name, level: geo.level, parentId: geo.parent_id });
    }
  }

  const neighborhoodId = typeof clientRow.neighborhood === 'number'
    ? clientRow.neighborhood
    : Number.parseInt(String(clientRow.neighborhood), 10);
  const neighborhoodUnit = Number.isNaN(neighborhoodId) ? null : geoMap.get(neighborhoodId);

  const clientSnapshot = {
    name: clientRow.name ?? '',
    mobile: clientRow.mobile ?? '',
    contacts: clientRow.contacts || [],
    address: {
      governorate: resolveGeoName(clientRow.governorate, geoMap) ?? '',
      district: resolveGeoName(clientRow.district, geoMap) ?? '',
      subArea: neighborhoodUnit?.parentId ? (geoMap.get(neighborhoodUnit.parentId)?.name ?? '') : '',
      neighborhood: resolveGeoName(clientRow.neighborhood, geoMap) ?? '',
      detailed: clientRow.detailed_address ?? '',
    },
    rating: clientRow.rating || 'Undefined',
    clientType: clientRow.is_candidate ? 'Candidate' : 'Client',
  };

  const contractSnapshot = await buildContractSnapshotForTask(db, contractId);

  const deviceSnapshot = await buildDeviceSnapshot(db, installedDeviceId ?? null);
  return { clientSnapshot, contractSnapshot, deviceSnapshot };
}

/**
 * Standard ContractSnapshot for a task, per
 * docs/constitution/components/contract-snapshot.md §4.2.
 * Superset shape: the spec's parties/commercial/deviceRef/policy + the legacy
 * device/installationAddress/financials blocks that DeliveryInfoTab still reads.
 */
export async function buildContractSnapshotForTask(db: Queryable, contractId?: number | null) {
  if (!contractId) return null;
  const { rows } = await db.query(
    `SELECT
       c.id, c.contract_number, c.contract_date, c.status,
       c.contract_type, c.sale_subtype,
       c.customer_id, c.customer_name,
       c.branch_id, c.closing_employee_id, c.sale_owner_id,
       c.sale_type, c.sale_source, c.source_open_task_id,
       c.source_task_offer_id, c.sale_reference_number,
       c.device_model_id,
       COALESCE(NULLIF(c.device_model_name, ''), dm.name_ar, dm.name) AS device_model_name,
       c.maintenance_plan,
       c.payment_type, c.base_price, c.final_price, c.down_payment, c.installments_count,
       c.usd_rate_snapshot,
       d.id AS installed_device_id, d.serial_number, d.warranty_months, d.warranty_visits,
       d.installation_geo_unit_id, d.installation_address_text,
       d.installation_lat, d.installation_lng,
       gu.name AS installation_geo_unit_name,
       b.name  AS branch_name,
       closer.name AS closing_employee_name,
       owner.name  AS sale_owner_name
     FROM contracts c
     LEFT JOIN installed_devices d ON d.contract_id = c.id
     LEFT JOIN geo_units gu ON gu.id = d.installation_geo_unit_id
     LEFT JOIN branches  b  ON b.id  = c.branch_id
     LEFT JOIN hr_users  closer ON closer.id = c.closing_employee_id
     LEFT JOIN employees owner  ON owner.id  = c.sale_owner_id
     LEFT JOIN device_models dm ON dm.id = c.device_model_id
     WHERE c.id = $1`,
    [contractId],
  );
  const cr = rows[0];
  if (!cr) return null;

  const saleSubtype = cr.sale_subtype ?? null;
  const isFree = saleSubtype === 'free';

  return {
    // identity
    contractId: cr.id,
    id: cr.id,
    contractNumber: cr.contract_number ?? '',
    contractDate: cr.contract_date ?? '',
    status: cr.status ?? '',
    contractType: cr.contract_type ?? 'sale_contract',
    saleSubtype,

    parties: {
      customerId: cr.customer_id ?? null,
      customerName: cr.customer_name ?? null,
      branchId: cr.branch_id ?? null,
      branchName: cr.branch_name ?? null,
      closingEmployeeId: cr.closing_employee_id ?? null,
      closingEmployeeName: cr.closing_employee_name ?? null,
      saleOwnerId: cr.sale_owner_id ?? null,
      saleOwnerName: cr.sale_owner_name ?? null,
    },

    commercial: {
      saleType: cr.sale_type ?? null,
      saleSource: cr.sale_source ?? null,
      sourceOpenTaskId: cr.source_open_task_id ?? null,
      sourceTaskOfferId: cr.source_task_offer_id ?? null,
      saleReferenceNumber: cr.sale_reference_number ?? null,
    },

    deviceRef: {
      installedDeviceId: cr.installed_device_id ?? null,
      deviceModelId: cr.device_model_id ?? null,
      deviceModelName: cr.device_model_name ?? null,
      serialNumber: cr.serial_number ?? null,
    },

    // Legacy device/address blocks — kept for DeliveryInfoTab.
    device: {
      modelId: cr.device_model_id ?? null,
      modelName: cr.device_model_name ?? '',
      serialNumber: cr.serial_number ?? '',
      maintenancePlan: cr.maintenance_plan ?? '',
      warrantyMonths: cr.warranty_months ? Number(cr.warranty_months) : null,
      warrantyVisits: cr.warranty_visits ? Number(cr.warranty_visits) : null,
    },
    installationAddress: {
      geoUnitId: cr.installation_geo_unit_id ?? null,
      geoUnitName: cr.installation_geo_unit_name ?? null,
      addressText: cr.installation_address_text ?? null,
      lat: cr.installation_lat ? Number(cr.installation_lat) : null,
      lng: cr.installation_lng ? Number(cr.installation_lng) : null,
    },

    financials: {
      paymentType: cr.payment_type ?? '',
      basePrice: Number(cr.base_price) || 0,
      finalPrice: Number(cr.final_price) || 0,
      downPayment: Number(cr.down_payment) || 0,
      installmentsCount: cr.installments_count || 0,
      currency: 'SYP',
      noFinancialObligations: isFree,
      // USD link (migr 493): SYP per 1 USD snapshotted at schedule confirmation.
      usdRateSnapshot: cr.usd_rate_snapshot != null ? Number(cr.usd_rate_snapshot) : null,
    },

    policy: {
      isDefinitive: saleSubtype === 'definitive',
      isTemporary: saleSubtype === 'temporary',
      isFree,
      requiresFinancialTracking: !isFree,
      createsDevice: true,
      createsDeliveryTask: true,
    },
  };
}

export async function persistOpenTaskSnapshots(db: Queryable, openTaskId: number, clientId: number, contractId?: number | null, installedDeviceId?: number | null) {
  // Auto-resolve device from the task row if not provided (so legacy callers
  // still get the snapshot written without changing their signatures).
  let resolvedDeviceId = installedDeviceId ?? null;
  if (resolvedDeviceId == null) {
    const { rows } = await db.query(
      `SELECT device_id FROM open_tasks WHERE id = $1`,
      [openTaskId],
    );
    resolvedDeviceId = rows[0]?.device_id ?? null;
  }

  // If we have a device but no contract_id, derive contract_id from the device.
  // Every installed_device has a contract_id (NOT NULL FK). Also stamp it onto
  // open_tasks so the row stays internally consistent.
  let resolvedContractId = contractId ?? null;
  if (resolvedContractId == null && resolvedDeviceId != null) {
    const { rows } = await db.query(
      `SELECT contract_id FROM installed_devices WHERE id = $1`,
      [resolvedDeviceId],
    );
    resolvedContractId = rows[0]?.contract_id ?? null;
    if (resolvedContractId != null) {
      await db.query(
        `UPDATE open_tasks SET contract_id = $1 WHERE id = $2 AND contract_id IS NULL`,
        [resolvedContractId, openTaskId],
      );
    }
  }

  const { clientSnapshot, contractSnapshot, deviceSnapshot } =
    await buildOpenTaskSnapshots(db, clientId, resolvedContractId, resolvedDeviceId);

  await db.query(
    `UPDATE open_tasks
     SET client_snapshot = $1::jsonb,
         contract_snapshot = $2::jsonb,
         device_snapshot = $4::jsonb
     WHERE id = $3`,
    [
      clientSnapshot ? JSON.stringify(clientSnapshot) : null,
      contractSnapshot ? JSON.stringify(contractSnapshot) : null,
      openTaskId,
      deviceSnapshot ? JSON.stringify(deviceSnapshot) : null,
    ],
  );
}

/**
 * @swagger
 * components:
 *   schemas:
 *     OpenTask:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         taskType:
 *           type: string
 *         taskFamily:
 *           type: string
 *         reason:
 *           type: string
 *         status:
 *           type: string
 *         dueDate:
 *           type: string
 *         notes:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *         clientSnapshot:
 *           type: object
 *         assignedScopeId:
 *           type: integer
 *         assignedTeamKey:
 *           type: string
 *         marketingVisitId:
 *           type: integer
 *         visitStatus:
 *           type: string
 *         scheduledDate:
 *           type: string
 *         scheduledTime:
 *           type: string
 *         devices:
 *           type: array
 *           items:
 *             type: object
 *         preOffers:
 *           type: array
 *           items:
 *             type: object
 */

/**
 * @swagger
 * /api/open-tasks:
 *   get:
 *     tags: [Open Tasks]
 *     summary: List open tasks
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *         required: false
 *         description: Filter by status
 *       - in: query
 *         name: taskType
 *         schema:
 *           type: string
 *         required: false
 *         description: Filter by task type
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/OpenTask'
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.get('/', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);

    const plan = getOpenTaskListAccessPlan(authContext);
    if (plan.scope === 'NONE') {
      return res.status(403).json({ error: 'ليس لديك صلاحية عرض المهام' });
    }

    const params: any[] = [];
    const conditions: string[] = [];
    params.push(Array.from(HIDDEN_OPERATIONAL_TASK_TYPES));
    conditions.push(`ot.task_type <> ALL($${params.length}::text[])`);

    // Branch predicate from grant scope (services/branchViewService.ts):
    // GLOBAL sees every branch (optionally narrowed by ?branchId); BRANCH is
    // confined to the actor's assignments. (ASSIGNED is already NONE here.)
    const view = resolveBranchView(authContext, 'open_tasks.view', readRequestedBranchId(req.query.branchId));
    if (!view.ok) return sendBranchViewRefusal(res, view);
    if (view.branchIds != null) {
      params.push(view.branchIds);
      conditions.push(`ot.branch_id = ANY($${params.length}::int[])`);
    }

    const statusFilter = req.query.status as string | undefined;
    if (statusFilter) {
      params.push(statusFilter);
      conditions.push(`ot.status = $${params.length}`);
    }

    const taskTypeFilter = req.query.taskType as string | undefined;
    if (taskTypeFilter) {
      if (isHiddenOperationalTaskType(taskTypeFilter)) {
        return res.json([]);
      }
      params.push(taskTypeFilter);
      conditions.push(`ot.task_type = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join('\n        AND ')}` : '';
    const query = `
      ${OPEN_TASK_SELECT}
      ${whereClause}
      ORDER BY ot.created_at DESC
    `;

    const { rows } = await pool.query(query, params);
    res.json(await mapOpenTaskRowsWithTeam(rows));
  } catch (err: any) {
    console.error('[open-tasks] GET / error:', err);
    res.status(500).json({ error: 'فشل في تحميل المهام' });
  }
});

/**
 * @swagger
 * /api/open-tasks:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Create an open task
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [clientId]
 *             properties:
 *               clientId:
 *                 type: integer
 *               branchId:
 *                 type: integer
 *               dueDate:
 *                 type: string
 *               expectedDate:
 *                 type: string
 *               reason:
 *                 type: string
 *               notes:
 *                 type: string
 *               priority:
 *                 type: string
 *                 enum: [high, medium, low]
 *               devices:
 *                 type: array
 *                 items:
 *                   type: object
 *               preOffers:
 *                 type: array
 *                 items:
 *                   type: object
 *               taskType:
 *                 type: string
 *               taskFamily:
 *                 type: string
 *               contractId:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.post('/', requirePermission('open_tasks.edit'), async (req, res) => {
  const authContext = req.authContext!;
  const clientId = Number(req.body?.clientId);
  let branchId = Number(req.body?.branchId ?? authContext.actingBranchId);
  const dueDate = req.body?.dueDate ?? null;
  const expectedDate = req.body?.expectedDate ?? null;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() || null : null;
  const priority = ['high', 'medium', 'low'].includes(req.body?.priority) ? req.body.priority : null;
  const devices = req.body?.devices as any[] | undefined;
  const preOffers = req.body?.preOffers as any[] | undefined;
  const taskType = typeof req.body?.taskType === 'string' ? req.body.taskType.trim() : 'device_demo';
  if (isHiddenOperationalTaskType(taskType)) {
    return res.status(400).json({ error: `نوع المهمة «${taskTypeLabel(String(taskType))}» غير مفعل حاليا` });
  }
  // DEC-032 D1: the type's own create key, alongside open_tasks.edit. Checked
  // here at endpoint level, and again on the task's branch below.
  const typeCreatePermission = taskCreatePermissionKey(taskType);
  if (!authorize(authContext, { permission: typeCreatePermission }).allowed) {
    return res.status(403).json({
      code: 'TASK_TYPE_CREATE_FORBIDDEN',
      error: `ليس لديك صلاحية إنشاء مهمة «${taskTypeLabel(taskType)}»`,
    });
  }
  const taskFamily = typeof req.body?.taskFamily === 'string' ? req.body.taskFamily.trim() : 'marketing';
  let contractId = Number(req.body?.contractId) || null;
  let installedDeviceId = Number(req.body?.installedDeviceId ?? req.body?.deviceId) || null;
  const deviceEligibilityTaskTypes = new Set(['emergency_maintenance', 'periodic_maintenance', 'golden_warranty_offer']);
  const requestedInstallmentId = Number(req.body?.installmentId) || null;
  // Which installments table installmentId refers to (migr 484); defaults to contracts.
  const requestedInstallmentKind: InstallmentKind =
    req.body?.installmentKind === 'maintenance' || req.body?.installmentKind === 'warranty'
      ? req.body.installmentKind
      : 'contract';
  // Golden-warranty tasks (offer / card delivery) can target multiple physical
  // installed devices on one task — stored in open_task_installed_devices.
  let installedDeviceIds: number[] = Array.isArray(req.body?.installedDeviceIds)
    ? req.body.installedDeviceIds.map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0)
    : [];
  const goldenWarrantyIds = parseGoldenWarrantyIds(req.body?.goldenWarrantyIds);
  if (taskType === 'golden_warranty_card_delivery') {
    if (goldenWarrantyIds.length === 0) {
      return res.status(400).json({
        code: 'GOLDEN_WARRANTY_REQUIRED',
        error: 'يجب اختيار كفالة ذهبية واحدة على الأقل',
      });
    }
    const { rows: requestedWarrantyRows } = await pool.query(
      `SELECT id, device_id AS "installedDeviceId"
         FROM device_warranties
        WHERE id = ANY($1::int[])
          AND warranty_type = 'golden'`,
      [goldenWarrantyIds],
    );
    if (requestedWarrantyRows.length !== goldenWarrantyIds.length) {
      return res.status(400).json({
        code: 'GOLDEN_WARRANTY_NOT_FOUND',
        error: 'إحدى الكفالات الذهبية المحددة غير موجودة',
      });
    }
    installedDeviceIds = [...new Set(requestedWarrantyRows.map((row: any) => Number(row.installedDeviceId)))];
    installedDeviceId = installedDeviceIds[0] ?? null;
  }
  const deliveryAddressInput = typeof req.body?.deliveryAddress === 'string' ? req.body.deliveryAddress.trim() : '';
  const plannedInstallationGeoUnitId = Number(req.body?.installationGeoUnitId ?? req.body?.plannedInstallationGeoUnitId) || null;
  const plannedInstallationAddressText = typeof (req.body?.installationAddressText ?? req.body?.plannedInstallationAddressText) === 'string'
    ? String(req.body?.installationAddressText ?? req.body?.plannedInstallationAddressText).trim() || null
    : null;
  const plannedInstallationLat = req.body?.installationLat ?? req.body?.plannedInstallationLat;
  const plannedInstallationLng = req.body?.installationLng ?? req.body?.plannedInstallationLng;
  const sourceContextType = typeof req.body?.sourceContextType === 'string' ? req.body.sourceContextType.trim() || null : null;
  const sourceContextId = Number(req.body?.sourceContextId) || null;
  const dispatchOriginType = typeof req.body?.dispatchOriginType === 'string' ? req.body.dispatchOriginType.trim() || null : null;
  const dispatchOriginLabel = typeof req.body?.dispatchOriginLabel === 'string' ? req.body.dispatchOriginLabel.trim() || null : null;
  // device_retrieval: the service branch is ALWAYS the device's own branch (set
  // below); a client-sent serviceBranchId is ignored so a retrieval can never
  // move the device into another branch.
  let serviceBranchId: number | null = null;
  const retrievalPurpose = typeof req.body?.retrievalPurpose === 'string'
    ? req.body.retrievalPurpose.trim()
    : (typeof req.body?.retrieval_purpose === 'string' ? req.body.retrieval_purpose.trim() : null);
  const transferKind = typeof req.body?.transferKind === 'string'
    ? req.body.transferKind.trim()
    : (typeof req.body?.transfer_kind === 'string' ? req.body.transfer_kind.trim() : null);
  const targetClientId = Number(req.body?.targetClientId ?? req.body?.target_client_id) || null;
  const plannedTransferGeoUnitId = Number(req.body?.plannedTransferGeoUnitId ?? req.body?.planned_transfer_geo_unit_id ?? req.body?.transferGeoUnitId) || null;
  const plannedTransferAddressText = typeof (req.body?.plannedTransferAddressText ?? req.body?.planned_transfer_address_text ?? req.body?.transferAddressText) === 'string'
    ? String(req.body?.plannedTransferAddressText ?? req.body?.planned_transfer_address_text ?? req.body?.transferAddressText).trim() || null
    : null;
  const plannedTransferLat = req.body?.plannedTransferLat ?? req.body?.planned_transfer_lat ?? req.body?.transferLat;
  const plannedTransferLng = req.body?.plannedTransferLng ?? req.body?.planned_transfer_lng ?? req.body?.transferLng;
  const creationOriginInput = typeof req.body?.creationOrigin === 'string' ? req.body.creationOrigin.trim() : '';
  const allowedCreationOrigins = new Set([
    'branch_plan',
    'service_request_call',
    'telemarketing_inline_booking',
    'cascading_during_visit',
    'manual_creation',
    'emergency_request',
    'system_trigger',
  ]);
  const creationOrigin = allowedCreationOrigins.has(creationOriginInput) ? creationOriginInput : 'manual_creation';
  let creationReason = typeof req.body?.creationReason === 'string' ? req.body.creationReason.trim() || null : null;
  const receivableSourceTypeInput = typeof req.body?.receivableSourceType === 'string' ? req.body.receivableSourceType.trim() : '';
  const receivableSourceIdInput = Number(req.body?.receivableSourceId) || null;
  const receivableSourceLabelInput = typeof req.body?.receivableSourceLabel === 'string' ? req.body.receivableSourceLabel.trim() || null : null;

  const VALID_TASK_FAMILIES = new Set(['marketing', 'service', 'maintenance', 'emergency', 'delivery', 'sales', 'collection', 'warranty']);

  if (!clientId || !Number.isInteger(clientId)) {
    return res.status(400).json({ error: 'معرف الزبون مطلوب' });
  }
  const canDeriveBranchFromDevice = Boolean((contractId || installedDeviceId) && shouldUseDeviceBranch(taskFamily, taskType));
  const canDeriveBranchFromInstallment = taskType === 'installment_collection' && Boolean(requestedInstallmentId);
  if ((!branchId || !Number.isInteger(branchId)) && !canDeriveBranchFromDevice && !canDeriveBranchFromInstallment) {
    return res.status(400).json({ error: 'معرف الفرع مطلوب' });
  }
  if (!VALID_TASK_FAMILIES.has(taskFamily)) {
    return res.status(400).json({ error: `عائلة المهمة "${taskFamily}" غير مدعومة — المسموح: marketing, service, maintenance, emergency, delivery, sales, collection, warranty` });
  }
  if (deviceEligibilityTaskTypes.has(taskType) && !installedDeviceId) {
    return res.status(400).json({
      code: 'DEVICE_REQUIRED',
      error: 'يجب اختيار جهاز مركب محدد قبل إنشاء هذه المهمة',
    });
  }

  const { rows: taskTypeRows } = await pool.query(
    `SELECT
       task_type,
       allow_multiple AS "allowMultiple",
       is_active AS "isActive"
     FROM task_type_config
     WHERE task_type = $1
     LIMIT 1`,
    [taskType],
  );
  if (taskTypeRows.length === 0) {
    return res.status(400).json({ error: `نوع المهمة «${taskTypeLabel(String(taskType))}» غير مدعوم — يجب أن يكون من أنواع المهام المعتمدة في النظام` });
  }

  const taskTypeConfig = taskTypeRows[0];
  if (!taskTypeConfig.isActive) {
    return res.status(400).json({ error: `نوع المهمة «${taskTypeLabel(String(taskType))}» غير مفعل حاليا` });
  }
  if (!taskTypeConfig.allowMultiple && !['device_delivery', 'device_installation', 'device_activation', 'device_checkup', 'device_disconnection', 'device_retrieval', 'device_return', 'device_transfer'].includes(taskType)) {
    // DEF-050: a done task still counts while its visit has not ended in the field.
    const activeDuplicate = await findActiveSameTypeTask(pool, Number(clientId), String(taskType));
    if (activeDuplicate) {
      return res.status(409).json({
        error: activeSameTypeTaskMessage(
          activeDuplicate,
          'لا يمكن إنشاء مهمة ثانية من نفس النوع لهذا الزبون قبل إغلاق المهمة النشطة',
        ),
        existingTaskId: activeDuplicate.id,
        existingTaskStatus: activeDuplicate.status,
        existingTaskVisitId: activeDuplicate.openVisitId,
      });
    }
  }

  let deviceIdFromContract: number | null = null;
  let deviceBranchIdFromContract: number | null = null;
  let deviceAddressFromCurrentDevice: string | null = null;
  let deviceGeoUnitIdFromCurrentDevice: number | null = null;
  let deviceLatFromCurrentDevice: number | null = null;
  let deviceLngFromCurrentDevice: number | null = null;
  let deviceStatusFromCurrentDevice: string | null = null;
  let deviceContractIdFromCurrentDevice: number | null = null;
  let deviceHasActiveServiceAgreement = false;
  let deviceHasActiveGoldenWarranty = false;
  if (installedDeviceId) {
    const { rows: devRows } = await pool.query(
      `SELECT id, branch_id AS "branchId", customer_id, contract_id,
              status, installation_geo_unit_id, installation_address_text,
              installation_lat, installation_lng,
              EXISTS (
                SELECT 1 FROM service_agreements sa
                 WHERE sa.installed_device_id = installed_devices.id
                   AND sa.status = 'active'
                   AND (sa.start_date IS NULL OR sa.start_date <= CURRENT_DATE)
                   AND (sa.end_date IS NULL OR sa.end_date >= CURRENT_DATE)
              ) AS "hasActiveServiceAgreement",
              EXISTS (
                SELECT 1 FROM device_warranties dw
                 WHERE dw.device_id = installed_devices.id
                   AND dw.warranty_type = 'golden'
                   AND dw.status = 'active'
                   AND (dw.end_date IS NULL OR dw.end_date >= CURRENT_DATE)
              ) AS "hasActiveGoldenWarranty"
         FROM installed_devices
        WHERE id = $1
        LIMIT 1`,
      [installedDeviceId],
    );
    const dev = devRows[0];
    if (!dev) {
      return res.status(400).json({ error: 'installedDeviceId غير موجود' });
    }
    if (Number(dev.customer_id) !== clientId) {
      return res.status(400).json({ error: 'الجهاز المحدد لا يخص هذا الزبون' });
    }
    if (contractId && dev.contract_id && Number(dev.contract_id) !== contractId) {
      return res.status(400).json({ error: 'الجهاز المحدد لا يطابق العقد' });
    }
    deviceIdFromContract = Number(dev.id);
    deviceBranchIdFromContract = dev.branchId ?? null;
    deviceAddressFromCurrentDevice = dev.installation_address_text ?? null;
    deviceGeoUnitIdFromCurrentDevice = dev.installation_geo_unit_id ?? null;
    deviceLatFromCurrentDevice = dev.installation_lat == null ? null : Number(dev.installation_lat);
    deviceLngFromCurrentDevice = dev.installation_lng == null ? null : Number(dev.installation_lng);
    deviceStatusFromCurrentDevice = dev.status ?? null;
    deviceContractIdFromCurrentDevice = dev.contract_id == null ? null : Number(dev.contract_id);
    deviceHasActiveServiceAgreement = dev.hasActiveServiceAgreement === true;
    deviceHasActiveGoldenWarranty = dev.hasActiveGoldenWarranty === true;
  } else if (contractId) {
    const { rows: devRows } = await pool.query(
      'SELECT id, branch_id AS "branchId", status, installation_geo_unit_id, installation_address_text, installation_lat, installation_lng FROM installed_devices WHERE contract_id = $1 LIMIT 1',
      [contractId],
    );
    deviceIdFromContract = devRows[0]?.id ?? null;
    deviceBranchIdFromContract = devRows[0]?.branchId ?? null;
    deviceAddressFromCurrentDevice = devRows[0]?.installation_address_text ?? null;
    deviceGeoUnitIdFromCurrentDevice = devRows[0]?.installation_geo_unit_id ?? null;
    deviceLatFromCurrentDevice = devRows[0]?.installation_lat == null ? null : Number(devRows[0].installation_lat);
    deviceLngFromCurrentDevice = devRows[0]?.installation_lng == null ? null : Number(devRows[0].installation_lng);
    deviceStatusFromCurrentDevice = devRows[0]?.status ?? null;
    deviceContractIdFromCurrentDevice = contractId;
  }

  if (deviceEligibilityTaskTypes.has(taskType) && deviceIdFromContract) {
    const { rows: activeTaskRows } = await pool.query(
      `SELECT id
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = $2
          AND status NOT IN ('completed', 'closed', 'cancelled')
        LIMIT 1`,
      [deviceIdFromContract, taskType],
    );
    const eligibility = evaluateDeviceTaskEligibility({
      taskType,
      deviceStatus: deviceStatusFromCurrentDevice,
      hasContract: contractId != null || deviceContractIdFromCurrentDevice != null,
      hasActiveServiceAgreement: deviceHasActiveServiceAgreement,
      hasActiveTask: activeTaskRows.length > 0,
      hasActiveGoldenWarranty: deviceHasActiveGoldenWarranty,
    });
    if (!eligibility.allowed) {
      return res.status(409).json({ code: eligibility.code, error: eligibility.reason });
    }
  }

  if (taskType === 'device_delivery') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_delivery يتطلب installedDeviceId أو عقداً مربوطاً بجهاز' });
    }
    if (deviceStatusFromCurrentDevice === 'delivery_suspended') {
      return res.status(409).json({
        code: 'device_delivery_suspended',
        error: 'لا يمكن جدولة مهمة تسليم قبل إعادة الجهاز يدوياً إلى بانتظار التسليم',
      });
    }
    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_delivery'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة تسليم نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (taskType === 'device_installation') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_installation يتطلب installedDeviceId أو عقدا مرتبطا بجهاز' });
    }
    if (deviceStatusFromCurrentDevice !== 'delivered') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة تركيب إلا لجهاز حالته delivered' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'dueDate مطلوب عند إنشاء مهمة تركيب' });
    }
    if (!plannedInstallationGeoUnitId || !plannedInstallationAddressText) {
      return res.status(400).json({ error: 'موقع التركيب المخطط يتطلب منطقة وعنوانا تفصيليا' });
    }
    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_installation'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة تركيب نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (taskType === 'device_activation') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_activation يتطلب installedDeviceId أو عقدا مرتبطا بجهاز' });
    }
    if (deviceStatusFromCurrentDevice !== 'installed') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة تشغيل إلا لجهاز حالته installed' });
    }
    if (!deviceGeoUnitIdFromCurrentDevice || !deviceAddressFromCurrentDevice) {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة تشغيل قبل اكتمال عنوان التركيب النهائي للجهاز' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'التاريخ المطلوب مطلوب عند إنشاء مهمة تشغيل' });
    }
    if (!expectedDate) {
      return res.status(400).json({ error: 'موعد التنفيذ مطلوب عند إنشاء مهمة تشغيل' });
    }
    if (!priority) {
      return res.status(400).json({ error: 'الأولوية مطلوبة عند إنشاء مهمة تشغيل' });
    }
    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_activation'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة تشغيل نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (taskType === 'device_checkup') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_checkup يتطلب installedDeviceId' });
    }
    if (!['delivered', 'installed', 'active'].includes(String(deviceStatusFromCurrentDevice))) {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة تشييك إلا لجهاز موجود عند الزبون' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'تاريخ المهمة مطلوب عند إنشاء مهمة تشييك الجهاز' });
    }
    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_checkup'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة تشييك نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (taskType === 'device_disconnection') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_disconnection يتطلب installedDeviceId أو عقدا مرتبطا بجهاز' });
    }
    // contract_cancelled: the contract was cancelled with the device still at
    // the customer, and the team disconnects it before the return retrieval.
    if (deviceStatusFromCurrentDevice !== 'active' && deviceStatusFromCurrentDevice !== 'contract_cancelled') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة فك إلا لجهاز فعّال أو لجهاز عقد ملغى ما يزال لدى الزبون' });
    }
    if (!deviceGeoUnitIdFromCurrentDevice || !deviceAddressFromCurrentDevice) {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة فك قبل اكتمال عنوان الجهاز الحالي' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'التاريخ المطلوب مطلوب عند إنشاء مهمة فك الجهاز' });
    }
    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_disconnection'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة فك نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (taskType === 'device_retrieval') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_retrieval يتطلب installedDeviceId أو عقدا مرتبطا بجهاز' });
    }
    if (deviceStatusFromCurrentDevice !== 'out_of_service') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة سحب إلا لجهاز حالته out_of_service' });
    }
    if (retrievalPurpose !== 'maintenance' && retrievalPurpose !== 'replacement') {
      return res.status(400).json({ error: 'غرض السحب مطلوب ويجب أن يكون maintenance أو replacement' });
    }
    serviceBranchId = deviceBranchIdFromContract == null ? null : Number(deviceBranchIdFromContract);
    if (!serviceBranchId || !Number.isInteger(serviceBranchId)) {
      return res.status(400).json({ error: 'الجهاز غير مرتبط بفرع، فلا يمكن تحديد فرع الخدمة لمهمة السحب' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'التاريخ المطلوب مطلوب عند إنشاء مهمة سحب الجهاز' });
    }

    const { rows: disconnectionRows } = await pool.query(
      `SELECT vtr.id
         FROM visit_tasks vt
         JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
        WHERE vt.task_type = 'device_disconnection'
          AND vt.source_open_task_id IN (
            SELECT id FROM open_tasks WHERE device_id = $1 AND task_type = 'device_disconnection'
          )
          AND vtr.final_decision IN ('disconnected_successfully', 'requires_retrieval')
        ORDER BY vtr.closed_at DESC NULLS LAST, vtr.id DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (disconnectionRows.length === 0) {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة سحب قبل وجود مهمة فك ناجحة سابقة لهذا الجهاز' });
    }

    const { rows: serviceBranchRows } = await pool.query(
      `SELECT id, status
         FROM branches
        WHERE id = $1
        LIMIT 1`,
      [serviceBranchId],
    );
    if (!serviceBranchRows[0]) {
      return res.status(400).json({ error: 'فرع الخدمة المحدد غير موجود' });
    }
    if (serviceBranchRows[0].status === 'inactive') {
      return res.status(400).json({ error: 'لا يمكن سحب الجهاز إلى فرع خدمة موقوف' });
    }

    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_retrieval'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة سحب نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }

    branchId = serviceBranchId;
  }

  if (taskType === 'device_return') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_return يتطلب installedDeviceId أو عقدا مرتبطا بجهاز' });
    }
    if (deviceStatusFromCurrentDevice !== 'in_workshop') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة إرجاع إلا لجهاز حالته in_workshop' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'التاريخ المطلوب مطلوب عند إنشاء مهمة إرجاع الجهاز' });
    }

    const { rows: retrievalRows } = await pool.query(
      `SELECT ot.id
         FROM open_tasks ot
         JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
         JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
         JOIN visit_task_device_retrieval_results rr ON rr.visit_task_result_id = vtr.id
        WHERE ot.device_id = $1
          AND ot.task_type = 'device_retrieval'
          AND vtr.final_decision = 'retrieved_successfully'
          AND rr.retrieval_purpose = 'maintenance'
        ORDER BY vtr.closed_at DESC NULLS LAST, vtr.id DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (retrievalRows.length === 0) {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة إرجاع قبل وجود سحب ناجح للصيانة لهذا الجهاز' });
    }

    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_return'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة إرجاع نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (taskType === 'device_transfer') {
    if (!deviceIdFromContract) {
      return res.status(400).json({ error: 'device_transfer يتطلب installedDeviceId' });
    }
    const deviceStatus = String(deviceStatusFromCurrentDevice);
    if (deviceStatus !== 'out_of_service') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة نقل إلا لجهاز مفكوك حالته out_of_service' });
    }
    const { rows: disconnectionRows } = await pool.query(
      `SELECT vtr.id
         FROM visit_tasks vt
         JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
        WHERE vt.task_type = 'device_disconnection'
          AND vt.source_open_task_id IN (
            SELECT id FROM open_tasks WHERE device_id = $1 AND task_type = 'device_disconnection'
          )
          AND vtr.final_decision IN ('disconnected_successfully', 'requires_retrieval')
        ORDER BY vtr.closed_at DESC NULLS LAST, vtr.id DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (disconnectionRows.length === 0) {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة نقل قبل وجود مهمة فك ناجحة سابقة لهذا الجهاز' });
    }
    if (transferKind !== 'same_customer_new_address' && transferKind !== 'another_customer') {
      return res.status(400).json({ error: 'نوع النقل مطلوب ويجب أن يكون same_customer_new_address أو another_customer' });
    }
    if (!dueDate) {
      return res.status(400).json({ error: 'التاريخ المطلوب مطلوب عند إنشاء مهمة نقل الجهاز' });
    }
    if (!plannedTransferGeoUnitId || !plannedTransferAddressText) {
      return res.status(400).json({ error: 'العنوان المبدئي الجديد يتطلب حيّاً وعنواناً تفصيلياً' });
    }

    const { rows: geoRows } = await pool.query(
      `SELECT id, level, status
         FROM geo_units
        WHERE id = $1
        LIMIT 1`,
      [plannedTransferGeoUnitId],
    );
    if (!geoRows[0]) {
      return res.status(400).json({ error: 'الموقع المحدد في العنوان المبدئي غير موجود' });
    }
    if (!isInstallationGeoLevel(geoRows[0].level)) {
      return res.status(400).json({ error: `العنوان المبدئي: ${INSTALLATION_GEO_LEVEL_ERROR}` });
    }
    if (geoRows[0].status === 'inactive') {
      return res.status(400).json({ error: 'لا يمكن اختيار موقع موقوف' });
    }

    if (transferKind === 'another_customer') {
      if (!targetClientId || !Number.isInteger(targetClientId)) {
        return res.status(400).json({ error: 'الزبون الجديد مطلوب عند نقل الجهاز إلى زبون آخر' });
      }
      if (targetClientId === clientId) {
        return res.status(400).json({ error: 'الزبون الجديد يجب أن يختلف عن الزبون الحالي' });
      }
      const { rows: targetRows } = await pool.query(
        `SELECT id, is_candidate AS "isCandidate"
           FROM clients
          WHERE id = $1
          LIMIT 1`,
        [targetClientId],
      );
      if (!targetRows[0]) {
        return res.status(400).json({ error: 'الزبون الجديد غير موجود' });
      }
      // The new owner must be a real client the caller may see — the same rule
      // the picker's scoped search applies, so a direct request cannot hand the
      // device to a suggested name or to a client outside the caller's scope.
      if (targetRows[0].isCandidate) {
        return res.status(400).json({ error: 'لا يمكن نقل الجهاز إلى اسم مقترح؛ يجب أن يكون الزبون الجديد زبوناً فعلياً' });
      }
      const targetSubject = await loadClientSubject(targetClientId);
      if (!targetSubject || !canViewClient(authContext, targetSubject).allowed) {
        return res.status(403).json({ error: 'الزبون الجديد خارج نطاق صلاحياتك' });
      }
    }

    const { rows: activeDuplicateRows } = await pool.query(
      `SELECT id, status
         FROM open_tasks
        WHERE device_id = $1
          AND task_type = 'device_transfer'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
      [deviceIdFromContract],
    );
    if (activeDuplicateRows.length > 0) {
      return res.status(409).json({
        error: 'لا يمكن إنشاء أكثر من مهمة نقل نشطة لنفس الجهاز',
        existingTaskId: activeDuplicateRows[0].id,
        existingTaskStatus: activeDuplicateRows[0].status,
      });
    }
  }

  if (deviceBranchIdFromContract && taskType !== 'device_retrieval' && shouldUseDeviceBranch(taskFamily, taskType)) {
    branchId = deviceBranchIdFromContract;
  }
  if (!branchId || !Number.isInteger(branchId)) {
    return res.status(400).json({ error: 'تعذر تحديد فرع تنفيذ المهمة' });
  }

  if (!canDeriveBranchFromInstallment) {
    const branchAccess = authorize(authContext, { permission: 'open_tasks.edit', branchId });
    const typeBranchAccess = authorize(authContext, { permission: typeCreatePermission, branchId });
    if (!branchAccess.allowed || !typeBranchAccess.allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية إنشاء مهمة ضمن هذا الفرع' });
    }

    const { rows: branchStatus } = await pool.query(
      'SELECT status FROM branches WHERE id = $1',
      [branchId],
    );
    if (branchStatus[0]?.status === 'inactive') {
      return res.status(400).json({ error: 'لا يمكن إنشاء مهمة جديدة — الفرع المحدد موقوف عن العمل' });
    }
  }

  const { rows: reasonRows } = await pool.query(
    `SELECT value
     FROM system_lists
     WHERE category = $1 AND is_active = TRUE
     ORDER BY display_order ASC, id ASC`,
    ['open_task_reasons'],
  );
  const allowedReasons = new Set(
    reasonRows.length > 0
      ? reasonRows.map((row: any) => String(row.value).trim()).filter((value: string) => value.length > 0)
      : ['new_lead', 'follow_up', 'renewal', 'service_request', 'other'],
  );
  if (taskType === 'device_delivery') {
    ['sale_delivery', 'post_maintenance_return', 'temporary_swap_delivery', 'replacement_delivery', 'manual_delivery']
      .forEach((value) => allowedReasons.add(value));
  }
  if (taskType === 'installment_collection') {
    [
      'contract_installment_due',
      'maintenance_receivable_due',
      'golden_warranty_receivable_due',
      'remaining_installment_balance',
      'rescheduled_collection',
      'previous_task_cancelled',
      'manager_followup',
      'data_correction',
      'other',
    ].forEach((value) => allowedReasons.add(value));
  }
  if (taskType === 'device_checkup') {
    ['device_checkup', 'manual_checkup', 'other']
      .forEach((value) => allowedReasons.add(value));
  }
  if (taskType === 'device_disconnection') {
    ['contract_cancelled', 'temporary_stop', 'customer_request', 'technical_safety', 'replacement_preparation', 'maintenance_preparation', 'other']
      .forEach((value) => allowedReasons.add(value));
  }
  if (taskType === 'device_retrieval') {
    ['device_retrieval_maintenance', 'device_retrieval_replacement', 'device_retrieval_trial_return', 'maintenance_preparation', 'replacement_preparation', 'other']
      .forEach((value) => allowedReasons.add(value));
  }
  if (taskType === 'device_return') {
    ['device_return_after_maintenance', 'post_maintenance_return', 'other']
      .forEach((value) => allowedReasons.add(value));
  }
  if (taskType === 'device_transfer') {
    ['device_transfer_same_customer_new_address', 'device_transfer_another_customer', 'other']
      .forEach((value) => allowedReasons.add(value));
  }
  if (!reason || !allowedReasons.has(reason)) {
    return res.status(400).json({ error: 'سبب المهمة مطلوب ويجب اختياره من القوائم المعتمدة في النظام' });
  }
  if (taskType === 'device_delivery') {
    if (reason === 'sale_delivery' && !contractId) {
      return res.status(400).json({ error: 'contractId مطلوب عند سبب sale_delivery' });
    }
    if (reason === 'post_maintenance_return' && (!dispatchOriginType || !dispatchOriginLabel)) {
      return res.status(400).json({ error: 'dispatchOriginType و dispatchOriginLabel مطلوبان عند سبب post_maintenance_return' });
    }
    if (['temporary_swap_delivery', 'replacement_delivery'].includes(reason) && (!sourceContextType || !sourceContextId)) {
      return res.status(400).json({ error: 'sourceContextType و sourceContextId مطلوبان لهذا السبب' });
    }
    const { rows: deliveryCreationReasonRows } = await pool.query(
      `SELECT value
         FROM system_lists
        WHERE category = 'device_delivery_creation_reasons'
          AND is_active = TRUE
          AND (
            ($1::text IS NOT NULL AND value = $1)
            OR ($1::text IS NULL AND metadata->>'systemReason' = $2)
          )
        ORDER BY
          CASE WHEN value = $1 THEN 0 ELSE 1 END,
          display_order ASC,
          id ASC
        LIMIT 1`,
      [creationReason, reason],
    );
    if (deliveryCreationReasonRows.length === 0) {
      return res.status(400).json({ error: 'سبب إنشاء مهمة تسليم الجهاز مطلوب ويجب اختياره من قائمة أسباب إنشاء مهمة تسليم الجهاز' });
    }
    creationReason = String(deliveryCreationReasonRows[0].value);
  }
  if (taskType === 'device_installation') {
    const { rows: installationCreationReasonRows } = await pool.query(
      `SELECT value
         FROM system_lists
        WHERE category = 'device_installation_creation_reasons'
          AND is_active = TRUE
          AND (
            ($1::text IS NOT NULL AND value = $1)
            OR ($1::text IS NULL AND metadata->>'systemReason' = $2)
          )
        ORDER BY
          CASE WHEN value = $1 THEN 0 ELSE 1 END,
          display_order ASC,
          id ASC
        LIMIT 1`,
      [creationReason, reason],
    );
    if (installationCreationReasonRows.length === 0) {
      return res.status(400).json({ error: 'سبب إنشاء مهمة تركيب الجهاز مطلوب ويجب اختياره من قائمة أسباب إنشاء مهمة تركيب الجهاز' });
    }
    creationReason = String(installationCreationReasonRows[0].value);
  }
  const creationReasonRule: Record<string, { category: string; label: string }> = {
    installment_collection: {
      category: 'installment_collection_creation_reasons',
      label: 'سبب إنشاء مهمة التحصيل',
    },
    device_retrieval: {
      category: 'device_retrieval_creation_reasons',
      label: 'سبب إنشاء مهمة سحب الجهاز',
    },
    device_return: {
      category: 'device_return_creation_reasons',
      label: 'سبب إنشاء مهمة إرجاع الجهاز',
    },
    device_checkup: {
      category: 'device_checkup_creation_reasons',
      label: 'سبب إنشاء مهمة تشييك الجهاز',
    },
    device_transfer: {
      category: 'device_transfer_creation_reasons',
      label: 'سبب إنشاء مهمة نقل الجهاز',
    },
    device_disconnection: {
      category: 'device_disconnection_creation_reasons',
      label: 'سبب إنشاء مهمة فك الجهاز',
    },
  };
  const creationRule = creationReasonRule[taskType];
  if (creationRule) {
    const resolvedCreationReason = await resolveCreationReasonFromList(
      pool,
      creationRule.category,
      creationReason,
      reason,
    );
    if (!resolvedCreationReason) {
      return res.status(400).json({ error: `${creationRule.label} مطلوب ويجب اختياره من قائمته المعتمدة` });
    }
    creationReason = resolvedCreationReason;
  }

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');

    if (taskType === 'emergency_maintenance' || taskType === 'periodic_maintenance') {
      const locked = await lockMaintenanceDevice(pgClient, Number(clientId), deviceIdFromContract, contractId || null,
        taskType === 'periodic_maintenance');
      if (!locked || Number(locked.branch_id) !== Number(branchId)) {
        await pgClient.query('ROLLBACK');
        return res.status(409).json({ error: 'راجع حالة الجهاز وفرعه وطرازه وموقعه وأساس الخدمة قبل إنشاء المهمة.' });
      }
    }
    const lockedGoldenWarrantyCards = taskType === 'golden_warranty_card_delivery'
      ? await lockEligibleGoldenWarrantyCards(pgClient, goldenWarrantyIds, clientId, branchId)
      : [];

    // Phase 3: resolve device_id from installed_devices when contract_id is known
    let deviceId: number | null = deviceIdFromContract;
    const deliveryAddress = taskType === 'device_delivery' || taskType === 'device_installation' || taskType === 'device_activation' || taskType === 'device_checkup' || taskType === 'device_disconnection' || taskType === 'device_retrieval' || taskType === 'device_return' || taskType === 'device_transfer'
      ? (deliveryAddressInput || deviceAddressFromCurrentDevice)
      : null;
    if (taskType === 'device_delivery' && !deliveryAddress) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({ error: 'deliveryAddress مطلوب عند عدم توفر عنوان حالي للجهاز' });
    }

    if (taskType === 'device_installation') {
      await labelDeviceChange(pgClient, 'installation_task_planned');
      await pgClient.query(
        `UPDATE installed_devices
            SET installation_geo_unit_id = $2,
                installation_address_text = $3,
                installation_lat = $4,
                installation_lng = $5,
                updated_at = NOW()
          WHERE id = $1`,
        [
          deviceIdFromContract,
          plannedInstallationGeoUnitId,
          plannedInstallationAddressText,
          plannedInstallationLat === '' || plannedInstallationLat == null ? null : Number(plannedInstallationLat),
          plannedInstallationLng === '' || plannedInstallationLng == null ? null : Number(plannedInstallationLng),
        ],
      );
    }

    // DEC-CT-07: collection tasks must target a specific installment.
    const installmentId = requestedInstallmentId;
    if (['installment_collection', 'maintenance_collection'].includes(taskType) && !installmentId) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({
        error: 'installmentId مطلوب لمهام التحصيل (DEC-CT-07)',
      });
    }

    let receivableSourceType: string | null = null;
    let receivableSourceId: number | null = null;
    let receivableSourceLabel: string | null = null;
    let expectedAmountSyp: number | null = null;

    if (taskType === 'installment_collection' && installmentId) {
      const inst = await loadCollectableInstallment(pgClient, requestedInstallmentKind, installmentId);
      if (!inst) {
        await pgClient.query('ROLLBACK');
        return res.status(400).json({
          error: 'القسط المحدد غير موجود أو غير قابل للتحصيل (جدول غير مؤكد أو عقد غير فعّال)',
        });
      }
      if (Number(inst.customerId) !== clientId) {
        await pgClient.query('ROLLBACK');
        return res.status(400).json({ error: 'القسط المحدد لا يخص هذا الزبون' });
      }
      if (Number(inst.remainingBalance) <= 0) {
        await pgClient.query('ROLLBACK');
        return res.status(400).json({ error: 'لا يمكن إنشاء مهمة تسديد ذمة لقسط مغلق أو بلا رصيد' });
      }

      const { rows: activeRows } = await pgClient.query(
        `SELECT id, status
           FROM open_tasks
          WHERE task_type = 'installment_collection'
            AND ${INSTALLMENT_FK_COLUMN[requestedInstallmentKind]} = $1
            AND status NOT IN ('completed', 'closed', 'cancelled')
          ORDER BY created_at DESC
          LIMIT 1`,
        [installmentId],
      );
      if (activeRows.length > 0) {
        await pgClient.query('ROLLBACK');
        return res.status(409).json({
          error: 'يوجد مهمة تسديد ذمة نشطة لهذا القسط',
          existingTaskId: activeRows[0].id,
          existingTaskStatus: activeRows[0].status,
        });
      }

      contractId = inst.contractId != null ? Number(inst.contractId) : null;
      if (inst.deviceId != null) deviceId = Number(inst.deviceId);
      branchId = Number(inst.branchId);
      expectedAmountSyp = Number(inst.remainingBalance);
      // A maintenance/warranty installment fixes its own source; a contract one keeps
      // the old (overridable) behaviour.
      receivableSourceType = requestedInstallmentKind !== 'contract'
        ? inst.sourceType
        : ['contract', 'maintenance_task', 'golden_warranty'].includes(receivableSourceTypeInput)
          ? receivableSourceTypeInput
          : 'contract';
      receivableSourceId = requestedInstallmentKind !== 'contract' ? inst.sourceId : (receivableSourceIdInput ?? contractId);
      receivableSourceLabel = receivableSourceLabelInput ?? inst.sourceLabel;

      const collectionBranchAccess = authorize(authContext, { permission: 'open_tasks.edit', branchId });
      const collectionTypeAccess = authorize(authContext, { permission: typeCreatePermission, branchId });
      if (!collectionBranchAccess.allowed || !collectionTypeAccess.allowed) {
        await pgClient.query('ROLLBACK');
        return res.status(403).json({ error: 'ليس لديك صلاحية إنشاء مهمة تسديد ذمة ضمن فرع هذا القسط' });
      }
      const { rows: collectionBranchStatus } = await pgClient.query(
        'SELECT status FROM branches WHERE id = $1',
        [branchId],
      );
      if (collectionBranchStatus[0]?.status === 'inactive') {
        await pgClient.query('ROLLBACK');
        return res.status(400).json({ error: 'لا يمكن إنشاء مهمة جديدة — فرع القسط موقوف عن العمل' });
      }
    }

    const openTaskColumns: string[] = [
      'client_id', 'branch_id', 'task_type', 'task_family', 'reason', 'status',
      'due_date', 'expected_date', 'priority', 'source', 'notes', 'created_by', 'origin',
      'contract_id', 'device_id', 'installment_id',
      'delivery_address', 'source_context_type', 'source_context_id',
      'dispatch_origin_type', 'dispatch_origin_label', 'creation_origin', 'creation_reason',
      'receivable_source_type', 'receivable_source_id', 'receivable_source_label',
      'expected_amount_syp',
    ];
    const openTaskValues: any[] = [
      clientId, branchId, taskType, taskFamily, reason, 'open',
      dueDate, expectedDate, priority, 'manual', notes, authContext.userId ?? null, 'manual_entry',
      contractId, deviceId, requestedInstallmentKind === 'contract' ? installmentId : null,
      deliveryAddress, sourceContextType, sourceContextId,
      dispatchOriginType, dispatchOriginLabel, creationOrigin, creationReason,
      receivableSourceType, receivableSourceId, receivableSourceLabel,
      expectedAmountSyp,
    ];
    const addOptionalOpenTaskColumn = async (columnName: string, value: any) => {
      if (await hasOpenTaskColumn(columnName)) {
        openTaskColumns.push(columnName);
        openTaskValues.push(value);
      }
    };

    if (taskType === 'installment_collection' && requestedInstallmentKind !== 'contract') {
      openTaskColumns.push(INSTALLMENT_FK_COLUMN[requestedInstallmentKind]);
      openTaskValues.push(installmentId);
    }
    await addOptionalOpenTaskColumn('service_branch_id', taskType === 'device_retrieval' ? serviceBranchId : null);
    await addOptionalOpenTaskColumn('retrieval_purpose', taskType === 'device_retrieval' ? retrievalPurpose : null);
    await addOptionalOpenTaskColumn('pre_retrieval_branch_id', taskType === 'device_retrieval' ? deviceBranchIdFromContract : null);
    await addOptionalOpenTaskColumn('pre_retrieval_geo_unit_id', taskType === 'device_retrieval' ? deviceGeoUnitIdFromCurrentDevice : null);
    await addOptionalOpenTaskColumn('pre_retrieval_address_text', taskType === 'device_retrieval' ? deviceAddressFromCurrentDevice : null);
    await addOptionalOpenTaskColumn('pre_retrieval_lat', taskType === 'device_retrieval' ? deviceLatFromCurrentDevice : null);
    await addOptionalOpenTaskColumn('pre_retrieval_lng', taskType === 'device_retrieval' ? deviceLngFromCurrentDevice : null);
    await addOptionalOpenTaskColumn('transfer_kind', taskType === 'device_transfer' ? transferKind : null);
    await addOptionalOpenTaskColumn('target_client_id', taskType === 'device_transfer' ? targetClientId : null);
    await addOptionalOpenTaskColumn('planned_transfer_geo_unit_id', taskType === 'device_transfer' ? plannedTransferGeoUnitId : null);
    await addOptionalOpenTaskColumn('planned_transfer_address_text', taskType === 'device_transfer' ? plannedTransferAddressText : null);
    await addOptionalOpenTaskColumn(
      'planned_transfer_lat',
      taskType === 'device_transfer' && plannedTransferLat !== '' && plannedTransferLat != null ? Number(plannedTransferLat) : null,
    );
    await addOptionalOpenTaskColumn(
      'planned_transfer_lng',
      taskType === 'device_transfer' && plannedTransferLng !== '' && plannedTransferLng != null ? Number(plannedTransferLng) : null,
    );

    const placeholders = openTaskValues.map((_, index) => `$${index + 1}`);
    const { rows: taskRows } = await pgClient.query(
      `INSERT INTO open_tasks (${openTaskColumns.join(', ')})
       VALUES (${placeholders.join(', ')})
       RETURNING id`,
      openTaskValues,
    );
    const openTaskId = taskRows[0].id;

    if (taskType === 'device_demo' && Array.isArray(devices) && devices.length > 0) {
      const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(
        pgClient,
        devices.map((device: any) => device.deviceModelId),
      );
      if (unavailableDeviceModels.length > 0) {
        await pgClient.query('ROLLBACK');
        return res.status(400).json(catalogUnavailablePayload('device_model', unavailableDeviceModels));
      }
    }

    if (Array.isArray(preOffers) && preOffers.length > 0) {
      const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(
        pgClient,
        preOffers.map((offer: any) => offer.deviceModelId),
      );
      if (unavailableDeviceModels.length > 0) {
        await pgClient.query('ROLLBACK');
        return res.status(400).json(catalogUnavailablePayload('device_model', unavailableDeviceModels));
      }
    }

    if (Array.isArray(devices) && devices.length > 0) {
      for (const device of devices) {
        const deviceModelId = Number(device.deviceModelId);
        if (!Number.isInteger(deviceModelId) || deviceModelId <= 0) continue;
        const quantity = Number(device.quantity) || 1;
        const { rows: dmRows } = await pgClient.query(
          'SELECT name_ar, name FROM device_models WHERE id = $1',
          [deviceModelId],
        );
        const deviceName = dmRows[0]?.name_ar || dmRows[0]?.name || `جهاز #${deviceModelId}`;
        await pgClient.query(
          `INSERT INTO open_task_devices (task_id, device_model_id, device_name_snapshot, quantity)
           VALUES ($1, $2, $3, $4)`,
          [openTaskId, deviceModelId, deviceName, quantity > 0 ? quantity : 1],
        );
      }
    }

    if (installedDeviceIds.length > 0) {
      for (const did of installedDeviceIds) {
        await pgClient.query(
          `INSERT INTO open_task_installed_devices (task_id, installed_device_id)
           VALUES ($1, $2) ON CONFLICT (task_id, installed_device_id) DO NOTHING`,
          [openTaskId, did],
        );
      }
    }

    if (lockedGoldenWarrantyCards.length > 0) {
      await linkGoldenWarrantyCardsToTask(pgClient, Number(openTaskId), lockedGoldenWarrantyCards);
    }

    if (Array.isArray(preOffers) && preOffers.length > 0) {
      for (const offer of preOffers) {
        const closedByEmployeeId = Number.isInteger(Number(offer.closedByEmployeeId)) && Number(offer.closedByEmployeeId) > 0
          ? Number(offer.closedByEmployeeId)
          : null;
        const noClosingReason = typeof offer.noClosingReason === 'string'
          ? offer.noClosingReason.trim() || null
          : null;
        if ((closedByEmployeeId == null && noClosingReason == null) || (closedByEmployeeId != null && noClosingReason != null)) {
          await pgClient.query('ROLLBACK');
          return res.status(400).json({ error: 'كل عرض يجب أن يحتوي إما على موظف تسكير أو سبب عدم التسكير فقط' });
        }
        const pricing = {
          deviceModelId: offer.deviceModelId, discountId: offer.appliedDeviceDiscountId,
          discountPercentage: offer.discountPercentage, netPrice: offer.totalAmount,
          offerType: offer.offerType, firstPaymentAmount: offer.firstPaymentAmount,
          quantity: offer.quantity, installmentMonths: offer.installmentMonths, currency: offer.currency,
        };
        // Imported quotes keep their stored terms; a newly authored or changed price is validated.
        const { rows: [sourceOffer] } = offer.sourceCustomerPreOfferId == null ? { rows: [] }
          : await pgClient.query('SELECT * FROM customer_device_pre_offers WHERE id = $1 AND customer_id = $2 FOR UPDATE',
            [offer.sourceCustomerPreOfferId, clientId]);
        if (offer.sourceCustomerPreOfferId != null && !sourceOffer) {
          await pgClient.query('ROLLBACK');
          return res.status(400).json({ error: 'العرض المسبق لا يتبع الزبون' });
        }
        if (sourceOffer?.response_state === 'accepted' && !sameStoredAcceptedTerms(pricing, sourceOffer)) {
          await pgClient.query('ROLLBACK');
          return res.status(409).json({ error: 'تعديل سعر عرض مقبول يحتاج تصحيح النتيجة' });
        }
        const priceError = sourceOffer && sameStoredOfferPrice(pricing, sourceOffer)
          ? validateOfferPaymentTerms(pricing) : await validateNewOfferPrice(pgClient, pricing);
        if (priceError) {
          await pgClient.query('ROLLBACK');
          return res.status(400).json({ error: priceError });
        }
        await pgClient.query(
          `INSERT INTO open_task_pre_offers (
             open_task_id, device_model_id, offer_type, quantity, total_amount,
             first_payment_amount, installment_months, currency,
             discount_percentage, applied_device_discount_id, closed_by_employee_id, no_closing_reason,
             source_customer_pre_offer_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            openTaskId,
            offer.deviceModelId,
            offer.offerType,
            offer.quantity ?? 1,
            offer.totalAmount,
            offer.firstPaymentAmount ?? null,
            offer.installmentMonths ?? null,
            offer.currency,
            offer.discountPercentage ?? null,
            offer.appliedDeviceDiscountId ?? null,
            closedByEmployeeId,
            noClosingReason,
            offer.sourceCustomerPreOfferId ?? null,
          ],
        );
      }
    }

    await persistOpenTaskSnapshots(pgClient, openTaskId, clientId, contractId);
    await pgClient.query('COMMIT');
    return res.json({ id: openTaskId, success: true });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    if (err instanceof GoldenWarrantyCardDeliveryError) {
      return res.status(err.status).json({ code: err.code, error: err.message });
    }
    if (
      err?.code === '23505'
      && String(err?.constraint ?? '') === 'idx_golden_warranty_one_current_card_delivery'
    ) {
      return res.status(409).json({
        code: 'GOLDEN_WARRANTY_CARD_TASK_ACTIVE',
        error: 'توجد مهمة تسليم نشطة أو مكتملة لإحدى الكفالات المحددة',
      });
    }
    if (err?.constraint === 'open_tasks_unique_active_emergency_per_device') {
      return res.status(409).json({ error: 'توجد مهمة طارئة نشطة للجهاز.' });
    }
    if (err?.code === '23505' && String(err?.constraint ?? '').includes('idx_open_tasks_unique_active')) {
      return res.status(409).json({ error: 'لا يمكن إنشاء مهمة ثانية من نفس النوع لهذا الزبون قبل إغلاق المهمة النشطة' });
    }
    return res.status(500).json({ error: err.message });
  } finally {
    pgClient.release();
  }
});

router.get('/client/:clientId/collectable-installments', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = req.authContext!;
    const clientId = Number(req.params.clientId);
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ error: 'معرف الزبون غير صالح' });
    }

    const accessPlan = getOpenTaskListAccessPlan(authContext);
    if (accessPlan.scope === 'NONE') {
      return res.status(403).json({ error: 'ليست لديك صلاحية عرض مهام التحصيل' });
    }

    const params: any[] = [clientId];
    let branchPredicate = '';
    if (accessPlan.scope !== 'GLOBAL') {
      params.push(accessPlan.allowedBranchIds);
      branchPredicate = `AND COALESCE(c.service_branch_id, c.branch_id) = ANY($${params.length}::int[])`;
    }

    const { rows } = await pool.query(
      `SELECT
         i.id AS "installmentId",
         i.installment_number AS "installmentNumber",
         i.due_date AS "dueDate",
         i.amount_syp AS "amountSyp",
         i.paid_amount AS "paidAmount",
         i.remaining_balance AS "remainingBalance",
         i.status,
         i.collection_owner_id AS "collectionOwnerId",
         c.id AS "contractId",
         c.contract_number AS "contractNumber",
         COALESCE(c.service_branch_id, c.branch_id) AS "branchId",
         'contract'::text AS "installmentKind",
         'contract'::text AS "receivableSourceType",
         c.id AS "receivableSourceId",
         ('عقد رقم ' || COALESCE(c.contract_number, c.id::text)) AS "receivableSourceLabel",
         last_task.id AS "lastTaskId",
         last_task.status AS "lastTaskStatus",
         last_result.final_decision AS "lastFinalDecision",
         last_result.closed_at AS "lastClosedAt"
       FROM contract_installments i
       JOIN contracts c ON c.id = i.contract_id
       LEFT JOIN LATERAL (
         SELECT ot.id, ot.status
           FROM open_tasks ot
          WHERE ot.task_type = 'installment_collection'
            AND ot.installment_id = i.id
          ORDER BY ot.created_at DESC
          LIMIT 1
       ) last_task ON TRUE
       LEFT JOIN LATERAL (
         SELECT vtr.final_decision, vtr.closed_at
           FROM visit_tasks vt
           JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
          WHERE vt.source_open_task_id = last_task.id
          ORDER BY vtr.closed_at DESC
          LIMIT 1
       ) last_result ON TRUE
       WHERE c.customer_id = $1
         AND i.remaining_balance > 0
         -- same collectability rule as loadCollectableInstallment
         AND i.confirmed = TRUE
         AND c.status = 'active'
         ${branchPredicate}
         AND NOT EXISTS (
           SELECT 1
             FROM open_tasks active_ot
            WHERE active_ot.task_type = 'installment_collection'
              AND active_ot.installment_id = i.id
              AND active_ot.status NOT IN ('completed', 'closed', 'cancelled')
         )
       ORDER BY i.due_date ASC, i.installment_number ASC`,
      params,
    );

    // Maintenance-plan and golden-warranty installments (migr 484) — same queue.
    const otherBranchPredicate = (column: string) => accessPlan.scope !== 'GLOBAL'
      ? `AND ${column} = ANY($2::int[])` : '';
    const lastTaskSql = (fk: string, alias: string) => `
       LEFT JOIN LATERAL (
         SELECT ot2.id, ot2.status FROM open_tasks ot2
          WHERE ot2.task_type = 'installment_collection' AND ot2.${fk} = ${alias}.id
          ORDER BY ot2.created_at DESC LIMIT 1
       ) last_task ON TRUE
       LEFT JOIN LATERAL (
         SELECT vtr.final_decision, vtr.closed_at
           FROM visit_tasks vt JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
          WHERE vt.source_open_task_id = last_task.id
          ORDER BY vtr.closed_at DESC LIMIT 1
       ) last_result ON TRUE`;
    const noActiveSql = (fk: string, alias: string) => `
         AND NOT EXISTS (
           SELECT 1 FROM open_tasks active_ot
            WHERE active_ot.task_type = 'installment_collection' AND active_ot.${fk} = ${alias}.id
              AND active_ot.status NOT IN ('completed', 'closed', 'cancelled'))`;
    const { rows: maintenanceRows } = await pool.query(
      `SELECT mi.id AS "installmentId", 'maintenance'::text AS "installmentKind",
              mi.installment_number AS "installmentNumber", mi.due_date AS "dueDate",
              mi.amount_syp AS "amountSyp", mi.paid_amount AS "paidAmount",
              mi.remaining_balance AS "remainingBalance", mi.status,
              NULL::int AS "collectionOwnerId",
              ot.contract_id AS "contractId", NULL::text AS "contractNumber", ot.branch_id AS "branchId",
              'maintenance_task'::text AS "receivableSourceType", ot.id AS "receivableSourceId",
              ((CASE WHEN ot.task_type = 'periodic_maintenance' THEN 'صيانة دورية' ELSE 'صيانة طارئة' END)
                || ' — مهمة #' || ot.id) AS "receivableSourceLabel",
              last_task.id AS "lastTaskId", last_task.status AS "lastTaskStatus",
              last_result.final_decision AS "lastFinalDecision", last_result.closed_at AS "lastClosedAt"
         FROM emergency_installments mi
         JOIN open_tasks ot ON ot.id = mi.open_task_id
         ${lastTaskSql('maintenance_installment_id', 'mi')}
        WHERE ot.client_id = $1 AND mi.confirmed = TRUE AND mi.remaining_balance > 0
          ${otherBranchPredicate('ot.branch_id')}
          ${noActiveSql('maintenance_installment_id', 'mi')}`,
      params,
    );
    const { rows: warrantyRows } = await pool.query(
      `SELECT wi.id AS "installmentId", 'warranty'::text AS "installmentKind",
              wi.installment_number AS "installmentNumber", wi.due_date AS "dueDate",
              wi.amount_syp AS "amountSyp", wi.paid_amount AS "paidAmount",
              wi.remaining_balance AS "remainingBalance", wi.status,
              NULL::int AS "collectionOwnerId",
              d.contract_id AS "contractId", NULL::text AS "contractNumber", d.branch_id AS "branchId",
              'golden_warranty'::text AS "receivableSourceType", w.id AS "receivableSourceId",
              ('الكفالة الذهبية #' || w.id || COALESCE(' — جهاز ' || d.serial_number, '')) AS "receivableSourceLabel",
              last_task.id AS "lastTaskId", last_task.status AS "lastTaskStatus",
              last_result.final_decision AS "lastFinalDecision", last_result.closed_at AS "lastClosedAt"
         FROM device_warranty_installments wi
         JOIN device_warranties w ON w.id = wi.warranty_id AND w.warranty_type = 'golden'
         JOIN installed_devices d ON d.id = w.device_id
         ${lastTaskSql('warranty_installment_id', 'wi')}
        WHERE d.customer_id = $1 AND wi.confirmed = TRUE AND wi.remaining_balance > 0
          ${otherBranchPredicate('d.branch_id')}
          ${noActiveSql('warranty_installment_id', 'wi')}`,
      params,
    );

    // USD-linked contract installments carry today's due (migr 493). Only the
    // contract rows: maintenance/warranty installment ids are another id space.
    const contractRows = await attachUsdDues(pool, rows, 'installmentId');
    const maintenanceRowsUsd = await attachUsdDues(pool, maintenanceRows, 'installmentId', 'maintenance');
    const all = [...contractRows, ...maintenanceRowsUsd, ...warrantyRows].sort((a: any, b: any) =>
      new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime()
      || Number(a.installmentNumber) - Number(b.installmentNumber));
    return res.json(all);
  } catch (err: any) {
    console.error('[open-tasks] GET /client/:clientId/collectable-installments error:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * @swagger
 * /api/open-tasks/client/{clientId}:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Retrieve open tasks for a client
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
 *         name: clientId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Client ID
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/OpenTask'
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.get('/client/:clientId', requirePermission('clients.visits.view', 'open_tasks.view'), async (req, res) => {
  const authContext = getAuthContext(req);
  const clientId = Number(req.params.clientId);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: 'clientId is invalid' });
  }

  const plan = getOpenTaskListAccessPlan(authContext);
  let whereClause = 'WHERE ot.client_id = $1';
  const params: any[] = [clientId];

  // GLOBAL (or super-admin) sees the client's tasks across all branches; any
  // narrower grant is confined to the union of the actor's effective branches.
  if (plan.scope !== 'GLOBAL') {
    if (plan.allowedBranchIds.length === 0) {
      return res.json([]);
    }
    params.push(plan.allowedBranchIds);
    whereClause += ` AND ot.branch_id = ANY($${params.length}::int[])`;
  }

  const { rows } = await pool.query(
    `SELECT
       ot.id,
       ot.contract_id AS "contractId",
       ot.device_id AS "deviceId",
       (SELECT json_build_object(
                 'id', d.id,
                 'serialNumber', COALESCE(d.serial_number, d.external_device_serial),
                 'modelName', COALESCE(d.device_model_name, d.external_device_name))
          FROM installed_devices d WHERE d.id = ot.device_id) AS "installedDevice",
       ot.task_type AS "taskType",
       ot.task_family AS "taskFamily",
       ot.branch_id AS "officeBranchId",
       office_client.branch_id AS "officeClientBranchId",
       office_result.payload AS "officeResult",
       ot.reason,
       ot.status,
       ot.due_date AS "dueDate",
       ot.delivery_address AS "deliveryAddress",
       ${OPEN_TASK_CLIENT_DEVICE_LIFECYCLE_SELECT}
       ot.notes,
       ot.created_at AS "createdAt",
       ot.updated_at AS "updatedAt",
       ot.client_snapshot AS "clientSnapshot",
       ot.assigned_scope_id AS "assignedScopeId",
       ot.assigned_team_key AS "assignedTeamKey",
       CASE WHEN active_visit.id IS NOT NULL THEN json_build_object(
         'id',            active_visit.id,
         'status',        active_visit.status,
         'scheduledDate', active_visit.scheduled_date,
         'scheduledTime', active_visit.scheduled_time,
         'visitTaskId',   active_visit.visit_task_id
       ) END AS "activeVisit",
       CASE WHEN last_attempt.final_decision IS NOT NULL THEN json_build_object(
      'channel',       last_attempt.channel,
         'visitId',       last_attempt.visit_id,
         'visitTaskId',   last_attempt.visit_task_id,
         'scheduledDate', last_attempt.scheduled_date,
         'scheduledTime', last_attempt.scheduled_time,
         'finalDecision', last_attempt.final_decision,
         'closedAt',      last_attempt.closed_at
       ) END AS "lastAttempt",
       COALESCE(attempts_agg.count, 0) AS "attemptsCount",
       -- Legacy aliases (degraded to active_visit only — never an unrelated past row).
       active_visit.id AS "marketingVisitId",
       active_visit.status AS "visitStatus",
       active_visit.scheduled_date AS "scheduledDate",
       active_visit.scheduled_time AS "scheduledTime",
       COALESCE(
         (SELECT json_agg(json_build_object(
           'id', otd.id,
           'deviceModelId', otd.device_model_id,
           'deviceName', otd.device_name_snapshot,
           'quantity', otd.quantity
         )) FROM open_task_devices otd WHERE otd.task_id = ot.id),
         '[]'::json
       ) AS "devices",
       COALESCE(
         (SELECT json_agg(json_build_object(
           'id', otpo.id,
           'deviceModelId', otpo.device_model_id,
           'offerType', otpo.offer_type,
           'quantity', otpo.quantity,
           'totalAmount', otpo.total_amount,
           'firstPaymentAmount', otpo.first_payment_amount,
           'installmentMonths', otpo.installment_months,
           'currency', otpo.currency,
           'discountPercentage', otpo.discount_percentage,
           'appliedDeviceDiscountId', otpo.applied_device_discount_id
         )) FROM open_task_pre_offers otpo WHERE otpo.open_task_id = ot.id),
         '[]'::json
       ) AS "preOffers"
     FROM open_tasks ot
     JOIN clients office_client ON office_client.id = ot.client_id
     LEFT JOIN LATERAL (
       SELECT json_build_object(
         'id', result.id, 'paidAmountSyp', payment.paid_amount_syp,
         'recordedAt', result.created_at, 'reversedAt', result.reverted_at
       ) AS payload
       FROM visit_task_results result
       JOIN visit_task_installment_collection_results payment ON payment.visit_task_result_id = result.id
       WHERE ot.task_type = 'installment_collection' AND result.open_task_id = ot.id
         AND result.execution_channel = 'office'
       ORDER BY result.created_at DESC, result.id DESC
       LIMIT 1
     ) office_result ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         fv.id,
         fv.status,
         fv.scheduled_date,
         fv.scheduled_time,
         vt.id AS visit_task_id
       FROM visit_tasks vt
       JOIN field_visits fv ON fv.id = vt.field_visit_id
       LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
       WHERE vt.source_open_task_id = ot.id
         AND vt.status <> 'cancelled'
         AND fv.status IN ('scheduled', 'in_progress', 'ended')
         AND vtr.final_decision IS NULL
       ORDER BY fv.scheduled_date ASC, fv.scheduled_time ASC, vt.id ASC
       LIMIT 1
     ) active_visit ON true
     ${TASK_LAST_ATTEMPT_LATERAL}
     ${TASK_ATTEMPTS_COUNT_LATERAL}
     ${whereClause}
     ORDER BY ot.created_at DESC`,
    params,
  );

  return res.json(rows.map(({ officeBranchId, officeClientBranchId, officeResult, ...task }) => ({
    ...task,
    ...(task.taskType === 'installment_collection' && {
      officeCollection: {
        canRecord: officeBranchId === officeClientBranchId && canRecordOfficeCollection(authContext, Number(officeBranchId)),
        result: officeResult,
      },
    }),
  })));
});

// Device history is keyed by the physical device, not by its current customer.
// The device is the route subject; historical tasks remain additionally scoped
// by their own branch for non-GLOBAL viewers.
router.get('/device/:deviceId', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const deviceId = Number(req.params.deviceId);
    if (!Number.isInteger(deviceId) || deviceId <= 0) {
      return res.status(400).json({ error: 'deviceId is invalid' });
    }

    const { rows: deviceRows } = await pool.query(
      `SELECT id, branch_id
         FROM installed_devices
        WHERE id = $1
        LIMIT 1`,
      [deviceId],
    );
    const device = deviceRows[0];
    if (!device) {
      return res.status(404).json({ error: 'الجهاز غير موجود' });
    }

    const subjectAccess = canViewOpenTask(authContext, device.branch_id);
    if (!subjectAccess.allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية عرض مهام هذا الجهاز' });
    }

    const plan = getOpenTaskListAccessPlan(authContext);
    const params: any[] = [deviceId];
    let whereClause = 'WHERE ot.device_id = $1';
    if (plan.scope !== 'GLOBAL') {
      if (plan.allowedBranchIds.length === 0) {
        return res.json([]);
      }
      params.push(plan.allowedBranchIds);
      whereClause += ` AND ot.branch_id = ANY($${params.length}::int[])`;
    }

    const { rows } = await pool.query(
      `${OPEN_TASK_SELECT}
       ${whereClause}
       ORDER BY ot.created_at DESC`,
      params,
    );
    return res.json(await mapOpenTaskRowsWithTeam(rows));
  } catch (err) {
    console.error('[open-tasks] GET /device/:deviceId error:', err);
    return res.status(500).json({ error: 'فشل في تحميل تاريخ مهام الجهاز' });
  }
});

/**
 * @swagger
 * /api/open-tasks/device-demo:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Get device demo open tasks workspace
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *         required: false
 *       - in: query
 *         name: visitStatus
 *         schema:
 *           type: string
 *         required: false
 *       - in: query
 *         name: scheduledDate
 *         schema:
 *           type: string
 *         required: false
 *       - in: query
 *         name: scheduled
 *         schema:
 *           type: string
 *           enum: [yes, no]
 *         required: false
 *       - in: query
 *         name: hideSnoozed
 *         schema:
 *           type: string
 *         required: false
 *       - in: query
 *         name: hideFutureTasks
 *         schema:
 *           type: string
 *         required: false
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
// Shared SELECT + FROM (no WHERE / ORDER) for task-table rows. Used by the
// per-group tables (listTaskGroupRows) AND the ASSIGNED "my customers" view so
// both render identical columns/ownership/visit data from a single source.
function buildTaskRowsSelectFrom(hasDeliveryAddressColumn: boolean): string {
  return `
      SELECT
        ot.id,
        ot.status AS "taskStatus",
        ot.task_type AS "taskType",
        ${hasDeliveryAddressColumn
          ? 'ot.delivery_address'
          : 'idev.installation_address_text'} AS "deliveryAddress",
        ot.device_id AS "deviceId",
        idev.installation_address_text AS "currentDeviceAddress",
        idev.installation_geo_unit_id AS "currentDeviceGeoUnitId",
        ot.reason,
        ot.task_family AS "taskFamily",
        -- Installment currency (migr 493/497): a collection task follows the mode
        -- its installment was fixed in at schedule confirmation — USD or SYP.
        CASE
          WHEN ot.installment_id IS NOT NULL THEN (
            SELECT CASE WHEN ci.amount_usd IS NOT NULL THEN 'USD' ELSE 'SYP' END
              FROM contract_installments ci WHERE ci.id = ot.installment_id)
          WHEN ot.maintenance_installment_id IS NOT NULL THEN (
            SELECT CASE WHEN mi.amount_usd IS NOT NULL THEN 'USD' ELSE 'SYP' END
              FROM emergency_installments mi WHERE mi.id = ot.maintenance_installment_id)
          WHEN ot.task_type = 'installment_collection' THEN 'SYP'
        END AS "installmentCurrency",
        ot.created_at AS "createdAt",
        ot.updated_at AS "updatedAt",
        completed_activity.completed_at AS "completedAt",
        CASE WHEN otp.superseded_reason IS NOT NULL THEN json_build_object(
          'reason',       otp.superseded_reason,
          'byOpenTaskId', otp.superseded_by_open_task_id,
          'at',           otp.superseded_at,
          'byUserId',     otp.superseded_by_user_id
        ) END AS "periodicSupersession",
        ot.client_id AS "clientId",
        ot.due_date AS "dueDate",
        ot.expected_date AS "expectedDate",
        ot.priority AS "priority",
        ot.waiting_reason_id AS "waitingReasonId",
        ot.waiting_reason_text AS "waitingReasonText",
        ot.attempt_count AS "attemptCount",
        ot.last_attempt_at AS "lastAttemptAt",
        ot.last_waiting_status AS "lastWaitingStatus",
        ot.team_snapshot AS "teamSnapshot",
        ot.client_snapshot AS "clientSnapshot",
        c.name AS "clientName",
        c.first_name AS "clientFirstName",
        c.father_name AS "clientFatherName",
        c.last_name AS "clientLastName",
        c.mobile AS "clientMobile",
        c.neighborhood AS "clientNeighborhood",
        -- Lifecycle classification: LEAD (candidate or no activity) / FOP (has visits, no contract) / OP (has a contract).
        ${buildClientLifecycleStatusSql('c')} AS "clientClassification",
        c.governorate AS "clientGovernorate",
        c.district AS "clientDistrict",
        c.detailed_address AS "clientDetailedAddress",
        b.name AS "taskBranchName",
        cb.name AS "clientBranchName",
        b.name AS "branchName",
        COALESCE(creator.name, creator.username, '') AS "createdByName",
        ${GIFT_DELIVERY_INFO_COLUMNS}
        ${buildCustomerOwnershipSelectColumns()},
        -- Active visit fields (legacy aliases — sourced from the live booking only).
        active_visit_fv.id AS "marketingVisitId",
        active_visit_fv.status AS "visitStatus",
        active_visit_fv.scheduled_date AS "scheduledDate",
        active_visit_fv.scheduled_time AS "scheduledTime",
        (active_visit_fv.customer_snapshot->>'requestedDeviceName') AS "requestedDeviceName",
        (active_visit_fv.customer_snapshot->>'requestedDeviceModelId')::integer AS "requestedDeviceModelId",
        active_visit_fv.team_snapshot AS "visitTeamSnapshot",
        (active_visit_fv.customer_snapshot->>'name') AS "customerName",
        (active_visit_fv.customer_snapshot->>'mobile') AS "customerMobile",
        (active_visit_fv.customer_snapshot->>'address') AS "customerAddress",
        active_visit_fv.id IS NOT NULL AS "hasActiveVisit",
        -- Phase 6/7 marker: NULL = legacy, non-NULL = new service_requests path
        ot.source_service_request_id AS "sourceServiceRequestId",
        -- Last completed attempt (read-back only).
        last_attempt.final_decision AS "latestFinalDecision",
        last_attempt.scheduled_date AS "lastAttemptDate",
        last_attempt.scheduled_time AS "lastAttemptTime",
        last_attempt.closed_at      AS "lastAttemptClosedAt",
        COALESCE(attempts_agg.count, 0) AS "attemptsCount"
      FROM open_tasks ot
      JOIN clients c ON c.id = ot.client_id
      LEFT JOIN branches b ON b.id = ot.branch_id
      LEFT JOIN branches cb ON cb.id = c.branch_id
      LEFT JOIN hr_users creator ON creator.id = ot.created_by
      LEFT JOIN open_task_periodic_payload otp ON otp.open_task_id = ot.id
      ${buildCustomerOwnershipSql({ clientAlias: 'c', branchNameExpression: 'cb.name' })}
      LEFT JOIN installed_devices idev ON idev.id = ot.device_id
      ${GIFT_DELIVERY_INFO_LATERAL}
      LEFT JOIN LATERAL (
        SELECT fv.id, fv.status, fv.scheduled_date, fv.scheduled_time,
               fv.customer_snapshot, fv.team_snapshot
        FROM visit_tasks vt
        JOIN field_visits fv ON fv.id = vt.field_visit_id
        LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
        WHERE vt.source_open_task_id = ot.id
          AND fv.status IN ('scheduled', 'in_progress', 'ended')
          AND vtr.final_decision IS NULL
        ORDER BY fv.scheduled_date ASC, fv.scheduled_time ASC, vt.id ASC
        LIMIT 1
      ) active_visit_fv ON true
      ${TASK_LAST_ATTEMPT_LATERAL}
      LEFT JOIN LATERAL (
        SELECT tal.created_at AS completed_at
        FROM task_activity_log tal
        WHERE tal.task_id = ot.id
          AND tal.event_type = 'status_change'
          AND tal.new_value = 'completed'
        ORDER BY tal.created_at ASC, tal.id ASC
        LIMIT 1
      ) completed_activity ON true
      ${TASK_ATTEMPTS_COUNT_LATERAL}`;
}

async function listTaskGroupRows(req: any, res: any, taskTypes: string[], emptyLabel: string, permission: string) {
  try {
    const authContext = getAuthContext(req);
    const hasDeliveryAddressColumn = await hasOpenTaskColumn('delivery_address');

    // Branch scope comes from THIS table's grant, not the umbrella open_tasks.view,
    // so a role can hold tasks.demo.view=GLOBAL but tasks.maintenance.view=BRANCH.
    const plan = resolveListAccessScope(authContext, permission);
    if (plan.scope === 'NONE') {
      return res.status(403).json({ error: 'ليس لديك صلاحية عرض هذا الجدول' });
    }
    const view = resolveBranchView(authContext, permission, readRequestedBranchId(req.query.branchId));
    if (!view.ok) return sendBranchViewRefusal(res, view);

    const statusFilter = req.query.status as string | undefined;
    const visitStatusFilter = req.query.visitStatus as string | undefined;
    const scheduledDateFilter = req.query.scheduledDate as string | undefined;
    const scheduledFilter = req.query.scheduled as string | undefined; // 'yes' | 'no'
    // 'true' = hide tasks whose expected_date is in the future (snoozed by telemarketer)
    const hideSnoozed = req.query.hideSnoozed === 'true';
    // 'true' = exclude "لاحقة" tasks (due_date > today + N) from workload — D13
    const hideFutureTasks = req.query.hideFutureTasks === 'true';

    const params: any[] = [];
    let branchClause = '';
    if (view.branchIds != null) {
      params.push(view.branchIds);
      branchClause = `AND ot.branch_id = ANY($${params.length}::int[])`;
    }
    let paramIdx = params.length + 1;
    const conditions: string[] = [];

    if (statusFilter) {
      conditions.push(`ot.status = $${paramIdx}`);
      params.push(statusFilter);
      paramIdx++;
    }

    // Visit-related filters reference the active booking only — never a past attempt.
    // A task whose only visits are completed/cancelled counts as "not scheduled".
    if (visitStatusFilter) {
      conditions.push(`active_visit_fv.status = $${paramIdx}`);
      params.push(visitStatusFilter);
      paramIdx++;
    }

    if (scheduledDateFilter) {
      conditions.push(`active_visit_fv.scheduled_date = $${paramIdx}`);
      params.push(scheduledDateFilter);
      paramIdx++;
    }

    if (scheduledFilter === 'yes') {
      conditions.push(`active_visit_fv.id IS NOT NULL`);
    } else if (scheduledFilter === 'no') {
      conditions.push(`active_visit_fv.id IS NULL`);
    }

    // Hide snoozed: only relevant for waiting tasks (open/needs_follow_up) with a future expected_date
    if (hideSnoozed) {
      conditions.push(`(ot.expected_date IS NULL OR ot.expected_date <= CURRENT_DATE OR ot.status NOT IN ('open', 'needs_follow_up'))`);
    }

    // Exclude "لاحقة" — tasks whose due_date is beyond the planning window (D13)
    if (hideFutureTasks) {
      const windowDays = Math.max(...taskTypes.map((taskType) => PLANNING_WINDOW_DAYS[taskType] ?? DEFAULT_PLANNING_WINDOW));
      conditions.push(`(ot.due_date IS NULL OR ot.due_date <= CURRENT_DATE + INTERVAL '${windowDays} days' OR ot.status NOT IN ('open', 'needs_follow_up'))`);
    }

    const whereExtra = conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '';
    params.push(taskTypes);
    const taskTypesParamIdx = paramIdx;

    const query = `
      ${buildTaskRowsSelectFrom(hasDeliveryAddressColumn)}
      WHERE TRUE
        ${branchClause}
        AND ot.task_type = ANY($${taskTypesParamIdx}::text[])
        ${whereExtra}
      ORDER BY ot.created_at DESC
    `;

    const { rows } = await pool.query(query, params);
    // ASSIGNED-scope holders must not see other assignees' identities (§4 / §7 وسيط);
    // GLOBAL/BRANCH operators keep the full ownership label, mirroring the clients list.
    const redact = plan.scope === 'ASSIGNED';
    res.json(rows.map((row: any) => {
      const ownership = mapCustomerOwnership(row);
      return {
        ...row,
        phase: getTaskPhase(row.taskStatus as OpenTaskStatus),
        ownership: redact ? redactPersonalAssignments(ownership) : ownership,
      };
    }));
  } catch (err: any) {
    console.error('[open-tasks] GET /task-group error:', err);
    res.status(500).json({
      error: `فشل في تحميل ${emptyLabel}`,
      ...(process.env.NODE_ENV !== 'production' ? { detail: err?.message } : {}),
    });
  }
}

router.get('/device-demo', requirePermission('tasks.demo.view'), async (req, res) => {
  const config = TASK_GROUP_CONFIG['device-demo'];
  await listTaskGroupRows(req, res, config.taskTypes, config.emptyLabel, config.permission);
});

// Per-table gate is resolved from the dynamic groupKey, so capability is checked
// inside (after building AuthContext) rather than by a fixed requirePermission.
router.get('/group/:groupKey', async (req, res) => {
  await getOrBuildAuthContext(req as any);
  const groupKey = String(req.params.groupKey ?? '');
  const config = TASK_GROUP_CONFIG[groupKey];
  if (!config) {
    return res.status(404).json({ error: 'مجموعة المهام غير معروفة' });
  }
  await listTaskGroupRows(req, res, config.taskTypes, config.emptyLabel, config.permission);
});

/**
 * ASSIGNED-scope "my customers' tasks" — every task (any type) whose customer is
 * PERSONALLY OWNED by the requester (branch-scope-and-visibility-standard.md §7,
 * مُسنَد path 1). Gated by the dedicated `tasks.my_customers.view` permission
 * (ASSIGNED-only, migration 301); on top of that the ownership predicate
 * (`hr_user_id = me`) restricts rows to the holder's own customers — no branch
 * scope, no task-type restriction. Path 2 (temporary team task-assignment on
 * branch-owned customers) is intentionally NOT included here.
 *
 * @swagger
 * /api/open-tasks/my-customers:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Tasks of the requester's personally-owned customers (ASSIGNED scope)
 *     security: [ { bearerAuth: [] } ]
 *     responses:
 *       200: { description: Success }
 *       401: { description: Unauthorized }
 *       500: { description: Internal Server Error }
 */
router.get('/my-customers', requirePermission('tasks.my_customers.view'), async (req, res) => {
  try {
    const authContext = await getOrBuildAuthContext(req as any);
    const hasDeliveryAddressColumn = await hasOpenTaskColumn('delivery_address');

    const params: any[] = [authContext.userId];
    // Path 1: device-demo tasks of personally-owned customers. Only demo work is
    // the owner's (2026-10-20); every other task belongs to the service branch
    // and reaches the holder only through Path 2 (their team's visits).
    const ownershipClause = `(ot.task_type = 'device_demo' AND ${personalOwnershipPredicate('ot.client_id', '$1')})`;

    // Path 2 (المهام تتبع الزيارات): a task also belongs to «مهامي» when one of its
    // visits is assigned to the holder's team — even if the holder doesn't own the
    // customer. Membership follows the VISIT, not the raw status, so it never
    // mis-attributes a task that was re-scheduled onto a different team:
    //   • active  ⟺ a LIVE visit (scheduled/in_progress/ended, not yet resulted) is mine.
    //   • closed  ⟺ task is completed/closed AND any visit in its history was mine.
    // open/needs_follow_up (back to the planner) and cancelled never appear.
    // Path 1 (demo tasks of personally-owned customers) is unconditional — handled by ownershipClause.
    // Team-match mirrors GET /field-visits/my-visits (reassignment override → team_snapshot).
    const { rows: userRows } = await pool.query(
      `SELECT employee_id FROM hr_users WHERE id = $1 AND is_active = TRUE`,
      [authContext.userId],
    );
    const rawEmployeeId = userRows[0]?.employee_id;
    const employeeId = Number.isInteger(rawEmployeeId) && rawEmployeeId > 0 ? rawEmployeeId : null;

    let membershipClause = ownershipClause;
    if (employeeId != null) {
      params.push(employeeId);
      const emp = `$${params.length}`;
      // DEC-026: a member of any travelling slot of the team that goes (migr 507).
      const teamMatch = (fv: string) => `(${emp} = ANY(public.field_visit_member_ids(${fv}.team_snapshot, ${fv}.reassigned_supervisor_id,
        ${fv}.reassigned_technician_id, ${fv}.reassigned_trainee_id, ${fv}.reassigned_team_snapshot)))`;
      const path2ActiveClause = `EXISTS (
        SELECT 1 FROM visit_tasks vt2
        JOIN field_visits fv2 ON fv2.id = vt2.field_visit_id
        LEFT JOIN visit_task_results vtr2 ON vtr2.visit_task_id = vt2.id AND vtr2.reverted_at IS NULL
        WHERE vt2.source_open_task_id = ot.id
          AND fv2.status IN ('scheduled', 'in_progress', 'ended')
          AND vtr2.final_decision IS NULL
          AND ${teamMatch('fv2')}
      )`;
      const path2ClosedClause = `(ot.status IN ('completed', 'closed') AND EXISTS (
        SELECT 1 FROM visit_tasks vt3
        JOIN field_visits fv3 ON fv3.id = vt3.field_visit_id
        WHERE vt3.source_open_task_id = ot.id
          AND ${teamMatch('fv3')}
      ))`;
      membershipClause = `(${ownershipClause} OR ${path2ActiveClause} OR ${path2ClosedClause})`;
    }

    // Optional read filters — mirror the group tables so the same UI controls work.
    const conditions: string[] = [];
    let paramIdx = params.length + 1;
    conditions.push(`ot.task_type <> ALL($${paramIdx}::text[])`);
    params.push(Array.from(HIDDEN_OPERATIONAL_TASK_TYPES));
    paramIdx++;
    const statusFilter = req.query.status as string | undefined;
    if (statusFilter) {
      conditions.push(`ot.status = $${paramIdx}`);
      params.push(statusFilter);
      paramIdx++;
    }
    const taskTypeFilter = req.query.taskType as string | undefined;
    if (taskTypeFilter) {
      if (isHiddenOperationalTaskType(taskTypeFilter)) {
        return res.json([]);
      }
      conditions.push(`ot.task_type = $${paramIdx}`);
      params.push(taskTypeFilter);
      paramIdx++;
    }
    const whereExtra = conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '';

    const query = `
      ${buildTaskRowsSelectFrom(hasDeliveryAddressColumn)}
      WHERE TRUE
        AND ${membershipClause}
        ${whereExtra}
      ORDER BY ot.created_at DESC
    `;

    const { rows } = await pool.query(query, params);
    // «مهامي» is an ASSIGNED-scope surface: the holder must not see other assignees'
    // identities (§4 identity labels / §7 وسيط). Strip ownership.personalAssignments,
    // mirroring the clients list (clients.ts). createdByName stays — operational, not
    // a sensitive identity, consistent with the clients reference impl.
    res.json(rows.map((row: any) => ({
      ...row,
      phase: getTaskPhase(row.taskStatus as OpenTaskStatus),
      ownership: redactPersonalAssignments(mapCustomerOwnership(row)),
    })));
  } catch (err: any) {
    console.error('[open-tasks] GET /my-customers error:', err);
    res.status(500).json({
      error: 'فشل في تحميل مهام زبائني',
      ...(process.env.NODE_ENV !== 'production' ? { detail: err?.message } : {}),
    });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/assign-team:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Assign team to task and schedule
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               supervisorId:
 *                 type: integer
 *               technicianId:
 *                 type: integer
 *               traineeId:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.use(/^\/(\d+)(?:\/|$)/, async (req, res, next) => {
  try {
    const id = Number(req.params[0]);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    }
    const { rows } = await pool.query(
      'SELECT task_type FROM open_tasks WHERE id = $1',
      [id],
    );
    if (rows.length === 0 || isHiddenOperationalTaskType(rows[0].task_type)) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }
    next();
  } catch (err) {
    next(err);
  }
});

router.post('/:id/assign-team', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    }

    const { rows: existing } = await pool.query('SELECT branch_id, status FROM open_tasks WHERE id = $1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }
    if (!canEditOpenTask(authContext, existing[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }
    const oldStatus = existing[0].status;

    const employeeIds = [req.body.supervisorId, req.body.technicianId, req.body.traineeId]
      .filter((value): value is number => Number.isFinite(Number(value)))
      .map(Number);

    const { rows: employeeRows } = employeeIds.length > 0
      ? await pool.query(
        'SELECT id, name FROM employees WHERE id = ANY($1::int[])',
        [employeeIds],
      )
      : { rows: [] as any[] };

    const employeeMap = new Map<number, string>(employeeRows.map((employee: any) => [employee.id, employee.name]));

    const teamSnapshot = {
      supervisor: req.body.supervisorId
        ? { id: Number(req.body.supervisorId), name: employeeMap.get(Number(req.body.supervisorId)) || '' }
        : undefined,
      technician: req.body.technicianId
        ? { id: Number(req.body.technicianId), name: employeeMap.get(Number(req.body.technicianId)) || '' }
        : undefined,
      trainee: req.body.traineeId
        ? { id: Number(req.body.traineeId), name: employeeMap.get(Number(req.body.traineeId)) || '' }
        : undefined,
      assignedAt: new Date().toISOString(),
    };

    await pool.query(
      `UPDATE open_tasks
       SET team_snapshot = $1::jsonb,
           status = 'scheduled',
           updated_at = NOW()
       WHERE id = $2`,
      [JSON.stringify(teamSnapshot), id],
    );

    // Log status change to activity log
    if (oldStatus !== 'scheduled') {
      const userRole = (req as any).user?.role ?? null;
      await pool.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value)
         VALUES ($1, 'status_change', $2, $3, $4, 'scheduled')`,
        [id, authContext.userId, userRole, oldStatus],
      );
    }

    // Log team assignment
    const userRole = (req as any).user?.role ?? null;
    await pool.query(
      `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, new_value)
       VALUES ($1, 'team_assigned', $2, $3, $4)`,
      [id, authContext.userId, userRole, JSON.stringify(teamSnapshot)],
    );

    const task = await loadOpenTaskById(pool, id);
    res.json(task);
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/assign-team error:', err);
    res.status(500).json({ error: 'فشل في تعيين الفريق' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Retrieve details of a single open task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OpenTask'
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */

// ============================================================================
// GET /open-tasks/attempt-alerts — DEC-006 D37
// ============================================================================
// MUST be declared BEFORE /:id so Express does not match "attempt-alerts"
// as a numeric id parameter (which previously caused HTTP 400).
//
// Returns open tasks whose attempt_count has crossed the configurable threshold
// stored in system_settings.attempt_alert_threshold (default 5). The alert is
// informational only — DEC-006 D37 explicitly says NO forced close.
router.get('/attempt-alerts', requirePermission('tasks.supervisor_alerts.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const { getSystemSettingNumber } = await import('../services/systemSettings.js');
    const threshold = await getSystemSettingNumber('attempt_alert_threshold', 5);

    const access = supervisorAlertAccessPlan(authContext);
    if (access == null) return res.status(403).json({ error: 'ليس لديك نطاق صالح لعرض تنبيهات هذا الفرع' });
    const params = [threshold, access.branchId];
    const branchClause = 'AND ot.branch_id = $2';
    const assignedClause = access.scope === 'ASSIGNED'
      ? `AND ((ot.task_type = 'device_demo' AND ${personalOwnershipPredicate('ot.client_id', '$3')})
          OR EXISTS (
            SELECT 1 FROM visit_tasks vt
            JOIN field_visits fv ON fv.id = vt.field_visit_id
            WHERE vt.source_open_task_id = ot.id
              AND fv.status IN ('scheduled', 'in_progress', 'ended')
              AND fv.team_responsible_user_id = $3
          ))`
      : '';
    if (access.scope === 'ASSIGNED') params.push(access.userId);

    const { rows } = await pool.query(
      `SELECT ot.id                  AS "openTaskId",
              ot.client_id           AS "clientId",
              c.name                 AS "clientName",
              c.mobile               AS "clientMobile",
              ot.task_type           AS "taskType",
              ot.task_family         AS "taskFamily",
              ot.status,
              ot.attempt_count       AS "attemptCount",
              ot.last_attempt_at     AS "lastAttemptAt",
              ot.creation_origin     AS "creationOrigin",
              ot.assigned_team_key   AS "assignedTeamKey",
              ot.assigned_for_date   AS "assignedForDate"
         FROM open_tasks ot
         JOIN clients c ON c.id = ot.client_id
        WHERE ot.attempt_count >= $1
          AND ot.status NOT IN ('completed', 'closed', 'cancelled')
          ${branchClause}
          ${assignedClause}
        ORDER BY ot.attempt_count DESC, ot.last_attempt_at DESC NULLS LAST
        LIMIT 200`,
      params,
    );
    return res.json({
      visibilityScope: access.scope,
      threshold,
      count: rows.length,
      items: rows,
    });
  } catch (err: any) {
    console.error('[open-tasks] attempt-alerts failed', err);
    return res.status(500).json({ error: 'فشل تحميل تنبيهات المحاولات' });
  }
});

// POST /api/open-tasks/:id/reverse-collection — the old task-page «عكس التحصيل»
// of a visit result (D3, migr 496). Closed (task-path audit 2026-12-05): it
// returned the money but left the visit result standing, so the task sat in
// «قيد التنفيذ» and the visit refused a new result. A visit result is
// corrected from its visit («تراجع من هنا», DEC-023 D1) and an office result
// from its own route (/office-collection/:resultId/reverse); a result recorded
// before the effects journal is not reverted (D10).
router.post('/:id/reverse-collection', requirePermission('collections.reverse'), (_req, res) => {
  return res.status(409).json({
    error: 'تحصيل الزيارة يُصحَّح من صفحة الزيارة بـ«تراجع من هنا» بعد اكتمالها، لا من صفحة المهمة',
  });
});

router.get('/:id/office-collection/quote', requirePermission('collections.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  const { rows: [task] } = await pool.query(
    `SELECT t.branch_id, c.branch_id AS client_branch_id,
            t.installment_id, t.maintenance_installment_id, t.warranty_installment_id
       FROM open_tasks t JOIN clients c ON c.id = t.client_id
      WHERE t.id = $1 AND t.task_type = 'installment_collection'`, [id],
  );
  if (!task) return res.status(404).json({ error: 'مهمة التحصيل غير موجودة' });
  if (task.branch_id !== task.client_branch_id || !canRecordOfficeCollection(context, Number(task.branch_id))) {
    return res.status(403).json({ error: 'التحصيل مسموح في فرع الزبون وللموظف المخوّل فقط' });
  }
  const kind: InstallmentKind = task.installment_id ? 'contract' : task.maintenance_installment_id ? 'maintenance' : 'warranty';
  const installment = await loadCollectableInstallment(pool, kind, Number(task[INSTALLMENT_FK_COLUMN[kind]]));
  if (!installment) return res.status(409).json({ error: 'القسط غير متاح للتحصيل' });
  const collectionDay = await getVisitCollectionDay(pool);
  const [rate, [quoted]] = await Promise.all([
    getRateOn(pool, collectionDay),
    attachReceivableUsdDues(pool, [task], 'installment_id', 'maintenance_installment_id', collectionDay),
  ]);
  return res.json({ collectionDay, rate: rate?.rate ?? null, usdDue: quoted.usdDue, remainingBalance: Number(installment.remainingBalance) });
});

router.post('/:id/office-collection', requirePermission('collections.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'office_result' }, () =>
      applyOfficeInstallmentCollectionResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeCollection(context, branchId),
      }, body, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office collection failed', error);
    return res.status(500).json({ error: 'فشل تسجيل تحصيل المكتب' });
  }
});

router.post('/:id/office-collection/:resultId/reverse', requirePermission('collections.reverse'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseOfficeInstallmentCollection(db, taskId, {
      resultId, authorizeBranch: branchId => canReverseOfficeCollection(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof CollectionReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office collection reversal failed', error);
    return res.status(500).json({ error: 'فشل عكس تحصيل المكتب' });
  } finally {
    db.release();
  }
});

// DEC-027: «تسليم من المقر» — the customer picks the device up at the branch.
router.post('/:id/office-delivery', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'office_result' }, () =>
      applyOfficeDeviceDeliveryResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
      }, body, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office delivery failed', error);
    return res.status(500).json({ error: 'فشل تسجيل التسليم من المقر' });
  }
});

router.post('/:id/office-delivery/:resultId/reverse', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseOfficeDeviceDelivery(db, taskId, {
      resultId, authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof DeliveryReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office delivery reversal failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن التسليم من المقر' });
  } finally {
    db.release();
  }
});

// DEC-027: gift delivery from the office — the beneficiary collects at the branch.
router.post('/:id/office-gift-delivery', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'office_result' }, () =>
      applyOfficeGiftDeliveryResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
      }, body, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office gift delivery failed', error);
    return res.status(500).json({ error: 'فشل تسجيل تسليم الهدية من المكتب' });
  }
});

router.post('/:id/office-gift-delivery/:resultId/reverse', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseOfficeGiftDelivery(db, taskId, {
      resultId, authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof GiftDeliveryReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office gift delivery reversal failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن تسليم الهدية' });
  } finally {
    db.release();
  }
});

// DEC-027: VIP card delivery from the office.
router.post('/:id/office-card-delivery', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'office_result' }, () =>
      applyOfficeGoldenWarrantyCardDeliveryResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
      }, body, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    if (error instanceof GoldenWarrantyCardDeliveryError) return res.status(error.status).json({ error: error.message, code: error.code });
    console.error('[open-tasks] office card delivery failed', error);
    return res.status(500).json({ error: 'فشل تسجيل تسليم الكرت من المكتب' });
  }
});

router.post('/:id/office-card-delivery/:resultId/reverse', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseOfficeGoldenCardDelivery(db, taskId, {
      resultId, authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof GoldenCardReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office card delivery reversal failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن تسليم الكرت' });
  } finally {
    db.release();
  }
});

// DEC-027: golden warranty offer accepted in the office.
router.post('/:id/office-golden-offer', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'office_result' }, () =>
      applyOfficeGoldenWarrantyOfferResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
      }, body, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office golden offer failed', error);
    return res.status(500).json({ error: 'فشل تفعيل الكفالة من المكتب' });
  }
});

router.post('/:id/office-golden-offer/:resultId/reverse', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseOfficeGoldenOffer(db, taskId, {
      resultId, authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof GoldenOfferReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office golden offer reversal failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن تفعيل الكفالة' });
  } finally {
    db.release();
  }
});

// DEC-027 D8: the customer switched the device on himself; an employee confirms it.
router.post('/:id/office-activation', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'customer_self_result' }, () =>
      applyCustomerSelfActivationResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
      }, { activation_date: body.activation_date, closing_notes: body.closing_notes }, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] customer-self activation failed', error);
    return res.status(500).json({ error: 'فشل تأكيد التشغيل' });
  }
});

router.post('/:id/office-activation/:resultId/reverse', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseVisitDeviceActivation(db, taskId, {
      resultId, authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof DeviceStageReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] customer-self activation reversal failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن التشغيل' });
  } finally {
    db.release();
  }
});

// DEC-027 D9: device demo in the office (showroom).
router.post('/:id/office-demo', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const openTaskId = Number(req.params.id);
  if (!Number.isSafeInteger(openTaskId) || openTaskId <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const body = req.body ?? {};
    const result = await runWithChangeContext({ changeContext: 'office_result' }, () =>
      applyOfficeDeviceDemoResult({
        openTaskId,
        submissionKey: body.submissionKey,
        confirmedVisitId: Number.isSafeInteger(body.confirmedVisitId) ? body.confirmedVisitId : null,
        authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
      }, body, context.userId),
    );
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ResultValidationError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office demo failed', error);
    return res.status(500).json({ error: 'فشل تسجيل العرض من المكتب' });
  }
});

router.post('/:id/office-demo/:resultId/reverse', requirePermission('tasks.results.record_office'), async (req, res) => {
  const context = getAuthContext(req);
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  if (![taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  }
  const revertReason = await resolveReasonOr400('revert', req, res);
  if (!revertReason) return;
  const reason = revertReason.text;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, revertReason);
    const result = await reverseOfficeDeviceDemo(db, taskId, {
      resultId, authorizeBranch: branchId => canRecordOfficeTaskResult(context, branchId),
    }, reason, context.userId);
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof DeviceDemoReversalError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] office demo reversal failed', error);
    return res.status(500).json({ error: 'فشل التراجع عن العرض' });
  } finally {
    db.release();
  }
});

router.get('/:id', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    }

    const taskData = await loadOpenTaskById(pool, id);
    if (!taskData) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }

    if (!canViewOpenTask(authContext, taskData.branchId).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

  if (req.query.view === 'client-card') {
    if (!await canReadServiceCard(pool, authContext, 'task', id, Number(taskData.clientId), taskData.branchId)) {
      return res.sendStatus(403);
    }
    const snapshot = await buildClientSnapshot(pool, Number(taskData.clientId), true);
    if (!snapshot) return res.sendStatus(404);
    return res.set('Cache-Control', 'no-store').json({ snapshot });
  }
    // Defensive live-rebuild: if a task is linked to a contract/device but its
    // frozen snapshot is missing (e.g. created by a path that forgot to persist
    // it), build it on read so the "العقد والجهاز" tab is never silently empty.
    // persistOpenTaskSnapshots auto-resolves the contract from the device and
    // stamps open_tasks.contract_id — so a task that has only device_id still
    // gets a full contract snapshot (and its financials). We then read the
    // freshly persisted values back for the response.
    const needsContractSnap = !taskData.contractSnapshot && (taskData.contractId || taskData.deviceId);
    const needsDeviceSnap = !taskData.deviceSnapshot && taskData.deviceId;
    if (needsContractSnap || needsDeviceSnap) {
      try {
        await persistOpenTaskSnapshots(pool, taskData.id, taskData.clientId, taskData.contractId, taskData.deviceId);
        const { rows: fresh } = await pool.query(
          `SELECT contract_snapshot AS "contractSnapshot",
                  device_snapshot   AS "deviceSnapshot",
                  contract_id       AS "contractId"
             FROM open_tasks WHERE id = $1`,
          [taskData.id],
        );
        if (fresh[0]) {
          taskData.contractSnapshot = fresh[0].contractSnapshot ?? taskData.contractSnapshot;
          taskData.deviceSnapshot = fresh[0].deviceSnapshot ?? taskData.deviceSnapshot;
          taskData.contractId = fresh[0].contractId ?? taskData.contractId;
        }
      } catch (persistErr: any) {
        console.warn('[open-tasks] snapshot backfill-on-read skipped for', taskData.id, ':', persistErr?.message);
      }
    }

    const ts = taskData.teamSnapshot;
    if (ts && typeof ts === 'object' && (ts.members !== undefined || ts.supervisorEmployeeId !== undefined || ts.technicianEmployeeId !== undefined)) {
      // DEC-026: the team by its own slots, with the names frozen at booking (teamDisplay.ts).
      const [view] = await describeTeamSnapshots([ts], pool);
      const empMap = new Map<number, string>((view?.slots ?? []).flatMap(slot => slot.members.map(m => [m.id, m.name] as [number, string])));
      taskData.teamSnapshot = {
        ...view,
        supervisor: ts.supervisorEmployeeId != null ? { id: Number(ts.supervisorEmployeeId), name: empMap.get(Number(ts.supervisorEmployeeId)) ?? '' } : null,
        technician: ts.technicianEmployeeId != null ? { id: Number(ts.technicianEmployeeId), name: empMap.get(Number(ts.technicianEmployeeId)) ?? '' } : null,
        trainee: ts.traineeEmployeeId != null ? { id: Number(ts.traineeEmployeeId), name: empMap.get(Number(ts.traineeEmployeeId)) ?? '' } : null,
        assignedAt: ts.assignedAt ?? null,
      };
    }

    // The plan a task is in before it is booked: teamSnapshot is written at booking.
    if (['assigned', 'in_scheduling'].includes(taskData.status)) {
      const { rows: [plan] } = await pool.query(
        `SELECT assigned_team_key AS key, assigned_for_date::date::text AS date
           FROM open_tasks WHERE id = $1 AND assigned_team_key IS NOT NULL AND assigned_for_date IS NOT NULL`, [id]);
      if (plan) {
        (taskData as any).plannedTeam = { date: plan.date, label: await findPlanningTeamLabel(pool, plan.date, plan.key) };
      }
    }

    // Load last-attempt detail (device-demo-specific result fields) into
    // taskData.lastAttemptDetail. The base lastAttempt object from the
    // OPEN_TASK_SELECT LATERAL already carries final_decision / closed_at /
    // scheduled dates — this query enriches it with the device-demo side
    // table (offer_type, contract_id, closing employee name, etc.).
    async function loadLastAttemptDetail(openTaskId: number) {
      const { rows } = await pool.query(
        `SELECT
          vt.id              AS "visitTaskId",
          vt.status          AS "visitTaskStatus",
          fv.id              AS "visitId",
          fv.scheduled_date  AS "scheduledDate",
          fv.scheduled_time  AS "scheduledTime",
          vtr.id             AS "visitTaskResultId",
          vtr.final_decision AS "finalDecision",
          vtr.reason_code    AS "reasonCode",
          vtr.closing_notes  AS "closingNotes",
          vtr.closed_at      AS "closedAt",
          vtdr.offer_type           AS "offerType",
          vtdr.offer_amount         AS "cashOfferAmount",
          vtdr.installment_months   AS "installmentMonths",
          vtdr.closed_by_employee_id AS "closedByEmployeeId",
          closer.name               AS "closedByEmployeeName",
          vtdr.contract_id          AS "contractId"
        FROM visit_tasks vt
        JOIN field_visits fv ON fv.id = vt.field_visit_id
        JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
        LEFT JOIN visit_task_device_demo_results vtdr ON vtdr.visit_task_result_id = vtr.id
        LEFT JOIN employees closer ON closer.id = vtdr.closed_by_employee_id
        WHERE vt.source_open_task_id = $1
        ORDER BY vtr.closed_at DESC NULLS LAST, vt.id DESC
        LIMIT 1`,
        [openTaskId],
      );
      (taskData as any).lastAttemptDetail = rows[0] ?? null;
    }

    await loadLastAttemptDetail(id);

    // Load pre-offers defined at task creation
    const { rows: preOfferRows } = await pool.query(
      `SELECT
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
        prep.name AS "closedByEmployeeName",
        otpo.no_closing_reason AS "noClosingReason",
        otpo.source_customer_pre_offer_id AS "sourceCustomerPreOfferId",
        otpo.sale_reference_number AS "saleReferenceNumber",
        linked_spo.response_state AS "customerResponse",
        (
          -- An offer is "already converted" when a live contract links to it by
          -- source_task_offer_id OR by matching sale_reference_number (the latter
          -- catches contracts created from the linked standalone pre-offer). This
          -- mirrors customerPreOffers.ts so the contract form's accepted-unlinked
          -- filter cannot re-sell an already-sold offer. Discarded/cancelled
          -- contracts free the offer again.
          SELECT cx.id
          FROM contracts cx
          WHERE cx.status NOT IN ('discarded', 'cancelled')
            AND (
              cx.source_task_offer_id = otpo.id
              OR (
                COALESCE(otpo.sale_reference_number, linked_spo.sale_reference_number) IS NOT NULL
                AND cx.sale_reference_number = COALESCE(otpo.sale_reference_number, linked_spo.sale_reference_number)
              )
            )
          ORDER BY cx.id DESC
          LIMIT 1
        ) AS "contractId"
      FROM open_task_pre_offers otpo
      LEFT JOIN device_models dm ON dm.id = otpo.device_model_id
      LEFT JOIN employees prep ON prep.id = otpo.closed_by_employee_id
      LEFT JOIN customer_device_pre_offers linked_spo ON linked_spo.id = otpo.source_customer_pre_offer_id
      WHERE otpo.open_task_id = $1
      ORDER BY otpo.id`,
      [id],
    );
    (taskData as any).preOffers = preOfferRows;
    // Surface offers only when the last attempt actually presented one
    // (final_decision === 'offer_presented'). Other terminal decisions
    // (rescheduled / cancelled) leave offers untouched — they have a
    // dedicated "تفاصيل العرض" tab regardless.
    if ((taskData as any).lastAttempt?.finalDecision === 'offer_presented') {
      (taskData as any).offers = preOfferRows;
    }

    // USD-linked contract installment (migr 493): expected_amount_syp is frozen
    // at task creation — attach today's computed due.
    const [withUsd] = await attachReceivableUsdDues(pool, [taskData as any]);
    (taskData as any).usdDue = withUsd.usdDue;
    // D3: state of the latest collection result for «عكس التحصيل».
    if ((taskData as any).taskType === 'installment_collection' || (taskData as any).task_type === 'installment_collection') {
      const [target, { rows: [officeResult] }, { rows: [officeSubject] }] = await Promise.all([
        loadReversalTarget(pool, id),
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, r.closed_by, s.paid_amount_syp, u.name AS recorded_by
                     FROM visit_task_results r
                     JOIN visit_task_installment_collection_results s ON s.visit_task_result_id = r.id
                     LEFT JOIN hr_users u ON u.id = r.closed_by
                    WHERE r.open_task_id = $1 AND r.execution_channel = 'office'
                    ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id FROM open_tasks t
          JOIN clients c ON c.id = t.client_id WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameOfficeBranch = officeSubject && officeSubject.branch_id === officeSubject.client_branch_id;
      (taskData as any).officeCollection = {
        canRecord: Boolean(sameOfficeBranch && canRecordOfficeCollection(authContext, branchId)),
        result: officeResult ? {
          id: Number(officeResult.id),
          paidAmountSyp: Number(officeResult.paid_amount_syp),
          recordedAt: officeResult.created_at,
          recordedBy: officeResult.recorded_by,
          reversedAt: officeResult.reverted_at,
          canReverse: Boolean(sameOfficeBranch && !officeResult.reverted_at
            && canReverseOfficeCollection(authContext, branchId)
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
          // DEC-023 D17: the note is corrected with the key that recorded it.
          canCorrect: Boolean(sameOfficeBranch && !officeResult.reverted_at
            && canRecordOfficeCollection(authContext, branchId)
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
      // The latest visit collection, read-only here: it is reverted from its visit.
      (taskData as any).collectionReversal = target
        ? {
            visitTaskResultId: Number(target.visit_task_result_id),
            paidAmountSyp: target.paid_amount_syp != null ? Number(target.paid_amount_syp) : null,
            reversedAt: target.reversed_at ?? null,
          }
        : null;
    }

    // DEC-027: HQ delivery — can this user record it, and the latest office result.
    if ((taskData as any).taskType === 'device_delivery') {
      const [{ rows: [officeResult] }, { rows: [officeSubject] }] = await Promise.all([
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, u.name AS recorded_by,
                           (SELECT (e.payload->>'createdInstallationTaskId')::int FROM task_result_effects e
                             WHERE e.visit_task_result_id = r.id AND e.effect_type = 'device_delivery'
                             ORDER BY e.id DESC LIMIT 1) AS installation_task_id
                      FROM visit_task_results r
                      LEFT JOIN hr_users u ON u.id = r.closed_by
                     WHERE r.open_task_id = $1 AND r.execution_channel = 'office'
                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id, d.status AS device_status
                      FROM open_tasks t
                      JOIN clients c ON c.id = t.client_id
                      LEFT JOIN installed_devices d ON d.id = t.device_id
                     WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameOfficeBranch = officeSubject && officeSubject.branch_id === officeSubject.client_branch_id;
      const allowed = Boolean(sameOfficeBranch && canRecordOfficeTaskResult(authContext, branchId));
      (taskData as any).officeDelivery = {
        canRecord: allowed && officeSubject?.device_status === 'pending_delivery',
        result: officeResult ? {
          id: Number(officeResult.id),
          recordedAt: officeResult.created_at,
          recordedBy: officeResult.recorded_by,
          reversedAt: officeResult.reverted_at,
          installationTaskId: officeResult.installation_task_id == null ? null : Number(officeResult.installation_task_id),
          canReverse: Boolean(allowed && !officeResult.reverted_at
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
    }

    // DEC-027: gift delivery from the office.
    if ((taskData as any).taskType === 'gift_delivery') {
      const [{ rows: [officeResult] }, { rows: [officeSubject] }] = await Promise.all([
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, u.name AS recorded_by
                      FROM visit_task_results r
                      LEFT JOIN hr_users u ON u.id = r.closed_by
                     WHERE r.open_task_id = $1 AND r.execution_channel = 'office'
                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id,
                           (SELECT count(*)::int FROM gift_delivery_task_records l
                              JOIN gift_records gr ON gr.id = l.gift_record_id
                             WHERE l.open_task_id = t.id AND l.is_active) AS gifts,
                           (SELECT count(*)::int FROM gift_delivery_task_records l
                              JOIN gift_records gr ON gr.id = l.gift_record_id
                             WHERE l.open_task_id = t.id AND l.is_active AND gr.status = 'delivery_task_created') AS awaiting
                      FROM open_tasks t JOIN clients c ON c.id = t.client_id
                     WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameOfficeBranch = officeSubject && officeSubject.branch_id === officeSubject.client_branch_id;
      const allowed = Boolean(sameOfficeBranch && canRecordOfficeTaskResult(authContext, branchId));
      (taskData as any).officeGift = {
        canRecord: allowed && officeSubject.gifts > 0 && officeSubject.awaiting === officeSubject.gifts,
        result: officeResult ? {
          id: Number(officeResult.id),
          recordedAt: officeResult.created_at,
          recordedBy: officeResult.recorded_by,
          reversedAt: officeResult.reverted_at,
          canReverse: Boolean(allowed && !officeResult.reverted_at
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
    }

    // DEC-027: VIP card delivery from the office.
    if ((taskData as any).taskType === 'golden_warranty_card_delivery') {
      const [{ rows: [officeResult] }, { rows: [officeSubject] }] = await Promise.all([
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, u.name AS recorded_by
                      FROM visit_task_results r
                      LEFT JOIN hr_users u ON u.id = r.closed_by
                     WHERE r.open_task_id = $1 AND r.execution_channel = 'office'
                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id,
                           (SELECT count(*)::int FROM open_task_golden_warranties l WHERE l.task_id = t.id) AS cards,
                           (SELECT count(*)::int FROM open_task_golden_warranties l
                              JOIN device_warranties w ON w.id = l.warranty_id
                             WHERE l.task_id = t.id AND l.link_status = 'active' AND w.card_delivery_task_id IS NULL) AS awaiting
                      FROM open_tasks t JOIN clients c ON c.id = t.client_id
                     WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameOfficeBranch = officeSubject && officeSubject.branch_id === officeSubject.client_branch_id;
      const allowed = Boolean(sameOfficeBranch && canRecordOfficeTaskResult(authContext, branchId));
      (taskData as any).officeCard = {
        canRecord: allowed && officeSubject.cards > 0 && officeSubject.awaiting === officeSubject.cards,
        result: officeResult ? {
          id: Number(officeResult.id),
          recordedAt: officeResult.created_at,
          recordedBy: officeResult.recorded_by,
          reversedAt: officeResult.reverted_at,
          canReverse: Boolean(allowed && !officeResult.reverted_at
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
    }

    // DEC-027: golden warranty offer accepted in the office.
    if ((taskData as any).taskType === 'golden_warranty_offer') {
      const [{ rows: [officeResult] }, { rows: [officeSubject] }] = await Promise.all([
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, u.name AS recorded_by,
                           (SELECT jsonb_agg((w->>'warrantyId')::int) FROM task_result_effects e,
                                   jsonb_array_elements(e.payload->'warranties') w
                             WHERE e.visit_task_result_id = r.id AND e.effect_type = 'golden_warranty_offer') AS warranty_ids
                      FROM visit_task_results r
                      LEFT JOIN hr_users u ON u.id = r.closed_by
                     WHERE r.open_task_id = $1 AND r.execution_channel = 'office'
                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id
                      FROM open_tasks t JOIN clients c ON c.id = t.client_id WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameOfficeBranch = officeSubject && officeSubject.branch_id === officeSubject.client_branch_id;
      const allowed = Boolean(sameOfficeBranch && canRecordOfficeTaskResult(authContext, branchId));
      (taskData as any).officeOffer = {
        canRecord: allowed,
        result: officeResult ? {
          id: Number(officeResult.id),
          recordedAt: officeResult.created_at,
          recordedBy: officeResult.recorded_by,
          reversedAt: officeResult.reverted_at,
          warrantyIds: officeResult.warranty_ids ?? [],
          canReverse: Boolean(allowed && !officeResult.reverted_at
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
    }

    // DEC-027 D8: activation confirmed from the customer.
    if ((taskData as any).taskType === 'device_activation') {
      const [{ rows: [selfResult] }, { rows: [selfSubject] }] = await Promise.all([
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, u.name AS recorded_by,
                            e.payload->>'activationDate' AS activation_date
                      FROM visit_task_results r
                      LEFT JOIN hr_users u ON u.id = r.closed_by
                      LEFT JOIN task_result_effects e ON e.visit_task_result_id = r.id AND e.effect_type = 'device_activation'
                     WHERE r.open_task_id = $1 AND r.execution_channel = 'customer_self'
                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id,
                            d.status AS device_status, d.installation_date::text AS installation_date
                      FROM open_tasks t JOIN clients c ON c.id = t.client_id
                      LEFT JOIN installed_devices d ON d.id = t.device_id
                     WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameBranch = selfSubject && selfSubject.branch_id === selfSubject.client_branch_id;
      const allowed = Boolean(sameBranch && canRecordOfficeTaskResult(authContext, branchId));
      (taskData as any).officeActivation = {
        canRecord: allowed && selfSubject?.device_status === 'installed',
        deviceStatus: selfSubject?.device_status ?? null,
        installationDate: selfSubject?.installation_date ?? null,
        result: selfResult ? {
          id: Number(selfResult.id),
          recordedAt: selfResult.created_at,
          recordedBy: selfResult.recorded_by,
          activationDate: selfResult.activation_date,
          reversedAt: selfResult.reverted_at,
          canReverse: Boolean(allowed && !selfResult.reverted_at
            && isWithinEditWindow(selfResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
    }

    // DEC-027 D9: device demo in the office.
    if ((taskData as any).taskType === 'device_demo') {
      const [{ rows: [officeResult] }, { rows: [officeSubject] }] = await Promise.all([
        pool.query(`SELECT r.id, r.created_at, r.reverted_at, u.name AS recorded_by
                      FROM visit_task_results r
                      LEFT JOIN hr_users u ON u.id = r.closed_by
                     WHERE r.open_task_id = $1 AND r.execution_channel = 'office'
                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [id]),
        pool.query(`SELECT t.branch_id, c.branch_id AS client_branch_id
                      FROM open_tasks t JOIN clients c ON c.id = t.client_id WHERE t.id = $1`, [id]),
      ]);
      const branchId = Number(taskData.branchId);
      const sameOfficeBranch = officeSubject && officeSubject.branch_id === officeSubject.client_branch_id;
      const allowed = Boolean(sameOfficeBranch && canRecordOfficeTaskResult(authContext, branchId));
      (taskData as any).officeDemo = {
        canRecord: allowed,
        result: officeResult ? {
          id: Number(officeResult.id),
          recordedAt: officeResult.created_at,
          recordedBy: officeResult.recorded_by,
          reversedAt: officeResult.reverted_at,
          canReverse: Boolean(allowed && !officeResult.reverted_at
            && isWithinEditWindow(officeResult.created_at, await getTaskResultEditWindowHours())),
        } : null,
      };
    }

    const { rows: issuedReceipts } = await pool.query('SELECT 1 FROM result_receipts WHERE open_task_id = $1 LIMIT 1', [id]);
    (taskData as any).hasIssuedReceipts = issuedReceipts.length > 0;
    const { rows: prospectiveResults } = await pool.query('SELECT 1 FROM visit_task_results WHERE open_task_id=$1 AND created_at>=result_receipts_since() AND closed_at IS NOT NULL LIMIT 1',[id]);
    (taskData as any).hasPostActivationResult = prospectiveResults.length > 0;
    res.json(taskData);
  } catch (err: any) {
    console.error('[open-tasks] GET /:id error:', err);
    res.status(500).json({ error: 'فشل في تحميل المهمة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}:
 *   patch:
 *     tags: [Open Tasks]
 *     summary: Update an open task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:
 *                 type: string
 *               notes:
 *                 type: string
 *               dueDate:
 *                 type: string
 *               expectedDate:
 *                 type: string
 *               priority:
 *                 type: string
 *               assignedScopeId:
 *                 type: integer
 *               assignedTeamKey:
 *                 type: string
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/cancel', requirePermission('open_tasks.edit'), async (req, res) => {
  const db = await pool.connect();
  let transactionStarted = false;
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    const reasonId = Number(req.body?.reasonId);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    }
    if (!Number.isInteger(reasonId) || reasonId <= 0) {
      return res.status(400).json({ error: 'سبب الإلغاء مطلوب' });
    }

    await db.query('BEGIN');
    transactionStarted = true;
    const subject = await loadOpenTaskCancellationSubject(db, id);
    if (!subject) {
      await db.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }
    if (!canEditOpenTask(authContext, subject.branchId).allowed) {
      await db.query('ROLLBACK');
      transactionStarted = false;
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const reason = await cancelLockedOpenTaskBeforeScheduling(
      db,
      subject,
      reasonId,
      authContext.userId,
      (req as any).user?.role ?? null,
    );
    await db.query('COMMIT');
    transactionStarted = false;

    const task = await loadOpenTaskById(pool, id);
    return res.json({ task, cancellationReason: reason });
  } catch (err: any) {
    if (transactionStarted) await db.query('ROLLBACK');
    if (err instanceof OpenTaskCancellationError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[open-tasks] POST /:id/cancel error:', err);
    return res.status(500).json({ error: 'فشل في إلغاء المهمة' });
  } finally {
    db.release();
  }
});

/** Sets or changes the follow-up date of a needs_follow_up task (task-detail-page.md §3.1). */
router.post('/:id/follow-up-date', requirePermission('open_tasks.edit'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  }
  const db = await pool.connect();
  try {
    const authContext = getAuthContext(req);
    const date = parseFollowUpDate(req.body?.date);
    await db.query('BEGIN');
    await setFollowUpDate(
      db, id, date,
      { userId: authContext.userId ?? null, role: (req as any).user?.role ?? null },
      (branchId) => canEditOpenTask(authContext, branchId).allowed,
    );
    await db.query('COMMIT');
    return res.json(await loadOpenTaskById(pool, id));
  } catch (err: any) {
    await db.query('ROLLBACK').catch(() => {});
    if (err instanceof FollowUpDateError) return res.status(err.status).json({ error: err.message });
    logger.error({ err }, 'open task follow-up date failed');
    return res.status(500).json({ error: 'فشل في حفظ موعد المتابعة' });
  } finally {
    db.release();
  }
});

router.patch('/:id', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    }

    if (req.body.status !== undefined && !(VALID_TASK_STATUSES as readonly string[]).includes(req.body.status)) {
      return res.status(400).json({ error: 'حالة المهمة غير صالحة' });
    }
    if (req.body.status === 'completed' || req.body.status === 'closed') {
      return res.status(409).json({
        error: 'لا يمكن إغلاق المهمة مباشرة؛ يجب تسجيل نتيجة محاولة التنفيذ من داخل الزيارة',
      });
    }

    if (req.body.dueDate !== undefined && req.body.dueDate !== null) {
      if (!/^\d{4}-\d{2}-\d{2}/.test(String(req.body.dueDate)) || isNaN(Date.parse(req.body.dueDate))) {
        return res.status(400).json({ error: 'التاريخ المطلوب غير صالح' });
      }
    }

    if (req.body.expectedDate !== undefined && req.body.expectedDate !== null) {
      if (!/^\d{4}-\d{2}-\d{2}/.test(String(req.body.expectedDate)) || isNaN(Date.parse(req.body.expectedDate))) {
        return res.status(400).json({ error: 'الموعد المتوقع غير صالح' });
      }
    }

    const VALID_PRIORITIES = ['high', 'medium', 'low'];
    if (req.body.priority !== undefined && req.body.priority !== null && !VALID_PRIORITIES.includes(req.body.priority)) {
      return res.status(400).json({ error: 'قيمة الأولوية غير صالحة' });
    }

    const { rows: existing } = await pool.query('SELECT branch_id, task_type, status, priority, delivery_address FROM open_tasks WHERE id = $1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }
    if (!canEditOpenTask(authContext, existing[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }
    const oldStatus = existing[0].status;
    if (req.body.status === 'cancelled' && req.body.status !== oldStatus) {
      const { rows: activeVisitRows } = await pool.query(
        `SELECT EXISTS (
           SELECT 1
             FROM visit_tasks vt
             JOIN field_visits fv ON fv.id = vt.field_visit_id
             LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
            WHERE vt.source_open_task_id = $1
              AND fv.status IN ('scheduled', 'in_progress', 'ended')
              AND vtr.final_decision IS NULL
         ) AS "hasActiveVisit"`,
        [id],
      );
      if (!canCancelOpenTaskBeforeScheduling(oldStatus, activeVisitRows[0]?.hasActiveVisit === true)) {
        return res.status(409).json({
          error: 'لا يمكن إلغاء المهمة بعد دخولها في الجدولة؛ تُسجّل نتيجتها من داخل الزيارة',
        });
      }
      const cancellationReason = typeof req.body.cancellationReason === 'string'
        ? req.body.cancellationReason.trim()
        : typeof req.body.notes === 'string'
          ? req.body.notes.trim()
          : '';
      if (!cancellationReason) {
        return res.status(400).json({ error: 'سبب الإلغاء مطلوب' });
      }
      req.body.cancellationReason = cancellationReason;
    }
    if (
      existing[0].task_type === 'device_delivery'
      && req.body.status === 'completed'
      && req.body.status !== oldStatus
    ) {
      return res.status(409).json({ error: 'device_delivery تُغلق فقط عبر نتيجة visit_task_device_delivery_results' });
    }

    const fieldMap: Record<string, string> = {
      status: 'status',
      notes: 'notes',
      dueDate: 'due_date',
      expectedDate: 'expected_date',
      deliveryAddress: 'delivery_address',
      priority: 'priority',
      waitingReasonId: 'waiting_reason_id',
      waitingReasonText: 'waiting_reason_text',
      cancellationReason: 'cancellation_reason',
    };
    const allowedFields = ['status', 'notes', 'dueDate', 'expectedDate', 'deliveryAddress', 'priority', 'waitingReasonId', 'waitingReasonText', 'cancellationReason'];

    const WAITING_STATES = ['open', 'needs_follow_up'];

    // If client sent waitingReasonText but no waitingReasonId, try to resolve the ID from system_lists
    if (req.body.waitingReasonText && req.body.waitingReasonId === undefined) {
      const { rows: reasonRows } = await pool.query(
        // The approved follow-up list first (2026-12-14); the old list for older texts.
        `SELECT id FROM system_lists
          WHERE category IN ('customer_followup_reasons', 'telemarketing_reschedule_reason')
            AND value = $1 AND is_active = TRUE
          ORDER BY (category = 'customer_followup_reasons') DESC, id
          LIMIT 1`,
        [req.body.waitingReasonText],
      );
      if (reasonRows.length > 0) {
        req.body.waitingReasonId = reasonRows[0].id;
      }
    }

    const updates: string[] = [];
    const values: any[] = [];
    let paramIdx = 1;

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates.push(`${fieldMap[field]} = $${paramIdx}`);
        values.push(req.body[field]);
        paramIdx++;
      }
    }

    // Auto-write last_waiting_status: when leaving a waiting state for an active state
    if (req.body.status !== undefined && req.body.status !== oldStatus) {
      const wasWaiting = WAITING_STATES.includes(oldStatus);
      const becomingActive = !WAITING_STATES.includes(req.body.status) && !['completed', 'cancelled'].includes(req.body.status);
      if (wasWaiting && becomingActive) {
        updates.push(`last_waiting_status = $${paramIdx}`);
        values.push(oldStatus);
        paramIdx++;
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'لا توجد حقول للتحديث' });
    }

    updates.push('updated_at = NOW()');
    values.push(id);

    const updateQuery = `UPDATE open_tasks SET ${updates.join(', ')} WHERE id = $${paramIdx} RETURNING id`;
    const { rows: [updated] } = await pool.query(updateQuery, values);

    if (!updated) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }

    const performedBy = authContext.userId;
    const userRole = (req as any).user?.role ?? null;
    const activityPromises: Promise<any>[] = [];

    if (req.body.status !== undefined && req.body.status !== oldStatus) {
      activityPromises.push(pool.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, reason)
         VALUES ($1, 'status_change', $2, $3, $4, $5, $6)`,
        [
          id,
          performedBy,
          userRole,
          oldStatus,
          req.body.status,
          req.body.status === 'cancelled' ? req.body.cancellationReason ?? null : null,
        ],
      ));
    }

    if (req.body.notes !== undefined) {
      activityPromises.push(pool.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, new_value)
         VALUES ($1, 'note_added', $2, $3, $4)`,
        [id, performedBy, userRole, req.body.notes],
      ));
    }

    if (req.body.priority !== undefined && req.body.priority !== (existing[0].priority ?? null)) {
      activityPromises.push(pool.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value)
         VALUES ($1, 'priority_changed', $2, $3, $4, $5)`,
        [id, performedBy, userRole, existing[0].priority ?? null, req.body.priority],
      ));
    }

    if (req.body.deliveryAddress !== undefined && req.body.deliveryAddress !== (existing[0].delivery_address ?? null)) {
      activityPromises.push(pool.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, reason)
         VALUES ($1, 'note_added', $2, $3, $4, $5, $6)`,
        [
          id,
          performedBy,
          userRole,
          existing[0].delivery_address ?? null,
          req.body.deliveryAddress ?? null,
          'delivery_address_updated',
        ],
      ));
    }

    if (activityPromises.length > 0) {
      await Promise.all(activityPromises);
    }

    if (req.body.status === 'completed') {
      // Labels the device move in the device log (498).
      await runWithChangeContext({ changeContext: 'task_completed' }, () =>
        updateContractDeviceStatusOnTaskCompletion(pool, updated.id));
    }

    const task = await loadOpenTaskById(pool, updated.id);
    res.json(task);
  } catch (err: any) {
    console.error('[open-tasks] PATCH /:id error:', err);
    res.status(500).json({ error: 'فشل في تحديث المهمة' });
  }
});

// ── Finalization rule helper ───────────────────────────────────────────────────
// After a visit_task_result is written, set field_visit.status = 'completed'
// only when every visit_task belonging to that field_visit has a result.
async function maybeCompleteFieldVisit(db: Queryable, fieldVisitId: bigint | string) {
  await db.query(
    `UPDATE field_visits fv
     SET status = 'completed', updated_at = NOW()
     WHERE fv.id = $1
       AND fv.status != 'completed'
       AND NOT EXISTS (
         SELECT 1 FROM visit_tasks vt
         LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
         WHERE vt.field_visit_id = fv.id
           AND vtr.id IS NULL
       )`,
    [fieldVisitId],
  );
}

async function updateContractDeviceStatusOnTaskCompletion(db: Queryable, taskId: number) {
  const { rows: tasks } = await db.query(
    'SELECT contract_id, device_id, task_type, status FROM open_tasks WHERE id = $1',
    [taskId]
  );
  if (!tasks[0] || !tasks[0].contract_id || tasks[0].status !== 'completed') return;
  const contractId = tasks[0].contract_id;
  const deviceId = tasks[0].device_id;
  const taskType = tasks[0].task_type;

  let newDeviceStatus: string | null = null;

  if (taskType === 'device_delivery') {
    newDeviceStatus = 'delivered';
  } else if (taskType === 'device_installation') {
    newDeviceStatus = 'installed';
  } else if (taskType === 'device_activation') {
    newDeviceStatus = 'active';
  }

  // Phase 6: device_status lives on installed_devices, not contracts.
  //
  // DEC-CT-04: the UPDATE of status='active' triggers DB-side cascade
  // (installed_devices.activated_at stamping + device_warranties snapshot)
  // installed by migration 203 — no app-side warranty bookkeeping is needed.
  //
  // Contract-state integrity: the contract status is never written here
  // (activation belongs to /approve, completion to the financial recompute),
  // and a device that already left the contract lifecycle (`contract_cancelled`
  // after a cancel, or `retrieved`) is never moved back by a late task.
  const TERMINAL_DEVICE_GUARD = `AND status NOT IN ('contract_cancelled', 'retrieved')`;
  let resolvedDeviceId: number | null = null;
  if (newDeviceStatus && deviceId) {
    const r = await db.query(
      `UPDATE installed_devices SET status = $1 WHERE id = $2 ${TERMINAL_DEVICE_GUARD} RETURNING id`,
      [newDeviceStatus, deviceId]
    );
    resolvedDeviceId = r.rows[0]?.id ?? null;
  } else if (newDeviceStatus && contractId) {
    // fallback via contract_id for tasks that predate Phase 3 backfill
    const r = await db.query(
      `UPDATE installed_devices SET status = $1 WHERE contract_id = $2 ${TERMINAL_DEVICE_GUARD} RETURNING id`,
      [newDeviceStatus, contractId]
    );
    resolvedDeviceId = r.rows[0]?.id ?? null;
  }

  // DEC-CT-09: keep the possession ledger in sync with the task flow.
  // Delivery hands the device to the customer; activation does not move it.
  // We only open a new possession row when the holder genuinely changes.
  if (resolvedDeviceId && taskType === 'device_delivery') {
    const { rows: customerRow } = await db.query(
      'SELECT customer_id FROM installed_devices WHERE id = $1',
      [resolvedDeviceId]
    );
    const customerId = customerRow[0]?.customer_id ?? null;
    if (customerId) {
      // Close any open warehouse row and open a customer row atomically.
      await db.query(
        `UPDATE device_possession_log
            SET end_at = NOW()
          WHERE device_id = $1 AND end_at IS NULL`,
        [resolvedDeviceId]
      );
      await db.query(
        `INSERT INTO device_possession_log
           (device_id, holder_type, holder_id, reason, notes)
         VALUES ($1, 'customer', $2, 'sale_delivery',
                 'Logged automatically on device_delivery task completion')`,
        [resolvedDeviceId, customerId]
      );
    }
  }
}

function mapDecisionToOpenTaskStatus(finalDecision: string): string {
  if (finalDecision === 'resolved') return 'completed';
  if (finalDecision === 'cancelled') return 'cancelled';
  return 'needs_follow_up'; // partially_resolved | unresolved | needs_followup
}

/**
 * @swagger
 * /api/open-tasks/{id}/emergency-result:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Get emergency result for a task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.get('/:id/emergency-result', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query(
      'SELECT branch_id, task_type FROM open_tasks WHERE id = $1',
      [id],
    );
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (taskRows[0].task_type !== 'emergency_maintenance') {
      return res.status(400).json({ error: 'هذا المسار مخصص لمهام الصيانة الطارئة فقط' });
    }
    if (!canViewOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول' });
    }

    const { rows } = await pool.query(
      `SELECT
         fv.id              AS "fieldVisitId",
         vt.id              AS "visitTaskId",
         vtr.id             AS "resultId",
         vtr.final_decision AS "finalDecision",
         vtr.reason_code    AS "reasonCode",
         vtr.closing_notes  AS "closingNotes",
         vtr.closed_at      AS "closedAt",
         ts.problem_confirmed     AS "problemConfirmed",
         ts.technical_notes       AS "technicalNotes",
         ts.water_tds_before      AS "waterTdsBefore",
         ts.water_tds_after       AS "waterTdsAfter",
         ts.pump_pressure         AS "pumpPressure",
         ts.membrane_output       AS "membraneOutput",
         ts.tank_pressure         AS "tankPressure",
         ts.low_pressure_switch   AS "lowPressureSwitch",
         ts.high_pressure_switch  AS "highPressureSwitch",
         ts.solenoid_valve        AS "solenoidValve",
         ts.uv_status             AS "uvStatus",
         ef.labor_cost            AS "laborCost",
         ef.parts_cost            AS "partsCost",
         ef.total_cost            AS "totalCost",
         ef.payment_method        AS "paymentMethod",
         ef.collected_amount      AS "collectedAmount",
         ef.invoice_notes         AS "invoiceNotes"
       FROM field_visits fv
       JOIN visit_tasks vt
         ON vt.field_visit_id = fv.id
         AND vt.source_legacy_type = 'open_task'
         AND vt.source_legacy_id = $1::text
       LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
       LEFT JOIN visit_task_emergency_technical_states ts ON ts.visit_task_result_id = vtr.id
       LEFT JOIN visit_task_emergency_financials ef ON ef.visit_task_result_id = vtr.id
       WHERE fv.source_legacy_type = 'open_task'
         AND fv.source_legacy_id = $1::text`,
      [id],
    );

    if (rows.length === 0) {
      return res.json({ fieldVisitId: null, visitTaskId: null, visitTaskResult: null, technicalState: null, partsUsed: [], financials: null });
    }

    const row = rows[0];

    const { rows: partsRows } = row.resultId ? await pool.query(
      `SELECT
         id,
         spare_part_id      AS "sparePartId",
         part_name_snapshot AS "partNameSnapshot",
         quantity,
         unit_price         AS "unitPrice"
       FROM visit_task_emergency_parts_used
       WHERE visit_task_result_id = $1
       ORDER BY id`,
      [row.resultId],
    ) : { rows: [] };

    return res.json({
      fieldVisitId: row.fieldVisitId,
      visitTaskId: row.visitTaskId,
      visitTaskResult: row.resultId ? {
        id: row.resultId,
        finalDecision: row.finalDecision,
        reasonCode: row.reasonCode,
        closingNotes: row.closingNotes,
        closedAt: row.closedAt,
      } : null,
      technicalState: row.problemConfirmed !== null || row.technicalNotes !== null ? {
        problemConfirmed: row.problemConfirmed,
        technicalNotes: row.technicalNotes,
        waterTdsBefore: row.waterTdsBefore != null ? Number(row.waterTdsBefore) : null,
        waterTdsAfter: row.waterTdsAfter != null ? Number(row.waterTdsAfter) : null,
        pumpPressure: row.pumpPressure != null ? Number(row.pumpPressure) : null,
        membraneOutput: row.membraneOutput,
        tankPressure: row.tankPressure != null ? Number(row.tankPressure) : null,
        lowPressureSwitch: row.lowPressureSwitch,
        highPressureSwitch: row.highPressureSwitch,
        solenoidValve: row.solenoidValve,
        uvStatus: row.uvStatus,
      } : null,
      partsUsed: partsRows.map((p: any) => ({
        id: p.id,
        sparePartId: p.sparePartId,
        partNameSnapshot: p.partNameSnapshot,
        quantity: p.quantity,
        unitPrice: p.unitPrice != null ? Number(p.unitPrice) : null,
      })),
      financials: row.laborCost !== null || row.partsCost !== null || row.totalCost !== null ? {
        laborCost: row.laborCost != null ? Number(row.laborCost) : null,
        partsCost: row.partsCost != null ? Number(row.partsCost) : null,
        totalCost: row.totalCost != null ? Number(row.totalCost) : null,
        paymentMethod: row.paymentMethod,
        collectedAmount: row.collectedAmount != null ? Number(row.collectedAmount) : null,
        invoiceNotes: row.invoiceNotes,
      } : null,
    });
  } catch (err: any) {
    console.error('[open-tasks] GET /:id/emergency-result error:', err);
    res.status(500).json({ error: 'فشل في تحميل نتيجة المهمة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/emergency-result:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Create emergency result for a task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               decision:
 *                 type: string
 *               notes:
 *                 type: string
 *               reasonCode:
 *                 type: string
 *               closedByEmployeeId:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/emergency-result', requirePermission('tasks.results.record'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    // Legacy direct-result entry is intentionally closed. Emergency results use
    // the phased wizard opened by VisitDetailPage so a concrete visit_task owns
    // the result and the visit completion guard remains authoritative.
    return res.status(409).json({
      error: 'تُسجّل نتيجة الصيانة من داخل الزيارة المرتبطة فقط',
    });
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/emergency-result error:', err);
    res.status(500).json({ error: 'فشل في تسجيل نتيجة المهمة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/scope/{scopeId}:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Retrieve open tasks in a scope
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
 *         name: scopeId
 *         schema:
 *           type: integer
 *         required: true
 *         description: Scope ID
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.get('/scope/:scopeId', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const scopeId = Number(req.params.scopeId);
    if (!Number.isFinite(scopeId)) {
      return res.status(400).json({ error: 'معرف النطاق غير صالح' });
    }

    const { rows } = await pool.query(
      `${OPEN_TASK_SELECT}
       JOIN scope_tasks st ON st.open_task_id = ot.id
       WHERE st.scope_id = $1
       ORDER BY ot.created_at DESC`,
      [scopeId],
    );

    res.json(await mapOpenTaskRowsWithTeam(rows));
  } catch (err: any) {
    console.error('[open-tasks] GET /scope/:scopeId error:', err);
    res.status(500).json({ error: 'فشل في تحميل مهام النطاق' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/assign-scope:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Assign scope to a task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               scopeId:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/assign-scope', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    }

    const scopeId = Number(req.body?.scopeId);
    const teamKey = String(req.body?.teamKey ?? '');
    if (!Number.isFinite(scopeId) || !teamKey) {
      return res.status(400).json({ error: 'scopeId و teamKey مطلوبان' });
    }

    const { rows: existing } = await pool.query(
      'SELECT branch_id FROM open_tasks WHERE id = $1',
      [id],
    );
    if (existing.length === 0) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }
    if (!canEditOpenTask(authContext, existing[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    await pool.query(
      `UPDATE open_tasks SET assigned_scope_id = $1, assigned_team_key = $2, updated_at = NOW()
       WHERE id = $3`,
      [scopeId, teamKey, id],
    );
    await pool.query(
      `INSERT INTO scope_tasks (scope_id, open_task_id, team_key, branch_id, added_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (scope_id, open_task_id) DO NOTHING`,
      [scopeId, id, teamKey, existing[0].branch_id, authContext.userId],
    );

    const task = await loadOpenTaskById(pool, id);
    res.json(task);
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/assign-scope error:', err);
    res.status(500).json({ error: 'فشل في إسناد المهمة للنطاق' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/exclude:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Exclude task from list for a date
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               date:
 *                 type: string
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/exclude', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query(
      'SELECT id, branch_id, status, last_waiting_status, assigned_scope_id FROM open_tasks WHERE id = $1',
      [id],
    );
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canEditOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    // DEC-009 لبنة 8 / R-5 — exclusion is a PRE-generation curation tool only.
    // Once the list is generated the task moves to in_scheduling (committed) and
    // is frozen; it may only change through the visit layer, never via exclude.
    const EXCLUDABLE_STATES = ['open', 'needs_follow_up', 'assigned'];
    if (!EXCLUDABLE_STATES.includes(taskRows[0].status)) {
      return res.status(409).json({
        error: 'لا يمكن استثناء المهمة بعد اعتماد القائمة (قيد الجدولة أو ما بعدها).',
        code: 'task_committed',
      });
    }

    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim().length > 0
      ? req.body.reason.trim()
      : null;
    const planningDate = parseRequiredPlanningDate(req.body?.date);
    if (!planningDate) {
      return res.status(400).json({ error: 'date مطلوبة بصيغة YYYY-MM-DD' });
    }
    if (!reason) {
      return res.status(400).json({ error: 'سبب الاستبعاد مطلوب (reason)' });
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await lockPlanningBranchesForDate(db, [Number(taskRows[0].branch_id)], planningDate);
      const { rows: lockedRows } = await db.query(
        `SELECT
           ot.id,
           ot.branch_id,
           ot.status,
           ot.last_waiting_status,
           ot.assigned_for_date,
           EXISTS (
             SELECT 1
               FROM telemarketing_task_list_items item
               JOIN telemarketing_task_lists task_list ON task_list.id = item.task_list_id
              WHERE item.open_task_id = ot.id
                AND task_list.branch_id = ot.branch_id
                AND task_list.date = $2
           ) AS committed
         FROM open_tasks ot
         WHERE ot.id = $1
         FOR UPDATE`,
        [id, planningDate],
      );
      const locked = lockedRows[0];
      if (
        !locked
        || !EXCLUDABLE_STATES.includes(locked.status)
        || locked.committed === true
        || (
          locked.status === 'assigned'
          && String(locked.assigned_for_date ?? '').slice(0, 10) !== planningDate
        )
      ) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تغيرت المهمة أو أصبحت معتمدة، أعد تحميل التخطيط قبل الاستبعاد.',
          code: 'task_committed',
        });
      }

      await db.query(
        `WITH changed AS (
           UPDATE open_tasks
              SET excluded_for_date = $1::date,
                  excluded_reason = $2,
                  status = CASE WHEN status = 'assigned' THEN COALESCE(last_waiting_status, 'open') ELSE status END,
                  assigned_scope_id = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_scope_id END,
                  assigned_team_key = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_team_key END,
                  assigned_for_date = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_for_date END,
                  assigned_at = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_at END,
                  updated_at = NOW()
            WHERE id = $3
            RETURNING id, branch_id
         )
         INSERT INTO planning_task_exclusions (
           open_task_id, branch_id, planning_date, exclusion_scope, team_key,
           team_snapshot, reason_code, reason_text, excluded_by
         )
         SELECT id, branch_id, $1::date, 'all_teams', NULL, NULL,
                'legacy_open_tasks_api', $2, $4
           FROM changed
         ON CONFLICT DO NOTHING`,
        [planningDate, reason, id, authContext.userId],
      );

      if (locked.status === 'assigned') {
        await db.query(
          `INSERT INTO task_activity_log (
             task_id, event_type, performed_by, role, old_value, new_value, reason
           )
           VALUES ($1, 'status_change', $2, NULL, 'assigned', $3, $4)`,
          [id, authContext.userId, locked.last_waiting_status || 'open', reason],
        );
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }

    const task = await loadOpenTaskById(pool, id);
    res.json(task);
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/exclude error:', err);
    res.status(500).json({ error: 'فشل في استثناء المهمة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/restore:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Restore an excluded task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/restore', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query(
      'SELECT id, branch_id FROM open_tasks WHERE id = $1',
      [id],
    );
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canEditOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const restoreDate = parseRequiredPlanningDate(req.body?.date);
    const restoreReason = typeof req.body?.reason === 'string'
      ? req.body.reason.trim().slice(0, 500)
      : '';
    if (!restoreDate) {
      return res.status(400).json({ error: 'date مطلوبة بصيغة YYYY-MM-DD' });
    }
    if (!restoreReason) {
      return res.status(400).json({ error: 'سبب الاسترجاع مطلوب (reason)' });
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await lockPlanningBranchesForDate(db, [Number(taskRows[0].branch_id)], restoreDate);
      await db.query(
        `SELECT id
           FROM open_tasks
          WHERE id = $1
            AND branch_id = $2
          FOR UPDATE`,
        [id, taskRows[0].branch_id],
      );
      await db.query(
        `UPDATE open_tasks
            SET excluded_for_date = NULL,
                excluded_reason = NULL,
                updated_at = NOW()
          WHERE id = $1
            AND branch_id = $2
            AND excluded_for_date = $3::date`,
        [id, taskRows[0].branch_id, restoreDate],
      );
      await db.query(
        `UPDATE planning_task_exclusions
            SET revoked_at = NOW(),
                revoked_by = $3,
                revoke_reason = $4
          WHERE open_task_id = $1
            AND branch_id = $2
            AND planning_date = $5::date
            AND exclusion_scope = 'all_teams'
            AND revoked_at IS NULL`,
        [
          id,
          taskRows[0].branch_id,
          authContext.userId,
          restoreReason,
          restoreDate,
        ],
      );
      await db.query(
        `UPDATE contact_target_open_tasks ctot
            SET link_status = 'ready',
                updated_at = NOW()
           FROM contact_targets ct
          WHERE ctot.contact_target_id = ct.id
            AND ctot.open_task_id = $1
            AND ctot.branch_id = $2
            AND ctot.date = $3::date
            AND ct.status = 'new'
            AND NOT EXISTS (
              SELECT 1
                FROM planning_task_exclusions active
               WHERE active.open_task_id = ctot.open_task_id
                 AND active.branch_id = ctot.branch_id
                 AND active.planning_date = ctot.date
                 AND active.revoked_at IS NULL
                 AND (
                   active.exclusion_scope = 'all_teams'
                   OR (
                     active.exclusion_scope = 'team'
                     AND active.team_key = ctot.team_key
                   )
                 )
            )`,
        [id, taskRows[0].branch_id, restoreDate],
      );
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }

    const task = await loadOpenTaskById(pool, id);
    res.json(task);
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/restore error:', err);
    res.status(500).json({ error: 'فشل في استرجاع المهمة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/bulk-exclude:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Bulk exclude tasks
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               taskIds:
 *                 type: array
 *                 items:
 *                   type: integer
 *               date:
 *                 type: string
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.post('/bulk-exclude', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const taskIds = Array.from(new Set(
      Array.isArray(req.body?.taskIds)
        ? req.body.taskIds
          .map((id: any) => Number(id))
          .filter((id: number) => Number.isInteger(id) && id > 0)
        : [],
    ));
    if (taskIds.length === 0) return res.status(400).json({ error: 'taskIds مطلوبة' });

    const { rows: taskRows } = await pool.query(
      'SELECT id, branch_id, status, last_waiting_status FROM open_tasks WHERE id = ANY($1::int[])',
      [taskIds],
    );
    if (taskRows.length !== taskIds.length) return res.status(404).json({ error: 'بعض المهام غير موجود' });
    if (taskRows.some(row => !canEditOpenTask(authContext, row.branch_id).allowed)) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لبعض هذه المهام' });
    }

    // DEC-009 لبنة 8 / R-5 — reject the batch if any task is already committed
    // (in_scheduling or beyond); exclusion is a pre-generation curation tool only.
    const EXCLUDABLE_STATES = ['open', 'needs_follow_up', 'assigned'];
    const committed = taskRows.filter(row => !EXCLUDABLE_STATES.includes(row.status));
    if (committed.length > 0) {
      return res.status(409).json({
        error: `لا يمكن استثناء ${committed.length} مهمة بعد اعتماد القائمة (قيد الجدولة أو ما بعدها).`,
        code: 'task_committed',
        committedIds: committed.map(row => row.id),
      });
    }

    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim().length > 0
      ? req.body.reason.trim()
      : null;
    const planningDate = parseRequiredPlanningDate(req.body?.date);
    if (!planningDate) {
      return res.status(400).json({ error: 'date مطلوبة بصيغة YYYY-MM-DD' });
    }
    if (!reason) {
      return res.status(400).json({ error: 'سبب الاستبعاد مطلوب (reason)' });
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await lockPlanningBranchesForDate(
        db,
        taskRows.map(row => Number(row.branch_id)),
        planningDate,
      );
      const { rows: lockedRows } = await db.query(
        `SELECT
           ot.id,
           ot.branch_id,
           ot.status,
           ot.last_waiting_status,
           ot.assigned_for_date,
           EXISTS (
             SELECT 1
               FROM telemarketing_task_list_items item
               JOIN telemarketing_task_lists task_list ON task_list.id = item.task_list_id
              WHERE item.open_task_id = ot.id
                AND task_list.branch_id = ot.branch_id
                AND task_list.date = $2
           ) AS committed
         FROM open_tasks ot
         WHERE ot.id = ANY($1::int[])
         ORDER BY ot.id
         FOR UPDATE`,
        [taskIds, planningDate],
      );
      const conflicting = lockedRows.filter(row =>
        !EXCLUDABLE_STATES.includes(row.status)
        || row.committed === true
        || (
          row.status === 'assigned'
          && String(row.assigned_for_date ?? '').slice(0, 10) !== planningDate
        ));
      if (lockedRows.length !== taskIds.length || conflicting.length > 0) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تغيرت بعض المهام أو أصبحت معتمدة، أعد تحميل التخطيط قبل الاستبعاد.',
          code: 'task_committed',
          committedIds: conflicting.map(row => Number(row.id)),
        });
      }

      await db.query(
        `WITH changed AS (
           UPDATE open_tasks
              SET excluded_for_date = $1::date,
                  excluded_reason = $2,
                  status = CASE WHEN status = 'assigned' THEN COALESCE(last_waiting_status, 'open') ELSE status END,
                  assigned_scope_id = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_scope_id END,
                  assigned_team_key = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_team_key END,
                  assigned_for_date = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_for_date END,
                  assigned_at = CASE WHEN status = 'assigned' THEN NULL ELSE assigned_at END,
                  updated_at = NOW()
            WHERE id = ANY($3::int[])
            RETURNING id, branch_id
         )
         INSERT INTO planning_task_exclusions (
           open_task_id, branch_id, planning_date, exclusion_scope, team_key,
           team_snapshot, reason_code, reason_text, excluded_by
         )
         SELECT id, branch_id, $1::date, 'all_teams', NULL, NULL,
                'legacy_open_tasks_api', $2, $4
           FROM changed
         ON CONFLICT DO NOTHING`,
        [planningDate, reason, taskIds, authContext.userId],
      );

      for (const row of lockedRows.filter(row => row.status === 'assigned')) {
        await db.query(
          `INSERT INTO task_activity_log (
             task_id, event_type, performed_by, role, old_value, new_value, reason
           )
           VALUES ($1, 'status_change', $2, NULL, 'assigned', $3, $4)`,
          [row.id, authContext.userId, row.last_waiting_status || 'open', reason],
        );
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }

    res.json({ updated: taskIds.length });
  } catch (err: any) {
    console.error('[open-tasks] POST /bulk-exclude error:', err);
    res.status(500).json({ error: 'فشل في استثناء المهام' });
  }
});

/**
 * @swagger
 * /api/open-tasks/bulk-restore:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Bulk restore tasks
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               taskIds:
 *                 type: array
 *                 items:
 *                   type: integer
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.post('/bulk-restore', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const taskIds = Array.from(new Set(
      Array.isArray(req.body?.taskIds)
        ? req.body.taskIds
          .map((id: any) => Number(id))
          .filter((id: number) => Number.isInteger(id) && id > 0)
        : [],
    ));
    if (taskIds.length === 0) return res.status(400).json({ error: 'taskIds مطلوبة' });

    const { rows: taskRows } = await pool.query(
      'SELECT id, branch_id FROM open_tasks WHERE id = ANY($1::int[])',
      [taskIds],
    );
    if (taskRows.length !== taskIds.length) return res.status(404).json({ error: 'بعض المهام غير موجود' });
    if (taskRows.some(row => !canEditOpenTask(authContext, row.branch_id).allowed)) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لبعض هذه المهام' });
    }

    const restoreDate = parseRequiredPlanningDate(req.body?.date);
    const restoreReason = typeof req.body?.reason === 'string'
      ? req.body.reason.trim().slice(0, 500)
      : '';
    if (!restoreDate) {
      return res.status(400).json({ error: 'date مطلوبة بصيغة YYYY-MM-DD' });
    }
    if (!restoreReason) {
      return res.status(400).json({ error: 'سبب الاسترجاع مطلوب (reason)' });
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await lockPlanningBranchesForDate(
        db,
        taskRows.map(row => Number(row.branch_id)),
        restoreDate,
      );
      const { rows: lockedRows } = await db.query(
        `SELECT id, branch_id
           FROM open_tasks
          WHERE id = ANY($1::int[])
          ORDER BY id
          FOR UPDATE`,
        [taskIds],
      );
      if (lockedRows.length !== taskIds.length) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تغيرت بعض المهام، أعد تحميل التخطيط قبل الاسترجاع.',
          code: 'selection_changed',
        });
      }
      await db.query(
        `UPDATE open_tasks
            SET excluded_for_date = NULL,
                excluded_reason = NULL,
                updated_at = NOW()
          WHERE id = ANY($1::int[])
            AND excluded_for_date = $2::date`,
        [taskIds, restoreDate],
      );
      await db.query(
        `UPDATE planning_task_exclusions
            SET revoked_at = NOW(),
                revoked_by = $2,
                revoke_reason = $3
          WHERE open_task_id = ANY($1::int[])
            AND planning_date = $4::date
            AND exclusion_scope = 'all_teams'
            AND revoked_at IS NULL`,
        [taskIds, authContext.userId, restoreReason, restoreDate],
      );
      await db.query(
        `UPDATE contact_target_open_tasks ctot
            SET link_status = 'ready',
                updated_at = NOW()
           FROM contact_targets ct
          WHERE ctot.contact_target_id = ct.id
            AND ctot.open_task_id = ANY($1::int[])
            AND ctot.date = $2::date
            AND ct.status = 'new'
            AND NOT EXISTS (
              SELECT 1
                FROM planning_task_exclusions active
               WHERE active.open_task_id = ctot.open_task_id
                 AND active.branch_id = ctot.branch_id
                 AND active.planning_date = ctot.date
                 AND active.revoked_at IS NULL
                 AND (
                   active.exclusion_scope = 'all_teams'
                   OR (
                     active.exclusion_scope = 'team'
                     AND active.team_key = ctot.team_key
                   )
                 )
            )`,
        [taskIds, restoreDate],
      );
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }

    res.json({ updated: taskIds.length });
  } catch (err: any) {
    console.error('[open-tasks] POST /bulk-restore error:', err);
    res.status(500).json({ error: 'فشل في استرجاع المهام' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/activity:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Get task activity log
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.get('/:id/activity', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query('SELECT branch_id, task_type FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canViewOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const { rows } = await pool.query(
      `SELECT
        tal.id,
        tal.event_type AS "eventType",
        tal.performed_by AS "performedBy",
        tal.role,
        tal.old_value AS "oldValue",
        tal.new_value AS "newValue",
        tal.reason,
        tal.reference_id AS "referenceId",
        tal.created_at AS "createdAt",
        tal.context,
        tal.source,
        hu.name AS "performedByName",
        historical_role.display_name AS "roleDisplayName"
      FROM task_activity_log tal
      LEFT JOIN hr_users hu ON hu.id = tal.performed_by
      LEFT JOIN LATERAL (
        SELECT CASE WHEN COUNT(DISTINCT r.display_name) = 1 THEN MIN(r.display_name) END AS display_name
          FROM roles r
         WHERE r.name = tal.role AND (r.branch_id IS NULL OR r.branch_id = $2)
      ) historical_role ON TRUE
      WHERE tal.task_id = $1
      ORDER BY tal.created_at DESC, tal.id DESC`,
      [id, taskRows[0].branch_id],
    );
    res.json(rows);
  } catch (err: any) {
    console.error('[open-tasks] GET /:id/activity error:', err);
    res.status(500).json({ error: 'فشل في تحميل سجل النشاط' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/activity:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Add activity log entry to task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               eventType:
 *                 type: string
 *               oldValue:
 *                 type: string
 *               newValue:
 *                 type: string
 *               notes:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/activity', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query('SELECT branch_id FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canEditOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const { eventType, oldValue, newValue, reason, referenceId } = req.body ?? {};
    // Only free-standing events may be posted by hand. State changes (status,
    // priority, date, assignment) are recorded by the open_tasks triggers from
    // the real change (migration 475); accepting them here would let a caller
    // log a transition that never happened.
    const MANUAL_EVENT_TYPES = ['note_added', 'call_made'];
    if (!eventType || !MANUAL_EVENT_TYPES.includes(eventType)) {
      return res.status(400).json({ error: 'نوع الحدث غير صالح' });
    }
    const normalizedEventType = eventType;

    const performedBy = authContext.userId;
    const userRole = (req as any).user?.role ?? null;

    const { rows } = await pool.query(
      `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, reason, reference_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING
         id,
         event_type AS "eventType",
         performed_by AS "performedBy",
         role,
         old_value AS "oldValue",
         new_value AS "newValue",
         reason,
         reference_id AS "referenceId",
         created_at AS "createdAt"`,
      [id, normalizedEventType, performedBy, userRole, oldValue ?? null, newValue ?? null, reason ?? null, referenceId ?? null],
    );

    // Bump attempt_count + last_attempt_at on every call_made event (denormalized for fast ordering/filtering)
    if (normalizedEventType === 'call_made') {
      await pool.query(
        `UPDATE open_tasks
         SET attempt_count = attempt_count + 1,
             last_attempt_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [id],
      );
    }

    res.json(rows[0]);
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/activity error:', err);
    res.status(500).json({ error: 'فشل في إضافة الحدث' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/devices:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Get devices assigned to a task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
// ── سياق المهمة: سلسلة محاولات التنفيذ (visit_tasks تحت نفس المهمة) ──────────
// Each visit_task is one execution attempt ("chapter") of this task. Returns the
// chain ordered chronologically, each with its visit + general result.
// Read-only issued documents. Never generate an old receipt through a read.
router.get('/:id/receipts', requirePermission('open_tasks.view'), async (req, res) => {
  const id=Number(req.params.id), context=getAuthContext(req);
  if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:'معرف المهمة غير صالح'});
  const {rows:[task]}=await pool.query('SELECT branch_id,task_type FROM open_tasks WHERE id=$1',[id]);
  if(!task)return res.status(404).json({error:'المهمة غير موجودة'});
  if(!canViewOpenTask(context,task.branch_id).allowed)return res.status(403).json({error:'ليس لديك صلاحية الوصول لهذه المهمة'});
  const {rows}=await pool.query(`
    SELECT rr.id,rr.receipt_number AS "receiptNumber",rr.issued_at AS "issuedAt",rr.voided_at AS "voidedAt",
    rr.replaces_receipt_id AS "replacesReceiptId",prev.receipt_number AS "replacesReceiptNumber",rr.snapshot,rr.branch_id,vt.field_visit_id,r.execution_channel
    FROM result_receipts rr JOIN visit_task_results r ON r.id=rr.visit_task_result_id
    LEFT JOIN visit_tasks vt ON vt.id=r.visit_task_id
    LEFT JOIN result_receipts prev ON prev.id=rr.replaces_receipt_id AND prev.branch_id=rr.branch_id
    WHERE rr.open_task_id=$1 ORDER BY rr.id DESC`,[id]);
  const result=[];
  for(const row of rows){
    if(!canViewOpenTask(context,row.branch_id).allowed)continue;
    if(['emergency_maintenance','periodic_maintenance'].includes(task.task_type)){
      if(!row.field_visit_id)continue;
      let allowed=context.isSuperAdmin;
      for(const perm of ['marketing_visits.view','marketing_visits.update_result','tasks.results.record']){
        if(allowed||await allowsMaintenanceVisit(pool,context,Number(row.field_visit_id),perm)){allowed=true;break;}
      }
      if(!allowed)continue;
    } else if(row.snapshot?.financial && !context.isSuperAdmin) {
      // Viewing a task is not by itself permission to read its financial receipt.
      // Keep the existing result/collection grants and scope of the exact attempt.
      if(row.execution_channel==='office'){
        const keys=task.task_type==='installment_collection'
          ? ['collections.record_office','collections.reverse']
          : ['tasks.results.record_office'];
        if(!keys.some(permission=>authorize(context,{permission,branchId:row.branch_id}).allowed))continue;
      }else if(row.field_visit_id){
        let allowed=false;
        for(const perm of ['tasks.results.record','marketing_visits.update_result','field_visits.view']){
          if(await allowsMaintenanceVisit(pool,context,Number(row.field_visit_id),perm)){allowed=true;break;}
        }
        if(!allowed)continue;
      }else continue;
    }
    const {branch_id,field_visit_id,execution_channel,...document}=row;
    result.push(document);
  }
  return res.set('Cache-Control','no-store').json(result);
});

router.get('/:id/attempts', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query(
      'SELECT branch_id, status FROM open_tasks WHERE id = $1', [id],
    );
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canViewOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    // DEC-027 D3: visit attempts and office / customer-self results, in time order.
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT
           'field_visit'      AS "channel",
           NULL::bigint       AS "resultId",
           vt.id              AS "visitTaskId",
           vt.status          AS "taskStatus",
           vt.sequence_no     AS "sequenceNo",
           vt.created_at      AS "createdAt",
           fv.id              AS "visitId",
           fv.scheduled_date  AS "scheduledDate",
           fv.scheduled_time  AS "scheduledTime",
           fv.status          AS "visitStatus",
           ttc.arabic_label   AS "arabicLabel",
           vtr.final_decision AS "finalDecision",
           vtr.reason_code    AS "reasonCode",
           vtr.closing_notes  AS "closingNotes",
           vtr.closed_at      AS "closedAt",
           vtr.reverted_at    AS "revertedAt",
           NULL::text         AS "recordedBy",
           COALESCE(fv.scheduled_date::timestamptz, vt.created_at) AS sort_at
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
         LEFT JOIN task_type_config ttc ON ttc.task_type = vt.task_type
         WHERE vt.source_open_task_id = $1
         UNION ALL
         SELECT
           r.execution_channel::text, r.id, r.visit_task_id, 'completed', NULL, r.created_at,
           (SELECT vt.field_visit_id FROM visit_tasks vt WHERE vt.id = r.visit_task_id), r.closed_at::date, to_char(r.closed_at, 'HH24:MI')::varchar, NULL,
           ttc.arabic_label, r.final_decision, r.reason_code, r.closing_notes, r.closed_at,
           r.reverted_at, u.name, r.closed_at
         FROM visit_task_results r
         JOIN open_tasks ot ON ot.id = r.open_task_id
         LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
         LEFT JOIN hr_users u ON u.id = r.closed_by
         -- A reverted visit result is listed on its own, unnumbered (DEC-027 D3).
         WHERE r.open_task_id = $1 AND (r.execution_channel <> 'field_visit' OR r.reverted_at IS NOT NULL)
       ) attempt
       ORDER BY sort_at ASC NULLS LAST, "createdAt" ASC`,
      [id],
    );

    res.json({ taskStatus: taskRows[0].status, attempts: rows });
  } catch (err: any) {
    console.error('[open-tasks] GET /:id/attempts error:', err);
    res.status(500).json({ error: 'فشل في تحميل سياق المهمة' });
  }
});

// Physical installed devices linked to a task (golden-warranty multi-device tasks).
// Returns each device with model + serial + its active golden warranty (if any),
// so result modals can list them. DEC-CT-17.
router.get('/:id/installed-devices', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
    const { rows: taskRows } = await pool.query('SELECT branch_id FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canViewOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }
    const { rows } = await pool.query(
      `SELECT d.id AS "installedDeviceId",
              d.serial_number AS "serialNumber",
              COALESCE(dm.name_ar, dm.name_en, 'جهاز') AS "deviceModelName",
              w.id AS "activeGoldenWarrantyId", w.end_date AS "activeGoldenEndDate",
              sr.requested_warranty_months AS "requestedWarrantyMonths",
              sr.requested_warranty_period_snapshot AS "requestedWarrantyPeriodSnapshot"
         FROM open_task_installed_devices otid
         JOIN open_tasks ot ON ot.id = otid.task_id
         JOIN installed_devices d ON d.id = otid.installed_device_id
         LEFT JOIN device_models dm ON dm.id = d.device_model_id
         LEFT JOIN service_requests sr ON sr.id = ot.source_service_request_id
         LEFT JOIN device_warranties w
                ON w.device_id = d.id AND w.warranty_type='golden' AND w.status='active'
        WHERE otid.task_id = $1
        ORDER BY otid.id`,
      [id],
    );
    res.json(rows);
  } catch (err: any) {
    console.error('[open-tasks] GET /:id/installed-devices error:', err);
    res.status(500).json({ error: 'فشل جلب أجهزة المهمة' });
  }
});

router.get('/:id/devices', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query('SELECT branch_id FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canViewOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const { rows } = await pool.query(
      `SELECT
        otd.id,
        otd.device_model_id AS "deviceModelId",
        otd.device_name_snapshot AS "deviceName",
        otd.quantity
      FROM open_task_devices otd
      WHERE otd.task_id = $1
      ORDER BY otd.created_at`,
      [id],
    );
    if (rows.length > 0) return res.json(rows);

    // Plan 2026-06-10 Phase 2.3 — telemarketing_appointments fallback removed.
    // open_task_devices is 100% reliable (verified 2026-06-10: 24/24 device_demo
    // tasks have device rows, 0 orphans). The remaining fallback below covers
    // the field_visits.customer_snapshot path for legacy snapshots.

    // Fallback: field_visits device name via visit_tasks link
    const { rows: mvRows } = await pool.query(
      `SELECT
        fv.id,
        (fv.customer_snapshot->>'requestedDeviceModelId')::integer AS "deviceModelId",
        (fv.customer_snapshot->>'requestedDeviceName') AS "deviceName",
        1 AS quantity
      FROM field_visits fv
      JOIN visit_tasks vt ON vt.field_visit_id = fv.id
      WHERE vt.source_open_task_id = $1
        AND fv.customer_snapshot->>'requestedDeviceName' IS NOT NULL
      ORDER BY fv.created_at
      LIMIT 1`,
      [id],
    );
    return res.json(mvRows);
  } catch (err: any) {
    console.error('[open-tasks] GET /:id/devices error:', err);
    res.status(500).json({ error: 'فشل في تحميل الأجهزة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/devices:
 *   post:
 *     tags: [Open Tasks]
 *     summary: Update devices for a task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               devices:
 *                 type: array
 *                 items:
 *                   type: object
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.post('/:id/devices', requirePermission('open_tasks.edit'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query('SELECT branch_id FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canEditOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const devices: any[] = Array.isArray(req.body?.devices) ? req.body.devices : [];
    if (devices.length === 0) return res.status(400).json({ error: 'لا توجد أجهزة للإضافة' });

    if (taskRows[0].task_type === 'device_demo') {
      const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(
        pool,
        devices.map((device: any) => device.deviceModelId),
      );
      if (unavailableDeviceModels.length > 0) {
        return res.status(400).json(catalogUnavailablePayload('device_model', unavailableDeviceModels));
      }
    }

    const inserted: any[] = [];
    for (const device of devices) {
      if (!device.deviceName) continue;
      const qty = Number.isInteger(Number(device.quantity)) && Number(device.quantity) > 0 ? Number(device.quantity) : 1;
      const { rows } = await pool.query(
        `INSERT INTO open_task_devices (task_id, device_model_id, device_name_snapshot, quantity)
         VALUES ($1, $2, $3, $4)
         RETURNING id, device_model_id AS "deviceModelId", device_name_snapshot AS "deviceName", quantity`,
        [id, device.deviceModelId ?? null, String(device.deviceName), qty],
      );
      if (rows[0]) inserted.push(rows[0]);
    }
    res.json(inserted);
  } catch (err: any) {
    console.error('[open-tasks] POST /:id/devices error:', err);
    res.status(500).json({ error: 'فشل في إضافة الأجهزة' });
  }
});

/**
 * @swagger
 * /api/open-tasks/{id}/calls:
 *   get:
 *     tags: [Open Tasks]
 *     summary: Get calls associated with a task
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
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Task ID
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Filter by branch ID
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *         description: Search term
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *         description: Number of items per page
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.get('/:id/calls', requirePermission('open_tasks.view'), async (req, res) => {
  try {
    const authContext = getAuthContext(req);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف المهمة غير صالح' });

    const { rows: taskRows } = await pool.query('SELECT branch_id, client_id FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canViewOpenTask(authContext, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }

    const { rows } = await pool.query(
      `SELECT
        ccl.id,
        ccl.caller_id              AS "userId",
        ccl.source_type            AS "callType",
        ccl.outcome,
        ccl.notes,
        ccl.call_date              AS "callDate",
        ccl.communication_channel  AS "communicationChannel",
        ccl.contact_label          AS "contactLabel",
        ccl.status,
        ccl.created_at             AS "createdAt",
        hu.name                    AS "telemarketerName",
        COALESCE(
          (SELECT json_agg(jsonb_build_object(
                   'taskId',      ot2.id,
                   'taskType',    ot2.task_type,
                   'arabicLabel', COALESCE(ttc2.arabic_label, ot2.task_type)
                 ) ORDER BY ot2.id)
             FROM call_task_links ctl2
             JOIN open_tasks ot2 ON ot2.id = ctl2.task_id
             LEFT JOIN task_type_config ttc2 ON ttc2.task_type = ot2.task_type
            WHERE ctl2.call_id = ccl.id
              AND ctl2.task_id != $1),
          '[]'::json
        ) AS "siblingTasks"
      FROM customer_call_logs ccl
      JOIN call_task_links ctl ON ctl.call_id = ccl.id
      LEFT JOIN hr_users hu ON hu.id = ccl.caller_id
      WHERE ctl.task_id = $1
      ORDER BY ccl.call_date DESC`,
      [id],
    );
    if (rows.length > 0) return res.json(rows);

    // Legacy fallback: calls linked via task_list_items before call_task_links was populated
    const { rows: legacyRows } = await pool.query(
      `SELECT
        ccl.id,
        ccl.caller_id              AS "userId",
        ccl.source_type            AS "callType",
        ccl.outcome,
        ccl.notes,
        ccl.call_date              AS "callDate",
        ccl.communication_channel  AS "communicationChannel",
        ccl.contact_label          AS "contactLabel",
        ccl.status,
        ccl.created_at             AS "createdAt",
        hu.name                    AS "telemarketerName",
        '[]'::json                 AS "siblingTasks"
      FROM telemarketing_task_list_items tli
      JOIN customer_call_logs ccl ON ccl.source_type = 'telemarketing_task' AND ccl.source_id = tli.id
      LEFT JOIN hr_users hu ON hu.id = ccl.caller_id
      WHERE tli.open_task_id = $1
      ORDER BY ccl.call_date DESC`,
      [id],
    );
    return res.json(legacyRows);
  } catch (err: any) {
    console.error('[open-tasks] GET /:id/calls error:', err);
    res.status(500).json({ error: 'فشل في تحميل المكالمات' });
  }
});

// ============================================================================
// POST /open-tasks/:id/schedule-from-expected — DEC-004 D22
// ============================================================================
// Books a field_visit from a needs_follow_up task whose expected_date is in
// hand, without going through a fresh call. The customer's commitment was
// captured in a previous call (customer_requested_followup outcome).
router.post('/:id/schedule-from-expected', requirePermission('telemarketing.appointments.book'), async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      return res.status(400).json({ error: 'taskId غير صالح' });
    }
    const performedByUserId = (req as any).authContext?.userId ?? null;
    const body = req.body ?? {};

    // 1. Load the open_task and confirm it's eligible
    const { rows: taskRows } = await pool.query(
      `SELECT id, client_id, branch_id, task_type, status, expected_date, expected_time
         FROM open_tasks
        WHERE id = $1
        LIMIT 1`,
      [taskId],
    );
    if (taskRows.length === 0) {
      return res.status(404).json({ error: 'المهمة غير موجودة' });
    }
    const task = taskRows[0];
    // The booking right must hold in the task's own branch, not only in the
    // acting branch the route guard checked.
    const taskBranchAccess = authorize(getAuthContext(req), {
      permission: 'telemarketing.appointments.book',
      branchId: Number(task.branch_id),
    });
    if (!taskBranchAccess.allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية حجز مهام هذا الفرع' });
    }
    const liveStatuses = new Set(['needs_follow_up', 'assigned', 'in_scheduling']);
    if (!liveStatuses.has(task.status)) {
      return res.status(409).json({
        error: `الحجز المباشر غير متاح للمهام بحالة «${taskStatusLabel(task.status)}»`,
      });
    }
    if (!task.expected_date) {
      return res.status(400).json({
        error: 'expected_date غير محدد على هذه المهمة — لا يمكن الجدولة من موعد متوقع.',
      });
    }

    const scheduledDate = String(body.date ?? task.expected_date).slice(0, 10);
    const scheduledTime = String(body.timeSlot ?? task.expected_time ?? '');
    const teamKey = String(body.teamKey ?? '');
    if (!teamKey) {
      return res.status(400).json({ error: 'teamKey مطلوب' });
    }

    const rawSelectedTasks = Array.isArray(body.selectedOpenTasks) ? body.selectedOpenTasks : [];
    const selectedTaskIds = Array.from(new Set(
      rawSelectedTasks
        .map((item: any) => Number(item?.openTaskId))
        .filter((id: number) => Number.isInteger(id) && id > 0),
    ));
    if (!selectedTaskIds.includes(taskId)) {
      selectedTaskIds.unshift(taskId);
    }

    const { rows: selectedTaskRows } = await pool.query(
      `SELECT id, client_id, branch_id, task_type, status
         FROM open_tasks
        WHERE id = ANY($1::int[])
        ORDER BY array_position($1::int[], id)`,
      [selectedTaskIds],
    );

    if (selectedTaskRows.length !== selectedTaskIds.length) {
      return res.status(404).json({ error: 'توجد مهمة مختارة غير موجودة' });
    }

    for (const selectedTask of selectedTaskRows) {
      if (Number(selectedTask.client_id) !== Number(task.client_id) || Number(selectedTask.branch_id) !== Number(task.branch_id)) {
        return res.status(400).json({ error: 'لا يمكن حجز مهام من زبائن أو فروع مختلفة ضمن نفس الحجز المباشر' });
      }
      if (!liveStatuses.has(selectedTask.status)) {
        return res.status(409).json({ error: `لا يمكن حجز المهمة #${selectedTask.id} مباشرة لأنها بحالة «${taskStatusLabel(selectedTask.status)}»` });
      }
    }

    const contactTargetId = Number(body.contactTargetId);
    try {
      await claimContactTarget(
        pool,
        Number.isInteger(contactTargetId) && contactTargetId > 0 ? contactTargetId : null,
        performedByUserId,
      );
    } catch (err: any) {
      if (err instanceof ContactTargetLockError) {
        return res.status(err.statusCode).json({ error: err.message, ownerName: err.ownerName });
      }
      throw err;
    }

    const result = await bookVisit({
      branchId: Number(task.branch_id),
      clientId: Number(task.client_id),
      scheduledDate,
      scheduledTime,
      teamKey,
      // DEC-004 D22: origin_type = 'expected_followup'; origin_id = source open_task id
      originType: 'expected_followup',
      originId: taskId,
      selectedTasks: selectedTaskRows.map((selectedTask: any) => ({
        openTaskId: Number(selectedTask.id),
        taskType: String(selectedTask.task_type ?? 'device_demo'),
      })),
      performedByUserId,
      customerSnapshot: body.customerSnapshot ?? null,
      telemarketerNotes: body.telemarketerNotes ?? null,
      fieldInstructions: body.fieldInstructions ?? body.notes ?? null,
      // DEC-034 D3: closing the contact target, booking the list items and the
      // water source run inside the booking transaction — all or nothing. The
      // direct booking records no call (D8).
      clientWaterSource: typeof body.waterSource === 'string' ? body.waterSource : null,
      contactTargetClosure: {
        contactTargetId: Number.isInteger(contactTargetId) && contactTargetId > 0 ? contactTargetId : null,
        taskListId: body.taskListId ? String(body.taskListId) : null,
        taskListItemId: body.taskListItemId ? String(body.taskListItemId) : null,
        taskListItemIds: Array.isArray(body.taskListItemIds)
          ? body.taskListItemIds.map((itemId: any) => String(itemId)).filter(Boolean)
          : null,
      },
    });

    return res.json({
      fieldVisitId: result.fieldVisitId,
      visitTaskIds: result.visitTaskIds,
      contactTargetId: Number.isInteger(contactTargetId) && contactTargetId > 0 ? contactTargetId : null,
    });
  } catch (err: any) {
    if (err instanceof BookingError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[schedule-from-expected] failed', err);
    return res.status(500).json({ error: err?.message ?? 'فشل الجدولة من الموعد المتوقع' });
  }
});

// ============================================================
// Service Requests companions (Phase 3 — maintenance.md §٠.١٩.ح)
// ============================================================
//   GET /:id/problems         — fetch the diagnosed problems list
//   GET /:id/derived-outcome  — computed outcome label

import { computeDerivedOutcome } from '../services/serviceRequests/derivedOutcomeCalc.js';
import {
  correctTaskResult, describeResultCorrection, ResultCorrectionError, type CorrectionAuthorizer,
} from '../services/resultCorrection.js';
import {
  listResultReasons, resolveResultReason, ResultReasonError, useResultReason,
  type ResolvedResultReason, type ResultReasonKind,
} from '../services/resultReason.js';

/** Owner decision 2026-12-02 (migr 521): the reason comes from its list; a 400 is sent otherwise. */
async function resolveReasonOr400(kind: ResultReasonKind, req: any, res: any): Promise<ResolvedResultReason | null> {
  try {
    return await resolveResultReason(pool, kind, req.body);
  } catch (error) {
    if (error instanceof ResultReasonError) {
      res.status(error.status).json({ error: error.message });
      return null;
    }
    throw error;
  }
}

router.get('/:id/problems', requirePermission('open_tasks.view'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'معرف المهمة غير صالح' });
  try {
    const { rows: taskRows } = await pool.query('SELECT branch_id FROM open_tasks WHERE id = $1', [id]);
    if (taskRows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة' });
    if (!canViewOpenTask(req.authContext!, taskRows[0].branch_id).allowed) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الوصول لهذه المهمة' });
    }
    const { rows } = await pool.query(
      `SELECT p.id,
              p.service_request_id AS "serviceRequestId",
              p.open_task_id AS "openTaskId",
              p.installed_device_id AS "installedDeviceId",
              p.problem_type_id AS "problemTypeId",
              sl.value AS "problemTypeLabel",
              p.details,
              p.status,
              p.added_during_phase AS "addedDuringPhase",
              p.creator_role_snapshot AS "creatorRoleSnapshot",
              p.created_by_user_id AS "createdByUserId",
              p.created_at AS "createdAt",
              p.resolved_at AS "resolvedAt",
              p.resolution_recorded_by_user_id AS "resolutionRecordedByUserId",
              p.repaired_by_employee_id AS "repairedByEmployeeId",
              e.name AS "repairedByEmployeeName",
              p.resolution_visit_task_id AS "resolutionVisitTaskId",
              vt.field_visit_id AS "resolutionVisitId",
              p.resolution_notes AS "resolutionNotes",
              p.no_resolve_reason AS "noResolveReason",
              p.edit_count AS "editCount",
              p.last_edited_at AS "lastEditedAt"
         FROM service_request_problems p
         LEFT JOIN system_lists sl ON sl.id = p.problem_type_id
         LEFT JOIN employees e ON e.id = p.repaired_by_employee_id
         LEFT JOIN visit_tasks vt ON vt.id = p.resolution_visit_task_id
        WHERE p.open_task_id = $1 AND p.deleted_at IS NULL
        ORDER BY p.created_at ASC, p.id ASC`,
      [id],
    );
    return res.json({ items: rows, total: rows.length });
  } catch (err) {
    console.error('[open-tasks] GET /:id/problems error:', err);
    return res.status(500).json({ error: 'فشل تحميل الأعطال' });
  }
});

router.get('/:id/derived-outcome', requirePermission('open_tasks.view'), async (req, res) => {
  const breakdown = await computeDerivedOutcome(Number(req.params.id));
  res.json(breakdown);
});

// ============================================================================
// DEC-023 D17: simple correction of a recorded result (visit or office).
const correctionAuthorizer = (context: ReturnType<typeof getAuthContext>): CorrectionAuthorizer => ({
  maintenance:(db,id,lock)=>allowsMaintenanceVisit(db,context,id,'field_visits.edit_results',lock),
  visit: branchId => authorize(context, { permission: 'field_visits.edit_results', branchId }).allowed,
  office: (taskType, branchId) => (taskType === 'installment_collection'
    ? canRecordOfficeCollection(context, branchId)
    : canRecordOfficeTaskResult(context, branchId)),
});

// Any key that can correct some result; the service checks the exact one and its branch.
const CORRECTION_KEYS = ['field_visits.edit_results', 'tasks.results.record_office', 'collections.record_office'];

// The reason lists are read by whoever can correct or revert some result.
router.get('/result-reasons/:kind', requirePermission(...CORRECTION_KEYS, 'collections.reverse'), async (req, res) => {
  const kind = req.params.kind;
  if (kind !== 'revert' && kind !== 'correction') return res.status(404).json({ error: 'قائمة غير معروفة' });
  try {
    return res.json({ reasons: await listResultReasons(pool, kind) });
  } catch (error) {
    console.error('[open-tasks] result reasons failed', error);
    return res.status(500).json({ error: 'فشل تحميل قائمة الأسباب' });
  }
});

const correctionIds = (req: any) => {
  const taskId = Number(req.params.id);
  const resultId = Number(req.params.resultId);
  return [taskId, resultId].every(id => Number.isSafeInteger(id) && id > 0) ? { taskId, resultId } : null;
};

router.get('/:id/results/:resultId/correction', requirePermission(...CORRECTION_KEYS), async (req, res) => {
  const ids = correctionIds(req);
  if (!ids) return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  try {
    return res.json(await describeResultCorrection(pool, ids.taskId, ids.resultId, correctionAuthorizer(getAuthContext(req))));
  } catch (error) {
    if (error instanceof ResultCorrectionError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] result correction read failed', error);
    return res.status(500).json({ error: 'فشل تحميل حقول التصحيح' });
  }
});

router.post('/:id/results/:resultId/correction', requirePermission(...CORRECTION_KEYS), async (req, res) => {
  const ids = correctionIds(req);
  if (!ids) return res.status(400).json({ error: 'معرف المهمة أو النتيجة غير صالح' });
  const context = getAuthContext(req);
  const body = req.body ?? {};
  const correctionReason = await resolveReasonOr400('correction', req, res);
  if (!correctionReason) return;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await useResultReason(db, correctionReason);
    const result = await correctTaskResult(db, {
      openTaskId: ids.taskId,
      resultId: ids.resultId,
      userId: context.userId,
      reason: correctionReason.text,
      changes: body.changes && typeof body.changes === 'object' ? body.changes : {},
      reading: body.reading && typeof body.reading === 'object' ? body.reading : null,
      authorizer: correctionAuthorizer(context),
    });
    await db.query('COMMIT');
    return res.json({ success: true, ...result });
  } catch (error) {
    await db.query('ROLLBACK');
    if (error instanceof ResultCorrectionError) return res.status(error.status).json({ error: error.message });
    console.error('[open-tasks] result correction failed', error);
    return res.status(500).json({ error: 'فشل حفظ التصحيح' });
  } finally {
    db.release();
  }
});

export default router;
