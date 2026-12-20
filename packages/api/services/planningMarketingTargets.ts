import pool from '../db.js';
import { resolveTeamPlanningScopeForTeam } from './teamPlanningScope.js';
import { TEAM_KEY_PATTERN, loadResolvedTeam } from './daySchedule.js';
import { applyTeamCapability, grainKey, type BlockedGrain } from './teamCapability.js';
import {
  buildPlanningContactContextAvailablePredicate,
  buildPlanningTaskExcludedPredicate,
  buildPlanningTaskAvailablePredicate,
  buildRefusalDeferralClearPredicate,
} from './planningContactTargetScope.js';
import { normalizeStationOrder, type CustomerOwnership } from '@golden-crm/shared';
import {
  buildClientLifecycleStatusSql,
  buildCustomerOwnershipSelectColumns,
  buildCustomerOwnershipSql,
  eligiblePersonalOwnerCondition,
  mapCustomerOwnership,
} from './customerOwnership.js';

type Queryable = Pick<typeof pool, 'query'>;

/**
 * PostgreSQL DATE values are parsed as local-midnight Date objects by the
 * project DB adapter. Using toISOString() would move a Damascus date to the
 * previous UTC day, so preserve the local calendar components instead.
 */
export function normalizePlanningDateOnly(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const year = String(value.getFullYear()).padStart(4, '0');
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  if (typeof value === 'string') {
    return value.trim().match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
  }
  return null;
}

function normalizePlanningTimestamp(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  return typeof value === 'string' ? value : String(value ?? '');
}

export function planningBranchOwnerLabel(branchName: unknown): string {
  if (typeof branchName !== 'string' || !branchName.trim()) return 'الشركة';
  const normalized = branchName.trim().replace(/^(?:فرع\s+)+/u, '');
  return normalized ? `فرع ${normalized}` : 'الشركة';
}

type RouteCompositionInput = {
  routeId: number;
  startIdx: number;
  endIdx: number;
  direction: 'forward' | 'reverse';
};

export interface PlanningLead {
  id: number;
  firstName: string;
  fatherName: string | null;
  lastName: string | null;
  nickname: string | null;
  name: string;
  mobile: string | null;
  contacts: any;
  governorate: string | null;
  district: string | null;
  neighborhood: string | null;
  detailedAddress: string | null;
  gpsCoordinates: any;
  gender: string | null;
  nationalId: string | null;
  birthDate: string | null;
  occupation: string | null;
  spouseOccupation: string | null;
  dataQuality: string | null;
  waterSource: string | null;
  notes: string | null;
  rating: string | null;
  sourceChannel: string | null;
  referrerType: string | null;
  referrerId: number | null;
  referrerName: string | null;
  referralNotes: string | null;
  referrers: any;
  referralEntityId: number | null;
  referralDate: string | null;
  referralReason: string | null;
  referralSheetId: number | null;
  referralAddressText: string | null;
  createdAt: string;
  isCandidate: boolean;
  targetClient: boolean | null;
  candidateStatus: string | null;
  branchId: number;
  branchName: string;
  contactTargetId: number | null;
  contactTargetStatus: string | null;
  latestCallOutcome: string | null;
  latestAppointment: any;
  dailyTaskListItemId: number | null;
  dailyTaskListId: number | null;
  dailyItemStatus: string | null;
  dailyCallOutcome: string | null;
  queuedInCurrentTeamToday: boolean;
  queuedInAnotherTeamToday: boolean | null;
  queuedTeamKeyToday: string | null;
  assignments: any;
  openTaskId: number | null;
  openTaskType: string | null;
  openTaskFamily: string | null;
  openTaskReason: string | null;
  openTaskStatus: string | null;
  openTaskDueDate: string | null;
  openTaskPriority: string | null;
  openTaskNotes: string | null;
  ownership: CustomerOwnership;
}

export type PlanningMarketingTargetsResponse = {
  teamKey: string;
  leads: PlanningLead[];
  candidates: [];
  countsByZone: { zoneId: number; count: number }[];
  counts: {
    leads: number;
    candidates: number;
    total: number;
  };
  zoneIds: number[];
  targetStationsCount: number;
  hasSupervisor: boolean;
  supervisorEmployeeId: number | null;
  supervisorHrUserId: number | null;
  technicianEmployeeId?: number | null;
  technicianHrUserId?: number | null;
  companyHrUserIds?: number[];
  actorHrUserIds?: number[];
  /** DEC-026 D6: grains left whole to a team that can do every task. */
  capabilityBlocked?: CapabilityBlockedSummary;
  reason: string | null;
};

function parsePositiveInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegativeInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function normalizeRoutes(value: unknown): RouteCompositionInput[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((route: any) => {
    const routeId = parsePositiveInteger(route?.routeId);
    const startIdx = parseNonNegativeInteger(route?.startIdx);
    const endIdx = parseNonNegativeInteger(route?.endIdx);
    const direction = route?.direction === 'reverse' ? 'reverse' : route?.direction === 'forward' ? 'forward' : null;

    if (routeId == null || startIdx == null || endIdx == null || direction == null || startIdx > endIdx) {
      return [];
    }

    return [{ routeId, startIdx, endIdx, direction }];
  });
}

function normalizeExtraZones(value: unknown): number[] {
  if (!Array.isArray(value)) return [];

  return value
    .map(parsePositiveInteger)
    .filter((zoneId): zoneId is number => zoneId != null);
}

function buildEmptyResponse(params: {
  teamKey: string;
  reason: string;
  supervisorEmployeeId?: number | null;
  supervisorHrUserId?: number | null;
  technicianEmployeeId?: number | null;
  technicianHrUserId?: number | null;
  companyHrUserIds?: number[];
  actorHrUserIds?: number[];
  zoneIds?: number[];
}): PlanningMarketingTargetsResponse {
  const zoneIds = params.zoneIds ?? [];

  return {
    teamKey: params.teamKey,
    leads: [],
    candidates: [],
    countsByZone: zoneIds.map(zoneId => ({ zoneId, count: 0 })),
    counts: {
      leads: 0,
      candidates: 0,
      total: 0,
    },
    zoneIds,
    targetStationsCount: zoneIds.length,
    hasSupervisor: params.supervisorEmployeeId != null,
    supervisorEmployeeId: params.supervisorEmployeeId ?? null,
    supervisorHrUserId: params.supervisorHrUserId ?? null,
    technicianEmployeeId: params.technicianEmployeeId ?? null,
    technicianHrUserId: params.technicianHrUserId ?? null,
    companyHrUserIds: params.companyHrUserIds ?? [],
    actorHrUserIds: params.actorHrUserIds ?? [],
    reason: params.reason,
  };
}

/**
 * SQL fragment that filters open_tasks by:
 *   - status IN ('open', 'needs_follow_up')  ← قيد الانتظار (RA-R001)
 *   - task type is active in task_type_config
 *   - within planning window N (derived per scheduling_pattern):
 *       immediate                       → always eligible
 *       short_window / long_window      → due_date IS NULL OR due_date <= today + N
 *       expected_window                 → expected_date IS NULL OR expected_date <= today + N
 *
 * Caller must JOIN open_tasks (aliased as otAlias) with task_type_config (aliased as ttcAlias).
 */
export type PlanningTargetsMode = 'planning' | 'assigned';

