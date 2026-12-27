// ============================================================
// visitBooking.ts — Unified visit booking service (DEC-003 + DEC-004)
// ============================================================
// Constitution source:
//   DEC-003 D1  — field_visits is the single entity (no separate moa3id table)
//   DEC-003 D2  — POST /telemarketing/book-visit replaces POST /appointments
//   DEC-003 D3  — origin_type + origin_id required on every field_visit
//   DEC-003 D7  — cascading visit_tasks during in_progress for same client_id
//   DEC-004 D18 — triple booking guard: day_schedule + route_assignments + date >= today
//   DEC-004 D22 — Schedule-from-Expected path uses origin_type = 'expected_followup'
//   DEC-007 D47 — team_responsible_user_id snapshot on field_visit
//
// This module is the SINGLE source of truth for "how a visit gets created".
// /telemarketing/book-visit, /open-tasks/:id/schedule-from-expected, and any
// future origin (manual, emergency_request) all funnel through bookVisit().
//
// Returns a structured result; throws an Error with a `.statusCode` property
// for caller-facing validation failures so route handlers can map cleanly.
// ============================================================

import type { PoolClient } from 'pg';
import { taskStatusLabel } from '@golden-crm/shared';
import pool from '../db.js';
import { resolveTeamZoneIds } from './planningMarketingTargets.js';
import {
  isEmergencyTeam,
  legacyRoleView,
  loadResolvedTeam,
  loadResolvedTeams,
  type ResolvedTeam,
} from './daySchedule.js';
import { refreshVisitType } from './visitClassification.js';
import { loadClosedTeamKeys, pickCurrentTeamKey } from './teamMove.js';
import { holdDayAgainstPlanChanges, refuseNewWorkOnClosedTeam } from './closedTeamGuard.js';
import { resolveAssignmentOwningBranch } from '../policies/routeAssignmentPolicy.js';
import { isCalendarDate, todayInDamascus } from './planningPastDayLock.js';
import { syncContactTargetSiblingItems } from './taskListItemSync.js';
import { CONTACT_GRAIN_INDEX_PREDICATE_SQL } from './planningContactTargetScope.js';

export type VisitOriginType =
  | 'telemarketing'
  | 'expected_followup'
  | 'manual'
  | 'emergency_request'
  | 'system';

export interface BookVisitInput {
  branchId: number;
  clientId: number;
  scheduledDate: string;       // 'YYYY-MM-DD'
  scheduledTime: string;       // e.g. '10:00-12:00'
  teamKey: string;             // 'team_0' | 'solo_0' etc.
  originType: VisitOriginType;
  /** Reference id whose semantics depend on originType (call_log id, hr_user id, …) */
  originId: number | string | null;
  /** Open tasks to attach as visit_tasks. Must all belong to clientId. */
  selectedTasks: Array<{ openTaskId: number; taskType: string }>;
  /** User performing the booking — recorded as created_by / team_responsible_user_id source. */
  performedByUserId: number | null;
  customerSnapshot?: Record<string, unknown> | null;
  telemarketerNotes?: string | null;
  answeredBy?: 'customer' | 'spouse' | 'child' | 'other' | null;
  fieldInstructions?: string | null;
  bookingCallLogId?: string | null;
  /**
   * DEC-034 D8: records the booking call inside this transaction, once every
   * booking check has passed and right before the visit is created; returns
   * the call id, stored on field_visits.booking_call_log_id. A failed booking
   * therefore leaves no «booked» call behind.
   */
  recordCall?: ((db: PoolClient) => Promise<string>) | null;
  /** DEC-034 D3/D8: the water source entered with the booking, saved on the client. */
  clientWaterSource?: string | null;
  /**
   * Telemarketing booking from a call list: close the contact target and mark
   * the list item booked in the SAME transaction that creates the visit, so a
   * failure can never leave a visit without a closed target or vice versa.
   */
  contactTargetClosure?: {
    contactTargetId: number | null;
    taskListId: string | null;
    taskListItemId: string | null;
    /** Several items of the list (direct booking picks one per task). */
    taskListItemIds?: string[] | null;
  } | null;
}

export interface BookVisitResult {
  fieldVisitId: number;
  visitTaskIds: number[];
}

class BookingError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const FIELD_VISIT_SLOT_OCCUPIED_SQL = `fv.status <> 'cancelled'`;
export const FIELD_VISIT_SLOT_CONSTRAINT = 'uq_field_visits_team_slot';
const SLOT_CONFLICT_MESSAGE = 'هذا الموعد محجوز مسبقاً للفريق في نفس الوقت.';

export const INSTANT_VISIT_INSERT_SQL = `
  INSERT INTO field_visits (
    visit_type, visit_family, branch_id, client_id, status,
    scheduled_date, scheduled_time,
    origin_type, origin_id,
    team_snapshot, team_responsible_user_id,
    customer_snapshot, appointment_booked_at, created_by
  ) VALUES (
    'marketing', 'marketing', $1, $2, 'in_progress',
    $3, $4,
    'field_initiated', $5,
    $6::jsonb, $7,
    $8::jsonb, NOW(), $9
  )
  RETURNING id
`;

