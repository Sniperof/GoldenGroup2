import { Router, type Request } from 'express';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { getOrBuildAuthContext, requirePermission } from '../middleware/permission.js';
import { resolveListAccessScope } from '../services/authorizationService.js';
import type { AuthContext, AuthUser } from '@golden-crm/shared';
import { lockPlanningScheduleMutation } from '../services/planningTaskCuration.js';
import { mergeScheduledTeams } from '../services/scheduleSlotMerge.js';
import { isCalendarDate, isPastPlanningDay, PAST_DAY_LOCKED_RESPONSE } from '../services/planningPastDayLock.js';
import { loadOfficeCollectionPlanningNotices } from '../services/officeCollectionPlanningNotices.js';
import {
  loadResolvedTeams,
  loadScheduledTeams,
  loadTeamTypeCatalog,
  nextTeamKey,
  normalizeJoinedAt,
  resolveTeam,
  scheduleRevision,
  serializeScheduledTeams,
  teamDisplayLabel,
  teamIdentity,
  type ResolvedTeam,
  type ScheduledTeam,
} from '../services/daySchedule.js';
import {
  SchedulePayloadError,
  parseScheduleTeams,
  validateScheduledTeams,
  type ScheduleEmployeeInfo,
} from '../services/scheduleValidation.js';
import {
  decideTeamMove,
  findChangedClosedTeam,
  freeSince,
  loadClosedTeamKeys,
  loadTeamMoveFacts,
  planTeamMoves,
  teamKeysOfEmployee,
  teamMoveBlockMessage,
  type TeamMovePlan,
} from '../services/teamMove.js';

const router = Router();

// `:date` is a calendar day. A malformed value used to reach the DB and come
// back as a 500; reject it up front for every /:date route.
router.param('date', (req, res, next, value) => {
  if (!isCalendarDate(value)) {
    res.status(400).json({ error: 'صيغة التاريخ غير صالحة (YYYY-MM-DD)' });
    return;
  }
  next();
});

// Branch-isolation for the shared global day_schedules row (GAP-DS-005). A
// team's owning branch is DERIVED from its lead employee (employees.branch_id).
// It stays put because a branch transfer is refused while the employee sits in
// a team of today or a later day (F7, transferEmployeeBranch). A non-GLOBAL
// viewer must not see other branches' teams: they come back as
// `{ key, locked: true }` placeholders. Since DEC-026 phase 2 every team has an
// explicit key, so placeholders no longer hold array positions; the save
// restores foreign teams from the stored row by key (mergeScheduledTeams).

type ResolvedVisibility = {
  isVisible: (team: ResolvedTeam) => boolean;
  nameByEmployee: Map<number, string>;
};

async function resolveTeamVisibility(
  authContext: AuthContext,
  teams: ResolvedTeam[],
  // Inside the save, its own connection: it holds the day row FOR UPDATE, and
  // bookings waiting on that row hold pool clients of their own.
  db: { query: PoolClient["query"] } = pool,
): Promise<ResolvedVisibility> {
  // The selected branch (the branch switcher → actingBranchId) narrows the view
  // to that branch for everyone, GLOBAL or branch-scoped: the save validates
  // members against the acting branch only (PL-R005), so a team of another
  // assigned branch shown as editable could never be saved and, left out of the
  // payload, would be deleted. With no selection, GLOBAL / super-admin see every
  // branch unredacted and branch-scoped viewers see their own branches.
  const plan = resolveListAccessScope(authContext, 'routes.assign.view');
  const isGlobal = authContext.isSuperAdmin || plan.scope === 'GLOBAL';
  const actingBranchId = authContext.actingBranchId ?? null;
  const allowed: Set<number> | null = actingBranchId != null
    ? new Set([actingBranchId])
    : (isGlobal ? null : new Set(authContext.allowedBranchIds));

  const leadIds = [...new Set(teams.map(team => team.leadEmployeeId).filter((id): id is number => id != null))];
  const branchByEmployee = new Map<number, number>();
  const nameByEmployee = new Map<number, string>();
  if (leadIds.length > 0) {
    const { rows } = await db.query<{ id: number; branchId: number; name: string }>(
      'SELECT id, branch_id AS "branchId", name FROM employees WHERE id = ANY($1::int[])',
      [leadIds],
    );
    rows.forEach(r => {
      if (r.branchId != null) branchByEmployee.set(Number(r.id), Number(r.branchId));
      if (typeof r.name === 'string' && r.name.trim()) nameByEmployee.set(Number(r.id), r.name.trim());
    });
  }

  const isVisible = (team: ResolvedTeam): boolean => {
    if (team.leadEmployeeId == null) return true; // no lead: nothing to leak
    if (allowed == null) return true;
    // F7: a lead whose row is gone or has no branch leaves the owner unknown.
    // Such a team is locked for branch viewers, not open to every branch to
    // see, edit or delete; only an unscoped GLOBAL viewer handles it.
    const ownerBranch = branchByEmployee.get(team.leadEmployeeId);
    return ownerBranch != null && allowed.has(ownerBranch);
  };

  return { isVisible, nameByEmployee };
}