export function buildOpenTaskEligibilityPredicate(
  otAlias: string,
  ttcAlias: string,
  mode: PlanningTargetsMode,
  // DEC-009 لبنة 2 / R-3 — the N-window must anchor on the PLANNING day D, not on
  // CURRENT_DATE (planning today for tomorrow's execution). Callers pass their date
  // placeholder (e.g. '$4::date'); default keeps legacy behavior for callers without one.
  dateExpr: string = 'CURRENT_DATE',
): string {
  const statusClause = mode === 'assigned'
    ? `${otAlias}.status = 'assigned'`
    : `${otAlias}.status IN ('open', 'needs_follow_up')`;

  if (mode === 'assigned') {
    return `
      ${statusClause}
      AND ${ttcAlias}.is_active = TRUE
    `;
  }

  // DEC-006 D36: needs_follow_up tasks are driven by expected_date, not due_date.
  // The intent is a visit ON the promised date, called one day before it. When
  // the anchor is the execution day D (today plans tomorrow, DEC-009 لبنة 2) the
  // call already happens on D-1, so the task belongs to the plan for D >= E:
  // `expected_date <= D`. Adding another day here would put it in the plan for
  // E-1 — a visit one day before the promise. Only the legacy CURRENT_DATE
  // anchor (the call day) keeps the one-day lead. The configured planning
  // window applies only to fresh/open tasks.
  const followUpLead = dateExpr === 'CURRENT_DATE' ? " + INTERVAL '1 day'" : '';
  return `
    ${statusClause}
    AND ${ttcAlias}.is_active = TRUE
    AND (
      (${otAlias}.status = 'open' AND ${ttcAlias}.scheduling_pattern = 'immediate')
      OR (
        ${otAlias}.status = 'needs_follow_up'
        AND (
          ${otAlias}.expected_date IS NULL
          OR ${otAlias}.expected_date <= ${dateExpr}${followUpLead}
        )
      )
      OR (
        ${otAlias}.status = 'open'
        AND
        ${ttcAlias}.window_basis = 'due_date'
        AND (
          ${otAlias}.due_date IS NULL
          OR ${otAlias}.due_date <= ${dateExpr} + (${ttcAlias}.planning_window_days::text || ' days')::INTERVAL
        )
      )
      OR (
        ${otAlias}.status = 'open'
        AND
        ${ttcAlias}.window_basis = 'expected_date'
        AND (
          ${otAlias}.expected_date IS NULL
          OR ${otAlias}.expected_date <= ${dateExpr} + (${ttcAlias}.planning_window_days::text || ' days')::INTERVAL
        )
      )
    )
  `;
}

// DEC-009 لبنة 4 / R-2 — single ownership model, uniform across the three queries.
// A client is in a team's ownership scope when ANY of:
//   1. the client is a post-sale customer (lifecycle OP/FOP) → company-owned,
//      regardless of any lingering personal assignment (lbnah 4);
//   2. the client has NO active personal owner → company-owned (branch default);
//   3. the client is personally assigned to one of the team's actors (supervisor/technician).
// Replaces the old assignment-only predicate so the manager's count (#1) matches
// what actually gets assigned (#2/#3).
function buildOwnershipScopePredicate(clientAlias: string, actorParam = '$3'): string {
  const lifecycle = buildClientLifecycleStatusSql(clientAlias);
  return `
    (
      (${lifecycle}) IN ('OP', 'FOP')
      OR NOT EXISTS (
        SELECT 1
        FROM client_assignments ca_own
        JOIN hr_users u_own ON u_own.id = ca_own.hr_user_id
        LEFT JOIN roles r_own ON r_own.id = u_own.role_id
        LEFT JOIN employees e_own ON e_own.id = u_own.employee_id
        WHERE ca_own.client_id = ${clientAlias}.id
          AND ${eligiblePersonalOwnerCondition('u_own', 'r_own', 'e_own')}
      )
      OR (cardinality(${actorParam}::int[]) > 0 AND EXISTS (
        SELECT 1
        FROM client_assignments ca_team
        JOIN hr_users u_team ON u_team.id = ca_team.hr_user_id
        LEFT JOIN roles r_team ON r_team.id = u_team.role_id
        LEFT JOIN employees e_team ON e_team.id = u_team.employee_id
        WHERE ca_team.client_id = ${clientAlias}.id
          AND ca_team.hr_user_id = ANY(${actorParam}::int[])
          AND ${eligiblePersonalOwnerCondition('u_team', 'r_team', 'e_team')}
      ))
    )
  `;
}

/**
 * DEC-011: resolve the geo-unit zone ids covered by a team's route assignment on
 * a given day. Reuses the same routes+extra_zones → zone resolution the planning
 * targets use, so the field-initiated instant-visit zone guard matches exactly
 * what planning considers "this team's area today". Returns [] when no assignment.
 */
export async function resolveTeamZoneIds(
  date: string,
  teamKey: string,
  db: Queryable = pool,
): Promise<number[]> {
  const assignmentKey = `${date}_${teamKey}`;
  const { rows } = await db.query(
    'SELECT routes, extra_zones AS "extraZones" FROM route_assignments WHERE key = $1',
    [assignmentKey],
  );
  if (!rows[0]) return [];
  const routes = normalizeRoutes(rows[0].routes);
  const extraZones = normalizeExtraZones(rows[0].extraZones);
  return buildZoneIds(routes, extraZones, db);
}

/**
 * DEC-035 D1: the team's stations for a day in the order the planner saved
 * (route_assignments.station_order), cleaned against the day's actual stations
 * by the planner screen's own rule (normalizeStationOrder). Every reader that
 * orders by station reads from here; resolveTeamZoneIds stays the station SET
 * (eligibility, booking) and is unchanged. [] when the day has no assignment.
 */
export async function resolveTeamStationOrder(
  date: string,
  teamKey: string,
  db: Queryable = pool,
): Promise<number[]> {
  const { rows } = await db.query(
    'SELECT routes, extra_zones AS "extraZones", station_order AS "stationOrder" FROM route_assignments WHERE key = $1',
    [`${date}_${teamKey}`],
  );
  if (!rows[0]) return [];
  const zoneIds = await buildZoneIds(normalizeRoutes(rows[0].routes), normalizeExtraZones(rows[0].extraZones), db);
  return normalizeStationOrder(normalizeSavedStationOrder(rows[0].stationOrder), zoneIds);
}

/** station_order as saved (jsonb array of ids); anything else counts as no order. */
function normalizeSavedStationOrder(value: unknown): number[] {
  const parsed = typeof value === 'string' ? (() => { try { return JSON.parse(value); } catch { return null; } })() : value;
  return Array.isArray(parsed) ? parsed.map(Number).filter(id => Number.isInteger(id) && id > 0) : [];
}

/**
 * DEC-009 لبنة 8 (freeze/append-only): resolve the geo-unit zone set covered by a
 * raw route_assignment payload (routes + extra_zones) BEFORE it is persisted. Used
 * by the route-assignment save guard to compare the proposed coverage against the
 * already-generated coverage and reject any zone removal (additions only).
 */
export async function resolveZoneIdsForAssignment(
  routes: unknown,
  extraZones: unknown,
  db: Queryable = pool,
): Promise<number[]> {
  return buildZoneIds(normalizeRoutes(routes), normalizeExtraZones(extraZones), db);
}

async function buildZoneIds(
  routes: RouteCompositionInput[],
  extraZones: number[],
  db: Queryable = pool,
): Promise<number[]> {
  const zoneIds = new Set<number>();
  const routeIds = Array.from(new Set(routes.map(route => route.routeId)));

  if (routeIds.length > 0) {
    const { rows } = await db.query(
      `
        SELECT
          route_id AS "routeId",
          geo_unit_id AS "geoUnitId",
          point_order AS "order"
        FROM route_points
        WHERE route_id = ANY($1::int[])
        ORDER BY route_id, point_order
      `,
      [routeIds],
    );

    const pointsByRoute = new Map<number, { geoUnitId: number; order: number }[]>();
    rows.forEach((row: any) => {
      const routeId = Number(row.routeId);
      const points = pointsByRoute.get(routeId) ?? [];
      points.push({ geoUnitId: Number(row.geoUnitId), order: Number(row.order) });
      pointsByRoute.set(routeId, points);
    });

    routes.forEach(route => {
      const points = (pointsByRoute.get(route.routeId) ?? []).sort((a, b) => a.order - b.order);
      let slice = points.slice(route.startIdx, route.endIdx + 1);
      if (route.direction === 'reverse') {
        slice = slice.reverse();
      }
      slice.forEach(point => {
        if (Number.isInteger(point.geoUnitId) && point.geoUnitId > 0) {
          zoneIds.add(point.geoUnitId);
        }
      });
    });
  }

  extraZones.forEach(zoneId => zoneIds.add(zoneId));
  return Array.from(zoneIds);
}

// DEC-009 لبنة 10 / R-10 — the team's department gate for DEVICE tasks.
// Resolves the team lead's department device authorization (DEC-026 D4: the
// lead is the responsible person, a technician lead included):
//   restricted = false → the department serves no specific devices (empty
//     device_model_ids) → planning fallback = ALL branch devices (no narrowing).
//     NOTE: this intentionally differs from deviceScopeService's visibility
//     surface, where an empty department authorizes nothing.
//   restricted = true  → only the listed device_model_ids are in scope.
async function resolveLeadDeviceScope(
  leadHrUserId: number | null,
  db: Queryable = pool,
): Promise<{ restricted: boolean; modelIds: number[] }> {
  if (leadHrUserId == null) return { restricted: false, modelIds: [] };
  const { rows } = await db.query(
    `SELECT (
       SELECT array_agg(v::int)
       FROM jsonb_array_elements_text(COALESCE(d.device_model_ids, '[]'::jsonb)) AS v
     ) AS ids
     FROM departments d
     JOIN employees e ON e.department_id = d.id
     JOIN hr_users u ON u.employee_id = e.id
     WHERE u.id = $1
     LIMIT 1`,
    [leadHrUserId],
  );
  const ids = rows[0]?.ids ?? null;
  if (!ids || ids.length === 0) return { restricted: false, modelIds: [] };
  return { restricted: true, modelIds: ids };
}