export function buildInstantVisitInsertParams(input: {
  branchId: number;
  clientId: number;
  scheduledDate: string;
  scheduledTime: string;
  performedByUserId: number;
  teamSnapshotJson: string | null;
  responsibleHrUserId: number | null;
  customerSnapshotJson: string;
}): unknown[] {
  return [
    input.branchId,
    input.clientId,
    input.scheduledDate,
    input.scheduledTime,
    input.performedByUserId, // origin_id per DEC-011 D-FI8
    input.teamSnapshotJson,
    input.responsibleHrUserId,
    input.customerSnapshotJson,
    input.performedByUserId, // created_by: same identity, distinct SQL parameter type
  ];
}

export function mapVisitSlotConflict(error: unknown): unknown {
  const pgError = error as { code?: string; constraint?: string } | null;
  if (pgError?.code === '23505' && pgError.constraint === FIELD_VISIT_SLOT_CONSTRAINT) {
    return new BookingError(409, SLOT_CONFLICT_MESSAGE);
  }
  return error;
}

// ─── D18 triple guard ──────────────────────────────────────────────────────

/**
 * DEC-004 D18: enforce that the visit is being booked into a real planned day.
 * Checks:
 *   1. scheduledDate >= today (local server date).
 *   2. day_schedules row exists for scheduledDate.
 *   3. route_assignments row exists for (date + teamKey).
 *
 * The customer-in-route check is NOT enforced here because the planning service
 * already filters customer eligibility upstream; enforcing it again here would
 * double-block legitimate edge cases (e.g. extraZones added after sync).
 */
export async function assertD18(
  db: PoolClient,
  params: { scheduledDate: string; teamKey: string },
): Promise<void> {
  const todayIso = todayInDamascus();
  if (params.scheduledDate < todayIso) {
    throw new BookingError(
      400,
      `لا يمكن الحجز في تاريخ ماضٍ (${params.scheduledDate}). شرط DEC-004 D18.`,
    );
  }

  const { rows: scheduleRows } = await db.query(
    'SELECT date FROM day_schedules WHERE date = $1 LIMIT 1',
    [params.scheduledDate],
  );
  if (scheduleRows.length === 0) {
    throw new BookingError(
      409,
      `لا يوجد جدول يومي محفوظ لتاريخ ${params.scheduledDate}. اطلب من مدير الفرع حفظ خطة اليوم أولاً (DEC-004 D18).`,
    );
  }

  const assignmentKey = `${params.scheduledDate}_${params.teamKey}`;
  const { rows: assignmentRows } = await db.query(
    'SELECT key FROM route_assignments WHERE key = $1 LIMIT 1',
    [assignmentKey],
  );
  if (assignmentRows.length === 0) {
    throw new BookingError(
      409,
      `لا يوجد توزيع مسارات محفوظ للفريق ${params.teamKey} في تاريخ ${params.scheduledDate} (DEC-004 D18).`,
    );
  }
}

/**
 * The team must belong to the branch the visit is booked in. day_schedules and
 * route_assignments are global (GAP-DS-005), so a team key from the request is
 * otherwise trusted as is; the team's branch is its lead's branch.
 */
export async function assertTeamOfBranch(
  db: PoolClient,
  params: { scheduledDate: string; teamKey: string; branchId: number },
): Promise<void> {
  const teamBranchId = await resolveAssignmentOwningBranch(params.scheduledDate, params.teamKey, db);
  if (teamBranchId == null || teamBranchId !== Number(params.branchId)) {
    throw new BookingError(409, `الفريق ${params.teamKey} لا يتبع فرع الزيارة، فلا يمكن الحجز معه.`);
  }
}

// ─── Task validation ───────────────────────────────────────────────────────

interface TaskRow {
  id: number;
  status: string;
  client_id: number;
  task_type: string;
  task_family: string;
}

const LOCKED_TASK_STATUSES = new Set([
  'scheduled',
  'completed',
  'closed',
  'cancelled',
]);

