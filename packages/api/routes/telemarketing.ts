import { activeSameTypeTaskMessage, findActiveSameTypeTask } from '../services/activeSameTypeTask.js';
import { contactTaskSql, contactScope, listContactTasks } from '../services/contactTabScope.js';
import { canEditClient, canViewClient } from '../policies/clientPolicy.js';
import { loadClientSubject } from '../services/customerOwnership.js';
import { buildClientSnapshot } from '../lib/clientSnapshot.js';
import { Router } from 'express';
import pool from '../db.js';
import { requirePermission } from '../middleware/permission.js';
import { getPlanningMarketingTargets, getAssignedLeadsForTeam, resolveTeamStationOrder, resolveTeamZoneIds } from '../services/planningMarketingTargets.js';
import { persistOpenTaskSnapshots } from './openTasks.js';
import {
  CURRENT_LOCATION_GEO_SQL,
  FINISHED_VISIT_STATUSES_SQL,
  loadCurrentClientLocations,
  loadCurrentTaskLocations,
} from '../services/currentTaskLocation.js';
import { loadOpenPeriodicTaskStates, PERIODIC_TRACKING_PERMISSION } from '../services/periodicCommitmentLabels.js';
import {
  getCurrentEmployeeId,
  getSystemRoleName,
  loadDaySchedule,
  type TeamSlot,
  getTeamFromSchedule,
  isEmployeeSupervisorInTeam,
  isEmployeeTelemarketerInTeam,
  canAccessTaskList,
  canGenerateForTeam,
  BRANCH_LEVEL_ACCESS_ROLES,
} from '../services/telemarketingScope.js';
import {
  EMERGENCY_TEAM_TYPE,
  STANDARD_TEAM_TYPE,
  TEAM_KEY_PATTERN,
  findTeam,
  legacyRoleView,
  teamDisplayLabel,
} from '../services/daySchedule.js';
import {
  evaluateDeviceTaskEligibility,
  normaliseOutcomeCode,
  taskCreatePermissionKey,
  taskRequiresInstalledDevice,
  taskTypeLabel,
} from '@golden-crm/shared';
import {
  buildCustomerOwnershipSelectColumns,
  buildCustomerOwnershipSql,
  mapCustomerOwnership,
} from '../services/customerOwnership.js';
import { getSystemSettingNumber } from '../services/systemSettings.js';
import { bookVisit, BookingError, FIELD_VISIT_SLOT_OCCUPIED_SQL } from '../services/visitBooking.js';
import { refreshVisitType } from '../services/visitClassification.js';
import {
  claimContactTarget,
  ContactTargetLockError,
  markContactTargetFirstContact,
} from '../services/contactTargetLocks.js';
import { authorize } from '../services/authorizationService.js';
import { resolveAssignmentOwningBranch } from '../policies/routeAssignmentPolicy.js';
import { lockPlanningDayMutation } from '../services/planningTaskCuration.js';
import {
  assertPlanningDayCycleWritable,
  markPlanningDayCycleActive,
  PlanningDayCycleError,
} from '../services/planningDayCycle.js';
import {
  buildPlanningTaskAvailablePredicate,
  buildReleasedByPlanEndPredicate,
  CONTACT_GRAIN_INDEX_PREDICATE_SQL,
  isContactHeldByEndedPlan,
  refreshContactTargetVisitType,
} from '../services/planningContactTargetScope.js';
import { syncContactTargetSiblingItems } from '../services/taskListItemSync.js';
import {
  recordTaskRefusal,
  REFUSAL_DEFERRAL_DEFAULT_DAYS,
  REFUSAL_DEFERRAL_SETTING,
  TaskRefusalError,
} from '../services/telemarketingRefusal.js';
import { CallOutcomeError, recordTelemarketingCall } from '../services/telemarketingCallOutcome.js';
import { OpenTaskCancellationError } from '../services/openTaskCancellation.js';
import {
  isTelemarketingServiceRequestTaskType,
  TELEMARKETING_SERVICE_REQUEST_TASK_TYPES,
} from '../services/openTaskLinkagePolicy.js';
import { canCreateTelemarketingServiceTask } from '../policies/telemarketingServiceTaskPolicy.js';
import {
  resolveBookingAddress,
  withResolvedBookingAddress,
} from '../services/telemarketingAppointmentSnapshot.js';
import { CLIENT_SELECT, mapClientRow } from '../services/clientReadModel.js';

async function acquireClientContactControlReadGuard(
  clientId: number,
): Promise<() => Promise<void>> {
  const guard = await pool.connect();
  try {
    await guard.query('BEGIN');
    await guard.query(
      `SELECT pg_advisory_xact_lock_shared(hashtext($1))`,
      [`client-contact-control:${clientId}`],
    );
  } catch (error) {
    await guard.query('ROLLBACK');
    guard.release();
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await guard.query('COMMIT');
    } catch (error) {
      await guard.query('ROLLBACK');
      throw error;
    } finally {
      guard.release();
    }
  };
}

function rejectBlockedContactExecution(
  res: any,
  state: {
    doNotContact?: boolean;
    cooldownActive?: boolean;
    contactTargetStatus?: string | null;
  },
): boolean {
  if (state.doNotContact === true) {
    res.status(409).json({
      error: 'الزبون في حالة عدم تواصل؛ لا يمكن تنفيذ إجراء جديد على جهة الاتصال',
      code: 'CLIENT_DO_NOT_CONTACT',
    });
    return true;
  }
  if (state.cooldownActive === true) {
    res.status(409).json({
      error: 'الزبون ضمن فترة التهدئة؛ لا يمكن تنفيذ إجراء جديد على جهة الاتصال',
      code: 'CLIENT_CONTACT_COOLDOWN',
    });
    return true;
  }
  if (state.contactTargetStatus === 'closed') {
    res.status(409).json({
      error: 'جهة الاتصال مغلقة؛ لا يمكن تنفيذ إجراء جديد عليها',
      code: 'CONTACT_TARGET_CLOSED',
    });
    return true;
  }
  return false;
}

// ── Task-type-scoped contact visibility (migration 333) ─────────────────────
// A role may hold `telemarketing.lists.view` (all contacts) or only
// `telemarketing.lists.view_device_demo` (contacts that have a device_demo task,
// shown with ALL their tasks — grain أ).
function getTelemarketingTaskTypeScope(authContext: any): 'all' | 'device_demo' {
  if (!authContext) return 'all';
  if (authorize(authContext, { permission: 'telemarketing.lists.view' }).allowed) return 'all';
  if (authorize(authContext, { permission: 'telemarketing.lists.view_device_demo' }).allowed) return 'device_demo';
  return 'all';
}

/** Visibility key for a device-demo-scoped role: does this client have a device_demo task? */
async function clientHasDeviceDemoTask(clientId: number): Promise<boolean> {
  if (!Number.isInteger(clientId) || clientId <= 0) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM open_tasks WHERE client_id = $1 AND task_type = 'device_demo' LIMIT 1`,
    [clientId],
  );
  return rows.length > 0;
}

const router = Router();

function getBranchId(req: any): number | null {
  const branchId = req.authContext?.actingBranchId;
  return Number.isInteger(branchId) && branchId > 0 ? branchId : null;
}

function getCallerId(req: any): number | null {
  const userId = req.authContext?.userId;
  return Number.isInteger(userId) && userId > 0 ? userId : null;
}

function isSuperAdminOrGlobal(req: any): boolean {
  if (req.authContext?.isSuperAdmin) return true;
  const grants: any[] = req.authContext?.grants || [];
  return grants.some((g: any) => g.permission === 'telemarketing.lists.view' && g.scope === 'GLOBAL');
}

function getLeadName(lead: any): string {
  return lead.name || [lead.firstName, lead.fatherName, lead.lastName].filter(Boolean).join(' ') || `#${lead.id}`;
}

function getLeadPhone(lead: any): string {
  const contacts = Array.isArray(lead.contacts) ? lead.contacts : [];
  const primary = contacts.find((contact: any) => contact?.isPrimary && contact?.number);
  const firstNumber = contacts.find((contact: any) => contact?.number);
  return primary?.number || lead.mobile || firstNumber?.number || '--';
}