/**
 * DEC-009 R-10 department gate as a task-level predicate, for queries that pick
 * a client's task through a LATERAL (the per-station counts and lead list).
 * Mirrors getPlanningWorkScope exactly: client-basis tasks always pass; device/
 * contract tasks pass when the department is unrestricted, the task has no
 * device / the device has no model, or the model is one the department serves.
 * Without it the counts showed customers the assignment would never give the team.
 */
// «العملاء المحتملون» = every customer of the team's day, not only the ones still
// waiting: tasks the team already moved past assignment for THIS day stay counted,
// exactly as getPlanningWorkScope keeps them (same statuses, same team + date).
const TEAM_DAY_IN_PROGRESS_STATUSES_SQL = `'in_scheduling', 'scheduled', 'waiting_execution', 'in_execution', 'ended'`;
const TEAM_DAY_IN_PROGRESS_COMMENT = 'already progressed by this team for this day (scheduling → ended) — still part of the day';

function buildDeviceGatePredicate(taskAlias: string, configAlias: string, restrictedParam: string, modelIdsParam: string): string {
  return `(
    COALESCE(${configAlias}.location_basis, 'client') = 'client'
    OR ${restrictedParam}::boolean = FALSE
    OR NOT EXISTS (
      SELECT 1
        FROM installed_devices gate_device
       WHERE gate_device.id = ${taskAlias}.device_id
         AND gate_device.device_model_id IS NOT NULL
         AND NOT (gate_device.device_model_id = ANY(${modelIdsParam}::int[]))
    )
  )`;
}