async function validateSelectedTasks(
  db: PoolClient,
  input: BookVisitInput,
): Promise<Map<number, TaskRow>> {
  if (!input.selectedTasks || input.selectedTasks.length === 0) {
    throw new BookingError(400, 'يجب اختيار مهمة واحدة على الأقل للحجز.');
  }

  const taskIds = input.selectedTasks.map((t) => t.openTaskId);
  const { rows } = await db.query<TaskRow>(
    `SELECT ot.id, ot.status, ot.client_id, ot.task_type,
            COALESCE(ot.task_family, ttc.task_family) AS task_family
       FROM open_tasks ot
       INNER JOIN task_type_config ttc ON ttc.task_type = ot.task_type
      WHERE ot.id = ANY($1::int[])
        AND ttc.is_active = TRUE
      ORDER BY ot.id
      FOR UPDATE OF ot`,
    [taskIds],
  );
  const byId = new Map<number, TaskRow>();
  rows.forEach((r) => byId.set(Number(r.id), r));

  for (const sel of input.selectedTasks) {
    const row = byId.get(sel.openTaskId);
    if (!row) {
      throw new BookingError(
        400,
        `المهمة #${sel.openTaskId} غير موجودة أو نوعها معطّل.`,
      );
    }
    if (Number(row.client_id) !== Number(input.clientId)) {
      throw new BookingError(
        400,
        `المهمة #${sel.openTaskId} لا تخص هذا الزبون.`,
      );
    }
    if (row.task_type !== sel.taskType) {
      throw new BookingError(
        400,
        `نوع المهمة المرسل ("${sel.taskType}") لا يطابق نوع المهمة الفعلي ("${row.task_type}") للمهمة #${sel.openTaskId}.`,
      );
    }
    if (LOCKED_TASK_STATUSES.has(row.status)) {
      throw new BookingError(
        409,
        `لا يمكن حجز موعد — حالة المهمة #${sel.openTaskId} الآن «${taskStatusLabel(row.status)}». حدّث القائمة ثم أعد الحجز.`,
      );
    }
  }
  return byId;
}

// ─── Team snapshot helper (used to fill team_responsible_user_id) ──────────

interface TeamSnapshotInfo {
  teamSnapshot: Record<string, unknown> | null;
  /** DEC-007 D47 / DEC-026 D4: the team lead (supervisor of a standard team, technician of an emergency team). */
  responsibleEmployeeId: number | null;
}

/**
 * Team snapshot stored on the visit. Keeps the legacy role fields its many
 * readers use, plus the typed team (DEC-026): type, lead, field crew, members.
 */
export function buildVisitTeamSnapshot(team: ResolvedTeam): Record<string, unknown> {
  const roles = legacyRoleView(team);
  const snapshot: Record<string, unknown> = {
    teamKey: team.key,
    teamType: team.teamType,
    // Owner decision 2026-12-03: the type's name and slot names as they were
    // at booking, so a later edit of the type does not rename past visits.
    teamTypeName: team.type?.name ?? null,
    slots: team.type?.slots.map(slot => ({ slotKey: slot.slotKey, label: slot.label, slotFunction: slot.slotFunction })) ?? null,
    leadEmployeeId: team.leadEmployeeId,
    fieldEmployeeIds: team.fieldEmployeeIds,
    members: team.members,
    technicianEmployeeId: roles.technician,
    telemarketerEmployeeIds: roles.telemarketers,
  };
  // An emergency snapshot never carried supervisor/trainee keys; keep it so.
  if (!isEmergencyTeam(team)) {
    snapshot.supervisorEmployeeId = roles.supervisor;
    snapshot.traineeEmployeeId = roles.trainee;
  }
  return snapshot;
}

async function loadTeamSnapshot(
  db: PoolClient,
  scheduledDate: string,
  teamKey: string,
): Promise<TeamSnapshotInfo> {
  const team = await loadResolvedTeam(db, scheduledDate, teamKey);
  if (!team) return { teamSnapshot: null, responsibleEmployeeId: null };
  return {
    teamSnapshot: buildVisitTeamSnapshot(team),
    responsibleEmployeeId: team.leadEmployeeId,
  };
}

/** Field crew of a team snapshot (telemarketers do not travel to the visit). */
export function teamSnapshotMemberIds(snapshot: Record<string, any> | null | undefined): number[] {
  if (!snapshot) return [];
  const legacy = ['supervisorEmployeeId', 'technicianEmployeeId', 'traineeEmployeeId']
    .map((key) => snapshot[key]);
  const field = Array.isArray(snapshot.fieldEmployeeIds) ? snapshot.fieldEmployeeIds : [];
  return [...new Set([...field, ...legacy])]
    .filter((id): id is number => Number.isInteger(id) && id > 0);
}

/**
 * The slot is taken when another live visit at the same branch/date/time
 * either holds the same team key, or has any of the same PEOPLE in its
 * effective crew (migration 478 D6: after a «الفريق الرديف» change the key no
 * longer says who is actually busy).
 */