async function scopeScheduleForViewer(authContext: AuthContext, date: string, teams: ResolvedTeam[]) {
  const { isVisible, nameByEmployee } = await resolveTeamVisibility(authContext, teams);
  const visible = teams.filter(isVisible);
  // The screen names people from the schedule pool, which leaves out anyone
  // inactive, without the appear permission, or of a type the branch disabled.
  const memberIds = [...new Set(visible.flatMap(team => Object.values(team.members).flat()))];
  const memberNames: Record<string, string> = {};
  if (memberIds.length > 0) {
    const { rows } = await pool.query<{ id: number; name: string | null }>(
      'SELECT id, name FROM employees WHERE id = ANY($1::int[])',
      [memberIds],
    );
    rows.forEach(r => { if (typeof r.name === 'string' && r.name.trim()) memberNames[String(r.id)] = r.name.trim(); });
  }
  // A stored team keeps a type that was deactivated since; the screen's
  // catalog lists active types only, so send the definitions the day uses.
  const teamTypes = [...new Map(visible.filter(team => team.type).map(team => [team.teamType, team.type!])).values()];
  return {
    date,
    revision: scheduleRevision(visible),
    memberNames,
    teamTypes,
    teams: teams.map(team => {
      if (!isVisible(team)) return { key: team.key, locked: true as const };
      const leadName = team.leadEmployeeId != null ? nameByEmployee.get(team.leadEmployeeId) ?? null : null;
      return {
        key: team.key,
        teamType: team.teamType,
        teamTypeName: team.type?.name ?? null,
        members: team.members,
        joinedAt: team.joinedAt ?? {},
        createdAt: team.createdAt ?? null,
        leadEmployeeId: team.leadEmployeeId,
        leadName,
        teamLabel: teamDisplayLabel(team, leadName, team.type?.name),
      };
    }),
  };
}

/** Every team key the day has ever used, so a new team never reuses a number. */
async function loadUsedTeamKeys(db: PoolClient, date: string): Promise<string[]> {
  const { rows } = await db.query<{ key: string }>(
    `SELECT substring(key FROM '^[0-9]{4}-[0-9]{2}-[0-9]{2}_(.+)$') AS key
       FROM route_assignments WHERE starts_with(key, $1 || '_')
     UNION SELECT team_key FROM telemarketing_task_lists WHERE date = $1
     UNION SELECT team_key FROM work_scopes WHERE date = $1::date
     UNION SELECT assigned_team_key FROM open_tasks WHERE assigned_for_date = $1::date AND assigned_team_key IS NOT NULL
     UNION SELECT team_key FROM planning_task_exclusions WHERE planning_date = $1::date
     UNION SELECT team_key FROM planning_day_cycles WHERE planning_date = $1::date
     UNION SELECT team_key FROM contact_targets WHERE date = $1::date AND team_key IS NOT NULL`,
    [date],
  );
  return rows.map(r => r.key).filter(Boolean);
}