export async function getPlanningMarketingTargets(params: {
  date: string;
  teamKey: string;
  branchId: number;
  mode?: PlanningTargetsMode;
  /** Skip the full lead list and return only the per-station counts. The
   *  route assigner shows counts only, and the lead query is ~96% of the cost
   *  (measured ~24s vs ~0.9s for the counts on the dev dataset). */
  countsOnly?: boolean;
}): Promise<PlanningMarketingTargetsResponse> {
  const { date, teamKey, branchId, mode = 'planning', countsOnly = false } = params;
  if (!TEAM_KEY_PATTERN.test(teamKey)) {
    throw new Error('teamKey must be team_X or solo_X');
  }

  // DEF-044: an emergency team is counted like any other team; its type's
  // allowed task types (applyTeamCapability) decide what it takes.
  const team = await loadResolvedTeam(pool, date, teamKey);
  if (!team) {
    return buildEmptyResponse({ teamKey, reason: 'TEAM_NOT_FOUND' });
  }

  const scope = await resolveTeamPlanningScopeForTeam(team, branchId);

  // One owner set for count (#1) and assignment (#2): the team's owning
  // members (DEC-026 D4: lead + owning field slots) + company accounts.
  // Caller slots are not owners (PL-R014), so a client personally owned by a
  // telemarketer is neither counted nor assigned.
  const {
    supervisorEmployeeId,
    supervisorHrUserId,
    technicianEmployeeId,
    technicianHrUserId,
    companyHrUserIds,
    actorHrUserIds,
  } = scope;
  const assignmentKey = `${date}_${teamKey}`;
  const { rows: assignmentRows } = await pool.query(
    'SELECT routes, extra_zones AS "extraZones" FROM route_assignments WHERE key = $1',
    [assignmentKey],
  );

  if (!assignmentRows[0]) {
    return buildEmptyResponse({
      teamKey,
      reason: 'ROUTE_ASSIGNMENT_NOT_FOUND',
      supervisorEmployeeId,
      supervisorHrUserId,
      technicianEmployeeId,
      technicianHrUserId,
      companyHrUserIds,
      actorHrUserIds,
    });
  }

  const routes = normalizeRoutes(assignmentRows[0].routes);
  const extraZones = normalizeExtraZones(assignmentRows[0].extraZones);
  const zoneIds = await buildZoneIds(routes, extraZones);
  // Same department device gate the assignment (getPlanningWorkScope) applies.
  const deviceScope = await resolveLeadDeviceScope(scope.leadHrUserId);

  if (zoneIds.length === 0) {
    return buildEmptyResponse({
      teamKey,
      reason: 'NO_TARGET_STATIONS',
      supervisorEmployeeId,
      supervisorHrUserId,
      technicianEmployeeId,
      technicianHrUserId,
      companyHrUserIds,
      actorHrUserIds,
      zoneIds,
    });
  }

  // ── Load calculation per zone ─────────────────────────────────────────────
  // Effective zone depends on location_basis (§PL-R008 / §PC-G001 resolution):
  //   'client'            → clients.neighborhood
  //   'device'/'contract' → open_tasks.device_id → installed_devices.installation_geo_unit_id
  //
  // Task eligibility includes BOTH:
  //   1. Waiting tasks (open/needs_follow_up) that pass the N-window check
  //   2. Already-assigned tasks for THIS team/date (post-sync idempotency fix)
  //   This prevents the zone count from dropping to 0 after syncAssignedTasks runs.
  // Unit = the planning grain (client + effective work location + D), PL-R008.
  // Task-driven like the assignment query (#2): every eligible task contributes
  // its own location, so a client with work at two locations counts once in
  // EACH zone, and no task is hidden behind a "newest task per client" pick.
  // Filters mirror #2: client active/not deleted, block conditions, unfinished
  // visit, department gate, grain held by another team, ownership scope.
  // DEC-026: the rows come back per task so the capability rule (D5/D6)
  // runs exactly as in #2 before counting.
  const { rows: countTaskRows } = await pool.query(
    `
      SELECT
        effective_zone AS "zoneId",
        client_id AS "clientId",
        task_type AS "taskType",
        committed_to_team AS "committedToTeam"
      FROM (
        SELECT
          ot.client_id,
          ot.task_type,
          (ot.assigned_team_key = $5 AND ot.assigned_for_date = $4::date) AS committed_to_team,
          CASE
            WHEN ttc.location_basis IN ('contract', 'device')
              THEN inst.installation_geo_unit_id
            -- DEC-009 لبنة 5 — deepest available level: neighborhood, else district.
            ELSE COALESCE(c.neighborhood, c.district)
          END AS effective_zone
        FROM open_tasks ot
        INNER JOIN task_type_config ttc ON ttc.task_type = ot.task_type
        INNER JOIN clients c ON c.id = ot.client_id
        -- DEC-005 D27: device-basis tasks resolve through the task's own
        -- installed_device, never "latest device for customer".
        LEFT JOIN installed_devices inst
          ON inst.id = ot.device_id
         AND ttc.location_basis IN ('contract', 'device')
        WHERE ot.branch_id = $1
          AND ${buildDeviceGatePredicate('ot', 'ttc', '$6', '$7')}
          AND (
            -- Branch 1: unsynced — still in waiting phase
            ${buildOpenTaskEligibilityPredicate('ot', 'ttc', 'planning', '$4::date')}
            -- Branch 2: already synced to this team for D — still unprocessed
            OR (
              ot.status = 'assigned'
              AND ot.assigned_team_key = $5
              AND ot.assigned_for_date = $4::date
              AND ttc.is_active = TRUE
            )
            -- Branch 3: ${TEAM_DAY_IN_PROGRESS_COMMENT}
            OR (
              ot.status IN (${TEAM_DAY_IN_PROGRESS_STATUSES_SQL})
              AND ot.assigned_team_key = $5
              AND ot.assigned_for_date = $4::date
            )
          )
          AND ${buildPlanningTaskAvailablePredicate('ot', '$5', '$4')}
          AND ${buildPlanningContactContextAvailablePredicate('ot', 'ttc', 'inst', '$5', '$4')}
          AND (c.is_active IS NULL OR c.is_active = TRUE)
          AND c.deleted_at IS NULL
          AND c.do_not_contact = FALSE
          AND (c.cooldown_until IS NULL OR c.cooldown_until < $4::date)
          AND NOT EXISTS (
            SELECT 1
            FROM visit_tasks vt_uf
            JOIN field_visits fv_uf ON fv_uf.id = vt_uf.field_visit_id
            WHERE vt_uf.source_open_task_id = ot.id
              AND fv_uf.status IN ('scheduled', 'in_progress', 'ended', 'not_completed')
              AND fv_uf.scheduled_date < $4::date
          )
          AND ${buildOwnershipScopePredicate('c')}
      ) sub
      WHERE effective_zone = ANY($2::int[])
    `,
    [branchId, zoneIds, actorHrUserIds, date, teamKey, deviceScope.restricted, deviceScope.modelIds],
  );

  const capability = applyTeamCapability(countTaskRows as any[], team.allowedTaskTypes, (r: any) => ({
    clientId: Number(r.clientId),
    zoneId: r.zoneId == null ? null : Number(r.zoneId),
    taskType: String(r.taskType),
    committedToTeam: r.committedToTeam === true,
    excluded: false,
  }));
  const capabilityBlocked = summarizeBlocked(capability.blockedGrains);
  const countedGrains = new Set((countTaskRows as any[]).map(r => grainKey(Number(r.clientId), r.zoneId == null ? null : Number(r.zoneId))));
  const capableGrains = new Set<string>();
  const clientsByZone = new Map<number, Set<number>>();
  for (const row of capability.kept as any[]) {
    const zoneId = Number(row.zoneId);
    const clientId = Number(row.clientId);
    capableGrains.add(grainKey(clientId, zoneId));
    let clients = clientsByZone.get(zoneId);
    if (!clients) clientsByZone.set(zoneId, (clients = new Set()));
    clients.add(clientId);
  }
  const countsByZoneMap = new Map<number, number>();
  clientsByZone.forEach((clients, zoneId) => countsByZoneMap.set(zoneId, clients.size));
  const countsByZone = zoneIds.map(zoneId => ({
    zoneId,
    count: countsByZoneMap.get(zoneId) ?? 0,
  }));

  if (countsOnly) {
    // Each zone counts its (client + location) grains, so the sum is the number
    // of contact grains — a client with work at two locations counts twice.
    const total = countsByZone.reduce((sum, entry) => sum + entry.count, 0);
    return {
      teamKey,
      leads: [],
      candidates: [],
      countsByZone,
      counts: { leads: total, candidates: 0, total },
      zoneIds,
      targetStationsCount: zoneIds.length,
      hasSupervisor: supervisorEmployeeId != null,
      supervisorEmployeeId,
      supervisorHrUserId,
      technicianEmployeeId,
      technicianHrUserId,
      companyHrUserIds,
      actorHrUserIds,
      capabilityBlocked,
      reason: null,
    };
  }

  const { rows: leadRows } = await pool.query(
    `
      SELECT
        c.id,
        c.first_name AS "firstName",
        c.father_name AS "fatherName",
        c.last_name AS "lastName",
        c.nickname,
        c.name,
        c.mobile,
        c.contacts,
        c.governorate,
        c.district,
        c.neighborhood,
        CASE
          WHEN ot.location_basis IN ('contract', 'device') THEN ct_zone.installation_geo_unit_id
          -- DEC-009 لبنة 5 — deepest available level: neighborhood, else district.
          ELSE COALESCE(c.neighborhood, c.district)
        END AS "effectiveZoneId",
        CASE
          WHEN ot.location_basis IN ('contract', 'device')
            THEN COALESCE(NULLIF(ct_zone.installation_address_text, ''), NULLIF(c.detailed_address, ''), NULLIF(c.referral_address_text, ''))
          ELSE COALESCE(NULLIF(c.detailed_address, ''), NULLIF(c.referral_address_text, ''))
        END AS "detailedAddress",
        c.gps_coordinates AS "gpsCoordinates",
        c.gender,
        c.national_id AS "nationalId",
        c.birth_date AS "birthDate",
        c.occupation,
        c.spouse_occupation AS "spouseOccupation",
        c.data_quality AS "dataQuality",
        c.water_source AS "waterSource",
        c.notes,
        c.rating,
        c.source_channel AS "sourceChannel",
        c.referrer_type AS "referrerType",
        c.referrer_id AS "referrerId",
        c.referrer_name AS "referrerName",
        c.referral_notes AS "referralNotes",
        c.referrers,
        c.referral_entity_id AS "referralEntityId",
        c.referral_date AS "referralDate",
        c.referral_reason AS "referralReason",
        c.referral_sheet_id AS "referralSheetId",
        c.referral_address_text AS "referralAddressText",
        c.created_at AS "createdAt",
        c.is_candidate AS "isCandidate",
        c.target_client AS "targetClient",
        ${buildClientLifecycleStatusSql('c')} AS "candidateStatus",
        c.branch_id AS "branchId",
        b.name AS "branchName",
        contact_target.id AS "contactTargetId",
        contact_target.status AS "contactTargetStatus",
        contact_target.latest_call_outcome AS "latestCallOutcome",
        latest_appointment."latestAppointment",
        daily_item.id AS "dailyTaskListItemId",
        daily_tl.id AS "dailyTaskListId",
        daily_item.status AS "dailyItemStatus",
        daily_item.call_outcome AS "dailyCallOutcome",
        CASE WHEN daily_item.id IS NOT NULL THEN TRUE ELSE FALSE END AS "queuedInCurrentTeamToday",
        other_itemqueued AS "queuedInAnotherTeamToday",
        other_teamkeyqueued AS "queuedTeamKeyToday",
        COALESCE(
          (SELECT json_agg(json_build_object(
             'userId',          u2.id,
             'userName',        u2.name,
             'roleDisplayName', COALESCE(r2.display_name, u2.role)
           ) ORDER BY ca.assigned_at)
           FROM client_assignments ca
           JOIN hr_users u2  ON u2.id  = ca.hr_user_id
           LEFT JOIN roles r2 ON r2.id = u2.role_id
           WHERE ca.client_id = c.id),
          '[]'::json
        ) AS "assignments",
        ot.id AS "openTaskId",
        ot.task_type AS "openTaskType",
        ot.task_family AS "openTaskFamily",
        ot.reason AS "openTaskReason",
        ot.status AS "openTaskStatus",
        ot.due_date::text AS "openTaskDueDate",
        ot.priority AS "openTaskPriority",
        ot.notes AS "openTaskNotes",
        ${buildCustomerOwnershipSelectColumns()}
      FROM clients c
      LEFT JOIN branches b ON b.id = c.branch_id
      ${buildCustomerOwnershipSql({ clientAlias: 'c', branchNameExpression: 'b.name' })}
      -- Contact targets are grained per (client + work location + D) and owned
      -- by one team, for every visit type (DEC-005 D24). Scope to this team and
      -- day and take one row, so a client with targets on other days, other
      -- teams or other visit types neither multiplies nor mislabels the lead.
      LEFT JOIN LATERAL (
        SELECT ict.id, ict.status, ict.latest_call_outcome
          FROM contact_targets ict
         WHERE ict.branch_id = $1
           AND ict.target_type = 'client'
           AND ict.target_id = c.id
           AND ict.team_key = $5
           -- $4::text first: the task-list joins below compare $4 to varchar
           -- columns, so the parameter must stay inferred as text.
           AND ict.date = $4::text::date
         ORDER BY ict.updated_at DESC
         LIMIT 1
      ) contact_target ON TRUE
      -- Plan 2026-06-10 Phase 2.2 — switched from telemarketing_appointments
      -- to field_visits (origin_type='telemarketing'). Mirrors the same
      -- migration (legacy routes/contactTargets.ts, removed 2026-11-22).
      LEFT JOIN LATERAL (
        SELECT json_build_object(
          'id', fv.id,
          'date', fv.scheduled_date,
          'timeSlot', fv.scheduled_time,
          'teamKey', fv.team_snapshot->>'teamKey'
        ) AS "latestAppointment"
        FROM field_visits fv
        WHERE fv.origin_type = 'telemarketing'
          AND fv.client_id = c.id
          AND fv.branch_id = $1
        ORDER BY fv.created_at DESC
        LIMIT 1
      ) latest_appointment ON TRUE
      LEFT JOIN telemarketing_task_lists daily_tl
        ON daily_tl.branch_id = $1
       AND daily_tl.date = $4
       AND daily_tl.team_key = $5
      -- List items are per task, so a client with several tasks in today's
      -- list has several items. One row per lead: take one item.
      LEFT JOIN LATERAL (
        SELECT item.id, item.status, item.call_outcome
          FROM telemarketing_task_list_items item
         WHERE item.task_list_id = daily_tl.id
           AND item.entity_type = 'client'
           AND item.entity_id = c.id
         ORDER BY item.id
         LIMIT 1
      ) daily_item ON TRUE
      LEFT JOIN LATERAL (
        SELECT TRUE AS other_itemqueued, other_tl.team_key AS other_teamkeyqueued
        FROM telemarketing_task_list_items other_item
        JOIN telemarketing_task_lists other_tl ON other_tl.id = other_item.task_list_id
        WHERE other_tl.branch_id = $1
          AND other_tl.date = $4
          AND other_tl.team_key <> $5
          AND other_item.entity_type = 'client'
          AND other_item.entity_id = c.id
        LIMIT 1
      ) other_queued ON TRUE
      LEFT JOIN LATERAL (
        SELECT ot_inner.id, ot_inner.device_id, ot_inner.task_type, ot_inner.task_family, ot_inner.reason,
               ot_inner.status, ot_inner.due_date, ot_inner.priority, ot_inner.notes,
               ttc_inner.location_basis
        FROM open_tasks ot_inner
        INNER JOIN task_type_config ttc_inner ON ttc_inner.task_type = ot_inner.task_type
        WHERE ot_inner.client_id = c.id
          AND ot_inner.branch_id = $1
          AND ${buildDeviceGatePredicate('ot_inner', 'ttc_inner', '$6', '$7')}
          AND (
            -- Branch 1: unsynced — still in waiting phase
            (
              ${buildOpenTaskEligibilityPredicate('ot_inner', 'ttc_inner', 'planning', '$4::date')}
              AND ${buildPlanningTaskAvailablePredicate('ot_inner', '$5', '$4')}
            )
            -- Branch 2: already synced to this team FOR D — still unprocessed.
            -- team_N is a different team every day, so another day's leftover
            -- assignment must never count here (same rule as #2).
            OR (
              ot_inner.status = 'assigned'
              AND ot_inner.assigned_team_key = $5
              AND ot_inner.assigned_for_date = $4::date
              AND ttc_inner.is_active = TRUE
              AND ${buildPlanningTaskAvailablePredicate('ot_inner', '$5', '$4')}
            )
            -- Branch 3: ${TEAM_DAY_IN_PROGRESS_COMMENT}
            OR (
              ot_inner.status IN (${TEAM_DAY_IN_PROGRESS_STATUSES_SQL})
              AND ot_inner.assigned_team_key = $5
              AND ot_inner.assigned_for_date = $4::date
              AND ${buildPlanningTaskAvailablePredicate('ot_inner', '$5', '$4')}
            )
          )
        ORDER BY ot_inner.created_at DESC
        LIMIT 1
      ) ot ON TRUE
      -- Resolve the installed-device's installation zone for device-basis tasks.
      LEFT JOIN LATERAL (
        SELECT inst.installation_geo_unit_id, inst.installation_address_text
        FROM installed_devices inst
        WHERE inst.id = ot.device_id
          AND inst.installation_geo_unit_id IS NOT NULL
        LIMIT 1
      ) ct_zone ON ot.location_basis IN ('contract', 'device')
      LEFT JOIN LATERAL (
        -- Phase 4 refactor (Q-C): read from field_visits + visit_tasks
        SELECT 1 AS has_unfinished_visit
        FROM visit_tasks mvt
        JOIN field_visits mv ON mv.id = mvt.field_visit_id
        WHERE mvt.source_open_task_id = ot.id
          AND mv.status IN ('scheduled', 'in_progress', 'ended', 'not_completed')
          AND mv.scheduled_date < $4::date
        LIMIT 1
      ) unfinished_visit ON TRUE
      WHERE c.do_not_contact = FALSE
        AND (c.cooldown_until IS NULL OR c.cooldown_until < $4::date)
        AND ${buildOwnershipScopePredicate('c')}
        AND ot.id IS NOT NULL
        AND unfinished_visit.has_unfinished_visit IS NULL
        -- Zone filter: use the task's actual execution location.
        -- Device-basis tasks with missing device/location do not silently fall
        -- back to the client address.
        AND (
          (ot.location_basis IN ('contract', 'device') AND ct_zone.installation_geo_unit_id = ANY($2::int[]))
          OR
          (COALESCE(ot.location_basis, 'client') = 'client'
            AND COALESCE(c.neighborhood, c.district) = ANY($2::int[]))
        )
        AND (
          -- DEC-005 §4: legacy NOT EXISTS visits filter removed
          TRUE
          OR EXISTS (
            SELECT 1
            FROM open_tasks ot_scope
            INNER JOIN task_type_config ttc_scope ON ttc_scope.task_type = ot_scope.task_type
            WHERE ot_scope.client_id = c.id
              AND ot_scope.branch_id = $1
              AND (
                (${buildOpenTaskEligibilityPredicate('ot_scope', 'ttc_scope', 'planning', '$4::date')}
                 AND ${buildPlanningTaskAvailablePredicate('ot_scope', '$5', '$4')})
                OR (ot_scope.status = 'assigned' AND ot_scope.assigned_team_key = $5
                    AND ttc_scope.is_active = TRUE
                    AND ${buildPlanningTaskAvailablePredicate('ot_scope', '$5', '$4')})
              )
          )
        )
      ORDER BY c.id
    `,
    [branchId, zoneIds, actorHrUserIds, date, teamKey, deviceScope.restricted, deviceScope.modelIds],
  );

  // A lead is a (client + location) grain: drop the grains the capability
  // rule removed from the count (D5/D6). A lead the count did not see stays as before.
  const leads = leadRows
    .filter((row: any) => {
      const key = grainKey(Number(row.id), row.effectiveZoneId == null ? null : Number(row.effectiveZoneId));
      return !countedGrains.has(key) || capableGrains.has(key);
    })
    .map((row: any) => ({
      ...row,
      ownership: mapCustomerOwnership(row),
    }));

  return {
    teamKey,
    leads,
    candidates: [],
    countsByZone,
    counts: {
      leads: leads.length,
      candidates: 0,
      total: leads.length,
    },
    zoneIds,
    targetStationsCount: zoneIds.length,
    hasSupervisor: supervisorEmployeeId != null,
    supervisorEmployeeId,
    supervisorHrUserId,
    technicianEmployeeId,
    technicianHrUserId,
    companyHrUserIds,
    actorHrUserIds,
    capabilityBlocked,
    reason: null,
  };
}