export async function assertTeamSlotAvailable(
  db: PoolClient,
  params: {
    branchId: number;
    scheduledDate: string;
    scheduledTime: string;
    teamKey: string;
    memberEmployeeIds?: number[];
  },
): Promise<void> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT fv.id
       FROM field_visits fv
       LEFT JOIN contact_targets ct ON ct.latest_visit_id = fv.id
      WHERE fv.branch_id = $1
        AND fv.scheduled_date = $2
        AND (
          COALESCE(fv.reassigned_team_snapshot->>'teamKey', fv.team_snapshot->>'teamKey', ct.team_key) = $3
          OR public.field_visit_member_ids(fv.team_snapshot, fv.reassigned_supervisor_id,
               fv.reassigned_technician_id, fv.reassigned_trainee_id, fv.reassigned_team_snapshot
             ) && $5::int[]
        )
        AND substring(COALESCE(fv.scheduled_time, '') from 1 for 5) = substring($4 from 1 for 5)
        AND ${FIELD_VISIT_SLOT_OCCUPIED_SQL}
      LIMIT 1`,
    [params.branchId, params.scheduledDate, params.teamKey, params.scheduledTime, params.memberEmployeeIds ?? []],
  );

  if (rows.length > 0) {
    throw new BookingError(
      409,
      SLOT_CONFLICT_MESSAGE,
    );
  }
}

/** Resolve hr_users.id from an employee_id (DEC-007 D47 needs FK id). */
async function resolveHrUserId(
  db: PoolClient,
  employeeId: number | null,
): Promise<number | null> {
  if (employeeId == null) return null;
  const { rows } = await db.query<{ id: number }>(
    'SELECT id FROM hr_users WHERE employee_id = $1 LIMIT 1',
    [employeeId],
  );
  return rows[0]?.id ?? null;
}

// ─── The unified booking entry point ───────────────────────────────────────

export async function bookVisit(input: BookVisitInput): Promise<BookVisitResult> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');

    // DEC-028: wait for (or hold off) a schedule save or «إنهاء الخطة» of this
    // day before reading it or locking any task row, so every check below
    // reads settled state and cannot deadlock with the close.
    if (!isCalendarDate(input.scheduledDate)) throw new BookingError(400, 'تاريخ الحجز غير صالح.');
    await holdDayAgainstPlanChanges(db, input.scheduledDate, input.teamKey);

    // 1. D18 triple guard
    await assertD18(db, {
      scheduledDate: input.scheduledDate,
      teamKey: input.teamKey,
    });
    await assertTeamOfBranch(db, {
      scheduledDate: input.scheduledDate,
      teamKey: input.teamKey,
      branchId: input.branchId,
    });

    // 2. Validate every selected open_task
    const taskById = await validateSelectedTasks(db, input);

    // DEC-028 D5/D6: a team whose plan ended takes no new visit (emergency excepted).
    const closedRefusal = await refuseNewWorkOnClosedTeam(db, {
      date: input.scheduledDate,
      teamKey: input.teamKey,
      taskTypes: input.selectedTasks.map(selected => taskById.get(selected.openTaskId)?.task_type ?? ''),
    });
    if (closedRefusal) throw new BookingError(409, closedRefusal);

    // 3. Resolve team snapshot + responsible user
    const teamInfo = await loadTeamSnapshot(db, input.scheduledDate, input.teamKey);
    if (!teamInfo.teamSnapshot) throw new BookingError(409, `الفريق ${input.teamKey} لم يعد في جدول هذا اليوم. حدّث الصفحة واختر فريقاً.`);
    const responsibleHrUserId = await resolveHrUserId(db, teamInfo.responsibleEmployeeId);

    await assertTeamSlotAvailable(db, {
      branchId: input.branchId,
      scheduledDate: input.scheduledDate,
      scheduledTime: input.scheduledTime,
      teamKey: input.teamKey,
      memberEmployeeIds: teamSnapshotMemberIds(teamInfo.teamSnapshot),
    });

    // 4. Create the field_visit
    // Compatibility-only legacy column. The authoritative visit_type is
    // recomputed from visit_tasks below; any non-marketing family is service.
    const visitFamily = input.selectedTasks.every(
      (selected) => taskById.get(selected.openTaskId)?.task_family === 'marketing',
    ) ? 'marketing' : 'service';
    const bookingCallLogId = input.recordCall
      ? await input.recordCall(db)
      : input.bookingCallLogId ?? null;

    const { rows: visitRows } = await db.query<{ id: number }>(
      `INSERT INTO field_visits (
         visit_type, visit_family, branch_id, client_id, status,
         scheduled_date, scheduled_time,
         origin_type, origin_id,
         team_snapshot, team_responsible_user_id,
         customer_snapshot,
         appointment_booked_at,
         booked_by_telemarketer_id,
         telemarketer_notes,
         answered_by,
         field_instructions,
         booking_call_log_id,
         created_by
       ) VALUES (
         'marketing', $1, $2, $3, 'scheduled',
         $4, $5,
         $6, $7,
         $8::jsonb, $9,
         $10::jsonb,
         NOW(),
         $11,
         $12,
         $13,
         $14,
         $15,
         $16
       )
       RETURNING id`,
      [
        visitFamily,
        input.branchId,
        input.clientId,
        input.scheduledDate,
        input.scheduledTime,
        input.originType,
        Number.isInteger(Number(input.originId)) ? Number(input.originId) : null,
        teamInfo.teamSnapshot ? JSON.stringify(teamInfo.teamSnapshot) : null,
        responsibleHrUserId,
        input.customerSnapshot ? JSON.stringify(input.customerSnapshot) : null,
        input.performedByUserId,
        input.telemarketerNotes ?? null,
        input.answeredBy ?? null,
        input.fieldInstructions ?? null,
        bookingCallLogId,
        input.performedByUserId,
      ],
    );
    const fieldVisitId = Number(visitRows[0].id);

    // 5. Create one visit_task per selection
    const visitTaskIds: number[] = [];
    for (let i = 0; i < input.selectedTasks.length; i++) {
      const sel = input.selectedTasks[i];
      const taskRow = taskById.get(sel.openTaskId)!;
      const taskFamily = taskRow.task_family;
      const { rows: vtRows } = await db.query<{ id: number }>(
        `INSERT INTO visit_tasks (
           field_visit_id, source_open_task_id,
           task_type, task_family,
           sequence_no, status
         ) VALUES ($1, $2, $3, $4, $5, 'pending')
         RETURNING id`,
        [fieldVisitId, sel.openTaskId, sel.taskType, taskFamily, i + 1],
      );
      visitTaskIds.push(Number(vtRows[0].id));

      // Advance the open_task to scheduled
      await db.query(
        `UPDATE open_tasks
            SET status        = 'scheduled',
                team_snapshot = $1::jsonb,
                assigned_at   = COALESCE(assigned_at, NOW()),
                assigned_by   = COALESCE(assigned_by, $2),
                assigned_via  = COALESCE(assigned_via, $3),
                updated_at    = NOW()
          WHERE id = $4`,
        [
          teamInfo.teamSnapshot ? JSON.stringify(teamInfo.teamSnapshot) : null,
          input.performedByUserId,
          input.originType === 'telemarketing'
            ? 'telemarketing_booking'
            : input.originType === 'expected_followup'
              ? 'manual_override'
              : 'manual_override',
          sel.openTaskId,
        ],
      );

      // Use prior status if it deviates from in_scheduling (audit trail)
      const priorStatus = taskRow.status;
      if (priorStatus && priorStatus !== 'in_scheduling') {
        await db.query(
          `INSERT INTO task_activity_log
             (task_id, event_type, performed_by, role, old_value, new_value, reason)
           VALUES ($1, 'lifecycle_skip', $2, NULL, $3, 'scheduled', $4)`,
          [
            sel.openTaskId,
            input.performedByUserId,
            priorStatus,
            `Booking via ${input.originType} (DEC-003 D2)`,
          ],
        );
      }
    }

    await refreshVisitType(db, fieldVisitId);

    const closure = input.contactTargetClosure;
    if (closure?.contactTargetId != null) {
      // DEC-005 D26 + D23: booking closes the contact target.
      await db.query(
        `UPDATE contact_targets
            SET status              = 'closed',
                closing_reason      = 'booked',
                latest_visit_id     = $1,
                latest_call_outcome = COALESCE(latest_call_outcome, 'booked_marketing_appointment'),
                closed_at           = NOW(),
                updated_at          = NOW()
          WHERE id = $2
            AND branch_id = $3`,
        [fieldVisitId, closure.contactTargetId, input.branchId],
      );
    }
    const closureItemIds = Array.from(new Set([
      ...(closure?.taskListItemId ? [closure.taskListItemId] : []),
      ...(closure?.taskListItemIds ?? []),
    ].map(String).filter(Boolean)));
    if (closure?.taskListId && closureItemIds.length > 0) {
      // Legacy compatibility for the telemarketer workspace. Only this client's
      // items of the list are touched.
      await db.query(
        `UPDATE telemarketing_task_list_items
            SET status = 'booked',
                call_outcome = 'booked_marketing_appointment'
          WHERE task_list_id = $1
            AND id = ANY($2::text[])
            AND entity_type = 'client'
            AND entity_id = $3`,
        [closure.taskListId, closureItemIds, input.clientId],
      );
      // Booking closes the contact target: all of its items are booked with it.
      await syncContactTargetSiblingItems(db, closure.taskListId, closureItemIds);
    }

    const waterSource = typeof input.clientWaterSource === 'string' ? input.clientWaterSource.trim() : '';
    if (waterSource) {
      await db.query(`UPDATE clients SET water_source = $1 WHERE id = $2`, [waterSource, input.clientId]);
    }

    await db.query('COMMIT');
    return { fieldVisitId, visitTaskIds };
  } catch (err) {
    await db.query('ROLLBACK');
    throw mapVisitSlotConflict(err);
  } finally {
    db.release();
  }
}

// ─── DEC-011: Field-Initiated Instant Visit ────────────────────────────────

export interface CreateInstantVisitInput {
  performedByUserId: number;
  clientId: number;
  lat?: number | null;
  lng?: number | null;
  accuracy?: number | null;
  locationMissingReasonId?: number | null;
}

export interface CreateInstantVisitResult {
  fieldVisitId: number;
}

export interface InstantVisitClientOption {
  id: number;
  name: string | null;
  mobile: string | null;
  detailedAddress: string | null;
}

export interface InstantVisitOptionsResult {
  available: true;
  teamKey: string;
  clients: InstantVisitClientOption[];
}

interface InstantVisitContext {
  today: string;
  employeeId: number;
  branchId: number;
  teamKey: string;
  zoneIds: number[];
}

/**
 * DEC-026 D6 (D7 cancelled): the customer's granule (client + location + day)
 * belongs to one team. Another team holds it while its contact target is still
 * live, or closed on a visit that was not cancelled (a booking, or that team's
 * own instant visit). A target closed without a visit (no answer, refusal…)
 * holds nothing, so the instant visit may take the granule over.
 *
 * Shared by the options list and the create guard so both answer alike.
 */
function otherTeamHoldsGranuleSql(p: {
  branch: string; client: string; location: string; date: string; team: string;
}): string {
  return `
    FROM contact_targets held
    LEFT JOIN field_visits held_visit ON held_visit.id = held.latest_visit_id
   WHERE held.branch_id = ${p.branch}
     AND held.target_type = 'client'
     AND held.target_id = ${p.client}
     AND held.work_location_geo_unit_id = ${p.location}
     AND held.date = ${p.date}::date
     AND held.team_key IS NOT NULL
     AND held.team_key <> ${p.team}
     AND (
       held.status IN ('new', 'queued', 'in_call_list', 'contacted', 'booked')
       OR (held.status = 'closed' AND held_visit.id IS NOT NULL AND held_visit.status <> 'cancelled')
     )`;
}

/** Locks the holding row so a parallel booking cannot slip in before the insert. */
export const INSTANT_VISIT_GRANULE_HELD_SQL = `
  SELECT held.id
  ${otherTeamHoldsGranuleSql({ branch: '$1', client: '$2', location: '$3', date: '$4', team: '$5' })}
   LIMIT 1
   FOR UPDATE OF held