async function loadScheduleEmployees(db: PoolClient, employeeIds: number[]): Promise<Map<number, ScheduleEmployeeInfo>> {
  if (employeeIds.length === 0) return new Map();
  const { rows } = await db.query(
    `SELECT
       e.id,
       e.name,
       e.status,
       e.branch_id AS "branchId",
       EXISTS (
         SELECT 1
           FROM hr_users su
           JOIN role_permission_grants srpg ON srpg.role_id = su.role_id
           JOIN permissions sp ON sp.id = srpg.permission_id
          WHERE su.employee_id = e.id
            AND su.is_active = TRUE
            AND sp.key = 'planning.schedule.appear'
       ) AS "canAppearInSchedule",
       (SELECT u.role_id
          FROM hr_users u
         WHERE u.employee_id = e.id
           AND u.is_active = TRUE
         ORDER BY u.id
         LIMIT 1) AS "roleId"
     FROM employees e
     WHERE e.id = ANY($1::int[])
     -- A branch transfer locks the employee row FOR UPDATE, then checks the
     -- schedules (F7): this save and that transfer run one after the other.
     FOR SHARE OF e`,
    [employeeIds],
  );
  return new Map(rows.map(row => [Number(row.id), {
    id: Number(row.id),
    name: typeof row.name === 'string' ? row.name : null,
    status: row.status,
    branchId: row.branchId == null ? null : Number(row.branchId),
    roleId: row.roleId == null ? null : Number(row.roleId),
    canAppearInSchedule: row.canAppearInSchedule === true,
  }]));
}

async function loadBranchTeamTypeKeys(db: PoolClient, branchId: number): Promise<Set<string>> {
  const { rows } = await db.query<{ key: string }>(
    `SELECT tt.key FROM branch_team_types btt JOIN team_types tt ON tt.id = btt.team_type_id
      WHERE btt.branch_id = $1 AND tt.is_active`,
    [branchId],
  );
  return new Set(rows.map(r => r.key));
}

/**
 * @swagger
 * components:
 *   schemas:
 *     DaySchedule:
 *       type: object
 *       properties:
 *         date:
 *           type: string
 *           format: date
 *         teams:
 *           type: array
 *           items:
 *             type: object
 *         solos:
 *           type: array
 *           items:
 *             type: object
 */