export type WorkScopeTask = {
  openTaskId: number;
  clientId: number;
  clientName: string;
  clientMobile: string | null;
  clientNeighborhood: string | null;
  taskType: string;
  taskTypeLabel: string;
  taskFamily: string;
  origin: string | null;
  status: string;
  dueDate: string | null;
  expectedDate: string | null;
  createdAt: string;
  priority: string | null;
  notes: string | null;
  ownershipType: string;
  ownerLabel: string;
  assignedPersonName: string | null;
  effectiveZoneId: number | null;
  effectiveZoneName: string | null;
  candidateStatus: string | null;
  clientDoNotContact: boolean;
  clientCooldownUntil: string | null;
  assignedTeamKey: string | null;
  assignedForDate: string | null;
  attemptCount: number;
  exclusionId: number | null;
  exclusionScope: 'all_teams' | 'team' | null;
  allTeamsDayExcluded: boolean;
  currentTeamDayExcluded: boolean;
  exclusionReasonCode: string | null;
  exclusionReasonText: string | null;
  committedArtifact: boolean;
  /** Current place (client address / device installation); differs from effectiveZoneId only for a committed artifact. */
  currentZoneId: number | null;
  currentZoneName: string | null;
};

export type WorkScopeResponse = {
  scopeId: number | null;
  teamKey: string;
  date: string;
  branchId: number;
  zoneIds: number[];
  /** DEC-035 D1: zoneIds in the planner's saved order — sort by station with this. */
  stationOrder: number[];
  tasks: WorkScopeTask[];
  /** Legacy buckets kept for older callers; byFamily is the type-agnostic count (task_family → n). */
  counts: { marketing: number; emergency: number; service: number; other: number; total: number; byFamily: Record<string, number> };
  supervisorHrUserId: number | null;
  technicianHrUserId: number | null;
  actorHrUserIds: number[];
  /**
   * DEC-026 D6: grains in this team's zones it could partly do but left whole
   * to a team that can do every task (clients = distinct clients among them).
   */
  capabilityBlocked: CapabilityBlockedSummary;
};

export type CapabilityBlockedSummary = { grains: number; clients: number; taskTypes: string[] };

const NO_CAPABILITY_BLOCK: CapabilityBlockedSummary = { grains: 0, clients: 0, taskTypes: [] };