`;

export const INSTANT_VISIT_GRANULE_HELD_MESSAGE =
  'هذا الزبون ضمن خطة فريق آخر اليوم، فلا يمكن بدء زيارة فورية له.';

export const INSTANT_VISIT_ELIGIBLE_CLIENTS_SQL = `
  SELECT c.id, c.name, c.mobile, c.detailed_address AS "detailedAddress"
  FROM clients c
  WHERE c.branch_id = $1
    AND c.deleted_at IS NULL
    AND c.is_active = TRUE
    AND COALESCE(c.do_not_contact, FALSE) = FALSE
    AND (c.cooldown_until IS NULL OR c.cooldown_until::date < $2::date)
    AND CASE
      WHEN NULLIF(c.neighborhood::text, '') ~ '^[0-9]+$' THEN c.neighborhood::int
      ELSE NULL
    END = ANY($3::int[])
    AND ($4::text = '' OR c.name ILIKE $5 OR c.mobile ILIKE $5)
    AND NOT EXISTS (
      SELECT 1
      ${otherTeamHoldsGranuleSql({
        branch: '$1',
        client: 'c.id',
        location: `(CASE WHEN NULLIF(c.neighborhood::text, '') ~ '^[0-9]+$' THEN c.neighborhood::int END)`,
        date: '$2',
        team: '$6',
      })}
    )
  ORDER BY c.name ASC NULLS LAST, c.id ASC
  LIMIT 50