/**
 * @swagger
 * /api/schedules/{date}:
 *   get:
 *     tags: [Schedules]
 *     summary: Retrieve day schedule for a specific date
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
 *         name: date
 *         required: true
 *         schema:
 *           type: string
 *           format: date
 *         description: Date (YYYY-MM-DD)
 *     responses:
 *       200:
 *         description: Day schedule retrieved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DaySchedule'
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/:date', requirePermission('planning.manage'), async (req, res) => {
  const authContext = await getOrBuildAuthContext(req as Request & { user: AuthUser });
  const date = String(req.params.date);
  const teams = await loadResolvedTeams(pool, date);
  res.json(await scopeScheduleForViewer(authContext, date, teams));
});

// DEC-028 D3: who among today's scheduled employees may move to a new team
// now, and why not. Computed on every read; the save re-checks the same rule.
router.get('/:date/team-moves', requirePermission('planning.manage'), async (req, res) => {
  const authContext = await getOrBuildAuthContext(req as Request & { user: AuthUser });
  const date = String(req.params.date);
  const teams = await loadResolvedTeams(pool, date);
  const { isVisible, nameByEmployee } = await resolveTeamVisibility(authContext, teams);
  const visible = teams.filter(isVisible);
  const employeeIds = [...new Set(visible.flatMap(team => team.memberEmployeeIds))];
  const facts = await loadTeamMoveFacts(pool, date, employeeIds);
  const visibleKeys = new Set(visible.map(team => team.key));
  // Named after the lead, as the cards are; a foreign team stays unnamed.
  const labelOf = (key: string) => {
    const team = teams.find(t => t.key === key);
    if (!team) return key;
    const leadName = visibleKeys.has(key) && team.leadEmployeeId != null ? nameByEmployee.get(team.leadEmployeeId) : null;
    return teamDisplayLabel(team, leadName, team.type?.name);
  };
  res.json({
    date,
    closedTeamKeys: [...facts.closedTeamKeys].filter(key => visibleKeys.has(key)),
    employees: employeeIds.map(employeeId => {
      const decision = decideTeamMove(employeeId, teamKeysOfEmployee(teams, employeeId), facts);
      return {
        ...decision,
        reasons: decision.blocks.map(block => teamMoveBlockMessage(block, labelOf)),
        // D1: they may join only a team created after this time.
        freeSince: decision.eligible ? freeSince(decision.teamKeys, facts) : null,
      };
    }),
  });
});

router.get('/:date/office-collection-notices', requirePermission('planning.manage'), async (req, res) => {
  const authContext = await getOrBuildAuthContext(req as Request & { user: AuthUser });
  const notices = await loadOfficeCollectionPlanningNotices(pool, authContext, String(req.params.date));
  res.json(notices);
});

/**
 * @swagger
 * /api/schedules/{date}:
 *   put:
 *     tags: [Schedules]
 *     summary: Create or update day schedule for a specific date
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
 *         name: date
 *         required: true
 *         schema:
 *           type: string
 *           format: date
 *         description: Date (YYYY-MM-DD)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DaySchedule'
 *     responses:
 *       200:
 *         description: Day schedule updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DaySchedule'
 *       400:
 *         description: Validation failed (e.g. inactive employee or missing roles)
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.put('/:date', requirePermission('planning.manage'), async (req, res) => {
  const scheduleDate = String(Array.isArray(req.params.date) ? req.params.date[0] : req.params.date);
  if (isPastPlanningDay(scheduleDate)) {
    return res.status(409).json(PAST_DAY_LOCKED_RESPONSE);
  }
  const authContext = await getOrBuildAuthContext(req as Request & { user: AuthUser });
  const branchId = authContext.actingBranchId ?? (req as any).scope?.branchId ?? null;
  if (!branchId) {
    return res.status(400).json({ error: 'يجب تحديد فرع فعال قبل حفظ جدول الفرق' });
  }
  const plan = resolveListAccessScope(authContext, 'routes.assign.view');
  // Wholesale replace is safe ONLY for an all-branches GLOBAL view (saw every
  // team unredacted). A selected branch — GLOBAL or branch-scoped — saw foreign
  // teams as placeholders, so it MUST merge to keep other branches' teams.
  const isGlobal = authContext.isSuperAdmin || plan.scope === 'GLOBAL';
  const privileged = isGlobal && authContext.actingBranchId == null;

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await lockPlanningScheduleMutation(db, scheduleDate);
    // Catalog edits wait for this save and this save waits for them: a slot
    // removed while a save validated against it would leave stored members
    // under a slot that no longer exists (updateTeamType locks FOR UPDATE).
    await db.query('SELECT id FROM team_types FOR SHARE');

    const catalog = await loadTeamTypeCatalog(db);
    const storedTeams = (await loadScheduledTeams(db, scheduleDate, { forUpdate: true }))
      .map(team => resolveTeam(team, catalog.get(team.teamType) ?? null));
    const { isVisible } = await resolveTeamVisibility(authContext, storedTeams, db);

    // The editor's own teams must still be what the editor loaded: the payload
    // is the full truth for them, so an outdated copy would drop a team saved
    // meanwhile (a move included) or revert its members.
    const clientRevision = typeof req.body?.revision === 'string' ? req.body.revision : null;
    if (clientRevision != null && clientRevision !== scheduleRevision(storedTeams.filter(isVisible))) {
      await db.query('ROLLBACK');
      return res.status(409).json({
        error: 'تغيّر جدول هذا اليوم منذ فتحته (حفظه شخص آخر أو من نافذة أخرى). أعد تحميل الصفحة ثم أعد تعديلاتك.',
        code: 'SCHEDULE_CHANGED',
      });
    }

    const storedKeys = new Set(storedTeams.map(t => t.key));
    const usedKeys = new Set([...storedKeys, ...(await loadUsedTeamKeys(db, scheduleDate))]);
    let proposed: ScheduledTeam[];
    try {
      // A key the day does not hold is a new team, and the server picks its
      // key: a deleted team's key would take over its leftover per-key rows
      // (routes, lists, closed cycle), possibly another branch's.
      proposed = parseScheduleTeams(req.body, () => {
        const key = nextTeamKey(usedKeys);
        usedKeys.add(key);
        return key;
      }, key => storedKeys.has(key));
    } catch (err) {
      await db.query('ROLLBACK');
      if (err instanceof SchedulePayloadError) return res.status(400).json({ error: err.message });
      throw err;
    }

    // Branch-isolation merge (GAP-DS-005): foreign teams always come from the
    // stored row; a payload that writes under a foreign key is rejected.
    let merged: ScheduledTeam[] = proposed;
    if (!privileged) {
      const visibleKeys = new Set(storedTeams.filter(isVisible).map(t => t.key));
      const merge = mergeScheduledTeams(proposed, storedTeams, team => visibleKeys.has(team.key));
      if (merge.conflictKey) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تعذّر الحفظ: الفريق يخص فرعاً آخر. أعد تحميل الصفحة ثم احفظ من جديد.',
          code: 'SCHEDULE_SLOT_OWNED_BY_OTHER_BRANCH',
          teamKey: merge.conflictKey,
        });
      }
      merged = merge.merged;
    }

    // DEC-028 D1/D5: a team whose plan ended («إنهاء الخطة») is fixed for the day.
    const closedTeamKeys = await loadClosedTeamKeys(db, scheduleDate);
    const changedClosedKey = findChangedClosedTeam(storedTeams, merged, closedTeamKeys);
    if (changedClosedKey) {
      await db.query('ROLLBACK');
      return res.status(409).json({
        error: 'تعذّر الحفظ: خطة هذا الفريق انتهت، فلا يتغيّر نوعه ولا أعضاؤه ولا يُحذف. لنقل موظف منه أضِفه إلى فريق جديد.',
        code: 'TEAM_PLAN_CLOSED',
        teamKey: changedClosedKey,
      });
    }

    // Only the editor's own teams are validated; foreign teams are restored verbatim.
    const employeeIds = [...new Set(proposed.flatMap(t => Object.values(t.members).flat()))];
    const employees = await loadScheduleEmployees(db, employeeIds);

    // DEC-028: an employee may sit in several teams of the day only by moving
    // to a new team after the plan of the earlier ones ended — or, DEC-029, as
    // a caller serving the caller slots of several teams.
    const storedByKeyForMoves = new Map(storedTeams.map(t => [t.key, t]));
    const placements = new Map<number, number>();
    for (const team of merged) {
      for (const id of new Set(Object.values(team.members).flat())) placements.set(id, (placements.get(id) ?? 0) + 1);
    }
    const repeaters = [...placements].filter(([, count]) => count > 1).map(([id]) => id);
    const movePlan: TeamMovePlan = repeaters.length === 0
      ? { ok: true, repeatableEmployeeIds: new Set<number>(), joins: [] }
      : planTeamMoves({
          merged,
          stored: storedTeams,
          facts: await loadTeamMoveFacts(db, scheduleDate, repeaters),
          employeeName: id => {
            const name = employees.get(id)?.name;
            return name ? `${name} (#${id})` : `الموظف #${id}`;
          },
          teamLabel: key => {
            const team = merged.find(t => t.key === key);
            if (!team) return key;
            const type = catalog.get(team.teamType) ?? null;
            const leadId = resolveTeam(team, type).leadEmployeeId;
            return teamDisplayLabel(team, leadId != null ? employees.get(leadId)?.name : null, type?.name);
          },
          // DEC-029: caller slots may repeat across the day's teams.
          isCallerSlot: (teamType, slotKey) =>
            catalog.get(teamType)?.slots.find(s => s.slotKey === slotKey)?.slotFunction === 'caller',
        });
    if (movePlan.ok === false) {
      await db.query('ROLLBACK');
      return res.status(409).json({ error: movePlan.error, code: 'TEAM_MOVE_NOT_ALLOWED', employeeId: movePlan.employeeId });
    }
    // Join and creation times are server-owned: kept from the stored row,
    // stamped on a new move and on a team saved for the first time (D1).
    const joinedNow = new Date().toISOString();
    for (const team of merged) {
      const storedTeam = storedByKeyForMoves.get(team.key);
      const kept = { ...(storedTeam?.joinedAt ?? {}) };
      for (const join of movePlan.joins) {
        if (join.teamKey === team.key) kept[String(join.employeeId)] = joinedNow;
      }
      team.joinedAt = normalizeJoinedAt(kept, team.members);
      team.createdAt = storedTeam ? storedTeam.createdAt : joinedNow;
    }

    const validation = validateScheduledTeams({
      teams: proposed,
      catalog,
      branchTeamTypes: await loadBranchTeamTypeKeys(db, Number(branchId)),
      storedTypeByKey: new Map(storedTeams.map(t => [t.key, t.teamType])),
      employees,
      branchId: Number(branchId),
      repeatableEmployeeIds: movePlan.repeatableEmployeeIds,
      storedTeams,
    });
    if ('error' in validation) {
      await db.query('ROLLBACK');
      // teamIndex: position among the payload's own teams, as the cards are ordered.
      return res.status(400).json({ error: validation.error, teamIndex: validation.teamIndex ?? null });
    }

    // A team bound to a work scope, an assignment or an exclusion for the day
    // keeps its identity (type + members). The shared date lock makes this
    // check atomic with sync, curation, reconciliation, and list generation.
    const { rows: frozenRows } = await db.query(
      `SELECT DISTINCT team_key AS "teamKey", team_snapshot AS "teamSnapshot"
         FROM planning_task_exclusions
        WHERE planning_date = $1::date
          AND exclusion_scope = 'team'
          AND revoked_at IS NULL
       UNION ALL
       SELECT DISTINCT team_key AS "teamKey", NULL::jsonb AS "teamSnapshot"
         FROM work_scopes
        WHERE date = $1::date
       UNION ALL
       SELECT DISTINCT assigned_team_key AS "teamKey", NULL::jsonb AS "teamSnapshot"
         FROM open_tasks
        WHERE assigned_for_date = $1::date
          AND assigned_team_key IS NOT NULL
          AND status IN (
            'assigned', 'in_scheduling', 'scheduled', 'waiting_execution',
            'in_execution', 'ended'
          )`,
      [scheduleDate],
    );
    const storedByKey = new Map(storedTeams.map(t => [t.key, t]));
    const mergedByKey = new Map(merged.map(t => [t.key, t]));
    const checkedKeys = new Set<string>();
    for (const row of frozenRows) {
      const teamKey = String(row.teamKey ?? '');
      if (!teamKey || checkedKeys.has(teamKey)) continue;
      checkedKeys.add(teamKey);
      const before = teamIdentity(row.teamSnapshot ?? storedByKey.get(teamKey), teamKey);
      const after = teamIdentity(mergedByKey.get(teamKey), teamKey);
      if (before !== after) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تعذّر الحفظ: هوية الفريق مرتبطة بنطاق عمل أو إسناد أو قرار استبعاد لهذا اليوم.',
          code: 'TEAM_SLOT_FROZEN',
          teamKey,
        });
      }
    }

    const { rows: generatedTeamRows } = await db.query(
      'SELECT DISTINCT team_key FROM telemarketing_task_lists WHERE date = $1',
      [scheduleDate],
    );
    for (const gr of generatedTeamRows) {
      const key = String(gr.team_key);
      if (storedByKey.has(key) && !mergedByKey.has(key)) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تعذّر الحفظ: لا يمكن حذف الفريق بعد توليد جهات اتصاله لهذا اليوم.',
          code: 'TEAM_FROZEN_AFTER_GENERATION',
          teamKey: key,
        });
      }
    }

    // A team with a visit still to run (booked, instant, pulled or moved in)
    // cannot leave the day: the visit would point at a team that no longer
    // exists and its crew could not start the next one.
    const removedKeys = [...storedByKey.keys()].filter(key => !mergedByKey.has(key));
    if (removedKeys.length > 0) {
      const { rows: liveVisitRows } = await db.query<{ teamKey: string }>(
        `SELECT DISTINCT COALESCE(NULLIF(reassigned_team_snapshot->>'teamKey', ''), team_snapshot->>'teamKey') AS "teamKey"
           FROM field_visits
          WHERE scheduled_date = $1::date
            AND status IN ('scheduled', 'in_progress')
            AND COALESCE(NULLIF(reassigned_team_snapshot->>'teamKey', ''), team_snapshot->>'teamKey') = ANY($2::text[])`,
        [scheduleDate, removedKeys],
      );
      if (liveVisitRows.length > 0) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          error: 'تعذّر الحفظ: لا يُحذف فريق لديه زيارات محجوزة أو جارية اليوم. انقل زياراته إلى فريق آخر أو ألغِها أولاً.',
          code: 'TEAM_HAS_OPEN_VISITS',
          teamKey: String(liveVisitRows[0].teamKey),
        });
      }
    }

    const stored = serializeScheduledTeams(merged);
    await db.query(
      `INSERT INTO day_schedules (date, teams, solos) VALUES ($1, $2, $3)
       ON CONFLICT (date) DO UPDATE SET teams = $2, solos = $3`,
      [scheduleDate, JSON.stringify(stored.teams), JSON.stringify(stored.solos)],
    );
    await db.query('COMMIT');
    // Re-scope the response so the saver doesn't receive other branches' identities back.
    // The stored (normalized) form, so the revision sent back matches the next load.
    const saved = stored.teams.map(team => resolveTeam(team, catalog.get(team.teamType) ?? null));
    return res.json(await scopeScheduleForViewer(authContext, scheduleDate, saved));
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
});

export default router;