function getLeadGeoUnitId(lead: any): number | null {
  const parsed = Number(lead.effectiveZoneId ?? lead.workLocationGeoUnitId ?? lead.neighborhood);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

type MarketingVisitTeamSnapshot = {
  teamType?: string;
  leadEmployeeId?: number | null;
  fieldEmployeeIds?: number[];
  members?: Record<string, number[]>;
  supervisorEmployeeId?: number | null;
  technicianEmployeeId?: number | null;
  traineeEmployeeId?: number | null;
  telemarketerEmployeeIds?: number[];
};

function getTeamSnapshotForVisit(
  schedule: { teams: TeamSlot[] } | null,
  teamKey: string,
): {
  supervisorEmployeeId: number | null;
  technicianEmployeeId: number | null;
  traineeEmployeeId: number | null;
  teamSnapshot: MarketingVisitTeamSnapshot | null;
} {
  const team = schedule ? findTeam(schedule.teams, teamKey) : null;
  if (!team) {
    return {
      supervisorEmployeeId: null,
      technicianEmployeeId: null,
      traineeEmployeeId: null,
      teamSnapshot: null,
    };
  }

  // Legacy role fields stay for the readers of team_snapshot; the typed
  // fields (DEC-026) carry the full team.
  const roles = legacyRoleView(team);
  return {
    supervisorEmployeeId: roles.supervisor,
    technicianEmployeeId: roles.technician,
    traineeEmployeeId: roles.trainee,
    teamSnapshot: {
      teamType: team.teamType,
      leadEmployeeId: team.leadEmployeeId,
      fieldEmployeeIds: team.fieldEmployeeIds,
      members: team.members,
      supervisorEmployeeId: roles.supervisor,
      technicianEmployeeId: roles.technician,
      traineeEmployeeId: roles.trainee,
      telemarketerEmployeeIds: roles.telemarketers,
    },
  };
}

async function resolveOrCreateContactTarget(
  client: any,
  lead: any,
  branchId: number,
  supervisorHrUserId: number | null,
  date: string,
  teamKey: string,
): Promise<number | null> {
  const contactTargetId = Number(lead.contactTargetId);
  if (Number.isInteger(contactTargetId) && contactTargetId > 0) {
    return contactTargetId;
  }

  const entityId = Number(lead.id);
  if (!Number.isInteger(entityId) || entityId <= 0) return null;

  const geoUnitId = getLeadGeoUnitId(lead);
  const visitType = typeof lead.contactTargetVisitType === 'string' && lead.contactTargetVisitType
    ? lead.contactTargetVisitType
    : 'marketing';

  if (await isContactHeldByEndedPlan(client, {
    branchId, clientId: entityId, workLocationGeoUnitId: geoUnitId, date,
  })) return null;

  // No try/catch: this runs inside the generation transaction. A swallowed SQL
  // error would leave it aborted and fail generation later with an unrelated
  // message, so the real error propagates.
  {
    const { rows } = await client.query(
      `
      INSERT INTO contact_targets (
        branch_id, target_type, target_id, target_stage, visit_type,
        source_type, source_id, supervisor_hr_user_id, zone_id, status,
        date, team_key, work_location_geo_unit_id
      )
      VALUES ($1, 'client', $2, 'lead', $5, 'lead', $2, $3, $4, 'new', $6::date, $7, $4)
      ON CONFLICT (branch_id, target_type, target_id, work_location_geo_unit_id, date)
      WHERE ${CONTACT_GRAIN_INDEX_PREDICATE_SQL}
      DO UPDATE SET
        supervisor_hr_user_id = EXCLUDED.supervisor_hr_user_id,
        zone_id = EXCLUDED.zone_id,
        -- visit_type is derived from ALL linked tasks after linking
        -- (refreshContactTargetVisitType), never overwritten by the last lead.
        source_id = EXCLUDED.source_id,
        team_key = EXCLUDED.team_key,
        updated_at = NOW()
      WHERE contact_targets.status = 'new'
        AND (
          contact_targets.team_key IS NULL
          OR contact_targets.team_key = EXCLUDED.team_key
          OR (
            NOT EXISTS (
              SELECT 1
                FROM telemarketing_task_list_items existing_item
               WHERE existing_item.contact_target_id = contact_targets.id
            )
            AND NOT EXISTS (
              SELECT 1
                FROM contact_target_open_tasks existing_link
                JOIN open_tasks existing_task
                  ON existing_task.id = existing_link.open_task_id
               WHERE existing_link.contact_target_id = contact_targets.id
                 AND existing_link.date = EXCLUDED.date
                 AND existing_link.team_key <> EXCLUDED.team_key
                 AND existing_link.link_status IN ('ready', 'queued')
                 AND existing_task.status IN (
                   'assigned', 'in_scheduling', 'scheduled', 'waiting_execution',
                   'in_execution', 'ended', 'completed'
                 )
            )
          )
        )
      RETURNING id
      `,
      [branchId, entityId, supervisorHrUserId || null, geoUnitId, visitType, date, teamKey],
    );
    // No row = the grain is held by another team / already committed (guard
    // above), reported by the caller as a skip.
    return rows[0]?.id ?? null;
  }
}

async function loadTaskListItem(
  db: any,
  taskListId: string,
  taskListItemId: string,
): Promise<any | null> {
  const { rows } = await db.query(
    `
      SELECT
        id,
        task_list_id,
        entity_type,
        entity_id,
        contact_target_id,
        open_task_id,
        address_text
      FROM telemarketing_task_list_items
      WHERE task_list_id = $1
        AND id = $2
      LIMIT 1
    `,
    [taskListId, taskListItemId],
  );
  return rows[0] ?? null;
}

async function updateContactTargetLifecycle(
  db: any,
  contactTargetId: number | null,
  updates: {
    latestTaskListItemId?: string;
    latestCallOutcome?: string;
    status?: string;
    latestAppointmentId?: string;
  },
): Promise<void> {
  if (contactTargetId == null) return;

  const setClauses: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  let paramIdx = 1;

  if (updates.latestTaskListItemId !== undefined) {
    setClauses.push(`latest_task_list_item_id = $${paramIdx++}`);
    params.push(updates.latestTaskListItemId);
  }
  if (updates.latestCallOutcome !== undefined) {
    setClauses.push(`latest_call_outcome = $${paramIdx++}`);
    params.push(updates.latestCallOutcome);
  }
  if (updates.status !== undefined) {
    setClauses.push(`status = $${paramIdx++}`);
    params.push(updates.status);
  }
  if (updates.latestAppointmentId !== undefined) {
    setClauses.push(`latest_appointment_id = $${paramIdx++}`);
    params.push(updates.latestAppointmentId);
  }

  params.push(contactTargetId);
  await db.query(
    `UPDATE contact_targets SET ${setClauses.join(', ')} WHERE id = $${paramIdx}`,
    params,
  );
}

/**
 * When a contact_target closes WITHOUT a booking, return all associated
 * open_tasks that are still in 'in_scheduling' back to their last_waiting_status.
 *
 * Per task-lifecycle-analysis.md §6.4 (Q11/Q12):
 *   "نتيجة الاتصال (رفض/إلغاء/خطأ) → المهمة → last_waiting_status"
 *
 * Does NOT touch tasks that were already booked (status = 'scheduled').
 * The performedBy parameter is used for activity log (pass null for auto-close).
 */
async function returnTasksToWaiting(
  db: any,
  contactTargetId: number,
  performedBy: number | null,
  eventNote: string,
): Promise<void> {
  // Find all open_tasks linked to this contact_target through task_list_items
  // that are still in 'in_scheduling' (not yet booked/scheduled).
  const { rows: taskRows } = await db.query(
    `SELECT DISTINCT ot.id, COALESCE(ot.last_waiting_status, 'open') AS restore_status
       FROM telemarketing_task_list_items tli
       JOIN open_tasks ot ON ot.id = tli.open_task_id
      WHERE tli.contact_target_id = $1
        AND ot.status = 'in_scheduling'`,
    [contactTargetId],
  );

  if (taskRows.length === 0) return;

  const taskIds = taskRows.map((r: any) => Number(r.id));

  await db.query(
    `UPDATE open_tasks
        SET status     = COALESCE(last_waiting_status, 'open'),
            updated_at = NOW()
      WHERE id = ANY($1::int[])
        AND status = 'in_scheduling'`,
    [taskIds],
  );

  // Activity log
  for (const row of taskRows) {
    await db.query(
      `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, reason)
       VALUES ($1, 'status_change', $2, NULL, 'in_scheduling', $3, $4)`,
      [row.id, performedBy, row.restore_status, eventNote],
    );
  }
}

// One entry per task the user explicitly selected for this appointment.
type SelectedTask = { openTaskId: number | null; taskType: string };

async function createMarketingVisitForAppointment(
  db: any,
  params: {
    appointmentId: string;
    branchId: number | null;
    entityType: 'candidate' | 'client';
    entityId: number;
    customerName: string;
    customerAddress: string | null;
    customerMobile: string | null;
    teamKey: string;
    date: string;
    timeSlot: string;
    waterSource: string | null;
    technicianNotes: string | null;
    requestedDeviceModelId: number | null;
    requestedDeviceName: string | null;
    contactTargetId: number | null;
    taskListId: string;
    taskListItemId: string;
    createdBy: number | null;
    selectedTasks: SelectedTask[];
  },
): Promise<number | null> {
  if (params.entityType !== 'client') {
    return null;
  }

  if (params.branchId == null) {
    return null;
  }

  const schedule = await loadDaySchedule(params.date);
  const teamContext = getTeamSnapshotForVisit(schedule, params.teamKey);

  const taskTypes = params.selectedTasks.map((task) => task.taskType || 'device_demo');
  const { rows: familyRows } = await db.query(
    `SELECT task_type, task_family FROM task_type_config WHERE task_type = ANY($1::text[])`,
    [taskTypes],
  );
  const familyByType = new Map(familyRows.map((row: any) => [row.task_type, row.task_family]));
  const visitFamily = taskTypes.every((taskType) => familyByType.get(taskType) === 'marketing')
    ? 'marketing'
    : 'service';

  const customerSnapshot = {
    name: params.customerName,
    address: params.customerAddress,
    mobile: params.customerMobile,
    contactTargetId: params.contactTargetId,
    taskListId: params.taskListId,
    taskListItemId: params.taskListItemId,
    teamKey: params.teamKey,
    requestedDeviceModelId: params.requestedDeviceModelId,
    requestedDeviceName: params.requestedDeviceName,
    waterSource: params.waterSource,
  };

  const { rows: visitRows } = await db.query(
    `
      INSERT INTO field_visits (
        visit_type,
        visit_family,
        branch_id,
        client_id,
        status,
        scheduled_date,
        scheduled_time,
        source_legacy_type,
        source_legacy_id,
        team_snapshot,
        customer_snapshot,
        field_notes,
        created_by
      )
      VALUES (
        'marketing', $1, $2, $3, 'scheduled', $4, $5,
        'telemarketing_appointment', $6, $7, $8, $9, $10
      )
      ON CONFLICT (source_legacy_type, source_legacy_id)
      DO UPDATE SET updated_at = NOW()
      RETURNING id
    `,
    [
      visitFamily,
      params.branchId,
      params.entityId,
      params.date,
      params.timeSlot,
      params.appointmentId,
      teamContext.teamSnapshot ? JSON.stringify(teamContext.teamSnapshot) : null,
      JSON.stringify(customerSnapshot),
      params.technicianNotes,
      params.createdBy,
    ],
  );

  const fieldVisitId: number | null = visitRows[0]?.id ?? null;
  if (!fieldVisitId) {
    return null;
  }

  // Create one visit_task per selected task — allows multi-task visits including
  // multiple tasks of the same type (e.g. two device_demo open tasks in one visit).
  for (let i = 0; i < params.selectedTasks.length; i++) {
    const task = params.selectedTasks[i];
    const taskType = task.taskType || 'device_demo';
    const taskFamily = String(familyByType.get(taskType) ?? 'service');

    if (task.openTaskId != null) {
      const legacyId = `fv${fieldVisitId}_ot${task.openTaskId}`;
      await db.query(
        `
          INSERT INTO visit_tasks (
            field_visit_id,
            source_open_task_id,
            task_type,
            task_family,
            sequence_no,
            status,
            source_legacy_type,
            source_legacy_id
          )
          VALUES ($1, $2, $3, $4, $5, 'pending', 'telemarketing_visit_task', $6)
          ON CONFLICT (source_legacy_type, source_legacy_id) DO NOTHING
        `,
        [fieldVisitId, task.openTaskId, taskType, taskFamily, i + 1, legacyId],
      );
    } else {
      const legacyId = `fv${fieldVisitId}_${taskType}_${i}`;
      await db.query(
        `
          INSERT INTO visit_tasks (
            field_visit_id,
            source_open_task_id,
            task_type,
            task_family,
            sequence_no,
            status,
            source_legacy_type,
            source_legacy_id
          )
          VALUES ($1, NULL, $2, $3, $4, 'pending', 'telemarketing_visit_task', $5)
          ON CONFLICT (source_legacy_type, source_legacy_id) DO NOTHING
        `,
        [fieldVisitId, taskType, taskFamily, i + 1, legacyId],
      );
    }
  }

  await refreshVisitType(db, fieldVisitId);

  return fieldVisitId;
}

/**
 * Verify that the current user can act on a task list item.
 * Returns the task list row if allowed, null otherwise.
 * Also sends 403 response if not allowed.
 *
 * Access rules (TM-4A):
 * - SYSTEM_ADMIN / GLOBAL scope: always allowed.
 * - ADMIN / BRANCH_MANAGER: allowed within their branch.
 * - TELEMARKETER: allowed only if in team.telemarketers[] for this date/teamKey.
 * - All other roles: denied.
 */
async function verifyTaskListAccess(
  req: any,
  res: any,
  taskListId: string,
  options: { allowClosed?: boolean } = {},
): Promise<any | null> {
  const { rows } = await pool.query(
    `SELECT id, team_key, date, branch_id, status FROM telemarketing_task_lists WHERE id = $1`,
    [taskListId],
  );
  if (!rows[0]) {
    res.status(404).json({ message: 'قائمة المهام غير موجودة' });
    return null;
  }

  const taskList = rows[0];

  if (taskList.status === 'closed' && options.allowClosed !== true) {
    res.status(409).json({
      message: 'انتهت خطة هذه القائمة؛ السجل متاح للقراءة فقط',
      code: 'PLANNING_DAY_CLOSED',
    });
    return null;
  }

  // Use canAccessTaskList for consistent scope logic
  const allowed = await canAccessTaskList(req.authContext, {
    teamKey: taskList.team_key,
    date: taskList.date,
    branchId: taskList.branch_id,
  });

  if (!allowed) {
    res.status(403).json({ message: 'غير مصرح بالوصول لقائمة المهام' });
    return null;
  }

  return taskList;
}

const mapTaskListRows = (rows: any[]) => {
  const taskLists = new Map<string, any>();

  rows.forEach((row) => {
    if (!taskLists.has(row.id)) {
      taskLists.set(row.id, {
        id: row.id,
        teamKey: row.teamKey,
        date: row.date,
        createdAt: row.createdAt,
        status: row.listStatus ?? 'open',
        closedAt: row.listClosedAt ?? null,
        closeReason: row.listCloseReason ?? null,
        items: [],
      });
    }

    if (row.itemId) {
      taskLists.get(row.id).items.push({
        id: row.itemId,
        entityType: row.entityType,
        entityId: row.entityId,
        name: row.itemName,
        mobile: row.itemMobile,
        contactNumber: row.contactNumber,
        contactLabel: row.contactLabel,
        addressText: row.addressText,
        geoUnitId: row.geoUnitId,
        status: row.itemStatus,
        callOutcome: row.callOutcome,
        contactTargetId: row.contactTargetId ?? null,
        contactTargetStatus: row.contactTargetStatus ?? null,
        contactTargetClosingReason: row.contactTargetClosingReason ?? null,
        contactTargetClosedAt: row.contactTargetClosedAt ?? null,
        lockedByHrUserId: row.lockedByHrUserId ?? null,
        lockedByHrUserName: row.lockedByHrUserName ?? null,
        openTaskId: row.itemOpenTaskId ?? null,
        openTaskReason: row.itemOpenTaskReason ?? null,
        openTaskType: row.itemOpenTaskType ?? null,
        openTaskStatus: row.itemOpenTaskStatus ?? null,
        openTaskExpectedDate: row.itemOpenTaskExpectedDate ?? null,
        openTaskExpectedTime: row.itemOpenTaskExpectedTime ?? null,
        ownership: row.entityType === 'client' ? mapCustomerOwnership(row) : null,
      });
    }
  });

  return Array.from(taskLists.values());
};

// The workspace queue sorts by «ترتيب نطاق العمل»: the team's stations in the
// order the planner saved (station_order, DEC-035 D1) — the same order contact
// preparation sorts by. [] when the day has no route.
const withStationOrder = (taskLists: any[]) => Promise.all(taskLists.map(async list => ({
  ...list,
  stationOrder: await resolveTeamStationOrder(String(list.date).slice(0, 10), list.teamKey),
})));

// Client-address decision 1 (2026-12-10): each item carries where the team goes
// NOW (client's current address / device installation), beside the saved
// station it was generated at. The card shows the current one and keeps its
// place in the route by the saved one.
async function withCurrentLocation(taskLists: any[]) {
  const items = taskLists.flatMap(list => list.items);
  const taskIds = items.filter((item: any) => item.openTaskId != null).map((item: any) => Number(item.openTaskId));
  const clientIds = items
    .filter((item: any) => item.openTaskId == null && item.entityType === 'client')
    .map((item: any) => Number(item.entityId));
  const [byTask, byClient] = await Promise.all([
    loadCurrentTaskLocations(taskIds),
    loadCurrentClientLocations(clientIds),
  ]);
  return taskLists.map(list => ({
    ...list,
    items: list.items.map((item: any) => {
      const current = item.openTaskId != null
        ? byTask.get(Number(item.openTaskId))
        : item.entityType === 'client' ? byClient.get(Number(item.entityId)) : undefined;
      return {
        ...item,
        currentGeoUnitId: current?.geoUnitId ?? null,
        currentAddressText: current?.addressText ?? null,
      };
    }),
  }));
}

// DEC-031 (D9): each item's open periodic task carries its live commitment state,
// for the workspace filter — only for a holder of the tracking permission on the branch.
async function withPeriodicCommitment(taskLists: any[], authContext: any, branchId: number | null) {
  if (!authContext || !authorize(authContext, { permission: PERIODIC_TRACKING_PERMISSION, branchId }).allowed) {
    return taskLists;
  }
  const periodicIds = taskLists.flatMap(list => list.items
    .filter((item: any) => item.openTaskType === 'periodic_maintenance' && item.openTaskId != null)
    .map((item: any) => Number(item.openTaskId)));
  if (periodicIds.length === 0) return taskLists;
  const states = await loadOpenPeriodicTaskStates(periodicIds);
  return taskLists.map(list => ({
    ...list,
    items: list.items.map((item: any) => ({
      ...item,
      periodicCommitmentState: item.openTaskId != null ? states.get(Number(item.openTaskId)) ?? null : null,
    })),
  }));
}

async function buildAvailableTeamOptions(date: string | undefined, taskListRows: any[]) {
  const teamKeys = Array.from(new Set(
    taskListRows
      .map(row => String(row.teamKey ?? ''))
      .filter(key => TEAM_KEY_PATTERN.test(key)),
  ));
  if (teamKeys.length === 0) return [];

  const schedule = date ? await loadDaySchedule(date) : null;
  const teams = new Map(teamKeys.map(key => [key, schedule ? findTeam(schedule.teams, key) : null]));
  const leadIds = [...teams.values()]
    .map(team => team?.leadEmployeeId ?? null)
    .filter((id): id is number => id != null);

  const nameByEmployee = new Map<number, string>();
  if (leadIds.length > 0) {
    const { rows } = await pool.query<{ id: number; name: string }>(
      'SELECT id, name FROM employees WHERE id = ANY($1::int[])',
      [[...new Set(leadIds)]],
    );
    rows.forEach(row => nameByEmployee.set(Number(row.id), row.name));
  }

  return teamKeys.map(key => {
    const team = teams.get(key) ?? null;
    const teamType = team?.teamType ?? (key.startsWith('solo_') ? EMERGENCY_TEAM_TYPE : STANDARD_TEAM_TYPE);
    const leadName = team?.leadEmployeeId != null ? nameByEmployee.get(team.leadEmployeeId) : null;
    // Only the key and the name are read (team picker, appointments panel). The
    // old solo/team shape and its fixed caller count of 1 went with DEC-026.
    return {
      key,
      label: leadName?.trim()
        ? teamDisplayLabel({ key, teamType }, leadName, team?.type?.name)
        : 'اسم الفريق غير متاح',
    };
  });
}

/**
 * @swagger
 * components:
 *   schemas:
 *     TelemarketingTaskListItem:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         taskListId:
 *           type: string
 *         entityType:
 *           type: string
 *         entityId:
 *           type: integer
 *         name:
 *           type: string
 *         mobile:
 *           type: string
 *         contactNumber:
 *           type: string
 *         contactLabel:
 *           type: string
 *         addressText:
 *           type: string
 *         geoUnitId:
 *           type: integer
 *         status:
 *           type: string
 *         callOutcome:
 *           type: string
 *         contactTargetId:
 *           type: integer
 *     TelemarketingTaskList:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         teamKey:
 *           type: string
 *         date:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *         items:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/TelemarketingTaskListItem'
 */

/**
 * @swagger
 * /api/telemarketing/snapshot:
 *   get:
 *     tags: [Telemarketing]
 *     summary: Retrieve telemarketing snapshot of task lists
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
 *         name: date
 *         schema:
 *           type: string
 *         required: false
 *         description: Date in YYYY-MM-DD format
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
 *                 $ref: '#/components/schemas/TelemarketingTaskList'
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.get('/snapshot', requirePermission('telemarketing.lists.view', 'telemarketing.lists.view_device_demo'), async (req, res) => {
  const branchId = getBranchId(req);
  const dateParam = req.query.date as string | undefined;

  // Validate date if provided
  if (dateParam && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }

  // Determine accessible team keys for telemarketer scope
  const authContext = req.authContext;
  let accessibleTeamKeys: string[] | null = null; // null means all (admin/global)
  // A team-scoped user's team keys come from ONE day's schedule. Team keys are
  // reused every day, so every date-bound read below is pinned to that day:
  // without it, holding team_1 today would expose every day's team_1 lists,
  // appointments and call logs.
  let scopeDate: string | null = null;

  if (!isSuperAdminOrGlobal(req)) {
    // Check system role (from roles.name) for ADMIN / BRANCH_MANAGER
    const systemRole = await getSystemRoleName(authContext?.roleId ?? null);

    if (systemRole && BRANCH_LEVEL_ACCESS_ROLES.has(systemRole)) {
      // ADMIN and BRANCH_MANAGER: accessibleTeamKeys remains null (all teams in branch)
    } else {
      // Non-manager access is determined by the saved team subject, not by a
      // denormalized employee-role label.
      const employeeId = await getCurrentEmployeeId(authContext?.userId);
      if (employeeId != null) {
        accessibleTeamKeys = [];
        // Local calendar date (NOT UTC) — toISOString() is a day behind before the UTC offset.
        const dateToCheck = dateParam || (() => {
          const d = new Date();
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        })();
        scopeDate = dateToCheck;
        const schedule = await loadDaySchedule(dateToCheck);
        if (schedule) {
          // Only the teams the user leads or calls for; a team with no caller
          // opens to nobody else (F15).
          for (const team of schedule.teams) {
            if (isEmployeeSupervisorInTeam(employeeId, team) || isEmployeeTelemarketerInTeam(employeeId, team)) {
              accessibleTeamKeys.push(team.key);
            }
          }
        }
      } else {
        return res.json({ taskLists: [], appointments: [], callLogs: [], availableTeams: [] });
      }
    }
  }

  const effectiveDate = dateParam || scopeDate || undefined;

  // Build task list query with branch filter
  const taskListParams: any[] = [];
  let taskListWhere = '';
  let paramIdx = 1;

  if (branchId != null) {
    taskListWhere += ` WHERE tl.branch_id = $${paramIdx}`;
    taskListParams.push(branchId);
    paramIdx++;
  }

  if (accessibleTeamKeys !== null) {
    if (accessibleTeamKeys.length === 0) {
      // Telemarketer with no teams: return nothing
      return res.json({ taskLists: [], appointments: [], callLogs: [], availableTeams: [] });
    }
    const teamKeyClause = accessibleTeamKeys.map(() => `$${paramIdx++}`).join(', ');
    taskListWhere += taskListWhere ? ' AND' : ' WHERE';
    taskListWhere += ` tl.team_key IN (${teamKeyClause})`;
    taskListParams.push(...accessibleTeamKeys);
  }

  if (effectiveDate) {
    taskListWhere += taskListWhere ? ' AND' : ' WHERE';
    taskListWhere += ` tl.date = $${paramIdx}`;
    taskListParams.push(effectiveDate);
    paramIdx++;
  }

  // Task-type scope (migr 333): a device-demo-only role sees a customer only if
  // that customer has a device_demo task in the same list — but with ALL of
  // their tasks (grain أ), so the whole-customer EXISTS keeps non-device tasks.
  if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo') {
    taskListWhere += taskListWhere ? ' AND' : ' WHERE';
    taskListWhere += ` EXISTS (
      SELECT 1 FROM telemarketing_task_list_items i2
      JOIN open_tasks ot2 ON ot2.id = i2.open_task_id
      WHERE i2.task_list_id = i.task_list_id
        AND i2.entity_type = i.entity_type
        AND i2.entity_id = i.entity_id
        AND ot2.task_type = 'device_demo'
    )`;
  }

  const taskListRes = await pool.query(
    `
      SELECT
        tl.id,
        tl.team_key AS "teamKey",
        tl.date,
        tl.created_at AS "createdAt",
        tl.branch_id AS "branchId",
        tl.status AS "listStatus",
        tl.closed_at AS "listClosedAt",
        tl.close_reason AS "listCloseReason",
        i.id AS "itemId",
        i.entity_type AS "entityType",
        i.entity_id AS "entityId",
        i.name AS "itemName",
        i.mobile AS "itemMobile",
        i.contact_number AS "contactNumber",
        i.contact_label AS "contactLabel",
        i.address_text AS "addressText",
        i.geo_unit_id AS "geoUnitId",
        i.status AS "itemStatus",
        i.call_outcome AS "callOutcome",
        i.contact_target_id AS "contactTargetId",
        ct.status AS "contactTargetStatus",
        ct.closing_reason AS "contactTargetClosingReason",
        ct.closed_at AS "contactTargetClosedAt",
        ct.locked_by_hr_user_id AS "lockedByHrUserId",
        lock_hu.name AS "lockedByHrUserName",
        ot.id AS "itemOpenTaskId",
        ot.reason AS "itemOpenTaskReason",
        ot.task_type AS "itemOpenTaskType",
        ot.status AS "itemOpenTaskStatus",
        ot.expected_date::text AS "itemOpenTaskExpectedDate",
        ot.expected_time AS "itemOpenTaskExpectedTime",
        ${buildCustomerOwnershipSelectColumns()}
      FROM telemarketing_task_lists tl
      LEFT JOIN telemarketing_task_list_items i ON i.task_list_id = tl.id
      LEFT JOIN open_tasks ot ON ot.id = i.open_task_id
      LEFT JOIN contact_targets ct ON ct.id = i.contact_target_id
      LEFT JOIN hr_users lock_hu ON lock_hu.id = ct.locked_by_hr_user_id
      LEFT JOIN clients c ON i.entity_type = 'client' AND c.id = i.entity_id
      LEFT JOIN branches b ON b.id = c.branch_id
      ${buildCustomerOwnershipSql({ clientAlias: 'c', branchNameExpression: 'b.name' })}
      ${taskListWhere}
      ORDER BY tl.date DESC, tl.created_at DESC, i.id
    `,
    taskListParams,
  );
  const taskLists = await withPeriodicCommitment(
    await withCurrentLocation(await withStationOrder(mapTaskListRows(taskListRes.rows))),
    authContext,
    branchId,
  );
  const availableTeams = await buildAvailableTeamOptions(effectiveDate, taskListRes.rows);

  // Filter appointments by branch and accessible teams
  // Plan 2026-06-10 Phase 2.4 — legacy telemarketing_appointments query
  // removed. The snapshot now reads exclusively from field_visits (modern
  // source). Historic legacy rows were migrated in Phase 0 as 'cancelled'
  // field_visits, and the status filter below (active statuses only) keeps
  // them out of the workspace by design — they're 17+ days old and were
  // never executed.

  const fieldVisitAppointmentParams: any[] = [];
  const fieldVisitAppointmentWhere: string[] = [];
  let fvParamIdx = 1;

  if (branchId != null) {
    fieldVisitAppointmentWhere.push(`fv.branch_id = $${fvParamIdx++}`);
    fieldVisitAppointmentParams.push(branchId);
  }

  if (effectiveDate) {
    fieldVisitAppointmentWhere.push(`fv.scheduled_date = $${fvParamIdx++}`);
    fieldVisitAppointmentParams.push(effectiveDate);
  }

  const appointmentTeamKeySql = `COALESCE(fv.team_snapshot->>'teamKey', ct.team_key, tl_origin.team_key)`;

  if (accessibleTeamKeys !== null && accessibleTeamKeys.length > 0) {
    fieldVisitAppointmentWhere.push(`${appointmentTeamKeySql} = ANY($${fvParamIdx++}::varchar[])`);
    fieldVisitAppointmentParams.push(accessibleTeamKeys);
  }

  const fieldVisitWhere = fieldVisitAppointmentWhere.length > 0
    ? `WHERE ${fieldVisitAppointmentWhere.join(' AND ')}`
    : '';

  // Agenda membership follows the booking source. visit_type only classifies
  // the selected work, so telemarketing-booked service/mixed visits belong here.
  const fieldVisitAppointmentsRes = await pool.query(
    `
      SELECT
        ('fv_' || fv.id::text) AS id,
        'client' AS "entityType",
        fv.client_id AS "entityId",
        COALESCE(fv.customer_snapshot->>'name', c.name, '') AS "customerName",
        -- Client-address decisions 3 and 5 (2026-12-10): an open visit shows
        -- where the team goes now (device installation, else the client's
        -- current address); a finished visit keeps the address saved at booking.
        CASE WHEN fv.status IN (${FINISHED_VISIT_STATUSES_SQL}) THEN
          COALESCE(
            NULLIF(fv.customer_snapshot->>'addressText', ''),
            NULLIF(fv.customer_snapshot->'address'->>'detailedAddress', ''),
            CASE
              WHEN jsonb_typeof(fv.customer_snapshot->'address') = 'string'
                THEN NULLIF(fv.customer_snapshot->>'address', '')
              ELSE NULL
            END,
            MAX(NULLIF(inst_source.installation_address_text, '')),
            NULLIF(c.detailed_address, ''),
            NULLIF(c.referral_address_text, ''),
            ''
          )
        ELSE
          COALESCE(
            MAX(NULLIF(inst_source.installation_address_text, '')),
            NULLIF(c.detailed_address, ''),
            NULLIF(fv.customer_snapshot->>'addressText', ''),
            NULLIF(fv.customer_snapshot->'address'->>'detailedAddress', ''),
            CASE
              WHEN jsonb_typeof(fv.customer_snapshot->'address') = 'string'
                THEN NULLIF(fv.customer_snapshot->>'address', '')
              ELSE NULL
            END,
            NULLIF(c.referral_address_text, ''),
            ''
          )
        END AS "customerAddress",
        COALESCE(fv.customer_snapshot->>'mobile', c.mobile, '') AS "customerMobile",
        CASE WHEN fv.status IN (${FINISHED_VISIT_STATUSES_SQL}) THEN
          COALESCE(
            ct.work_location_geo_unit_id,
            MAX(inst_source.installation_geo_unit_id),
            c.neighborhood,
            c.district
          )
        ELSE
          COALESCE(
            MAX(inst_source.installation_geo_unit_id),
            c.neighborhood,
            c.district,
            ct.work_location_geo_unit_id
          )
        END AS "workLocationGeoUnitId",
        ct.work_location_geo_unit_id AS "savedWorkLocationGeoUnitId",
        (fv.status IN (${FINISHED_VISIT_STATUSES_SQL})) AS "visitFinished",
        ${appointmentTeamKeySql} AS "teamKey",
        fv.scheduled_date::text AS date,
        substring(COALESCE(fv.scheduled_time, '') from 1 for 5) AS "timeSlot",
        fv.status,
        COALESCE(fv.customer_snapshot->>'occupation', '') AS occupation,
        COALESCE(fv.customer_snapshot->>'waterSource', '') AS "waterSource",
        COALESCE(fv.field_instructions, fv.telemarketer_notes, fv.field_notes, '') AS notes,
        COALESCE(
          json_agg(DISTINCT vt.task_type) FILTER (WHERE vt.id IS NOT NULL),
          '[]'::json
        ) AS "visitTasks",
        NULL::int AS "requestedDeviceModelId",
        NULL::varchar AS "requestedDeviceName",
        fv.created_at AS "createdAt",
        fv.created_by AS "createdBy",
        ct.id AS "contactTargetId",
        MIN(vt.source_open_task_id) AS "openTaskId",
        fv.origin_id AS "taskListItemId",
        tl.id AS "taskListId",
        fv.id::text AS "marketingVisitId"
      FROM field_visits fv
      JOIN clients c ON c.id = fv.client_id
      LEFT JOIN visit_tasks vt ON vt.field_visit_id = fv.id
      LEFT JOIN open_tasks ot_source ON ot_source.id = vt.source_open_task_id
      LEFT JOIN installed_devices inst_source ON inst_source.id = ot_source.device_id
      LEFT JOIN contact_targets ct ON ct.latest_visit_id = fv.id
      LEFT JOIN telemarketing_task_list_items tli_origin ON tli_origin.id = fv.origin_id::text
      LEFT JOIN telemarketing_task_lists tl_origin ON tl_origin.id = tli_origin.task_list_id
      LEFT JOIN LATERAL (
        SELECT id
        FROM telemarketing_task_lists tl_match
        WHERE tl_match.team_key = ${appointmentTeamKeySql}
          AND tl_match.branch_id = fv.branch_id
          AND tl_match.date::date <= fv.scheduled_date
        ORDER BY tl_match.date::date DESC, tl_match.created_at DESC
        LIMIT 1
      ) tl ON TRUE
      ${fieldVisitWhere}
        ${fieldVisitWhere ? 'AND' : 'WHERE'} fv.origin_type = 'telemarketing'
        AND ${FIELD_VISIT_SLOT_OCCUPIED_SQL}
      GROUP BY fv.id, c.id, ct.id, tl_origin.id, tl.id
      ORDER BY fv.created_at DESC
    `,
    fieldVisitAppointmentParams,
  );

  // Plan 2026-06-10 Phase 2.4 — single source of truth (field_visits);
  // legacy merge/dedupe logic removed.
  const appointmentGeoUnitIds = Array.from(new Set(
    fieldVisitAppointmentsRes.rows
      .map((row: any) => Number(row.workLocationGeoUnitId))
      .filter((id: number) => Number.isInteger(id) && id > 0),
  ));
  const workLocationPaths = new Map<number, string[]>();
  if (appointmentGeoUnitIds.length > 0) {
    const { rows: geoPathRows } = await pool.query(
      `WITH RECURSIVE geo_ancestors AS (
         SELECT requested.id AS requested_id, gu.id, gu.name, gu.level, gu.parent_id
         FROM unnest($1::int[]) AS requested(id)
         JOIN geo_units gu ON gu.id = requested.id
         UNION ALL
         SELECT child.requested_id, parent.id, parent.name, parent.level, parent.parent_id
         FROM geo_ancestors child
         JOIN geo_units parent ON parent.id = child.parent_id
       )
       SELECT requested_id AS "requestedId", json_agg(name ORDER BY level) AS path
       FROM geo_ancestors
       GROUP BY requested_id`,
      [appointmentGeoUnitIds],
    );
    geoPathRows.forEach((row: any) => {
      const path = Array.isArray(row.path) ? row.path.map(String) : [];
      workLocationPaths.set(Number(row.requestedId), path);
    });
  }
  // Decision 3: an open visit whose current place left the team's route for
  // its day carries outsideRoute, shown as «تغيّر العنوان — خارج مسار الفريق».
  const routeZonesByTeamDay = new Map<string, number[]>();
  for (const row of fieldVisitAppointmentsRes.rows) {
    if (row.visitFinished || !row.teamKey || !row.date) continue;
    const key = `${row.date}|${row.teamKey}`;
    if (!routeZonesByTeamDay.has(key)) {
      routeZonesByTeamDay.set(key, await resolveTeamZoneIds(String(row.date).slice(0, 10), row.teamKey));
    }
  }
  const appointmentRows = fieldVisitAppointmentsRes.rows.map((row: any) => {
    const geoUnitId = Number(row.workLocationGeoUnitId);
    const path = Number.isInteger(geoUnitId) ? workLocationPaths.get(geoUnitId) ?? [] : [];
    const routeZones = routeZonesByTeamDay.get(`${row.date}|${row.teamKey}`) ?? [];
    const savedId = row.savedWorkLocationGeoUnitId != null ? Number(row.savedWorkLocationGeoUnitId) : null;
    const outsideRoute = !row.visitFinished
      && Number.isInteger(geoUnitId)
      && geoUnitId !== savedId
      && routeZones.length > 0
      && !routeZones.includes(geoUnitId);
    const { savedWorkLocationGeoUnitId: _saved, visitFinished: _finished, ...rest } = row;
    return {
      ...rest,
      workLocationGeoUnitId: Number.isInteger(geoUnitId) ? geoUnitId : null,
      workLocationName: path[path.length - 1] ?? null,
      workLocationPath: path,
      outsideRoute,
    };
  });

  // Filter call logs by branch and date-scoped task lists
  // Instead of filtering only by branch+team_key (which returns logs from all dates),
  // join through task_list_id to only include logs belonging to task lists for the selected date.
  const callLogParams: any[] = [];
  let callLogWhere = '';
  let clParamIdx = 1;

  if (effectiveDate) {
    // Scope call logs to task lists that belong to the selected date
    // This avoids returning logs from other dates that share the same branch/team_key
    const dateTaskListRes = await pool.query(
      `SELECT id FROM telemarketing_task_lists WHERE date = $1 AND branch_id = $2`,
      [effectiveDate, branchId],
    );
    const dateTaskListIds = dateTaskListRes.rows.map((r: any) => r.id);

    if (accessibleTeamKeys !== null) {
      // Further filter by accessible team keys
      const accessibleTaskListRes = await pool.query(
        `SELECT id FROM telemarketing_task_lists WHERE date = $1 AND branch_id = $2 AND team_key = ANY($3::varchar[])`,
        [effectiveDate, branchId, accessibleTeamKeys],
      );
      const accessibleIds = accessibleTaskListRes.rows.map((r: any) => r.id);
      if (accessibleIds.length === 0) {
        // No accessible task lists for this date — return no call logs
        return res.json({
          taskLists,
          appointments: appointmentRows,
          callLogs: [],
          availableTeams,
        });
      }
      callLogWhere += ` WHERE task_list_id = ANY($${clParamIdx++}::varchar[])`;
      callLogParams.push(accessibleIds);
    } else {
      // Admin/branch manager scope — all task lists for this branch+date
      if (dateTaskListIds.length === 0) {
        return res.json({
          taskLists,
          appointments: appointmentRows,
          callLogs: [],
          availableTeams,
        });
      }
      callLogWhere += ` WHERE task_list_id = ANY($${clParamIdx++}::varchar[])`;
      callLogParams.push(dateTaskListIds);
    }
  } else {
    // No date filter — use branch+team_key as before (legacy fallback)
    if (branchId != null) {
      callLogWhere += ` WHERE branch_id = $${clParamIdx}`;
      callLogParams.push(branchId);
      clParamIdx++;
    }

    if (accessibleTeamKeys !== null && accessibleTeamKeys.length > 0) {
      const teamKeyClause = accessibleTeamKeys.map(() => `$${clParamIdx++}`).join(', ');
      callLogWhere += callLogWhere ? ' AND' : ' WHERE';
      callLogWhere += ` team_key IN (${teamKeyClause})`;
      callLogParams.push(...accessibleTeamKeys);
    }
  }

  const callLogsRes = await pool.query(
    `
      SELECT
        id,
        entity_type AS "entityType",
        entity_id AS "entityId",
        task_list_id AS "taskListId",
        team_key AS "teamKey",
        outcome,
        contact_label AS "contactLabel",
        contact_number AS "contactNumber",
        notes,
        timestamp,
        called_by AS "calledBy",
        communication_method AS "communicationMethod",
        contact_target_id AS "contactTargetId"
      FROM telemarketing_call_logs
      ${callLogWhere}
      ORDER BY timestamp DESC
    `,
    callLogParams,
  );

  res.json({
    taskLists,
    appointments: appointmentRows,
    callLogs: callLogsRes.rows,
    availableTeams,
  });
});

// Contextual client read for the telemarketing workspace. The task-list item is
// the subject: callers do not gain general clients.view access merely because a
// customer appears in their assigned contact queue.
router.get(
  '/task-lists/:taskListId/items/:itemId/client-details',
  requirePermission('telemarketing.lists.view', 'telemarketing.lists.view_device_demo'),
  async (req, res) => {
    try {
      const taskListId = String(req.params.taskListId);
      const itemId = String(req.params.itemId);
      const taskList = await verifyTaskListAccess(req, res, taskListId, { allowClosed: true });
      if (!taskList) return;

      const item = await loadTaskListItem(pool, taskListId, itemId);
      if (!item) return res.status(404).json({ error: 'عنصر قائمة الاتصال غير موجود' });
      if (item.entity_type !== 'client') {
        return res.status(409).json({ error: 'عنصر قائمة الاتصال ليس زبوناً' });
      }

      if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo') {
        const { rows: eligibleRows } = await pool.query(
          `SELECT 1
             FROM telemarketing_task_list_items sibling
             JOIN open_tasks task ON task.id = sibling.open_task_id
            WHERE sibling.task_list_id = $1
              AND sibling.entity_type = 'client'
              AND sibling.entity_id = $2
              AND task.task_type = 'device_demo'
            LIMIT 1`,
          [taskListId, item.entity_id],
        );
        if (!eligibleRows[0]) {
          return res.status(403).json({ error: 'هذه الجهة خارج نطاق عرض الجهاز المسموح لك' });
        }
      }
      if (req.query.view === 'tabs' || req.query.view === 'edit' || req.query.view === 'tasks') {
        const clientId = Number(item.entity_id);
        const scope = await contactScope(req, res, clientId, ['telemarketing.lists.view','telemarketing.lists.view_device_demo'],
          { contactList: taskListId, contactItem: itemId });
        if (!scope) return;
        if (req.query.view === 'tasks') {
          if (!scope.can('open_tasks.view')) return res.sendStatus(403);
          return res.json(await listContactTasks(scope, clientId));
        }
        const subject = await loadClientSubject(clientId);
        const edit = !!subject && canViewClient(req.authContext!, subject).allowed && canEditClient(req.authContext!, subject).allowed;
        if (req.query.view === 'edit') {
          if (!edit) return res.sendStatus(403);
          const result = await pool.query(`${CLIENT_SELECT} WHERE c.id = $1 AND c.deleted_at IS NULL`, [clientId]);
          if (!result.rows[0]) return res.sendStatus(404);
          return res.json(mapClientRow(result.rows[0]));
        }
        return res.json({
          edit, calllog: scope.can('clients.call_log.view'),
          devices: ['clients.devices.view','installed_devices.view','contracts.view_list'].some(scope.can),
          visits: ['clients.visits.view','field_visits.view'].some(scope.can),
          purchase: scope.can('clients.purchase_history.view'), gifts: scope.can('contract_gifts.view'),
          account: scope.can('clients.account_statement.view'), openTasks: scope.can('open_tasks.view'),
          lifecycle: scope.can('clients.lifecycle.view'),
        });
      }

      const { rows } = await pool.query(
        `${CLIENT_SELECT} WHERE c.id = $1 AND c.branch_id = $2`,
        [item.entity_id, taskList.branch_id],
      );
    if (!rows[0] || req.query.view === 'client-card') {
      // Revalidate the exact task, not just another item for this customer.
      // Reading a saved contact is independent of permission to call or book.
      // Day close clears the assignment. Its transaction stamps both the target
      // and the task transition with now(), unlike a prior withdrawal.
      if (item.open_task_id != null) {
        const { rows: current } = await pool.query(
          contactTaskSql,
          [item.open_task_id, item.entity_id, taskList.branch_id, taskList.team_key, taskList.date,
            getTelemarketingTaskTypeScope(req.authContext) === 'device_demo', !!rows[0],
            item.contact_target_id, taskList.status === 'closed'],
        );
        if (!current[0]) return res.sendStatus(403);
      } else if (!rows[0] || getTelemarketingTaskTypeScope(req.authContext) === 'device_demo') {
        return res.sendStatus(403);
      }
      const snapshot = await buildClientSnapshot(pool, Number(item.entity_id), true);
      if (!snapshot) return res.sendStatus(404);
      res.set('Cache-Control', 'no-store');
      if (req.query.view === 'client-card') return res.json({ snapshot });
      return res.json({ serviceCardOnly: true, id: snapshot.id, name: snapshot.fullName, mobile: snapshot.primaryMobile,
        contacts: snapshot.contacts, gender: snapshot.gender, nickname: snapshot.nickname,
        detailedAddress: snapshot.address.detailedAddress, gpsCoordinates: snapshot.address.gps });
    }
      return res.json(mapClientRow(rows[0]));
    } catch (error: any) {
      console.error('[telemarketing] contextual client details failed:', error);
      return res.status(500).json({ error: error?.message ?? 'تعذر تحميل تفاصيل الزبون' });
    }
  },
);

// The clients of one contact list, for the workspace cards and details panel.
// Same contextual access as client-details above (the list's own access check,
// the list's branch, the device_demo scope), but one query for the whole list,
// so the workspace never loads the branch's full client roster.
router.get(
  '/task-lists/:taskListId/clients',
  requirePermission('telemarketing.lists.view', 'telemarketing.lists.view_device_demo'),
  async (req, res) => {
    try {
      const taskListId = String(req.params.taskListId);
      const taskList = await verifyTaskListAccess(req, res, taskListId, { allowClosed: true });
      if (!taskList) return;

      const deviceDemoOnly = getTelemarketingTaskTypeScope(req.authContext) === 'device_demo';
      const { rows } = await pool.query(
        `${CLIENT_SELECT}
          WHERE c.branch_id = $2
            AND c.id IN (
              SELECT item.entity_id
                FROM telemarketing_task_list_items item
                ${deviceDemoOnly
                  ? `JOIN open_tasks task ON task.id = item.open_task_id AND task.task_type = 'device_demo'`
                  : ''}
               WHERE item.task_list_id = $1
                 AND item.entity_type = 'client'
            )
          ORDER BY c.id`,
        [taskListId, taskList.branch_id],
      );
      return res.json(rows.map(mapClientRow));
    } catch (error: any) {
      console.error('[telemarketing] contact list clients failed:', error);
      return res.status(500).json({ error: error?.message ?? 'تعذر تحميل زبائن قائمة الاتصال' });
    }
  },
);

/**
 * @swagger
 * /api/telemarketing/task-lists/generate-from-plan:
 *   post:
 *     tags: [Telemarketing]
 *     summary: Generate a task list from today's planning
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
 *               date:
 *                 type: string
 *                 description: Date in YYYY-MM-DD format
 *               teamKey:
 *                 type: string
 *                 description: Team key
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       500:
 *         description: Internal Server Error
 */
router.post('/task-lists/generate-from-plan', requirePermission('telemarketing.lists.generate'), async (req, res) => {
  const { date, teamKey } = req.body || {};
  const branchId = getBranchId(req);

  if (branchId == null) {
    return res.status(400).json({ error: 'A branch context is required' });
  }

  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }

  if (typeof teamKey !== 'string' || !/^(team|solo)_\d+$/.test(teamKey)) {
    return res.status(400).json({ error: 'teamKey must be team_X or solo_X' });
  }

  // Scope: telemarketers cannot generate task lists
  const generateCheck = await canGenerateForTeam(req.authContext, date, teamKey);
  if (!generateCheck.allowed) {
    return res.status(403).json({ error: generateCheck.reason || 'Not authorized to generate task lists' });
  }
  const owningBranchId = await resolveAssignmentOwningBranch(date, teamKey);
  if (owningBranchId == null || owningBranchId !== branchId) {
    return res.status(403).json({ error: 'الفريق المحدد لا يتبع الفرع الفعّال' });
  }

  const pgClient = await pool.connect();

  try {
    await pgClient.query('BEGIN');
    await lockPlanningDayMutation(pgClient, branchId, date);
    await assertPlanningDayCycleWritable(pgClient, branchId, date, teamKey);

    // Read and lock the assigned tasks inside the same transaction that commits
    // them into the list. Exclusion and generation therefore cannot both win.
    const targets = await getAssignedLeadsForTeam({
      date,
      teamKey,
      branchId,
      db: pgClient,
    });
    const leads = targets.leads;
    const supervisorHrUserId = targets.supervisorHrUserId ?? null;
    const skipped: {
      entityType: 'client';
      entityId: number;
      reason: string;
      existingTeamKey?: string;
    }[] = [];

    const leadIds = leads.map((lead: any) => Number(lead.id)).filter((id: number) => Number.isInteger(id));

    const existingElsewhereByEntityId = leadIds.length > 0
      ? await pgClient.query(
        `
          SELECT
            i.entity_id AS "entityId",
            tl.team_key AS "teamKey",
            i.contact_target_id AS "contactTargetId",
            i.open_task_id AS "openTaskId"
          FROM telemarketing_task_list_items i
          JOIN telemarketing_task_lists tl ON tl.id = i.task_list_id
          LEFT JOIN contact_targets listed_target ON listed_target.id = i.contact_target_id
          WHERE tl.date = $1
            AND tl.branch_id = $2
            AND tl.team_key <> $3
            AND i.entity_type = 'client'
            AND i.entity_id = ANY($4::int[])
            -- An ended plan's list holds only the customers called that day.
            AND (listed_target.id IS NULL OR NOT ${buildReleasedByPlanEndPredicate('listed_target')})
        `,
        [date, branchId, teamKey, leadIds],
      )
      : { rows: [] };

    const queuedElsewhereByContextKey = new Map<string, string>();
    existingElsewhereByEntityId.rows.forEach((row: any) => {
      const contactTargetId = Number(row.contactTargetId);
      const openTaskId = Number(row.openTaskId);
      if (Number.isInteger(contactTargetId) && contactTargetId > 0) {
        queuedElsewhereByContextKey.set(`ct:${contactTargetId}`, row.teamKey);
      }
      if (Number.isInteger(openTaskId) && openTaskId > 0) {
        queuedElsewhereByContextKey.set(`task:${openTaskId}`, row.teamKey);
      }
    });

    const leadContactTargetIds = leads
      .map((lead: any) => Number(lead.contactTargetId))
      .filter((id: number) => Number.isInteger(id) && id > 0);

    if (leadContactTargetIds.length > 0) {
      const { rows: ctRows } = await pgClient.query(
        `
          SELECT
            i.contact_target_id AS "contactTargetId",
            i.entity_id AS "entityId",
            tl.team_key AS "teamKey"
          FROM telemarketing_task_list_items i
          JOIN telemarketing_task_lists tl ON tl.id = i.task_list_id
          WHERE tl.date = $1
            AND tl.branch_id = $2
            AND tl.team_key <> $3
            AND i.contact_target_id = ANY($4::int[])
        `,
        [date, branchId, teamKey, leadContactTargetIds],
      );
      ctRows.forEach((row: any) => {
        const contactTargetId = Number(row.contactTargetId);
        if (Number.isInteger(contactTargetId) && contactTargetId > 0 && !queuedElsewhereByContextKey.has(`ct:${contactTargetId}`)) {
          queuedElsewhereByContextKey.set(`ct:${contactTargetId}`, row.teamKey);
        }
      });
    }

    const seenLeadKeys = new Set<string>();
    const eligibleLeads = leads.filter((lead: any) => {
      const entityId = Number(lead.id);
      const openTaskId = lead.openTaskId != null ? Number(lead.openTaskId) : null;
      const leadKey = openTaskId != null ? `task:${openTaskId}` : `client:${entityId}`;
      if (seenLeadKeys.has(leadKey)) {
        return false;
      }
      seenLeadKeys.add(leadKey);

      const contactTargetId = Number(lead.contactTargetId);
      const existingTeamKey =
        (Number.isInteger(contactTargetId) && contactTargetId > 0
          ? queuedElsewhereByContextKey.get(`ct:${contactTargetId}`)
          : undefined)
        ?? (openTaskId != null ? queuedElsewhereByContextKey.get(`task:${openTaskId}`) : undefined);
      if (!existingTeamKey) return true;
      skipped.push({
        entityType: 'client',
        entityId,
        reason: 'already_queued_today',
        existingTeamKey,
      });
      return false;
    });

    const existingList = await pgClient.query(
      `SELECT id, created_at AS "createdAt" FROM telemarketing_task_lists WHERE team_key = $1 AND date = $2 LIMIT 1`,
      [teamKey, date],
    );

    const taskListId = existingList.rows[0]?.id || `tm_${date}_${teamKey}`;
    const createdAt = existingList.rows[0]?.createdAt || new Date().toISOString();

    if (existingList.rows[0]) {
      await pgClient.query(
        `UPDATE telemarketing_task_lists SET branch_id = $1 WHERE id = $2`,
        [branchId, taskListId],
      );
    } else {
      await pgClient.query(
        `
          INSERT INTO telemarketing_task_lists (id, team_key, date, created_at, branch_id)
          VALUES ($1,$2,$3,$4,$5)
        `,
        [taskListId, teamKey, date, createdAt, branchId],
      );
    }

    const existingItems = await pgClient.query(
      `
        SELECT
          id,
          entity_id AS "entityId",
          status,
          call_outcome AS "callOutcome",
          contact_target_id AS "contactTargetId",
          open_task_id AS "openTaskId"
        FROM telemarketing_task_list_items
        WHERE task_list_id = $1
          AND entity_type = 'client'
      `,
      [taskListId],
    );

    const existingByTaskOrEntity = new Map<string, any>();
    existingItems.rows.forEach((item: any) => {
      const openTaskId = item.openTaskId != null ? Number(item.openTaskId) : null;
      const entityId = Number(item.entityId);
      const key = openTaskId != null ? `task:${openTaskId}` : `client:${entityId}`;
      existingByTaskOrEntity.set(key, item);
    });

    let added = 0;
    let updated = 0;
    const lifecycleUpdates: { contactTargetId: number; itemId: string }[] = [];

    for (const lead of eligibleLeads) {
      const entityId = Number(lead.id);
      const openTaskId = lead.openTaskId ?? null;
      const existingItem = existingByTaskOrEntity.get(
        openTaskId != null ? `task:${openTaskId}` : `client:${entityId}`,
      );
      const itemId = existingItem?.id || (
        openTaskId != null
          ? `${taskListId}_task_${openTaskId}`
          : `${taskListId}_client_${entityId}`
      );
      const name = getLeadName(lead);
      const phone = getLeadPhone(lead);
      const geoUnitId = getLeadGeoUnitId(lead);
      const addressText = lead.detailedAddress || lead.referralAddressText || null;

      let contactTargetId = await resolveOrCreateContactTarget(pgClient, lead, branchId, supervisorHrUserId, date, teamKey);

      if (contactTargetId == null) {
        skipped.push({
          entityType: 'client',
          entityId,
          reason: 'no_contact_target',
        });
        continue;
      }

      // DEC-009 لبنة 9 / R-6 — a CLOSED contact is frozen: do NOT attach a NEW task
      // to it. (A new task for an already-booked contact belongs to the visit layer,
      // D7 cascading, not the planning list.) Existing linked items are still refreshed.
      if (!existingItem) {
        // Closed only because its tasks were cancelled (migration 541): a new
        // task gives this team a reason to call again.
        await pgClient.query(
          `UPDATE contact_targets
              SET status = 'queued', closing_reason = NULL, closed_by = NULL, closed_at = NULL,
                  updated_at = NOW()
            WHERE id = $1 AND status = 'closed' AND closing_reason = 'tasks_cancelled'`,
          [contactTargetId],
        );
        const { rows: ctStatusRows } = await pgClient.query(
          `SELECT status FROM contact_targets WHERE id = $1`,
          [contactTargetId],
        );
        if (ctStatusRows[0]?.status === 'closed') {
          skipped.push({ entityType: 'client', entityId, reason: 'contact_target_closed' });
          continue;
        }
      }

      if (openTaskId != null) {
        const claimResult = await pgClient.query(
          `UPDATE open_tasks ot
              SET status = 'in_scheduling',
                  updated_at = NOW()
             FROM clients c
            WHERE ot.id = $1
              AND ot.client_id = c.id
              AND ot.branch_id = $2
              AND ot.status = 'assigned'
              AND ot.assigned_team_key = $3
              AND ot.assigned_for_date = $4::date
              AND c.do_not_contact = FALSE
              AND (c.cooldown_until IS NULL OR c.cooldown_until < $4::date)
              AND (c.is_active IS NULL OR c.is_active = TRUE)
              AND c.deleted_at IS NULL
              AND ${buildPlanningTaskAvailablePredicate('ot', '$3', '$4')}
            RETURNING ot.id`,
          [openTaskId, branchId, teamKey, date],
        );
        if ((claimResult as any).rowCount !== 1) {
          skipped.push({ entityType: 'client', entityId, reason: 'state_changed' });
          continue;
        }
        await pgClient.query(
          `INSERT INTO task_activity_log (
             task_id, event_type, performed_by, role, old_value, new_value
           )
           VALUES ($1, 'status_change', $2, NULL, 'assigned', 'in_scheduling')`,
          [openTaskId, req.authContext?.userId ?? null],
        );
      }

      if (existingItem) {
        await pgClient.query(
          `
            UPDATE telemarketing_task_list_items
            SET
              name = $1,
              mobile = $2,
              contact_number = $3,
              contact_label = $4,
              address_text = $5,
              geo_unit_id = $6,
              contact_target_id = $7,
              open_task_id = $8
            WHERE id = $9
          `,
          [name, phone, phone, 'primary', addressText, geoUnitId, contactTargetId, openTaskId, itemId],
        );
        updated += 1;
      } else {
        await pgClient.query(
          `
            INSERT INTO telemarketing_task_list_items (
              id, task_list_id, entity_type, entity_id, name, mobile, contact_number,
              contact_label, address_text, geo_unit_id, status, call_outcome, contact_target_id, open_task_id
            )
            VALUES ($1,$2,'client',$3,$4,$5,$6,$7,$8,$9,'pending',NULL,$10,$11)
          `,
          [itemId, taskListId, entityId, name, phone, phone, 'primary', addressText, geoUnitId, contactTargetId, openTaskId],
        );
        added += 1;
      }

      if (openTaskId != null) {
        const linkStatus = existingItem?.status != null && ['booked', 'closed', 'completed'].includes(String(existingItem.status))
          ? 'closed'
          : existingItem?.status === 'excluded'
            ? 'excluded'
            : existingItem?.status != null && ['queued', 'in_call_list'].includes(String(existingItem.status))
              ? 'queued'
              : 'ready';

        await pgClient.query(
          `
            INSERT INTO contact_target_open_tasks (
              contact_target_id, open_task_id, branch_id, team_key, date, link_status
            )
            VALUES ($1, $2, $3, $4, $5::date, $6)
            ON CONFLICT (contact_target_id, open_task_id, date)
            DO UPDATE SET
              branch_id = EXCLUDED.branch_id,
              team_key = EXCLUDED.team_key,
              link_status = EXCLUDED.link_status,
              updated_at = NOW()
          `,
          [contactTargetId, openTaskId, branchId, teamKey, date, linkStatus],
        );

        await pgClient.query(
          `UPDATE open_tasks
              SET contact_target_id = $1,
                  updated_at = NOW()
            WHERE id = $2
              AND branch_id = $3
              AND contact_target_id IS DISTINCT FROM $1`,
          [contactTargetId, openTaskId, branchId],
        );

        await refreshContactTargetVisitType(pgClient, contactTargetId);

      }

      lifecycleUpdates.push({ contactTargetId, itemId });
    }

    if (lifecycleUpdates.length > 0) {
      const ctIds = lifecycleUpdates.map(u => u.contactTargetId);
      await pgClient.query(
        `
          UPDATE contact_targets
          SET status = CASE WHEN status = 'new' THEN 'queued' ELSE status END,
              updated_at = NOW()
          WHERE id = ANY($1::int[])
        `,
        [ctIds],
      );

      for (const { contactTargetId, itemId } of lifecycleUpdates) {
        await pgClient.query(
          `
            UPDATE contact_targets
            SET latest_task_list_item_id = $1,
                updated_at = NOW()
            WHERE id = $2
          `,
          [itemId, contactTargetId],
        );
      }
    }

    await markPlanningDayCycleActive(pgClient, branchId, date, teamKey);
    await pgClient.query('COMMIT');

    return res.json({
      taskList: {
        id: taskListId,
        teamKey,
        date,
        createdAt,
      },
      counts: {
        totalTargets: leads.length,
        eligible: eligibleLeads.length,
        added,
        updated,
        skipped: skipped.length,
      },
      skipped,
      reason: targets.reason,
    });
  } catch (error) {
    await pgClient.query('ROLLBACK');
    if (error instanceof PlanningDayCycleError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    throw error;
  } finally {
    pgClient.release();
  }
});

// ─── PATCH task list item ───
// Scope: verify user can act on this item's task list
/**
 * @swagger
 * /api/telemarketing/task-lists/{taskListId}/items/{itemId}:
 *   patch:
 *     tags: [Telemarketing]
 *     summary: Update a task list item status/outcome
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
 *         name: taskListId
 *         schema:
 *           type: string
 *         required: true
 *         description: Task List ID
 *       - in: path
 *         name: itemId
 *         schema:
 *           type: string
 *         required: true
 *         description: Item ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:
 *                 type: string
 *               callOutcome:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TelemarketingTaskListItem'
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Not Found
 *       500:
 *         description: Internal Server Error
 */
router.patch(
  '/task-lists/:taskListId/items/:itemId',
  requirePermission('telemarketing.calls.create'),
  async (req, res) => {
    const { status, callOutcome } = req.body;

    // Verify access to the task list
    const taskList = await verifyTaskListAccess(req, res, String(req.params.taskListId));
    if (!taskList) return; // verifyTaskListAccess already sent 403/404

    const { rows: itemSubjectRows } = await pool.query(
      `SELECT
         i.entity_type,
         i.entity_id,
         c.do_not_contact AS "doNotContact",
         (
           c.cooldown_until IS NOT NULL
           AND c.cooldown_until >= task_list.date::date
         ) AS "cooldownActive",
         ct.status AS "contactTargetStatus"
         FROM telemarketing_task_list_items i
         JOIN telemarketing_task_lists task_list
           ON task_list.id = i.task_list_id
         LEFT JOIN clients c
           ON i.entity_type = 'client'
          AND c.id = i.entity_id
         LEFT JOIN contact_targets ct
           ON ct.id = i.contact_target_id
        WHERE i.id = $1
          AND i.task_list_id = $2`,
      [req.params.itemId, req.params.taskListId],
    );
    const itemSubject = itemSubjectRows[0];
    if (!itemSubject) {
      return res.status(404).json({ message: 'عنصر القائمة غير موجود' });
    }
    const releaseContactControlGuard = itemSubject.entity_type === 'client'
      ? await acquireClientContactControlReadGuard(Number(itemSubject.entity_id))
      : null;
    try {
      if (itemSubject.entity_type === 'client') {
        const { rows: refreshedRows } = await pool.query(
          `SELECT
             c.do_not_contact AS "doNotContact",
             (
               c.cooldown_until IS NOT NULL
               AND c.cooldown_until >= task_list.date::date
             ) AS "cooldownActive",
             ct.status AS "contactTargetStatus"
           FROM clients c
           JOIN telemarketing_task_list_items item
             ON item.entity_type = 'client'
            AND item.entity_id = c.id
           JOIN telemarketing_task_lists task_list
             ON task_list.id = item.task_list_id
           LEFT JOIN contact_targets ct
             ON ct.id = item.contact_target_id
          WHERE item.id = $1
            AND item.task_list_id = $2`,
          [req.params.itemId, req.params.taskListId],
        );
        itemSubject.doNotContact = refreshedRows[0]?.doNotContact === true;
        itemSubject.cooldownActive = refreshedRows[0]?.cooldownActive === true;
        itemSubject.contactTargetStatus = refreshedRows[0]?.contactTargetStatus ?? null;
      }
      if (rejectBlockedContactExecution(res, itemSubject)) return;

      // Task-type scope guard (migr 333): a device-demo-only role may only act on
      // a contact whose customer has a device_demo task.
      if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo') {
        const it = itemSubject;
        const ok = it && it.entity_type === 'client' && await clientHasDeviceDemoTask(Number(it.entity_id));
        if (!ok) {
          return res.status(403).json({ error: 'غير مسموح: هذه الجهة خارج نطاق صلاحيتك (عرض جهاز فقط)' });
        }
      }

      const { rows } = await pool.query(
        `
          UPDATE telemarketing_task_list_items
          SET status = $1, call_outcome = $2
          WHERE task_list_id = $3 AND id = $4
          RETURNING
            id,
            task_list_id AS "taskListId",
            entity_type AS "entityType",
            entity_id AS "entityId",
            name,
            mobile,
            contact_number AS "contactNumber",
            contact_label AS "contactLabel",
            address_text AS "addressText",
            geo_unit_id AS "geoUnitId",
            status,
            call_outcome AS "callOutcome",
            contact_target_id AS "contactTargetId"
        `,
        [status, callOutcome || null, req.params.taskListId, req.params.itemId],
      );

      if (!rows[0]) {
        return res.status(404).json({ message: 'عنصر القائمة غير موجود' });
      }

      // The call is on the contact target (card), not on one task's item.
      await syncContactTargetSiblingItems(pool, String(req.params.taskListId), String(req.params.itemId));

      return res.json(rows[0]);
    } finally {
      if (releaseContactControlGuard) await releaseContactControlGuard();
    }
  },
);