`;

/**
 * Find the key of the team the employee goes on visits with today (lead or
 * field slot). After a move (DEC-028 D9) they sit in several teams; the current
 * one is the only team whose plan has not ended.
 */
async function findTeamKeyForUserToday(
  db: PoolClient,
  employeeId: number,
  date: string,
): Promise<string | null> {
  const teams = await loadResolvedTeams(db, date);
  const keys = teams.filter(team => team.fieldEmployeeIds.includes(employeeId)).map(team => team.key);
  if (keys.length <= 1) return keys[0] ?? null;
  const closed = await loadClosedTeamKeys(db, date);
  return pickCurrentTeamKey(keys, closed);
}

async function resolveInstantVisitContext(
  db: PoolClient,
  performedByUserId: number,
): Promise<InstantVisitContext> {
  // Damascus calendar day: the UTC date is still yesterday until 03:00 local.
  const today = todayInDamascus();
  const { rows: userRows } = await db.query(
    `SELECT u.employee_id AS "employeeId", e.branch_id AS "branchId"
       FROM hr_users u
       LEFT JOIN employees e ON e.id = u.employee_id
      WHERE u.id = $1 AND u.is_active = TRUE`,
    [performedByUserId],
  );
  const employeeId = Number(userRows[0]?.employeeId);
  const branchId = Number(userRows[0]?.branchId);
  if (!Number.isInteger(employeeId) || employeeId <= 0) {
    throw new BookingError(403, 'حسابك غير مرتبط بموظف — لا يمكن إنشاء زيارة فورية.');
  }
  if (!Number.isInteger(branchId) || branchId <= 0) {
    throw new BookingError(409, 'تعذّر تحديد فرعك من بيانات الموظف.');
  }

  // DEC-028: settle against a schedule save or «إنهاء الخطة» before reading the day.
  await holdDayAgainstPlanChanges(db, today);
  const teamKey = await findTeamKeyForUserToday(db, employeeId, today);
  if (!teamKey) {
    throw new BookingError(409, 'لا يمكنك بدء زيارة فورية اليوم لأنك غير مدرج ضمن جدول فريق فعّال.');
  }
  await assertD18(db, { scheduledDate: today, teamKey });
  // DEC-028 D5: an instant visit starts empty, so no emergency exception applies.
  const closedRefusal = await refuseNewWorkOnClosedTeam(db, { date: today, teamKey, taskTypes: [] });
  if (closedRefusal) throw new BookingError(409, closedRefusal);
  const zoneIds = await resolveTeamZoneIds(today, teamKey, db);
  if (zoneIds.length === 0) {
    throw new BookingError(409, 'لا توجد مناطق محفوظة لمسار فريقك اليوم — لا يمكن بدء زيارة فورية.');
  }
  return { today, employeeId, branchId, teamKey, zoneIds };
}

/**
 * Operation-specific lookup for DEC-011. It deliberately uses the instant-visit
 * capability instead of clients.view_list and returns only the minimum fields for
 * customers that the create path can accept today.
 */
export async function getInstantVisitOptions(
  performedByUserId: number,
  search = '',
): Promise<InstantVisitOptionsResult> {
  const db = await pool.connect();
  try {
    const context = await resolveInstantVisitContext(db, performedByUserId);
    const normalizedSearch = search.trim().slice(0, 100);
    const { rows } = await db.query<InstantVisitClientOption>(
      INSTANT_VISIT_ELIGIBLE_CLIENTS_SQL,
      [
        context.branchId,
        context.today,
        context.zoneIds,
        normalizedSearch,
        `%${normalizedSearch}%`,
        context.teamKey,
      ],
    );
    return { available: true, teamKey: context.teamKey, clients: rows };
  } finally {
    db.release();
  }
}

/**
 * DEC-011: create an off-plan visit on the spot, already in_progress. The team
 * responsible (supervisor/technician) creates it for a customer in their branch
 * whose neighborhood falls in their route zones today. Starts empty — tasks are
 * added via the pull flow (DEC-010). Hard guards: D18 (day+route exist), branch,
 * zone membership, and cooldown/do_not_contact (BLOCK). Also creates+closes a
 * contact_target so daily-contact reporting stays coherent.
 */
export async function createInstantVisit(input: CreateInstantVisitInput): Promise<CreateInstantVisitResult> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const now = new Date();
    const { today, branchId, teamKey, zoneIds } = await resolveInstantVisitContext(db, input.performedByUserId);

    // 4. Team snapshot + responsible user.
    const teamInfo = await loadTeamSnapshot(db, today, teamKey);
    if (!teamInfo.teamSnapshot) throw new BookingError(409, "فريقك لم يعد في جدول اليوم، فلا يمكن بدء زيارة فورية.");
    const responsibleHrUserId = await resolveHrUserId(db, teamInfo.responsibleEmployeeId);

    // 5. Client guards: exists, active, same branch.
    const { rows: clientRows } = await db.query(
      `SELECT id, name, mobile, detailed_address, branch_id, neighborhood, water_source,
              cooldown_until, do_not_contact, is_active, deleted_at
         FROM clients WHERE id = $1 LIMIT 1`,
      [input.clientId],
    );
    const client = clientRows[0];
    if (!client || client.deleted_at != null || client.is_active === false) {
      throw new BookingError(404, 'الزبون غير موجود أو غير نشط.');
    }
    if (Number(client.branch_id) !== branchId) {
      throw new BookingError(403, 'هذا الزبون ليس ضمن فرعك (DEC-011).');
    }

    // 6. Cooldown / do_not_contact — BLOCK (DEC-005, no field override).
    if (client.do_not_contact === true) {
      throw new BookingError(409, 'الزبون مُعلَّم «عدم التواصل» — لا يمكن إنشاء زيارة.');
    }
    if (client.cooldown_until != null) {
      const cd = new Date(client.cooldown_until).toISOString().slice(0, 10);
      if (cd >= today) {
        throw new BookingError(409, `الزبون ضمن فترة تهدئة حتى ${cd} — لا يمكن إنشاء زيارة فورية (DEC-005).`);
      }
    }

    // 7. Zone guard: client's neighborhood must be in the team's route zones today.
    const neighborhood = Number(client.neighborhood);
    if (!Number.isInteger(neighborhood) || neighborhood <= 0) {
      throw new BookingError(409, 'الزبون بلا منطقة محدّدة — لا يمكن التحقق من نطاق فريقك.');
    }
    if (!zoneIds.includes(neighborhood)) {
      throw new BookingError(403, 'منطقة الزبون ليست ضمن مسار فريقك اليوم (DEC-011).');
    }

    // 7b. DEC-026 D6: never take a granule another team still holds today —
    // the upsert below would otherwise move its contact target to this team.
    const { rows: heldRows } = await db.query(
      INSTANT_VISIT_GRANULE_HELD_SQL,
      [branchId, input.clientId, neighborhood, today, teamKey],
    );
    if (heldRows.length > 0) {
      throw new BookingError(409, INSTANT_VISIT_GRANULE_HELD_MESSAGE);
    }

    // 8. GPS / location_missing (DEC-004 D17).
    const lat = input.lat != null ? Number(input.lat) : null;
    const lng = input.lng != null ? Number(input.lng) : null;
    const accuracy = input.accuracy != null ? Number(input.accuracy) : null;
    const locationMissing = lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng);
    const locationMissingReasonId = Number(input.locationMissingReasonId) || null;
    if (locationMissing && !locationMissingReasonId) {
      throw new BookingError(400, 'GPS غير متاح — يجب اختيار سبب (locationMissingReasonId).');
    }

    // 9. Reserve the current minute and create the field_visit already in_progress.
    const timeSlot = now.toTimeString().slice(0, 5);
    await assertTeamSlotAvailable(db, {
      branchId,
      scheduledDate: today,
      scheduledTime: timeSlot,
      teamKey,
      memberEmployeeIds: teamSnapshotMemberIds(teamInfo.teamSnapshot),
    });

    const customerSnapshot = {
      name: client.name,
      address: client.detailed_address,
      mobile: client.mobile,
      teamKey,
      waterSource: client.water_source,
      fieldInitiated: true,
    };
    const { rows: visitRows } = await db.query(
      INSTANT_VISIT_INSERT_SQL,
      buildInstantVisitInsertParams({
        branchId,
        clientId: input.clientId,
        scheduledDate: today,
        scheduledTime: timeSlot,
        performedByUserId: input.performedByUserId,
        teamSnapshotJson: teamInfo.teamSnapshot ? JSON.stringify(teamInfo.teamSnapshot) : null,
        responsibleHrUserId,
        customerSnapshotJson: JSON.stringify(customerSnapshot),
      }),
    );
    const fieldVisitId = Number(visitRows[0].id);

    // 10. Start geo log (mirrors POST /:id/start).
    await db.query(
      `INSERT INTO visit_geo_logs (visit_id, actual_start_time, actual_start_lat, actual_start_lng,
         actual_start_accuracy, location_missing, location_missing_reason, started_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())`,
      [
        fieldVisitId,
        now,
        locationMissing ? null : lat,
        locationMissing ? null : lng,
        accuracy && Number.isFinite(accuracy) ? Math.round(accuracy) : null,
        locationMissing,
        locationMissing ? locationMissingReasonId : null,
        input.performedByUserId,
      ],
    );

    // 11. Create + close the contact_target (DEC-005 / D23 reporting coherence).
    await db.query(
      `INSERT INTO contact_targets (
         branch_id, target_type, target_id, target_stage, visit_type,
         source_type, source_id, supervisor_hr_user_id, zone_id, status,
         date, team_key, work_location_geo_unit_id,
         closing_reason, closed_by, closed_at, latest_visit_id
       )
       VALUES ($1, 'client', $2, 'lead', 'marketing', 'lead', $2, $3, $4, 'closed',
               $5::date, $6, $4, 'field_initiated_visit', $7, NOW(), $8)
       ON CONFLICT (branch_id, target_type, target_id, work_location_geo_unit_id, date)
       WHERE ${CONTACT_GRAIN_INDEX_PREDICATE_SQL}
       DO UPDATE SET
         status = 'closed',
         closing_reason = 'field_initiated_visit',
         closed_by = EXCLUDED.closed_by,
         closed_at = NOW(),
         latest_visit_id = EXCLUDED.latest_visit_id,
         team_key = EXCLUDED.team_key,
         updated_at = NOW()`,
      [
        branchId,
        input.clientId,
        responsibleHrUserId,
        neighborhood,
        today,
        teamKey,
        input.performedByUserId,
        fieldVisitId,
      ],
    );

    await db.query('COMMIT');
    return { fieldVisitId };
  } catch (err) {
    await db.query('ROLLBACK');
    throw mapVisitSlotConflict(err);
  } finally {
    db.release();
  }
}

export { BookingError };