function summarizeBlocked(blocked: BlockedGrain[]): CapabilityBlockedSummary {
  return {
    grains: blocked.length,
    clients: new Set(blocked.map(g => g.clientId)).size,
    taskTypes: [...new Set(blocked.flatMap(g => g.blockingTaskTypes))].sort(),
  };
}

export async function getPlanningWorkScope(params: {
  date: string;
  teamKey: string;
  branchId: number;
  includeExcluded?: boolean;
  includeContactBlocked?: boolean;
  includeCommittedSnapshot?: boolean;
  maxTasks?: number;
  db?: Queryable;
}): Promise<WorkScopeResponse> {
  const {
    date,
    teamKey,
    branchId,
    includeExcluded = false,
    includeContactBlocked = false,
    includeCommittedSnapshot = false,
    maxTasks,
    db = pool,
  } = params;

  if (!TEAM_KEY_PATTERN.test(teamKey)) throw new Error('teamKey must be team_X or solo_X');

  const teamEntry = await loadResolvedTeam(db, date, teamKey);

  const empty: WorkScopeResponse = {
    scopeId: null,
    teamKey,
    date,
    branchId,
    zoneIds: [],
    stationOrder: [],
    tasks: [],
    counts: { marketing: 0, emergency: 0, service: 0, other: 0, total: 0, byFamily: {} },
    supervisorHrUserId: null,
    technicianHrUserId: null,
    actorHrUserIds: [],
    capabilityBlocked: NO_CAPABILITY_BLOCK,
  };

  if (!teamEntry) return empty;

  const scope = await resolveTeamPlanningScopeForTeam(teamEntry, branchId);

  const { actorHrUserIds, supervisorHrUserId, technicianHrUserId } = scope;

  // Get zone IDs from route assignment
  const assignmentKey = `${date}_${teamKey}`;
  const { rows: assignmentRows } = await db.query(
    'SELECT routes, extra_zones AS "extraZones", station_order AS "stationOrder" FROM route_assignments WHERE key = $1',
    [assignmentKey],
  );

  let zoneIds: number[] = [];
  let stationOrder: number[] = [];
  if (assignmentRows[0]) {
    zoneIds = await buildZoneIds(
      normalizeRoutes(assignmentRows[0].routes),
      normalizeExtraZones(assignmentRows[0].extraZones),
      db,
    );
    stationOrder = normalizeStationOrder(normalizeSavedStationOrder(assignmentRows[0].stationOrder), zoneIds);
  }

  // Look up the work_scope record if it exists
  const { rows: scopeRows } = await db.query(
    'SELECT id FROM work_scopes WHERE date = $1 AND team_key = $2 AND branch_id = $3',
    [date, teamKey, branchId],
  );
  const scopeId: number | null = scopeRows[0]?.id ?? null;

  // No stations → the live branch of the task query below cannot match
  // (`= ANY($2)` on an empty array); only tasks already committed to this
  // team/day's contact targets can still appear. Skip the heavy query when
  // there are none (2026-12-09: a team without a route cost ~18 s on staging
  // to return zero rows).
  if (zoneIds.length === 0) {
    const { rowCount: committedCount } = includeCommittedSnapshot
      ? await db.query(
        `SELECT 1 FROM contact_target_open_tasks
          WHERE branch_id = $1 AND date = $2::date AND team_key = $3
          LIMIT 1`,
        [branchId, date, teamKey],
      )
      : { rowCount: 0 };
    if (!committedCount) {
      return {
        ...empty,
        scopeId,
        supervisorHrUserId,
        technicianHrUserId,
        actorHrUserIds,
      };
    }
  }

  // Build task scope bottom-up from the task's actual execution location:
  //   1) client-basis task  -> clients.neighborhood
  //   2) device-basis task  -> open_tasks.device_id -> installed_devices.installation_geo_unit_id
  // Ownership is a separate eligibility condition; it must not replace the
  // task-location check.
  // DEC-026 D5/D6: the team type's allowed task types (the emergency type
  // allows emergency_maintenance only — DEC-006 D31). Applied after the query
  // by applyTeamCapability, which needs every eligible task of a grain.
  const allowedTaskTypes = teamEntry.allowedTaskTypes;
  // DEC-009 لبنة 10 / R-10 — department gate for device tasks (empty dept = all branch).
  const deviceScope = await resolveLeadDeviceScope(scope.leadHrUserId, db);
  const queryParams: any[] = [
    branchId, zoneIds, actorHrUserIds, date, allowedTaskTypes, teamKey,
    deviceScope.restricted, deviceScope.modelIds,
  ];
  const boundedTaskLimit = Number.isInteger(maxTasks) && Number(maxTasks) > 0
    ? Math.min(Number(maxTasks), 100_000)
    : null;
  if (boundedTaskLimit != null) queryParams.push(boundedTaskLimit);
  const taskLimitClause = boundedTaskLimit == null
    ? ''
    : `LIMIT $${queryParams.length}`;

  const { rows: taskRows } = await db.query(
    `SELECT
       ot.id               AS "openTaskId",
       ot.client_id        AS "clientId",
       ot.task_type        AS "taskType",
       COALESCE(ttc.arabic_label, ot.task_type) AS "taskTypeLabel",
       ot.task_family      AS "taskFamily",
       ot.origin           AS "origin",
       ot.status,
       ot.due_date::text   AS "dueDate",
       ot.expected_date::text AS "expectedDate",
       ot.created_at       AS "createdAt",
       ot.priority,
       ot.notes,
       ot.attempt_count    AS "attemptCount",
       ot.assigned_team_key AS "assignedTeamKey",
       ot.assigned_for_date::text AS "assignedForDate",
       (ot.task_type = ANY($5::text[])) AS "typeAllowed",
       COALESCE(
         committed_snapshot.work_location_geo_unit_id,
         CASE
           WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
           -- DEC-009 لبنة 5 — deepest available level: neighborhood, else district.
           ELSE COALESCE(c.neighborhood, c.district)
         END
       )                   AS "effectiveZoneId",
       (committed_snapshot.id IS NOT NULL) AS "committedArtifact",
       -- Client-address decision 4: the CURRENT place, beside a committed
       -- artifact's frozen one, so the dashboard can flag a changed address.
       CASE
         WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
         ELSE COALESCE(c.neighborhood, c.district)
       END                 AS "currentZoneId",
       (SELECT cur_gu.name FROM geo_units cur_gu WHERE cur_gu.id = CASE
         WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
         ELSE COALESCE(c.neighborhood, c.district)
       END)                AS "currentZoneName",
       CASE
         WHEN ot.excluded_for_date = $4::date THEN NULL
         ELSE planning_exclusion.id
       END                 AS "exclusionId",
       CASE
         WHEN ot.excluded_for_date = $4::date THEN 'all_teams'
         ELSE planning_exclusion.exclusion_scope
       END                 AS "exclusionScope",
       (
         ot.excluded_for_date = $4::date
         OR EXISTS (
           SELECT 1
           FROM planning_task_exclusions global_exclusion
           WHERE global_exclusion.open_task_id = ot.id
             AND global_exclusion.branch_id = ot.branch_id
             AND global_exclusion.planning_date = $4::date
             AND global_exclusion.exclusion_scope = 'all_teams'
             AND global_exclusion.revoked_at IS NULL
         )
       )                   AS "allTeamsDayExcluded",
       EXISTS (
         SELECT 1
         FROM planning_task_exclusions team_exclusion
         WHERE team_exclusion.open_task_id = ot.id
           AND team_exclusion.branch_id = ot.branch_id
           AND team_exclusion.planning_date = $4::date
           AND team_exclusion.exclusion_scope = 'team'
           AND team_exclusion.team_key = $6
           AND team_exclusion.revoked_at IS NULL
       )                   AS "currentTeamDayExcluded",
       CASE
         WHEN ot.excluded_for_date = $4::date THEN 'legacy_day_exclusion'
         ELSE planning_exclusion.reason_code
       END                 AS "exclusionReasonCode",
       CASE
         WHEN ot.excluded_for_date = $4::date THEN ot.excluded_reason
         ELSE planning_exclusion.reason_text
       END                 AS "exclusionReasonText",
       c.name              AS "clientName",
       c.mobile            AS "clientMobile",
       c.neighborhood      AS "clientNeighborhood",
       ${buildClientLifecycleStatusSql('c')} AS "candidateStatus",
       c.do_not_contact    AS "clientDoNotContact",
       c.cooldown_until::text AS "clientCooldownUntil",
       work_gu.name        AS "effectiveZoneName",
       b.name              AS "branchName",
       CASE
         WHEN (${buildClientLifecycleStatusSql('c')}) IN ('OP', 'FOP') THEN 'company_branch'
         WHEN NOT EXISTS (
           SELECT 1 FROM client_assignments ca2
           JOIN hr_users u2 ON u2.id = ca2.hr_user_id
           LEFT JOIN roles r2 ON r2.id = u2.role_id
           LEFT JOIN employees e2 ON e2.id = u2.employee_id
           WHERE ca2.client_id = c.id
             AND ${eligiblePersonalOwnerCondition('u2', 'r2', 'e2')}
         ) THEN 'company_branch'
         ELSE 'personal'
       END AS "ownershipType",
       COALESCE(
         CASE
           WHEN (${buildClientLifecycleStatusSql('c')}) IN ('OP', 'FOP') THEN b.name
           WHEN NOT EXISTS (
             SELECT 1 FROM client_assignments ca3
             JOIN hr_users u3 ON u3.id = ca3.hr_user_id
             LEFT JOIN roles r3 ON r3.id = u3.role_id
             LEFT JOIN employees e3 ON e3.id = u3.employee_id
             WHERE ca3.client_id = c.id
               AND ${eligiblePersonalOwnerCondition('u3', 'r3', 'e3')}
           ) THEN b.name
           ELSE (
             SELECT string_agg(u4.name, ' + ' ORDER BY ca4.assigned_at)
             FROM client_assignments ca4
             JOIN hr_users u4 ON u4.id = ca4.hr_user_id
             LEFT JOIN roles r4 ON r4.id = u4.role_id
             LEFT JOIN employees e4 ON e4.id = u4.employee_id
             WHERE ca4.client_id = c.id
               AND ${eligiblePersonalOwnerCondition('u4', 'r4', 'e4')}
           )
         END,
         b.name
       ) AS "ownerLabel"
     FROM open_tasks ot
     JOIN clients c ON c.id = ot.client_id
     JOIN task_type_config ttc ON ttc.task_type = ot.task_type
     LEFT JOIN installed_devices inst
       ON inst.id = ot.device_id
      AND ttc.location_basis IN ('contract', 'device')
     -- A committed plan is defined by the immutable contact-target/task bridge,
     -- not by the call-list item's optional task pointer. A call-list row is at
     -- contact grain and may point at only one task even when the same contact
     -- target was generated from several tasks. Reading the bridge keeps every
     -- historical task visible after it is released or assigned to a later day.
     LEFT JOIN LATERAL (
       SELECT
         ct.id,
         ct.work_location_geo_unit_id
       FROM contact_target_open_tasks committed_link
       JOIN contact_targets ct
         ON ct.id = committed_link.contact_target_id
       WHERE committed_link.open_task_id = ot.id
         AND committed_link.branch_id = $1
         AND committed_link.date = $4::date
         AND committed_link.team_key = $6
         AND ct.branch_id = $1
         AND ct.date = $4::date
         AND ct.team_key = $6
       ORDER BY ct.updated_at DESC, ct.id DESC
       LIMIT 1
     ) committed_snapshot ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         pte.id,
         pte.exclusion_scope,
         pte.reason_code,
         pte.reason_text
       FROM planning_task_exclusions pte
       WHERE pte.open_task_id = ot.id
         AND pte.branch_id = ot.branch_id
         AND pte.planning_date = $4::date
         AND pte.revoked_at IS NULL
         AND (
           pte.exclusion_scope = 'all_teams'
           OR (pte.exclusion_scope = 'team' AND pte.team_key = $6)
         )
       ORDER BY CASE WHEN pte.exclusion_scope = 'all_teams' THEN 0 ELSE 1 END, pte.id DESC
       LIMIT 1
     ) planning_exclusion ON TRUE
     LEFT JOIN geo_units work_gu
       ON work_gu.id = COALESCE(
         committed_snapshot.work_location_geo_unit_id,
         CASE
           WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
           ELSE COALESCE(c.neighborhood, c.district)
         END
       )
     LEFT JOIN branches b ON b.id = c.branch_id
     WHERE ot.branch_id = $1
       AND (
         (${includeCommittedSnapshot ? 'committed_snapshot.id IS NOT NULL' : 'FALSE'})
         OR (
           (
             ${buildOpenTaskEligibilityPredicate('ot', 'ttc', 'planning', '$4::date')}
             OR (
               ot.status = 'assigned'
               AND ot.assigned_team_key = $6
               AND ot.assigned_for_date = $4::date
             )
             OR (
               ot.status IN ('in_scheduling', 'scheduled', 'waiting_execution', 'in_execution', 'ended')
               AND ot.assigned_team_key = $6
               AND ot.assigned_for_date = $4::date
             )
           )
           AND (${includeExcluded
             // DEC-033 D3: a refusal deferral is not a curation exclusion the
             // manager can restore, so it stays out even in the review view.
             ? buildRefusalDeferralClearPredicate('ot', '$4')
             : buildPlanningTaskAvailablePredicate('ot', '$6', '$4')})
           AND (${includeExcluded
             ? `(
                 ${buildPlanningContactContextAvailablePredicate('ot', 'ttc', 'inst', '$6', '$4')}
                 OR ${buildPlanningTaskExcludedPredicate('ot', '$6', '$4')}
               )`
             : buildPlanningContactContextAvailablePredicate('ot', 'ttc', 'inst', '$6', '$4')})
           AND (c.is_active IS NULL OR c.is_active = TRUE)
           AND c.deleted_at IS NULL
           -- DEC-009 لبنة 3 / R-4 — block conditions, now uniform with the count query (#1).
           AND (${includeContactBlocked
             ? 'TRUE'
             : `c.do_not_contact = FALSE
                AND (c.cooldown_until IS NULL OR c.cooldown_until < $4::date)`})
           AND NOT EXISTS (
             SELECT 1
             FROM visit_tasks vt_uf
             JOIN field_visits fv_uf ON fv_uf.id = vt_uf.field_visit_id
             WHERE vt_uf.source_open_task_id = ot.id
               AND fv_uf.status IN ('scheduled', 'in_progress', 'ended', 'not_completed')
               AND fv_uf.scheduled_date < $4::date
           )
           -- DEC-009 R-10 department gate. A committed snapshot bypasses current
           -- route/ownership eligibility but remains scoped by its branch/team/day artifact.
           AND (
             COALESCE(ttc.location_basis, 'client') = 'client'
             OR $7::boolean = FALSE
             OR inst.device_model_id IS NULL
             OR inst.device_model_id = ANY($8::int[])
           )
           AND (
             (ttc.location_basis IN ('contract', 'device') AND inst.installation_geo_unit_id = ANY($2::int[]))
             OR
             (COALESCE(ttc.location_basis, 'client') = 'client' AND COALESCE(c.neighborhood, c.district) = ANY($2::int[]))
           )
           AND ${buildOwnershipScopePredicate('c')}
         )
       )
     ORDER BY ot.created_at DESC
     ${taskLimitClause}`,
    queryParams,
  );

  // DEC-026 D5/D6 — same rule as the count (#1).
  const capability = applyTeamCapability(taskRows as any[], allowedTaskTypes, (r: any) => ({
    clientId: Number(r.clientId),
    zoneId: r.effectiveZoneId == null ? null : Number(r.effectiveZoneId),
    taskType: String(r.taskType),
    committedToTeam: r.committedArtifact === true
      || (r.assignedTeamKey === teamKey && normalizePlanningDateOnly(r.assignedForDate) === date),
    excluded: r.exclusionId != null || r.allTeamsDayExcluded === true || r.currentTeamDayExcluded === true,
  }));
  const capableRows = capability.kept;

  const companyOwnedSet = new Set(
    capableRows
      .filter((r: any) => r.ownershipType === 'company_branch')
      .map((r: any) => Number(r.clientId)),
  );

  const tasks: WorkScopeTask[] = capableRows.map((r: any) => ({
    openTaskId: r.openTaskId,
    clientId: r.clientId,
    clientName: r.clientName,
    clientMobile: r.clientMobile,
    clientNeighborhood: r.clientNeighborhood,
    taskType: r.taskType,
    taskTypeLabel: r.taskTypeLabel,
    taskFamily: r.taskFamily,
    origin: r.origin,
    status: r.status,
    dueDate: normalizePlanningDateOnly(r.dueDate),
    expectedDate: normalizePlanningDateOnly(r.expectedDate),
    createdAt: normalizePlanningTimestamp(r.createdAt),
    priority: r.priority,
    notes: r.notes,
    ownershipType: companyOwnedSet.has(r.clientId) ? 'company_branch' : 'personal',
    ownerLabel: companyOwnedSet.has(r.clientId)
      ? planningBranchOwnerLabel(r.branchName)
      : r.ownerLabel,
    assignedPersonName: companyOwnedSet.has(r.clientId) ? null : r.ownerLabel,
    effectiveZoneId: r.effectiveZoneId == null ? null : Number(r.effectiveZoneId),
    effectiveZoneName: r.effectiveZoneName ?? null,
    candidateStatus: r.candidateStatus ?? null,
    clientDoNotContact: r.clientDoNotContact === true,
    clientCooldownUntil: normalizePlanningDateOnly(r.clientCooldownUntil),
    assignedTeamKey: r.assignedTeamKey ?? null,
    assignedForDate: normalizePlanningDateOnly(r.assignedForDate),
    attemptCount: Number(r.attemptCount ?? 0),
    exclusionId: r.exclusionId == null ? null : Number(r.exclusionId),
    exclusionScope: r.exclusionScope ?? null,
    allTeamsDayExcluded: r.allTeamsDayExcluded === true,
    currentTeamDayExcluded: r.currentTeamDayExcluded === true,
    exclusionReasonCode: r.exclusionReasonCode ?? null,
    exclusionReasonText: r.exclusionReasonText ?? null,
    committedArtifact: r.committedArtifact === true,
    currentZoneId: r.currentZoneId != null ? Number(r.currentZoneId) : null,
    currentZoneName: r.currentZoneName ?? null,
  }));

  const counts = tasks.reduce(
    (acc, t) => {
      if (t.taskFamily === 'marketing') acc.marketing++;
      else if (t.taskFamily === 'emergency') acc.emergency++;
      else if (t.taskFamily === 'service') acc.service++;
      else acc.other++;
      // Type-agnostic: every family (delivery, collection, maintenance,
      // warranty, …) is counted under its own key, nothing folds into "other".
      const family = t.taskFamily || 'other';
      acc.byFamily[family] = (acc.byFamily[family] ?? 0) + 1;
      acc.total++;
      return acc;
    },
    { marketing: 0, emergency: 0, service: 0, other: 0, total: 0, byFamily: {} as Record<string, number> },
  );

  return {
    scopeId,
    teamKey,
    date,
    branchId,
    zoneIds,
    stationOrder,
    tasks,
    counts,
    supervisorHrUserId,
    technicianHrUserId,
    actorHrUserIds,
    capabilityBlocked: summarizeBlocked(capability.blockedGrains),
  };
}