router.post('/contact-targets/:id/claim', requirePermission('telemarketing.calls.create'), async (req, res) => {
  try {
    const contactTargetId = Number(req.params.id);
    const callerId = getCallerId(req);
    if (!Number.isInteger(contactTargetId) || contactTargetId <= 0) {
      return res.status(400).json({ error: 'contactTargetId غير صالح' });
    }
    if (callerId == null) {
      return res.status(401).json({ error: 'لا يمكن تحديد المستخدم الحالي' });
    }
    const { rows: initialContactRows } = await pool.query(
      `SELECT target_id
         FROM contact_targets
        WHERE id = $1
          AND target_type = 'client'`,
      [contactTargetId],
    );
    if (!initialContactRows[0]) {
      return res.status(404).json({ error: 'جهة الاتصال غير موجودة' });
    }
    const clientId = Number(initialContactRows[0].target_id);
    const releaseContactControlGuard = await acquireClientContactControlReadGuard(clientId);
    try {
      const { rows: contactSubjectRows } = await pool.query(
      `SELECT
         ct.target_id,
         ct.status AS "contactTargetStatus",
         c.do_not_contact AS "doNotContact",
         (
           c.cooldown_until IS NOT NULL
           AND c.cooldown_until >= COALESCE(ct.date, CURRENT_DATE)
         ) AS "cooldownActive"
         FROM contact_targets ct
         JOIN clients c ON c.id = ct.target_id
        WHERE ct.id = $1
          AND ct.target_type = 'client'`,
      [contactTargetId],
      );
      if (!contactSubjectRows[0]) {
        return res.status(404).json({ error: 'جهة الاتصال غير موجودة' });
      }
      if (rejectBlockedContactExecution(res, contactSubjectRows[0])) return;

      // Task-type scope guard (migr 333): device-demo-only roles may only claim a
      // contact whose customer has a device_demo task.
      if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo') {
        if (!clientId || !(await clientHasDeviceDemoTask(clientId))) {
          return res.status(403).json({ error: 'غير مسموح: هذه الجهة خارج نطاق صلاحيتك (عرض جهاز فقط)' });
        }
      }

      await claimContactTarget(pool, contactTargetId, callerId);

      const { rows } = await pool.query(
        `SELECT ct.locked_by_hr_user_id AS "lockedByHrUserId",
                hu.name AS "lockedByHrUserName",
                ct.locked_at AS "lockedAt"
           FROM contact_targets ct
           LEFT JOIN hr_users hu ON hu.id = ct.locked_by_hr_user_id
          WHERE ct.id = $1`,
        [contactTargetId],
      );

      return res.json(rows[0] ?? { lockedByHrUserId: callerId, lockedByHrUserName: null, lockedAt: null });
    } finally {
      await releaseContactControlGuard();
    }
  } catch (err: any) {
    if (err instanceof ContactTargetLockError) {
      return res.status(err.statusCode).json({ error: err.message, ownerName: err.ownerName });
    }
    console.error('[telemarketing] contact-target claim failed:', err);
    return res.status(500).json({ error: err?.message ?? 'فشل قفل جهة الاتصال' });
  }
});

// Contact targets of the given clients on one day, across every team of the
// branch (the "contact awareness" panel). One query for any number of clients,
// so the workspace asks once for its whole board instead of once per client.
async function loadClientTargetsForDay(branchId: number, customerIds: number[], date: string): Promise<any[]> {
  if (customerIds.length === 0) return [];
  const { rows } = await pool.query(
      `
        SELECT
          ct.id,
          ct.target_id AS "customerId",
          ct.team_key AS "teamKey",
          ct.date::text AS date,
          ct.status,
          ct.visit_type AS "visitType",
          ct.latest_call_outcome AS "latestCallOutcome",
          ct.latest_visit_id AS "latestVisitId",
          ct.closing_reason AS "closingReason",
          ct.closed_at AS "closedAt",
          ct.work_location_geo_unit_id AS "workLocationGeoUnitId",
          gu.name AS "workLocationName",
          -- Client-address decision 4: the current place when it differs from
          -- the location frozen on the contact target.
          CASE WHEN cur_loc.geo_unit_id IS DISTINCT FROM ct.work_location_geo_unit_id
            THEN cur_gu.name END AS "currentWorkLocationName",
          ct.locked_by_hr_user_id AS "lockedByHrUserId",
          lock_hu.name AS "lockedByHrUserName",
          ct.first_contacted_by_hr_user_id AS "firstContactedByHrUserId",
          first_hu.name AS "firstContactedByHrUserName",
          fv.status AS "visitStatus",
          fv.scheduled_date::text AS "visitDate",
          fv.scheduled_time AS "visitTime",
          COALESCE(task_counts.task_count, 0)::int AS "taskCount",
          latest_call.outcome AS "latestTelemarketingOutcome",
          latest_call.timestamp AS "latestCallAt"
        FROM contact_targets ct
        LEFT JOIN geo_units gu ON gu.id = ct.work_location_geo_unit_id
        LEFT JOIN LATERAL (
          SELECT ${CURRENT_LOCATION_GEO_SQL('cur_ttc', 'cur_inst', 'cur_c')} AS geo_unit_id
            FROM contact_target_open_tasks cur_link
            JOIN open_tasks cur_ot ON cur_ot.id = cur_link.open_task_id
            JOIN clients cur_c ON cur_c.id = cur_ot.client_id
            LEFT JOIN task_type_config cur_ttc ON cur_ttc.task_type = cur_ot.task_type
            LEFT JOIN installed_devices cur_inst
              ON cur_inst.id = cur_ot.device_id
             AND cur_ttc.location_basis IN ('contract', 'device')
           WHERE cur_link.contact_target_id = ct.id
           ORDER BY cur_ot.id
           LIMIT 1
        ) cur_loc ON TRUE
        LEFT JOIN geo_units cur_gu ON cur_gu.id = cur_loc.geo_unit_id
        LEFT JOIN hr_users lock_hu ON lock_hu.id = ct.locked_by_hr_user_id
        LEFT JOIN hr_users first_hu ON first_hu.id = ct.first_contacted_by_hr_user_id
        LEFT JOIN field_visits fv ON fv.id = ct.latest_visit_id
        LEFT JOIN LATERAL (
          SELECT COUNT(DISTINCT ctot.open_task_id) AS task_count
            FROM contact_target_open_tasks ctot
           WHERE ctot.contact_target_id = ct.id
        ) task_counts ON TRUE
        LEFT JOIN LATERAL (
          SELECT tcl.outcome, tcl.timestamp
            FROM telemarketing_call_logs tcl
           WHERE tcl.contact_target_id = ct.id
           ORDER BY tcl.timestamp DESC
           LIMIT 1
        ) latest_call ON TRUE
        WHERE ct.branch_id = $1
          AND ct.target_type = 'client'
          AND ct.target_id = ANY($2::int[])
          AND ct.date = $3::date
        ORDER BY
          ct.target_id,
          CASE WHEN ct.status = 'closed' THEN 1 ELSE 0 END,
          ct.team_key NULLS LAST,
          ct.id
      `,
      [branchId, customerIds, date],
  );
  // Label enrichment should not prevent the original contact list from loading.
  let labels = new Map<string, string>();
  try {
    const options = await buildAvailableTeamOptions(date, rows);
    labels = new Map(options.map(option => [option.key, option.label]));
  } catch (error) {
    console.warn('[telemarketing] team labels unavailable:', error);
  }
  return rows.map(row => ({ ...row, teamLabel: labels.get(row.teamKey) ?? 'اسم الفريق غير متاح' }));
}