/**
 * Returns assigned leads for generate-from-plan by querying open_tasks directly
 * via assigned_team_key + assigned_for_date.
 *
 * WHY this exists: getPlanningMarketingTargets filters clients by zone_ids from
 * route_assignments. A task can be assigned to a team whose route does not cover
 * the client's neighbourhood (e.g. the manager narrowed the route slice after
 * the sync). Querying by assignment metadata rather than re-deriving the zone
 * list ensures every assigned task is included in the generated contact list.
 */
export async function getAssignedLeadsForTeam(params: {
  date: string;
  teamKey: string;
  branchId: number;
  db?: Queryable;
}): Promise<{ leads: PlanningLead[]; supervisorHrUserId: number | null; reason: string | null }> {
  const { date, teamKey, branchId, db = pool } = params;

  // Resolve supervisor for contact-target creation (same as in getPlanningMarketingTargets)
  // DEF-044: every team type, the emergency one included, gets the tasks
  // assigned to it for D into its call list.
  if (!TEAM_KEY_PATTERN.test(teamKey)) {
    return { leads: [], supervisorHrUserId: null, reason: 'INVALID_TEAM_KEY' };
  }
  const team = await loadResolvedTeam(db, date, teamKey);

  let supervisorHrUserId: number | null = null;
  if (team) {
    const scope = await resolveTeamPlanningScopeForTeam(team, branchId);
    supervisorHrUserId = scope.supervisorHrUserId;
  }

  // Direct query: all assigned tasks for this team + date, joined with client data
  const { rows: leadRows } = await db.query(
    `
      SELECT
        c.id,
        c.first_name       AS "firstName",
        c.father_name      AS "fatherName",
        c.last_name        AS "lastName",
        c.nickname,
        c.name,
        c.mobile,
        c.contacts,
        c.neighborhood,
        CASE
          WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
          -- DEC-009 لبنة 5 — deepest available level: neighborhood, else district.
          ELSE COALESCE(c.neighborhood, c.district)
        END AS "effectiveZoneId",
        CASE
          WHEN ttc.location_basis IN ('contract', 'device')
            THEN COALESCE(NULLIF(inst.installation_address_text, ''), NULLIF(c.detailed_address, ''), NULLIF(c.referral_address_text, ''))
          ELSE COALESCE(NULLIF(c.detailed_address, ''), NULLIF(c.referral_address_text, ''))
        END AS "detailedAddress",
        c.referral_address_text AS "referralAddressText",
        c.branch_id        AS "branchId",
        c.is_candidate     AS "isCandidate",
        c.target_client    AS "targetClient",
        ${buildClientLifecycleStatusSql('c')} AS "candidateStatus",
        ct.id              AS "contactTargetId",
        ct.status          AS "contactTargetStatus",
        ct.latest_call_outcome AS "latestCallOutcome",
        ot.id              AS "openTaskId",
        ot.task_type       AS "openTaskType",
        ot.task_family     AS "openTaskFamily",
        ot.reason          AS "openTaskReason",
        ot.status          AS "openTaskStatus",
        ot.due_date::text  AS "openTaskDueDate",
        ot.priority        AS "openTaskPriority",
        ot.notes           AS "openTaskNotes",
        COALESCE(ttc.contact_target_visit_type, 'marketing') AS "contactTargetVisitType",
        ${buildCustomerOwnershipSelectColumns()}
      FROM open_tasks ot
      JOIN clients c ON c.id = ot.client_id
      JOIN task_type_config ttc ON ttc.task_type = ot.task_type
      LEFT JOIN installed_devices inst
        ON inst.id = ot.device_id
       AND ttc.location_basis IN ('contract', 'device')
      ${buildCustomerOwnershipSql({ clientAlias: 'c', branchNameExpression: 'NULL' })}
      LEFT JOIN contact_targets ct
        ON ct.branch_id    = ot.branch_id
       AND ct.target_type  = 'client'
       AND ct.target_id    = c.id
       AND ct.date         = $2::date
       AND ct.team_key     = $1
       AND ct.work_location_geo_unit_id IS NOT DISTINCT FROM (
         CASE
           WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
           -- DEC-009 لبنة 5 — deepest available level: neighborhood, else district.
          ELSE COALESCE(c.neighborhood, c.district)
         END
       )
      WHERE ot.status            = 'assigned'
        AND ot.assigned_team_key = $1
        AND ot.assigned_for_date = $2
        AND ot.branch_id         = $3
        AND ttc.is_active = TRUE
        AND (c.is_active IS NULL OR c.is_active = TRUE)
        AND c.deleted_at IS NULL
        AND c.do_not_contact = FALSE
        AND (c.cooldown_until IS NULL OR c.cooldown_until < $2::date)
        AND ${buildPlanningTaskAvailablePredicate('ot', '$1', '$2')}
      ORDER BY c.id, ot.id
      FOR UPDATE OF c, ot
    `,
    [teamKey, date, branchId],
  );

  const leads = leadRows.map((row: any) => ({
    ...row,
    gpsCoordinates: null,
    gender: null,
    nationalId: null,
    birthDate: null,
    occupation: null,
    spouseOccupation: null,
    dataQuality: null,
    waterSource: null,
    notes: null,
    rating: null,
    sourceChannel: null,
    referrerType: null,
    referrerId: null,
    referrerName: null,
    referralNotes: null,
    referrers: null,
    referralEntityId: null,
    referralDate: null,
    referralReason: null,
    referralSheetId: null,
    createdAt: null,
    governorate: null,
    district: null,
    latestAppointment: null,
    dailyTaskListItemId: null,
    dailyTaskListId: null,
    dailyItemStatus: null,
    dailyCallOutcome: null,
    queuedInCurrentTeamToday: false,
    queuedInAnotherTeamToday: null,
    queuedTeamKeyToday: null,
    assignments: [],
    ownership: mapCustomerOwnership(row),
  }));

  return { leads, supervisorHrUserId, reason: null };
}