function readTargetsDate(req: { query: Record<string, unknown> }): string {
  return typeof req.query.date === 'string' && req.query.date
    ? String(req.query.date).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
}

const MAX_BATCH_TARGET_CLIENTS = 2000;

router.get('/customer/:customerId/all-targets-today', requirePermission('telemarketing.lists.view', 'telemarketing.lists.view_device_demo'), async (req, res) => {
  try {
    const customerId = Number(req.params.customerId);
    const branchId = getBranchId(req);
    const dateParam = readTargetsDate(req);

    if (!Number.isInteger(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'customerId غير صالح' });
    }
    if (branchId == null) {
      return res.status(400).json({ error: 'Branch context required' });
    }

    const rows = await loadClientTargetsForDay(branchId, [customerId], dateParam);
    return res.json({ customerId, date: dateParam, items: rows });
  } catch (err: any) {
    console.error('[telemarketing] all-targets-today failed:', err);
    return res.status(500).json({ error: err?.message ?? 'فشل تحميل وعي جهات الاتصال' });
  }
});

// Batch form of the route above for a whole board: ?ids=1,2,3&date=YYYY-MM-DD.
// Same permission and branch scope. Returns { date, itemsByCustomer } with an
// entry (possibly empty) for every requested id.
router.get('/customers/all-targets-today', requirePermission('telemarketing.lists.view', 'telemarketing.lists.view_device_demo'), async (req, res) => {
  try {
    const branchId = getBranchId(req);
    const dateParam = readTargetsDate(req);
    if (branchId == null) {
      return res.status(400).json({ error: 'Branch context required' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    const rawIds = typeof req.query.ids === 'string' && req.query.ids.trim() ? req.query.ids.split(',') : [];
    const ids = [...new Set(rawIds.map(value => Number(value.trim())))];
    if (ids.some(id => !Number.isInteger(id) || id <= 0)) {
      return res.status(400).json({ error: 'ids غير صالحة' });
    }
    if (ids.length > MAX_BATCH_TARGET_CLIENTS) {
      return res.status(400).json({ error: `الحد الأقصى ${MAX_BATCH_TARGET_CLIENTS} زبون في الطلب الواحد` });
    }

    const rows = await loadClientTargetsForDay(branchId, ids, dateParam);
    const itemsByCustomer: Record<number, any[]> = {};
    for (const id of ids) itemsByCustomer[id] = [];
    for (const row of rows) itemsByCustomer[row.customerId]?.push(row);
    return res.json({ date: dateParam, itemsByCustomer });
  } catch (err: any) {
    console.error('[telemarketing] batch all-targets-today failed:', err);
    return res.status(500).json({ error: err?.message ?? 'فشل تحميل وعي جهات الاتصال' });
  }
});

/**
 * @swagger
 * /api/telemarketing/call-logs:
 *   post:
 *     tags: [Telemarketing]
 *     summary: Log a telemarketing call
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
 *               taskListId:
 *                 type: string
 *               taskListItemId:
 *                 type: string
 *               entityType:
 *                 type: string
 *               entityId:
 *                 type: integer
 *               teamKey:
 *                 type: string
 *               outcome:
 *                 type: string
 *               contactLabel:
 *                 type: string
 *               contactNumber:
 *                 type: string
 *               notes:
 *                 type: string
 *               communicationMethod:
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
router.post('/call-logs', requirePermission('telemarketing.calls.create'), async (req, res) => {
  const log = req.body;

  const calledBy = getCallerId(req);
  const branchId = getBranchId(req);

  if (!log.taskListId || !log.taskListItemId) {
    return res.status(400).json({
      error: 'taskListId and taskListItemId are required for telemarketing call logs',
    });
  }

  // DEC-033: a client's "not interested" is a refusal of chosen tasks, recorded
  // with its reason and task effects in one transaction by the refusal route.
  if (normaliseOutcomeCode(String(log.outcome ?? '')) === 'not_interested') {
    return res.status(409).json({
      error: 'تُسجّل نتيجة «غير مهتم» عبر مسار الرفض مع المهام المرفوضة وسببها',
      code: 'USE_REFUSAL_ROUTE',
    });
  }

  // DEC-034 D8: a booking records its call with the visit, in one transaction.
  if (normaliseOutcomeCode(String(log.outcome ?? '')) === 'booked_marketing_appointment') {
    return res.status(409).json({
      error: 'تُسجّل نتيجة «حجز موعد» مع الحجز نفسه عبر مسار حجز الزيارة',
      code: 'USE_BOOKING_ROUTE',
    });
  }

  // Scope check: if taskListId provided, verify access to the parent task list
  if (log.taskListId) {
    const taskList = await verifyTaskListAccess(req, res, log.taskListId);
    if (!taskList) return; // already sent 403

    // Verify branch matches
    if (branchId != null && taskList.branch_id != null && taskList.branch_id !== branchId) {
      return res.status(403).json({ message: 'غير مصرح بتسجيل اتصال لفرع آخر' });
    }
  } else if (!isSuperAdminOrGlobal(req) && branchId == null) {
    // Non-global user without branch context and without taskListId
    return res.status(400).json({ error: 'Branch context or taskListId is required' });
  }

  const taskListItem = await loadTaskListItem(pool, log.taskListId, log.taskListItemId);
  if (!taskListItem) {
    return res.status(404).json({ message: 'عنصر القائمة غير موجود' });
  }
  const contactTargetId: number | null = taskListItem.contact_target_id ?? null;
  const releaseContactControlGuard = taskListItem.entity_type === 'client'
    ? await acquireClientContactControlReadGuard(Number(taskListItem.entity_id))
    : null;
  try {
    if (taskListItem.entity_type === 'client') {
      const { rows: contactControlRows } = await pool.query(
        `SELECT
           c.do_not_contact AS "doNotContact",
           (
             c.cooldown_until IS NOT NULL
             AND c.cooldown_until >= task_list.date::date
           ) AS "cooldownActive",
           ct.status AS "contactTargetStatus"
         FROM clients c
         JOIN telemarketing_task_list_items item
           ON item.entity_type = 'client'
          AND item.entity_id = c.id
         JOIN telemarketing_task_lists task_list
           ON task_list.id = item.task_list_id
         LEFT JOIN contact_targets ct
           ON ct.id = item.contact_target_id
        WHERE item.id = $1
          AND item.task_list_id = $2`,
        [taskListItem.id, taskListItem.task_list_id],
      );
      if (rejectBlockedContactExecution(res, contactControlRows[0] ?? {})) return;
    }

    try {
      await claimContactTarget(pool, contactTargetId, calledBy);
    } catch (err: any) {
      if (err instanceof ContactTargetLockError) {
        return res.status(err.statusCode).json({ error: err.message, ownerName: err.ownerName });
      }
      throw err;
    }

    const callerRole: string | null =
      (req.authContext as any)?.callerRole ??
      (req.authContext?.grants?.[0] as any)?.role ??
      (req as any).user?.role ??
      null;

    // DEC-034 D1: the call, the task links, the number's status, the follow-up
    // (D2) and the card are written in one transaction, or nothing is.
    const pgClient = await pool.connect();
    try {
      await pgClient.query('BEGIN');
      const result = await recordTelemarketingCall(pgClient, {
        id: log.id,
        taskListId: String(log.taskListId),
        item: {
          id: String(taskListItem.id),
          entity_type: String(taskListItem.entity_type),
          entity_id: Number(taskListItem.entity_id),
          open_task_id: taskListItem.open_task_id == null ? null : Number(taskListItem.open_task_id),
          contact_target_id: contactTargetId,
        },
        teamKey: log.teamKey,
        branchId,
        userId: calledBy as number,
        callerRole,
        outcome: String(log.outcome ?? ''),
        contactId: log.contactId,
        contactLabel: log.contactLabel,
        contactNumber: log.contactNumber,
        notes: log.notes,
        communicationChannel: log.communicationChannel,
        communicationMethod: log.communicationMethod,
        answeredBy: log.answeredBy,
        status: log.status,
        callDate: log.callDate,
        phoneStatusUpdate: log.phoneStatusUpdate,
        customerCallRecorded: log.customerCallRecorded === true,
        followUp: log.followUp ?? null,
      });
      await pgClient.query('COMMIT');
      return res.json({
        ...result.callLog,
        customerCallId: result.customerCallId,
        followUp: result.followUp,
      });
    } catch (err) {
      await pgClient.query('ROLLBACK');
      if (err instanceof CallOutcomeError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      throw err;
    } finally {
      pgClient.release();
    }
  } finally {
    if (releaseContactControlGuard) await releaseContactControlGuard();
  }
});

// ============================================================================
// POST /telemarketing/book-visit — DEC-003 D2 canonical booking endpoint
// ============================================================================
// Writes field_visits + visit_tasks via the shared visitBooking service.
// DEC-034 D8: a booking from a call list records its own call (both call
// tables, task links, booked tasks as the call's subject) and the water source
// in the same transaction; /call-logs refuses the booking outcome. A legacy
// body that still carries callLogId (call saved beforehand) only links it.
router.post('/book-visit', requirePermission('telemarketing.appointments.book'), async (req, res) => {
  try {
    const body = req.body ?? {};
    const branchId = getBranchId(req);
    const performedByUserId = getCallerId(req);

    const answeredBy = body.answeredBy == null || body.answeredBy === ''
      ? null
      : String(body.answeredBy);
    if (answeredBy != null && !['customer', 'spouse', 'child', 'other'].includes(answeredBy)) {
      return res.status(400).json({
        error: 'قيمة من رد على الاتصال غير صالحة',
        code: 'INVALID_ANSWERED_BY',
      });
    }

    if (branchId == null) {
      return res.status(400).json({ error: 'Branch context required' });
    }

    // Resolve clientId from the task list item (so callers can supply taskListItemId
    // instead of restating the client).
    let clientId = Number(body.clientId);
    let contactTargetId: number | null = null;
    let taskListItem: any = null;
    if (Boolean(body.taskListId) !== Boolean(body.taskListItemId)) {
      return res.status(400).json({
        error: 'taskListId و taskListItemId مطلوبان معاً',
        code: 'TASK_LIST_SUBJECT_INCOMPLETE',
      });
    }
    if (body.taskListId && body.taskListItemId) {
      const taskList = await verifyTaskListAccess(req, res, String(body.taskListId));
      if (!taskList) return;
      if (taskList.branch_id != null && Number(taskList.branch_id) !== branchId) {
        return res.status(403).json({
          error: 'عنصر القائمة تابع لفرع آخر',
          code: 'TASK_LIST_BRANCH_MISMATCH',
        });
      }
      taskListItem = await loadTaskListItem(pool, body.taskListId, body.taskListItemId);
      if (!taskListItem) {
        return res.status(404).json({ error: 'عنصر القائمة غير موجود' });
      }
      if (taskListItem.entity_type !== 'client') {
        return res.status(409).json({
          error: 'حجز الزيارة يتطلب عنصر قائمة مرتبطاً بزبون',
          code: 'TASK_LIST_SUBJECT_INVALID',
        });
      }
      contactTargetId = taskListItem.contact_target_id ?? null;
      const itemClientId = Number(taskListItem.entity_id);
      if (Number.isInteger(clientId) && clientId > 0 && clientId !== itemClientId) {
        return res.status(409).json({
          error: 'الزبون لا يطابق عنصر القائمة المحدد',
          code: 'TASK_LIST_SUBJECT_MISMATCH',
        });
      }
      if (!Number.isInteger(clientId) || clientId <= 0) {
        clientId = itemClientId;
      }
    }
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ error: 'clientId مطلوب أو taskListItemId يحلّ مكانه' });
    }

    // Task-type scope guard (migr 333): device-demo-only roles may only book for
    // a customer that has a device_demo task.
    if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo' && !(await clientHasDeviceDemoTask(clientId))) {
      return res.status(403).json({ error: 'غير مسموح: هذه الجهة خارج نطاق صلاحيتك (عرض جهاز فقط)' });
    }

    const selectedTasks: Array<{ openTaskId: number; taskType: string }> = Array.isArray(body.selectedOpenTasks)
      ? body.selectedOpenTasks.map((t: any) => ({
          openTaskId: Number(t.openTaskId),
          taskType: String(t.taskType ?? 'device_demo'),
        }))
      : [];

    const releaseContactControlGuard = await acquireClientContactControlReadGuard(clientId);
    try {
      const { rows: executionStateRows } = await pool.query(
        `SELECT
           c.id,
           c.do_not_contact AS "doNotContact",
           (
             c.cooldown_until IS NOT NULL
             AND c.cooldown_until >= COALESCE(task_list.date::date, ct.date, CURRENT_DATE)
           ) AS "cooldownActive",
           ct.target_id AS "contactTargetClientId",
           ct.status AS "contactTargetStatus"
         FROM clients c
         LEFT JOIN telemarketing_task_lists task_list
           ON task_list.id = $1
         LEFT JOIN contact_targets ct
           ON ct.id = $2
          AND ct.target_type = 'client'
        WHERE c.id = $3`,
        [body.taskListId ?? null, contactTargetId, clientId],
      );
      const executionState = executionStateRows[0];
      if (!executionState) {
        return res.status(404).json({ error: 'الزبون غير موجود' });
      }
      if (
        contactTargetId != null
        && Number(executionState.contactTargetClientId) !== clientId
      ) {
        return res.status(409).json({
          error: 'جهة الاتصال لا تطابق الزبون المحدد',
          code: 'CONTACT_TARGET_SUBJECT_MISMATCH',
        });
      }
      if (rejectBlockedContactExecution(res, executionState)) return;

      try {
      await claimContactTarget(pool, contactTargetId, performedByUserId);
      } catch (err: any) {
        if (err instanceof ContactTargetLockError) {
          return res.status(err.statusCode).json({ error: err.message, ownerName: err.ownerName });
        }
        throw err;
      }

      const selectedTaskIds = selectedTasks
        .map(task => task.openTaskId)
        .filter(taskId => Number.isInteger(taskId) && taskId > 0);
      const { rows: bookingAddressRows } = await pool.query(
        `SELECT
           c.detailed_address AS "customerAddress",
           COALESCE(
             MAX(NULLIF(inst.installation_address_text, ''))
               FILTER (WHERE ttc.location_basis IN ('contract', 'device')),
             NULLIF(c.detailed_address, ''),
             NULLIF(c.referral_address_text, '')
           ) AS "taskLocationAddress"
         FROM clients c
         LEFT JOIN open_tasks ot ON ot.client_id = c.id AND ot.id = ANY($2::int[])
         LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
         LEFT JOIN installed_devices inst ON inst.id = ot.device_id
         WHERE c.id = $1
         GROUP BY c.id`,
        [clientId, selectedTaskIds],
      );
      const resolvedAddress = resolveBookingAddress({
        taskListAddress: taskListItem?.address_text,
        taskLocationAddress: bookingAddressRows[0]?.taskLocationAddress,
        customerAddress: bookingAddressRows[0]?.customerAddress,
        suppliedSnapshot: body.customerSnapshot,
      });

      const legacyCallLogId = body.callLogId == null || body.callLogId === ''
        ? null
        : String(body.callLogId);
      const bookingCallLogId = legacyCallLogId;
      if (bookingCallLogId != null && bookingCallLogId.length > 100) {
        return res.status(400).json({
          error: 'معرف سجل الاتصال غير صالح',
          code: 'INVALID_BOOKING_CALL_LOG_ID',
        });
      }
      if (bookingCallLogId != null) {
        const { rows: matchingCallRows } = await pool.query(
          `SELECT id
             FROM telemarketing_call_logs
            WHERE id = $1
              AND entity_type = 'client'
              AND entity_id = $2
              AND called_by IS NOT DISTINCT FROM $3
              AND ($4::text IS NULL OR task_list_id = $4)
            LIMIT 1`,
          [bookingCallLogId, clientId, performedByUserId, body.taskListId ?? null],
        );
        if (!matchingCallRows[0]) {
          return res.status(409).json({
            error: 'سجل الاتصال لا يطابق الزبون أو مستخدم الحجز',
            code: 'BOOKING_CALL_SUBJECT_MISMATCH',
          });
        }
      }

      // The call is recorded by the booking itself unless an older client saved
      // it beforehand (legacy callLogId), and only from a call-list item.
      const call = body.call && typeof body.call === 'object' ? body.call : {};
      if (taskListItem && legacyCallLogId == null) {
        if (!authorize(req.authContext!, { permission: 'telemarketing.calls.create', branchId }).allowed) {
          return res.status(403).json({ error: 'ليس لديك صلاحية تسجيل المكالمات', code: 'CALL_PERMISSION_REQUIRED' });
        }
      }
      const callerRole: string | null =
        (req.authContext as any)?.callerRole ??
        (req.authContext?.grants?.[0] as any)?.role ??
        (req as any).user?.role ??
        null;
      const recordBookingCall = taskListItem && legacyCallLogId == null
        ? async (db: import('pg').PoolClient) => {
            const recorded = await recordTelemarketingCall(db, {
              taskListId: String(body.taskListId),
              item: {
                id: String(taskListItem.id),
                entity_type: String(taskListItem.entity_type),
                entity_id: Number(taskListItem.entity_id),
                open_task_id: taskListItem.open_task_id == null ? null : Number(taskListItem.open_task_id),
                contact_target_id: contactTargetId,
              },
              teamKey: String(body.teamKey ?? ''),
              branchId,
              userId: performedByUserId as number,
              callerRole,
              outcome: 'booked_marketing_appointment',
              contactId: call.contactId,
              contactLabel: call.contactLabel,
              contactNumber: call.contactNumber,
              notes: body.telemarketerNotes ?? body.notes ?? '',
              communicationChannel: call.communicationChannel,
              answeredBy,
              status: call.status,
              callDate: call.callDate,
              primaryTaskIds: selectedTaskIds,
            });
            return String(recorded.callLog.id);
          }
        : null;

      const result = await bookVisit({
        branchId,
        clientId,
        scheduledDate: String(body.date ?? ''),
        scheduledTime: String(body.timeSlot ?? ''),
        teamKey: String(body.teamKey ?? ''),
        // DEC-003 D3: origin_type = 'telemarketing'; origin_id = call_log id if known,
        // else the task list item id (still traceable to the campaign).
        originType: 'telemarketing',
        originId: body.taskListItemId ?? null,
        selectedTasks,
        performedByUserId,
        customerSnapshot: withResolvedBookingAddress(body.customerSnapshot, resolvedAddress),
        telemarketerNotes: body.telemarketerNotes ?? body.notes ?? null,
        answeredBy: answeredBy as 'customer' | 'spouse' | 'child' | 'other' | null,
        fieldInstructions: body.fieldInstructions ?? null,
        bookingCallLogId,
        // DEC-034 D8: a call-list booking records its call inside the booking.
        recordCall: recordBookingCall,
        clientWaterSource: typeof body.waterSource === 'string' ? body.waterSource : null,
        // Contact-target close + list-item booking run inside bookVisit's
        // transaction (atomic with the visit; branch-filtered).
        contactTargetClosure: {
          contactTargetId,
          taskListId: taskListItem && body.taskListId ? String(body.taskListId) : null,
          taskListItemId: taskListItem && body.taskListItemId ? String(body.taskListItemId) : null,
        },
      });

      return res.json({
        fieldVisitId: result.fieldVisitId,
        visitTaskIds: result.visitTaskIds,
        contactTargetId,
      });
    } finally {
      await releaseContactControlGuard();
    }
  } catch (err: any) {
    if (err instanceof BookingError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    if (err instanceof CallOutcomeError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    console.error('[book-visit] failed', err);
    return res.status(500).json({ error: err?.message ?? 'فشل حجز الزيارة' });
  }
});

/**
 * @swagger
 * /api/telemarketing/task-lists/{taskListId}/items/{itemId}/close:
 *   post:
 *     tags: [Telemarketing]
 *     summary: Manually close a task list item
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
 *         name: taskListId
 *         schema:
 *           type: string
 *         required: true
 *         description: Task List ID
 *       - in: path
 *         name: itemId
 *         schema:
 *           type: string
 *         required: true
 *         description: Item ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *               expectedDate:
 *                 type: string
 *               priority:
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
router.post(
  '/task-lists/:taskListId/items/:itemId/close',
  requirePermission('telemarketing.calls.create'),
  async (req, res) => {
    try {
      const taskListId = String(req.params.taskListId);
      const itemId = String(req.params.itemId);
      const { reason, expectedDate, priority } = req.body ?? {};
      const performedBy = getCallerId(req);
      const branchId = getBranchId(req);

      const taskList = await verifyTaskListAccess(req, res, taskListId);
      if (!taskList) return;
      if (branchId != null && taskList.branch_id != null && taskList.branch_id !== branchId) {
        return res.status(403).json({ error: 'غير مصرح' });
      }

      const item = await loadTaskListItem(pool, taskListId, itemId);
      if (!item) return res.status(404).json({ error: 'العنصر غير موجود' });

      const contactTargetId: number | null = item.contact_target_id ?? null;
      try {
        await claimContactTarget(pool, contactTargetId, performedBy);
      } catch (err: any) {
        if (err instanceof ContactTargetLockError) {
          return res.status(err.statusCode).json({ error: err.message, ownerName: err.ownerName });
        }
        throw err;
      }

      const pgClient = await pool.connect();
      try {
        await pgClient.query('BEGIN');

        // 1. Mark task_list_item as manually closed
        await pgClient.query(
          `UPDATE telemarketing_task_list_items
              SET status = 'called', call_outcome = 'manual_close'
            WHERE task_list_id = $1 AND id = $2`,
          [taskListId, itemId],
        );
        // The whole contact target closes, so every item of it does.
        await syncContactTargetSiblingItems(pgClient, String(taskListId), String(itemId));

        // 2. Close contact_target
        if (contactTargetId != null) {
          await updateContactTargetLifecycle(pgClient, contactTargetId, {
            latestCallOutcome: 'manual_close',
            status: 'closed',
          });
          await pgClient.query(
            `UPDATE contact_targets
                SET closing_reason = 'manual_telemarketer',
                    closed_by = $1,
                    closed_at = COALESCE(closed_at, NOW()),
                    updated_at = NOW()
              WHERE id = $2`,
            [performedBy, contactTargetId],
          );

          // 3. Return associated tasks to waiting
          await returnTasksToWaiting(
            pgClient,
            contactTargetId,
            performedBy,
            reason ? `إغلاق يدوي — ${reason}` : 'إغلاق يدوي من التلمارك',
          );
        }

        // 4. Apply optional task updates (expectedDate / priority)
        if (item.open_task_id != null && (expectedDate || priority)) {
          const setClauses: string[] = ['updated_at = NOW()'];
          const taskParams: any[] = [];
          let paramIdx = 1;

          if (expectedDate && typeof expectedDate === 'string') {
            setClauses.push(`expected_date = $${paramIdx++}`);
            taskParams.push(expectedDate);
          }
          if (priority && ['high', 'medium', 'low'].includes(priority)) {
            setClauses.push(`priority = $${paramIdx++}`);
            taskParams.push(priority);
          }
          taskParams.push(item.open_task_id);
          await pgClient.query(
            `UPDATE open_tasks SET ${setClauses.join(', ')} WHERE id = $${paramIdx}`,
            taskParams,
          );
        }

        await pgClient.query('COMMIT');
        return res.json({ success: true, contactTargetId });
      } catch (err) {
        await pgClient.query('ROLLBACK');
        throw err;
      } finally {
        pgClient.release();
      }
    } catch (err: any) {
      console.error('[telemarketing] manual close error:', err);
      return res.status(500).json({ error: err.message || 'فشل الإغلاق اليدوي' });
    }
  },
);

/**
 * @swagger
 * /api/telemarketing/task-lists/{taskListId}/items/{itemId}/refusal:
 *   post:
 *     tags: [Telemarketing]
 *     summary: Record a "not interested" call as a refusal of chosen tasks (DEC-033)
 *     description: >
 *       One transaction: the call (both call tables, reason on customer_call_logs),
 *       marketing tasks cancelled, other tasks back to waiting and deferred,
 *       per-task effect on call_task_links, and the contact target closed with
 *       all_tasks_refused when every open task was refused.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [refusedTaskIds, reasonId]
 *             properties:
 *               refusedTaskIds: { type: array, items: { type: integer } }
 *               reasonId: { type: integer }
 *               reasonNote: { type: string }
 *               contactId: { type: string }
 *               contactNumber: { type: string }
 *               contactLabel: { type: string }
 *               communicationMethod: { type: string }
 *               notes: { type: string }
 *     responses:
 *       201: { description: Recorded }
 *       400: { description: Missing or invalid reason or tasks }
 *       403: { description: Not allowed }
 *       409: { description: Locked target, closed plan, blocked client, or task not open in the target }
 */
router.post(
  '/task-lists/:taskListId/items/:itemId/refusal',
  requirePermission('telemarketing.calls.create'),
  async (req, res) => {
    const taskListId = String(req.params.taskListId);
    const itemId = String(req.params.itemId);
    const body = req.body ?? {};
    const userId = getCallerId(req);
    const branchId = getBranchId(req);
    if (userId == null) return res.status(401).json({ error: 'غير مصرح' });

    const taskList = await verifyTaskListAccess(req, res, taskListId);
    if (!taskList) return;
    if (branchId != null && taskList.branch_id != null && taskList.branch_id !== branchId) {
      return res.status(403).json({ error: 'غير مصرح بتسجيل اتصال لفرع آخر' });
    }

    const item = await loadTaskListItem(pool, taskListId, itemId);
    if (!item) return res.status(404).json({ error: 'عنصر القائمة غير موجود' });
    if (item.entity_type !== 'client') {
      return res.status(400).json({ error: 'الرفض على المهام يخص الزبائن فقط', code: 'REFUSAL_CLIENT_ONLY' });
    }
    const clientId = Number(item.entity_id);
    const contactTargetId: number | null = item.contact_target_id ?? null;

    const releaseContactControlGuard = await acquireClientContactControlReadGuard(clientId);
    try {
      const { rows: contactControlRows } = await pool.query(
        `SELECT
           c.do_not_contact AS "doNotContact",
           (c.cooldown_until IS NOT NULL AND c.cooldown_until >= task_list.date::date) AS "cooldownActive",
           ct.status AS "contactTargetStatus"
         FROM telemarketing_task_list_items item
         JOIN clients c ON c.id = item.entity_id
         JOIN telemarketing_task_lists task_list ON task_list.id = item.task_list_id
         LEFT JOIN contact_targets ct ON ct.id = item.contact_target_id
        WHERE item.id = $1 AND item.task_list_id = $2`,
        [itemId, taskListId],
      );
      if (rejectBlockedContactExecution(res, contactControlRows[0] ?? {})) return;

      try {
        await claimContactTarget(pool, contactTargetId, userId);
      } catch (err: any) {
        if (err instanceof ContactTargetLockError) {
          return res.status(err.statusCode).json({ error: err.message, ownerName: err.ownerName });
        }
        throw err;
      }

      const deferralDays = await getSystemSettingNumber(
        REFUSAL_DEFERRAL_SETTING,
        REFUSAL_DEFERRAL_DEFAULT_DAYS,
      );
      const callerRole: string | null =
        (req.authContext as any)?.callerRole ??
        (req.authContext?.grants?.[0] as any)?.role ??
        (req as any).user?.role ??
        null;

      const pgClient = await pool.connect();
      try {
        await pgClient.query('BEGIN');
        const result = await recordTaskRefusal(pgClient, {
          taskListId,
          itemId,
          contactTargetId,
          clientId,
          teamKey: String(taskList.team_key),
          branchId: branchId ?? taskList.branch_id ?? null,
          userId,
          callerRole,
          refusedTaskIds: body.refusedTaskIds,
          reasonId: body.reasonId,
          reasonNote: body.reasonNote,
          deferralDays: Math.max(0, Math.trunc(deferralDays)),
          contactId: typeof body.contactId === 'string' ? body.contactId : null,
          contactNumber: typeof body.contactNumber === 'string' ? body.contactNumber : null,
          contactLabel: typeof body.contactLabel === 'string' ? body.contactLabel : null,
          communicationChannel: typeof body.communicationChannel === 'string' ? body.communicationChannel : null,
          communicationMethod: typeof body.communicationMethod === 'string' ? body.communicationMethod : null,
          notes: typeof body.notes === 'string' ? body.notes : null,
        });
        await pgClient.query('COMMIT');
        return res.status(201).json(result);
      } catch (err) {
        await pgClient.query('ROLLBACK');
        if (err instanceof TaskRefusalError || err instanceof CallOutcomeError) {
          return res.status(err.status).json({ error: err.message, code: err.code });
        }
        if (err instanceof OpenTaskCancellationError) {
          return res.status(err.status).json({ error: err.message });
        }
        throw err;
      } finally {
        pgClient.release();
      }
    } catch (err: any) {
      console.error('[telemarketing] refusal error:', err);
      return res.status(500).json({ error: 'فشل تسجيل رفض الزبون' });
    } finally {
      await releaseContactControlGuard();
    }
  },
);

/**
 * @swagger
 * /api/telemarketing/task-type-options:
 *   get:
 *     tags: [Telemarketing]
 *     summary: Retrieve active task types for options dropdown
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
 *                 type: object
 *                 properties:
 *                   taskType:
 *                     type: string
 *                   arabicLabel:
 *                     type: string
 *                   taskFamily:
 *                     type: string
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.get('/task-type-options', requirePermission('telemarketing.calls.create'), async (req, res) => {
  try {
    // DEC-032: offer only the types the caller holds a create key for.
    const creatableTypes = Array.from(TELEMARKETING_SERVICE_REQUEST_TASK_TYPES).filter(type =>
      authorize(req.authContext!, { permission: taskCreatePermissionKey(type) }).allowed,
    );
    const { rows } = await pool.query(
      `SELECT task_type AS "taskType", arabic_label AS "arabicLabel", task_family AS "taskFamily"
        FROM task_type_config
        WHERE is_active = TRUE
          AND task_type = ANY($1::text[])
        ORDER BY display_order ASC, task_type ASC`,
      [creatableTypes],
    );
    return res.json(rows);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/service-task-devices', requirePermission('telemarketing.calls.create'), async (req, res) => {
  try {
    const branchId = getBranchId(req);
    const createdBy = getCallerId(req);
    const clientId = Number(req.query.clientId);
    const taskType = String(req.query.taskType ?? '').trim();

    if (!branchId) return res.status(400).json({ error: 'Branch context required' });
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ error: 'clientId is required' });
    }
    if (!isTelemarketingServiceRequestTaskType(taskType)) {
      return res.status(400).json({ error: 'taskType is not supported by telemarketing service requests' });
    }
    if (!taskRequiresInstalledDevice(taskType)) return res.json([]);

    const { rows: clientRows } = await pool.query(
      `SELECT c.id, c.branch_id,
              EXISTS (
                SELECT 1 FROM client_assignments ca
                 WHERE ca.client_id = c.id AND ca.hr_user_id = $2
              ) AS is_assigned
         FROM clients c
        WHERE c.id = $1 AND c.deleted_at IS NULL AND c.is_active = TRUE
        LIMIT 1`,
      [clientId, createdBy],
    );
    const clientSubject = clientRows[0];
    if (!clientSubject) return res.status(404).json({ error: 'الزبون غير موجود أو غير فعال' });
    if (Number(clientSubject.branch_id) !== branchId) {
      return res.status(409).json({ error: 'فرع الزبون لا يطابق فرع العمل الحالي' });
    }
    const access = canCreateTelemarketingServiceTask(req.authContext!, {
      branchId: Number(clientSubject.branch_id),
      assignedUserIds: clientSubject.is_assigned && createdBy ? [createdBy] : [],
    });
    if (!access.allowed) {
      return res.status(403).json({ error: 'غير مسموح بعرض أجهزة هذا الزبون ضمن نطاق صلاحيتك' });
    }
    if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo' && !(await clientHasDeviceDemoTask(clientId))) {
      return res.status(403).json({ error: 'غير مسموح: هذه الجهة خارج نطاق صلاحيتك (عرض جهاز فقط)' });
    }

    const { rows } = await pool.query(
      `SELECT d.id,
              d.status,
              d.contract_id AS "contractId",
              d.serial_number AS "serialNumber",
              COALESCE(
                (SELECT COALESCE(dm.name_ar, dm.name_en) FROM device_models dm WHERE dm.id = d.device_model_id),
                'جهاز'
              ) AS "deviceModelName",
              EXISTS (
                SELECT 1 FROM service_agreements sa
                 WHERE sa.installed_device_id = d.id
                   AND sa.status = 'active'
                   AND (sa.start_date IS NULL OR sa.start_date <= CURRENT_DATE)
                   AND (sa.end_date IS NULL OR sa.end_date >= CURRENT_DATE)
              ) AS "hasActiveServiceAgreement",
              EXISTS (
                SELECT 1 FROM device_warranties dw
                 WHERE dw.device_id = d.id
                   AND dw.warranty_type = 'golden'
                   AND dw.status = 'active'
                   AND (dw.end_date IS NULL OR dw.end_date >= CURRENT_DATE)
              ) AS "hasActiveGoldenWarranty",
              EXISTS (
                SELECT 1 FROM open_tasks ot
                 WHERE ot.device_id = d.id
                   AND ot.task_type = $2
                   AND ot.status NOT IN ('completed', 'closed', 'cancelled')
              ) AS "hasActiveTask"
         FROM installed_devices d
        WHERE d.customer_id = $1
          AND d.branch_id = $3
        ORDER BY d.created_at DESC, d.id DESC`,
      [clientId, taskType, branchId],
    );

    return res.json(rows.map((device: any) => {
      const eligibility = evaluateDeviceTaskEligibility({
        taskType,
        deviceStatus: device.status,
        hasContract: device.contractId != null,
        hasActiveServiceAgreement: device.hasActiveServiceAgreement === true,
        hasActiveTask: device.hasActiveTask === true,
        hasActiveGoldenWarranty: device.hasActiveGoldenWarranty === true,
      });
      return { ...device, eligible: eligibility.allowed, eligibilityCode: eligibility.code, eligibilityReason: eligibility.reason };
    }));
  } catch (err: any) {
    console.error('[telemarketing] service task device lookup error:', err);
    return res.status(500).json({ error: err.message || 'فشل تحميل أجهزة الزبون' });
  }
});

/**
 * @swagger
 * /api/telemarketing/service-tasks:
 *   post:
 *     tags: [Telemarketing]
 *     summary: Create a service task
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
 *               clientId:
 *                 type: integer
 *               taskType:
 *                 type: string
 *               installedDeviceId:
 *                 type: integer
 *                 description: Required for every task type whose subject is an installed device
 *               notes:
 *                 type: string
 *               priority:
 *                 type: string
 *     responses:
 *       201:
 *         description: Created
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.post('/service-tasks', requirePermission('telemarketing.calls.create'), async (req, res) => {
  try {
    const branchId = getBranchId(req);
    const createdBy = getCallerId(req);
    const { clientId, taskType, notes, priority } = req.body ?? {};
    const installedDeviceId = Number(req.body?.installedDeviceId) || null;

    if (!branchId) return res.status(400).json({ error: 'Branch context required' });
    if (!clientId || !Number.isInteger(Number(clientId))) {
      return res.status(400).json({ error: 'clientId is required' });
    }
    if (!taskType || typeof taskType !== 'string') {
      return res.status(400).json({ error: 'taskType is required' });
    }
    if (!isTelemarketingServiceRequestTaskType(taskType)) {
      return res.status(409).json({
        error: 'نوع المهمة المحدد يحتاج بيانات ارتباط لا يوفرها طلب الخدمة الهاتفي. أنشئ المهمة من مسارها التشغيلي المخصص.',
      });
    }
    // DEC-032 D1: the type's create key alongside telemarketing.calls.create,
    // on the branch the task is created in (the acting branch = client branch).
    if (!authorize(req.authContext!, { permission: taskCreatePermissionKey(taskType), branchId }).allowed) {
      return res.status(403).json({
        code: 'TASK_TYPE_CREATE_FORBIDDEN',
        error: `ليس لديك صلاحية إنشاء مهمة «${taskTypeLabel(taskType)}»`,
      });
    }
    if (taskRequiresInstalledDevice(taskType) && !installedDeviceId) {
      return res.status(409).json({
        code: 'DEVICE_REQUIRED',
        error: 'يجب اختيار جهاز محدد للزبون قبل إنشاء هذه المهمة',
      });
    }

    const { rows: clientRows } = await pool.query(
      `SELECT c.id, c.branch_id,
              EXISTS (
                SELECT 1 FROM client_assignments ca
                 WHERE ca.client_id = c.id AND ca.hr_user_id = $2
              ) AS is_assigned
         FROM clients c
        WHERE c.id = $1 AND c.deleted_at IS NULL AND c.is_active = TRUE
        LIMIT 1`,
      [Number(clientId), createdBy],
    );
    if (!clientRows[0]) {
      return res.status(404).json({ error: 'الزبون غير موجود أو غير فعال' });
    }
    const clientSubject = clientRows[0];
    if (Number(clientSubject.branch_id) !== branchId) {
      return res.status(409).json({ error: 'فرع الزبون لا يطابق فرع العمل الحالي' });
    }
    const access = canCreateTelemarketingServiceTask(req.authContext!, {
      branchId: Number(clientSubject.branch_id),
      assignedUserIds: clientSubject.is_assigned && createdBy ? [createdBy] : [],
    });
    if (!access.allowed) {
      return res.status(403).json({ error: 'غير مسموح بإنشاء طلب خدمة لهذا الزبون ضمن نطاق صلاحيتك' });
    }
    if (getTelemarketingTaskTypeScope(req.authContext) === 'device_demo' && !(await clientHasDeviceDemoTask(Number(clientId)))) {
      return res.status(403).json({ error: 'غير مسموح: هذه الجهة خارج نطاق صلاحيتك (عرض جهاز فقط)' });
    }

    // Resolve task_family from task_type_config
    const { rows: ttcRows } = await pool.query(
      `SELECT task_family, allow_multiple AS "allowMultiple" FROM task_type_config WHERE task_type = $1 AND is_active = TRUE`,
      [taskType],
    );
    if (!ttcRows[0]) {
      return res.status(400).json({ error: `نوع المهمة «${taskTypeLabel(String(taskType))}» غير معرّف أو معطّل` });
    }
    const taskFamily = ttcRows[0].task_family;

    const dbClient = await pool.connect();
    try {
      await dbClient.query('BEGIN');
      // A client-basis task joins the one-active-task rule of the direct
      // create route (DEF-050): a same-type task in planning, booked in a
      // visit or still open blocks a second one. The client row lock keeps two
      // concurrent saves from both passing the check.
      if (!installedDeviceId && ttcRows[0].allowMultiple !== true) {
        await dbClient.query('SELECT id FROM clients WHERE id = $1 FOR UPDATE', [Number(clientId)]);
        const activeDuplicate = await findActiveSameTypeTask(dbClient, Number(clientId), String(taskType));
        if (activeDuplicate) {
          await dbClient.query('ROLLBACK');
          return res.status(409).json({
            code: 'ACTIVE_SAME_TYPE_TASK',
            error: activeSameTypeTaskMessage(
              activeDuplicate,
              `للزبون مهمة «${taskTypeLabel(String(taskType))}» نشطة #${activeDuplicate.id}؛ لا يمكن إنشاء مهمة ثانية من نفس النوع قبل إغلاقها`,
            ),
            existingTaskId: activeDuplicate.id,
            existingTaskStatus: activeDuplicate.status,
            existingTaskVisitId: activeDuplicate.openVisitId,
          });
        }
      }
      if (installedDeviceId) {
        const { rows: deviceRows } = await dbClient.query(
          `SELECT d.id,
                  d.customer_id AS "customerId",
                  d.branch_id AS "branchId",
                  d.status,
                  d.contract_id AS "contractId",
                  EXISTS (
                    SELECT 1 FROM service_agreements sa
                     WHERE sa.installed_device_id = d.id
                       AND sa.status = 'active'
                       AND (sa.start_date IS NULL OR sa.start_date <= CURRENT_DATE)
                       AND (sa.end_date IS NULL OR sa.end_date >= CURRENT_DATE)
                  ) AS "hasActiveServiceAgreement",
                  EXISTS (
                    SELECT 1 FROM device_warranties dw
                     WHERE dw.device_id = d.id
                       AND dw.warranty_type = 'golden'
                       AND dw.status = 'active'
                       AND (dw.end_date IS NULL OR dw.end_date >= CURRENT_DATE)
                  ) AS "hasActiveGoldenWarranty",
                  EXISTS (
                    SELECT 1 FROM open_tasks ot
                     WHERE ot.device_id = d.id
                       AND ot.task_type = $2
                       AND ot.status NOT IN ('completed', 'closed', 'cancelled')
                  ) AS "hasActiveTask"
             FROM installed_devices d
            WHERE d.id = $1
            FOR UPDATE`,
          [installedDeviceId, taskType],
        );
        const device = deviceRows[0];
        if (!device) {
          await dbClient.query('ROLLBACK');
          return res.status(404).json({ error: 'الجهاز المحدد غير موجود' });
        }
        if (Number(device.customerId) !== Number(clientId) || Number(device.branchId) !== branchId) {
          await dbClient.query('ROLLBACK');
          return res.status(403).json({ error: 'الجهاز المحدد لا يتبع هذا الزبون ضمن فرع العمل الحالي' });
        }
        const eligibility = evaluateDeviceTaskEligibility({
          taskType,
          deviceStatus: device.status,
          hasContract: device.contractId != null,
          hasActiveServiceAgreement: device.hasActiveServiceAgreement === true,
          hasActiveTask: device.hasActiveTask === true,
          hasActiveGoldenWarranty: device.hasActiveGoldenWarranty === true,
        });
        if (!eligibility.allowed) {
          await dbClient.query('ROLLBACK');
          return res.status(409).json({ code: eligibility.code, error: eligibility.reason });
        }
      }

      const { rows } = await dbClient.query(
        `INSERT INTO open_tasks
           (client_id, branch_id, task_type, task_family, reason, status,
            priority, source, notes, created_by, origin, device_id)
         VALUES ($1, $2, $3, $4, 'service_request', 'open',
                 $5, 'telemarketing', $6, $7, 'telemarketing_call', $8)
         RETURNING id, task_type AS "taskType", status, device_id AS "deviceId", created_at AS "createdAt"`,
        [
          Number(clientId),
          branchId,
          taskType,
          taskFamily,
          ['high', 'medium', 'low'].includes(priority) ? priority : null,
          notes || null,
          createdBy,
          installedDeviceId,
        ],
      );
      if (taskType === 'golden_warranty_offer' && installedDeviceId) {
        await dbClient.query(
          `INSERT INTO open_task_installed_devices (task_id, installed_device_id)
           VALUES ($1, $2)
           ON CONFLICT (task_id, installed_device_id) DO NOTHING`,
          [rows[0].id, installedDeviceId],
        );
      }
      // DEC-030 D1: like every other creation path, the task keeps its saved
      // copy of the client (name, mobile), so its screens read the same values.
      await persistOpenTaskSnapshots(dbClient, Number(rows[0].id), Number(clientId), null, installedDeviceId);
      await dbClient.query('COMMIT');
      return res.status(201).json(rows[0]);
    } catch (error) {
      await dbClient.query('ROLLBACK');
      throw error;
    } finally {
      dbClient.release();
    }
  } catch (err: any) {
    console.error('[telemarketing] service task create error:', err);
    return res.status(500).json({ error: err.message || 'فشل إنشاء المهمة' });
  }
});

export default router;
