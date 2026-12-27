import { Router } from 'express';
import pool from '../db.js';
import { requirePermission } from '../middleware/permission.js';
import { getPlanningMarketingTargets } from '../services/planningMarketingTargets.js';
import { syncAssignedTasks } from '../services/assignedTasks.js';
import { buildClientLifecycleStatusSql } from '../services/customerOwnership.js';
import {
  buildExcludedTaskTeamPredicate,
  buildPlanningTaskExcludedPredicate,
  CONTACT_GRAIN_INDEX_PREDICATE_SQL,
  isContactHeldByEndedPlan,
  refreshContactTargetVisitType,
} from '../services/planningContactTargetScope.js';
import {
  applyPlanningCuration,
  assertPlanningTeamSubject,
  getPlanningCurationDashboard,
  lockPlanningDayMutation,
  PlanningCurationError,
  previewPlanningCuration,
  type PlanningCurationAction,
  type PlanningCurationSelector,
  type PlanningDashboardFilters,
  type PlanningExclusionLayer,
} from '../services/planningTaskCuration.js';
import {
  assertPlanningDayCycleWritable,
  closePlanningDayCycle,
  getPlanningDayCycle,
  PlanningDayCycleError,
  previewPlanningDayCycleClose,
} from '../services/planningDayCycle.js';

const router = Router();

function sendPlanningCurationError(res: any, error: unknown) {
  if (error instanceof PlanningDayCycleError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  if (error instanceof PlanningCurationError) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  console.error('Planning curation error:', error);
  return res.status(500).json({ error: 'فشل تنفيذ عملية تنقية التخطيط' });
}

type ContactTargetWorkspaceStatus = 'assigned' | 'queued' | 'contacted' | 'closed';

async function reconcileContactTargetWorkspace(
  date: string,
  teamKey: string,
  branchId: number,
  userId: number | null,
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await lockPlanningDayMutation(db, branchId, date);

    const { rows: taskRows } = await db.query(
      `WITH scoped_tasks AS (
         SELECT
           ot.id AS "taskId",
           ot.client_id AS "clientId",
           ot.status,
           ot.excluded_for_date::text AS "excludedForDate",
           ${buildPlanningTaskExcludedPredicate('ot', '$1', '$2')} AS "isPlanningExcluded",
           (
             ot.status NOT IN ('open', 'needs_follow_up', 'assigned')
             OR EXISTS (
               SELECT 1
                 FROM telemarketing_task_list_items committed_item
                WHERE committed_item.open_task_id = ot.id
             )
           ) AS "isCommitted",
           COALESCE(ttc.contact_target_visit_type, 'marketing') AS "visitType",
           CASE
             WHEN ttc.location_basis IN ('contract', 'device') THEN inst.installation_geo_unit_id
             ELSE COALESCE(c.neighborhood, c.district)
           END AS "workLocationGeoUnitId"
         FROM open_tasks ot
         JOIN clients c ON c.id = ot.client_id
         JOIN task_type_config ttc ON ttc.task_type = ot.task_type
         LEFT JOIN installed_devices inst
           ON inst.id = ot.device_id
          AND ttc.location_basis IN ('contract', 'device')
         WHERE ot.branch_id = $3
           AND ot.client_id IS NOT NULL
           AND (
             (
               ot.assigned_team_key = $1
               AND ot.status = 'assigned'
               AND ot.assigned_for_date = $2::date
             )
             OR (
               EXISTS (
                 SELECT 1
                   FROM contact_target_open_tasks existing_link
                  WHERE existing_link.open_task_id = ot.id
                    AND existing_link.branch_id = ot.branch_id
                    AND existing_link.team_key = $1
                    AND existing_link.date = $2::date
               )
             )
           )
       )
       SELECT
         st.*,
         ct.id AS "contactTargetId",
         ct.status AS "contactTargetStatus",
         ct.closing_reason AS "closingReason"
       FROM scoped_tasks st
       LEFT JOIN LATERAL (
         SELECT id, status, closing_reason
           FROM contact_targets
          WHERE branch_id = $3
            AND target_type = 'client'
            AND target_id = st."clientId"
            AND date = $2::date
            AND team_key = $1
            AND work_location_geo_unit_id IS NOT DISTINCT FROM st."workLocationGeoUnitId"
          ORDER BY id DESC
          LIMIT 1
       ) ct ON true
       ORDER BY st."clientId", st."workLocationGeoUnitId" NULLS LAST, st."taskId"`,
      [teamKey, date, branchId],
    );

    const tasksByContactContext = new Map<string, any[]>();
    for (const row of taskRows) {
      const clientId = Number(row.clientId);
      if (!Number.isInteger(clientId) || clientId <= 0) continue;
      const workLocationKey = row.workLocationGeoUnitId == null ? 'null' : String(row.workLocationGeoUnitId);
      const key = `${clientId}:${workLocationKey}`;
      if (!tasksByContactContext.has(key)) tasksByContactContext.set(key, []);
      tasksByContactContext.get(key)!.push(row);
    }

    for (const [, contextTasks] of tasksByContactContext) {
      // DEC-009 لبنة 8: generation is a one-way freeze. A task that has entered
      // a call list (or moved past `assigned`) belongs to the list/visit layer;
      // reconciliation must never rewrite its link. A task released back to its
      // waiting status (syncAssignedTasks step 9 already closed its link) is not
      // part of this team's workspace any more either. Only uncommitted
      // `assigned` tasks and pre-generation exclusions are reconciled here.
      const clientTasks = contextTasks.filter(task =>
        task.isCommitted !== true
        && (task.status === 'assigned' || task.isPlanningExcluded === true),
      );
      if (clientTasks.length === 0) continue;

      const first = clientTasks[0];
      const clientId = Number(first.clientId);
      let contactTargetId = Number(first.contactTargetId);

      if (
        (!Number.isInteger(contactTargetId) || contactTargetId <= 0)
        && first.workLocationGeoUnitId == null
      ) {
        // A contact target cannot have a stable constitutional grain without a
        // resolved work location. Keep a historical NULL-grain target if one
        // already exists, but never create another ambiguous one.
        continue;
      }
      if (!Number.isInteger(contactTargetId) || contactTargetId <= 0) {
        if (await isContactHeldByEndedPlan(db, {
          branchId, clientId, workLocationGeoUnitId: first.workLocationGeoUnitId ?? null, date,
        })) continue;
        const { rows } = await db.query(
          `INSERT INTO contact_targets (
             branch_id, target_type, target_id, target_stage, visit_type,
             source_type, source_id, supervisor_hr_user_id, zone_id, status,
             date, team_key, work_location_geo_unit_id
           )
           VALUES ($1, 'client', $2, 'lead', $6, 'lead', $2, NULL, $3, 'new', $4::date, $5, $3)
           ON CONFLICT (branch_id, target_type, target_id, work_location_geo_unit_id, date)
           WHERE ${CONTACT_GRAIN_INDEX_PREDICATE_SQL}
           DO UPDATE SET
             team_key = EXCLUDED.team_key,
             updated_at = NOW()
           WHERE contact_targets.status = 'new'
             AND NOT EXISTS (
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
           RETURNING id`,
          [branchId, clientId, first.workLocationGeoUnitId ?? null, date, teamKey, first.visitType ?? 'marketing'],
        );
        contactTargetId = Number(rows[0]?.id);
      }

      if (!Number.isInteger(contactTargetId) || contactTargetId <= 0) continue;

      for (const task of clientTasks) {
        const taskId = Number(task.taskId);
        if (!Number.isInteger(taskId) || taskId <= 0) continue;
        const linkStatus = task.isPlanningExcluded === true ? 'excluded' : 'ready';

        // The WHERE clause is a second line of defence for the freeze: a link
        // that generation marked `queued` is never rewritten by reconciliation.
        await db.query(
          `INSERT INTO contact_target_open_tasks (
             contact_target_id, open_task_id, branch_id, team_key, date, link_status
           )
           VALUES ($1, $2, $3, $4, $5::date, $6)
           ON CONFLICT (contact_target_id, open_task_id, date)
           DO UPDATE SET
             branch_id = EXCLUDED.branch_id,
             team_key = EXCLUDED.team_key,
             link_status = EXCLUDED.link_status,
             updated_at = NOW()
           WHERE contact_target_open_tasks.link_status <> 'queued'`,
          [contactTargetId, taskId, branchId, teamKey, date, linkStatus],
        );

        await db.query(
          `UPDATE open_tasks
              SET contact_target_id = $1,
                  updated_at = NOW()
            WHERE id = $2
              AND branch_id = $3`,
          [contactTargetId, taskId, branchId],
        );
      }

      await refreshContactTargetVisitType(db, contactTargetId);

      // Planning exclusion is an overlay, not a contact lifecycle transition.
      // A pre-generation curation decision may update the task link, but it must
      // never close or re-open contact_targets (DEC-009 R-6).
    }

    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

/**
 * @swagger
 * components:
 *   schemas:
 *     PlanningMarketingTarget:
 *       type: object
 *       properties:
 *         clientId:
 *           type: integer
 *         clientName:
 *           type: string
 *         phone:
 *           type: string
 *         zoneId:
 *           type: integer
 *         zoneName:
 *           type: string
 *         status:
 *           type: string
 *         tasks:
 *           type: array
 *           items:
 *             type: object
 */

/**
 * @swagger
 * /api/planning/marketing-targets:
 *   get:
 *     tags: [Planning]
 *     summary: Get planning marketing targets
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
 *         required: true
 *         description: Date in YYYY-MM-DD format
 *       - in: query
 *         name: teamKey
 *         schema:
 *           type: string
 *         required: true
 *         description: Team key (team_X or solo_X)
 *       - in: query
 *         name: mode
 *         schema:
 *           type: string
 *           enum: [assigned, planning]
 *         required: false
 *         description: Mode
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
 *                 $ref: '#/components/schemas/PlanningMarketingTarget'
 *       400:
 *         description: Bad Request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal Server Error
 */
router.get('/marketing-targets', requirePermission('planning.manage'), async (req, res) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : '';
    const teamKey = typeof req.query.teamKey === 'string' ? req.query.teamKey : '';
    const branchId = req.authContext?.actingBranchId ?? null;
    const mode = req.query.mode === 'assigned' ? 'assigned' : 'planning';
    // ?countsOnly=true → per-station counts only, without the (expensive) lead list.
    const countsOnly = req.query.countsOnly === 'true';

    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }

    if (!/^(team|solo)_\d+$/.test(teamKey)) {
      return res.status(400).json({ error: 'teamKey must be team_X or solo_X' });
    }

    if (branchId == null) {
      return res.status(400).json({ error: 'A branch context is required' });
    }
    await assertPlanningTeamSubject(req.authContext!, date, teamKey, branchId);

    const result = await getPlanningMarketingTargets({ date, teamKey, branchId, mode, countsOnly });

    return res.json(result);
  } catch (err: any) {
    if (err instanceof PlanningCurationError) return sendPlanningCurationError(res, err);
    console.error('Failed to calculate planning marketing targets:', err);
    return res.status(500).json({ error: err.message || 'Failed to calculate marketing targets' });
  }
});

/**
 * Server-filtered planning curation workspace.
 *
 * The same canonical selector is used for the page, preview and apply. This is
 * deliberately separate from the legacy lifecycle dashboard during the
 * compatibility window so a filter can never be visual-only.
 */
router.get('/contact-targets-dashboard/curation', requirePermission('planning.manage'), async (req, res) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : '';
    const teamKey = typeof req.query.teamKey === 'string' ? req.query.teamKey : '';
    const branchId = req.authContext?.actingBranchId ?? null;
    if (branchId == null) {
      return res.status(400).json({ error: 'يجب تحديد فرع فعّال', code: 'BRANCH_REQUIRED' });
    }
    let filters: PlanningDashboardFilters = {};
    if (typeof req.query.filters === 'string' && req.query.filters.trim()) {
      if (req.query.filters.length > 20_000) {
        return res.status(400).json({ error: 'حجم الفلاتر أكبر من المسموح' });
      }
      try {
        filters = JSON.parse(req.query.filters);
      } catch {
        return res.status(400).json({ error: 'صيغة الفلاتر غير صالحة' });
      }
    }

    const cycle = await getPlanningDayCycle(pool, branchId, date, teamKey);
    const response = await getPlanningCurationDashboard({
      authContext: req.authContext!,
      date,
      teamKey,
      branchId,
      closedCycle: cycle.status === 'closed',
      filters,
      page: Number(req.query.page ?? 1),
      limit: Number(req.query.limit ?? 50),
      sortBy: typeof req.query.sortBy === 'string' ? req.query.sortBy : undefined,
      sortDir: req.query.sortDir === 'desc' ? 'desc' : 'asc',
    });
    return res.json({ ...response, cycle });
  } catch (error) {
    return sendPlanningCurationError(res, error);
  }
});

router.post('/contact-targets-dashboard/curation/preview', requirePermission('planning.manage'), async (req, res) => {
  try {
    const branchId = req.authContext?.actingBranchId ?? null;
    if (branchId == null) {
      return res.status(400).json({ error: 'يجب تحديد فرع فعّال', code: 'BRANCH_REQUIRED' });
    }
    const date = typeof req.body?.date === 'string' ? req.body.date : '';
    const teamKey = typeof req.body?.teamKey === 'string' ? req.body.teamKey : '';
    await assertPlanningDayCycleWritable(pool, branchId, date, teamKey);
    const response = await previewPlanningCuration({
      authContext: req.authContext!,
      date,
      teamKey,
      branchId,
      action: req.body?.action as PlanningCurationAction,
      layer: req.body?.layer as PlanningExclusionLayer,
      selector: req.body?.selector as PlanningCurationSelector,
      reasonCode: req.body?.reasonCode,
      reasonText: req.body?.reasonText,
    });
    return res.json(response);
  } catch (error) {
    return sendPlanningCurationError(res, error);
  }
});

router.post('/contact-targets-dashboard/close/preview', requirePermission('planning.manage'), async (req, res) => {
  try {
    const date = typeof req.body?.date === 'string' ? req.body.date : '';
    const teamKey = typeof req.body?.teamKey === 'string' ? req.body.teamKey : '';
    const branchId = req.authContext?.actingBranchId ?? null;
    if (branchId == null) {
      return res.status(400).json({ error: 'A branch context is required', code: 'BRANCH_REQUIRED' });
    }
    await assertPlanningTeamSubject(req.authContext!, date, teamKey, branchId);
    return res.json(await previewPlanningDayCycleClose({ branchId, date, teamKey }));
  } catch (error) {
    return sendPlanningCurationError(res, error);
  }
});

router.post('/contact-targets-dashboard/close', requirePermission('planning.manage'), async (req, res) => {
  try {
    const date = typeof req.body?.date === 'string' ? req.body.date : '';
    const teamKey = typeof req.body?.teamKey === 'string' ? req.body.teamKey : '';
    const branchId = req.authContext?.actingBranchId ?? null;
    if (branchId == null) {
      return res.status(400).json({ error: 'A branch context is required', code: 'BRANCH_REQUIRED' });
    }
    await assertPlanningTeamSubject(req.authContext!, date, teamKey, branchId);
    const result = await closePlanningDayCycle({
      branchId,
      date,
      teamKey,
      closedBy: req.authContext?.userId ?? null,
      reason: 'plan_ended_manual',
    });
    return res.json({ date, teamKey, ...result });
  } catch (error) {
    return sendPlanningCurationError(res, error);
  }
});

router.post('/contact-targets-dashboard/curation/apply', requirePermission('planning.manage'), async (req, res) => {
  try {
    const previewToken = typeof req.body?.previewToken === 'string'
      ? req.body.previewToken
      : '';
    if (!previewToken) {
      return res.status(400).json({ error: 'previewToken مطلوب', code: 'PREVIEW_TOKEN_REQUIRED' });
    }
    const response = await applyPlanningCuration({
      authContext: req.authContext!,
      previewToken,
    });
    return res.json(response);
  } catch (error) {
    return sendPlanningCurationError(res, error);
  }
});

/**
 * /api/planning/contact-targets-dashboard:
 * Daily planning workspace with dual layers:
 *   - Generated snapshot (contact_targets + today's task list for this team)
 *   - Live delta after generation (currently assigned / excluded tasks not yet in snapshot)
 *
 * PRE-GENERATION:
 *   Shows the live eligibility set from open_tasks.
 *
 * POST-GENERATION:
 *   Keeps the generated snapshot as the primary status source, but also returns
 *   live pending tasks so the UI can surface "new since last generation" and
 *   "generated row with extra live work" without pretending they are already in
 *   the call list.
 */
router.post('/contact-targets-dashboard/sync', requirePermission('planning.manage'), async (req, res) => {
  try {
    const date = typeof req.body?.date === 'string' ? req.body.date : '';
    const teamKey = typeof req.body?.teamKey === 'string' ? req.body.teamKey : '';
    const branchId = req.authContext?.actingBranchId ?? null;

    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    if (!/^(team|solo)_\d+$/.test(teamKey)) {
      return res.status(400).json({ error: 'teamKey must be team_X or solo_X' });
    }
    if (branchId == null) {
      return res.status(400).json({ error: 'A branch context is required' });
    }
    await assertPlanningTeamSubject(req.authContext!, date, teamKey, branchId);
    await assertPlanningDayCycleWritable(pool, branchId, date, teamKey);

    const sync = await syncAssignedTasks({
      date,
      teamKey,
      branchId,
      performedBy: req.authContext?.userId ?? null,
    });

    await reconcileContactTargetWorkspace(date, teamKey, branchId, req.authContext?.userId ?? null);

    return res.json({
      date,
      teamKey,
      counts: {
        planned: sync.plannedTaskIds.length,
        eligible: sync.eligibleTaskIds.length,
        newlyAssigned: sync.newlyAssignedIds.length,
        released: sync.releasedIds.length,
      },
      taskIds: {
        newlyAssigned: sync.newlyAssignedIds,
        released: sync.releasedIds,
      },
    });
  } catch (err: any) {
    if (err instanceof PlanningCurationError || err instanceof PlanningDayCycleError) {
      return sendPlanningCurationError(res, err);
    }
    console.error('Failed to sync contact targets dashboard:', err);
    return res.status(500).json({ error: err.message || 'Failed to sync contact targets dashboard' });
  }
});

router.get('/contact-targets-dashboard', requirePermission('planning.manage'), async (req, res) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : '';
    const teamKey = typeof req.query.teamKey === 'string' ? req.query.teamKey : '';
    const branchId = req.authContext?.actingBranchId ?? null;

    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    if (!/^(team|solo)_\d+$/.test(teamKey)) {
      return res.status(400).json({ error: 'teamKey must be team_X or solo_X' });
    }
    if (branchId == null) {
      return res.status(400).json({ error: 'A branch context is required' });
    }
    await assertPlanningTeamSubject(req.authContext!, date, teamKey, branchId);

    const { rows: taskListRows } = await pool.query(
      `SELECT id, created_at AS "createdAt" FROM telemarketing_task_lists
        WHERE team_key = $1 AND date = $2 AND branch_id = $3
        LIMIT 1`,
      [teamKey, date, branchId],
    );
    const taskListGenerated = taskListRows.length > 0;
    const taskListGeneratedAt = taskListRows[0]?.createdAt ?? null;

    const { rows: clientIdRows } = await pool.query(
      `SELECT DISTINCT sub.client_id
         FROM (
           SELECT tli.entity_id AS client_id
             FROM telemarketing_task_list_items tli
             JOIN telemarketing_task_lists tl ON tl.id = tli.task_list_id
            WHERE tl.team_key = $1
              AND tl.date = $2
              AND tl.branch_id = $3
              AND tli.entity_type = 'client'

           UNION

           SELECT ot.client_id
             FROM open_tasks ot
           WHERE ot.assigned_team_key = $1
             AND ot.branch_id = $3
             AND ot.status = 'assigned'
             AND ot.assigned_for_date = $4::date
             AND (ot.excluded_for_date IS NULL OR ot.excluded_for_date <> $4::date)

           UNION

           SELECT ot.client_id
             FROM open_tasks ot
           WHERE ot.branch_id = $3
             AND ${buildExcludedTaskTeamPredicate('ot', '$1', '$4')}

           UNION

           SELECT ct.target_id AS client_id
             FROM contact_targets ct
            WHERE ct.branch_id = $3
              AND ct.target_type = 'client'
              AND ct.date = $4::date
              AND ct.team_key = $1

           UNION

           SELECT ot.client_id
             FROM contact_target_open_tasks ctot
             JOIN open_tasks ot ON ot.id = ctot.open_task_id
            WHERE ctot.branch_id = $3
              AND ctot.team_key = $1
              AND ctot.date = $4::date
       ) sub`,
      [teamKey, date, branchId, date],
    );
    const clientIds = clientIdRows.map((r: any) => Number(r.client_id));

    if (clientIds.length === 0) {
      return res.json({
        teamKey,
        date,
        taskListGenerated,
        taskListGeneratedAt,
        newEligibleCount: 0,
        generatedCount: 0,
        pendingSyncCount: 0,
        clients: [],
        summary: { assigned: 0, queued: 0, contacted: 0, closed: 0 },
      });
    }

    const { rows: clientRows } = await pool.query(
      `SELECT
         c.id,
         c.name,
         c.mobile,
         c.contacts,
         ${buildClientLifecycleStatusSql('c')} AS "candidateStatus",
         gu.name AS "stationName",
         ct.id AS "contactTargetId",
         ct.status AS "contactTargetStatus",
         ct.latest_call_outcome AS "contactTargetOutcome",
         ct_work_gu.name AS "contactTargetWorkLocationName"
       FROM clients c
       LEFT JOIN geo_units gu
         ON gu.id = c.neighborhood
       LEFT JOIN contact_targets ct
         ON ct.branch_id = $4
        AND ct.target_type = 'client'
        AND ct.target_id = c.id
        AND ct.date = $2::date
        AND ct.team_key = $3
       LEFT JOIN geo_units ct_work_gu
         ON ct_work_gu.id = COALESCE(ct.work_location_geo_unit_id, ct.zone_id)
       WHERE c.id = ANY($1::int[])`,
      [clientIds, date, teamKey, branchId],
    );
    const clientMetaById = new Map<number, any>();
    const contactTargetMetaByContext = new Map<string, any>();
    clientRows.forEach((r: any) => {
      const clientId = Number(r.id);
      if (!clientMetaById.has(clientId)) clientMetaById.set(clientId, r);
      const contactTargetId = Number(r.contactTargetId);
      if (Number.isInteger(contactTargetId) && contactTargetId > 0) {
        contactTargetMetaByContext.set(`ct:${contactTargetId}`, r);
      }
    });

    const { rows: taskRows } = await pool.query(
      `SELECT
         ot.id                                    AS "taskId",
         ot.client_id                             AS "clientId",
         ot.task_type                             AS "taskType",
         ot.task_family                           AS "taskFamily",
         ot.status,
         ot.due_date                              AS "dueDate",
         ot.expected_date                         AS "expectedDate",
         ot.priority,
         ot.excluded_for_date                     AS "excludedForDate",
         ot.excluded_reason                       AS "excludedReason",
         ot.last_waiting_status                   AS "lastWaitingStatus",
         ot.attempt_count                         AS "attemptCount",
         COALESCE(ctot.contact_target_id, task_tli.contact_target_id)
                                                   AS "taskContactTargetId",
         COALESCE(
           ctot.link_status,
           CASE
             WHEN task_tli.contact_target_id IS NULL THEN NULL
             WHEN task_ct.status = 'closed' THEN 'closed'
             WHEN task_tli.status IN ('booked', 'closed', 'completed') THEN 'closed'
             WHEN task_tli.status = 'excluded' THEN 'excluded'
             WHEN task_tli.status IN ('queued', 'in_call_list') THEN 'queued'
             ELSE 'ready'
           END
         )                                        AS "contactTargetTaskStatus",
         task_ct.work_location_geo_unit_id        AS "workLocationGeoUnitId",
         work_gu.name                             AS "workLocationName",
         task_ct.status                           AS "taskContactTargetStatus",
         COALESCE(ttc.arabic_label, ot.task_type) AS "taskTypeLabel"
       FROM open_tasks ot
       LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
       LEFT JOIN contact_target_open_tasks ctot
         ON ctot.open_task_id = ot.id
        AND ctot.branch_id = ot.branch_id
        AND ctot.team_key = $3
        AND ctot.date = $4::date
       LEFT JOIN telemarketing_task_lists task_tl
         ON task_tl.team_key = $3
        AND task_tl.date = $5
        AND task_tl.branch_id = ot.branch_id
       LEFT JOIN telemarketing_task_list_items task_tli
         ON task_tli.task_list_id = task_tl.id
        AND task_tli.entity_type = 'client'
        AND task_tli.entity_id = ot.client_id
        AND task_tli.open_task_id = ot.id
       LEFT JOIN contact_targets task_ct
         ON task_ct.id = COALESCE(ctot.contact_target_id, task_tli.contact_target_id)
       LEFT JOIN geo_units work_gu ON work_gu.id = COALESCE(task_ct.work_location_geo_unit_id, task_ct.zone_id)
       WHERE ot.client_id = ANY($1::int[])
         AND ot.branch_id = $2
         AND ot.status IN ('assigned','in_scheduling','scheduled','waiting_execution',
                           'in_execution','open','needs_follow_up')
         AND (
           ctot.contact_target_id IS NOT NULL
           OR task_tli.contact_target_id IS NOT NULL
           OR (
             ot.assigned_team_key = $3
             AND ot.assigned_for_date = $4::date
           )
           OR (
             ${buildExcludedTaskTeamPredicate('ot', '$3', '$4')}
           )
         )
         AND COALESCE(
           ctot.link_status,
           CASE
             WHEN task_tli.contact_target_id IS NULL THEN NULL
             WHEN task_ct.status = 'closed' THEN 'closed'
             WHEN task_tli.status IN ('booked', 'closed', 'completed') THEN 'closed'
             WHEN task_tli.status = 'excluded' THEN 'excluded'
             WHEN task_tli.status IN ('queued', 'in_call_list') THEN 'queued'
             ELSE 'ready'
           END,
           'ready'
         ) <> 'closed'
       ORDER BY ot.client_id, ot.created_at`,
      [clientIds, branchId, teamKey, date, date],
    );

    const { rows: listItemRows } = await pool.query(
      `SELECT
         tli.entity_id AS "clientId",
         tli.id AS "itemId",
         tli.status AS "itemStatus",
         tli.call_outcome AS "callOutcome",
         tli.open_task_id AS "openTaskId",
         tli.contact_target_id AS "contactTargetId"
       FROM telemarketing_task_list_items tli
       JOIN telemarketing_task_lists tl ON tl.id = tli.task_list_id
       WHERE tl.team_key = $1
         AND tl.date = $2
         AND tl.branch_id = $3
         AND tli.entity_type = 'client'
         AND tli.entity_id = ANY($4::int[])`,
      [teamKey, date, branchId, clientIds],
    );
    const listItemByContext = new Map<string, any>();
    listItemRows.forEach((r: any) => {
      const contactTargetId = Number(r.contactTargetId);
      const openTaskId = Number(r.openTaskId);
      const clientId = Number(r.clientId);
      const key = Number.isInteger(contactTargetId) && contactTargetId > 0
        ? `ct:${contactTargetId}`
        : Number.isInteger(openTaskId) && openTaskId > 0
          ? `task:${openTaskId}`
          : `client:${clientId}`;
      listItemByContext.set(key, r);
    });

    // Source: field_visits (canonical post-Phase-4). team identified via team_snapshot->>'teamKey'.
    const { rows: apptRows } = await pool.query(
      `SELECT
         fv.client_id            AS "clientId",
         fv.id                   AS "appointmentId",
         fv.scheduled_date::text AS "appointmentDate",
         fv.scheduled_time       AS "appointmentTime"
       FROM field_visits fv
       WHERE fv.team_snapshot->>'teamKey' = $1
         AND fv.scheduled_date = $2::date
         AND fv.branch_id      = $3
         AND fv.client_id      = ANY($4::int[])
         AND fv.status         IN ('scheduled','in_progress','ended','completed')
       ORDER BY fv.created_at DESC`,
      [teamKey, date, branchId, clientIds],
    );
    const apptByClient = new Map<number, any>();
    apptRows.forEach((r: any) => {
      if (!apptByClient.has(Number(r.clientId))) apptByClient.set(Number(r.clientId), r);
    });

    const tasksByContext = new Map<string, any[]>();
    taskRows.forEach((r: any) => {
      const contactTargetId = Number(r.taskContactTargetId);
      const clientId = Number(r.clientId);
      const key = Number.isInteger(contactTargetId) && contactTargetId > 0
        ? `ct:${contactTargetId}`
        : `client:${clientId}`;
      if (!tasksByContext.has(key)) tasksByContext.set(key, []);
      tasksByContext.get(key)!.push(r);
    });
    contactTargetMetaByContext.forEach((_meta, key) => {
      if (!tasksByContext.has(key)) tasksByContext.set(key, []);
    });

    function primaryPhone(meta: any): string | null {
      const contacts = Array.isArray(meta?.contacts) ? meta.contacts : [];
      const primary = contacts.find((c: any) => c?.isPrimary && c?.number);
      return primary?.number ?? meta?.mobile ?? null;
    }

    const contactContexts = Array.from(tasksByContext.entries()).map(([key, tasks]) => {
      const targetMeta = contactTargetMetaByContext.get(key) ?? null;
      return {
        key,
        clientId: Number(tasks[0]?.clientId ?? targetMeta?.id),
        contactTargetId: Number(tasks[0]?.taskContactTargetId ?? targetMeta?.contactTargetId) || null,
        stationName: tasks[0]?.workLocationName ?? targetMeta?.contactTargetWorkLocationName ?? targetMeta?.stationName ?? null,
        contactTargetStatus: tasks[0]?.taskContactTargetStatus ?? targetMeta?.contactTargetStatus ?? null,
        contactTargetOutcome: targetMeta?.contactTargetOutcome ?? null,
        tasks,
      };
    });

    const clients = contactContexts.map(context => {
      const id = context.clientId;
      const meta = clientMetaById.get(id);
      const tasks = context.tasks;
      const listItem = listItemByContext.get(context.key) ?? null;
      const appt = apptByClient.get(id) ?? null;
      const contactTargetStatus = context.contactTargetStatus ?? meta?.contactTargetStatus ?? null;

      const assignedTasks = tasks.filter((t: any) => t.status === 'assigned');
      const excludedTasks = tasks.filter((t: any) => t.excludedForDate === date);
      const generatedInTaskList = Boolean(listItem);
      const hasPendingSync = taskListGenerated && assignedTasks.length > 0;
      const excludedOnly = !generatedInTaskList && assignedTasks.length === 0 && excludedTasks.length > 0;

      let workspaceStatus: ContactTargetWorkspaceStatus = 'assigned';
      if (contactTargetStatus === 'closed' || excludedOnly) {
        workspaceStatus = 'closed';
      } else if (contactTargetStatus === 'contacted') {
        workspaceStatus = 'contacted';
      } else if (generatedInTaskList || contactTargetStatus === 'queued' || contactTargetStatus === 'in_call_list' || appt?.appointmentDate) {
        workspaceStatus = 'queued';
      }

      return {
        clientId: id,
        clientName: meta?.name ?? '',
        primaryPhone: primaryPhone(meta),
        candidateStatus: meta?.candidateStatus ?? null,
        stationName: context.stationName ?? meta?.stationName ?? null,
        tasks,
        assignedCount: assignedTasks.length,
        excludedCount: excludedTasks.length,
        generatedInTaskList,
        hasPendingSync,
        workspaceStatus,
        contactTargetId: context.contactTargetId ?? meta?.contactTargetId ?? listItem?.contactTargetId ?? null,
        contactTargetStatus,
        taskListItemStatus: listItem?.itemStatus ?? null,
        taskListOpenTaskId: listItem?.openTaskId ?? null,
        latestCallOutcome: listItem?.callOutcome ?? context.contactTargetOutcome ?? meta?.contactTargetOutcome ?? null,
        appointmentDate: appt?.appointmentDate ?? null,
        appointmentTime: appt?.appointmentTime ?? null,
        attemptCount: tasks.reduce((sum: number, task: any) => sum + (Number(task.attemptCount) || 0), 0),
      };
    });

    const STATUS_ORDER: Record<string, number> = {
      assigned: 1,
      queued: 2,
      contacted: 3,
      closed: 4,
    };

    clients.sort((a, b) => {
      if (a.generatedInTaskList !== b.generatedInTaskList) return a.generatedInTaskList ? -1 : 1;
      if (a.hasPendingSync !== b.hasPendingSync) return a.hasPendingSync ? -1 : 1;
      const pa = STATUS_ORDER[a.workspaceStatus] ?? 0;
      const pb = STATUS_ORDER[b.workspaceStatus] ?? 0;
      if (pa !== pb) return pa - pb;
      return (b.assignedCount + b.excludedCount) - (a.assignedCount + a.excludedCount);
    });

    let newEligibleCount = 0;
    if (taskListGenerated) {
      const { rows: deltaRows } = await pool.query(
        `SELECT COUNT(DISTINCT ot.client_id)::int AS count
           FROM open_tasks ot
          WHERE ot.assigned_team_key = $1
            AND ot.branch_id = $3
            AND ot.status = 'assigned'
            AND ot.assigned_for_date = $4::date
            AND (ot.excluded_for_date IS NULL OR ot.excluded_for_date <> $4::date)
            AND NOT EXISTS (
              SELECT 1
                FROM telemarketing_task_list_items tli
                JOIN telemarketing_task_lists tl ON tl.id = tli.task_list_id
               WHERE tl.team_key = $1
                 AND tl.date = $2
                 AND tl.branch_id = $3
                 AND tli.entity_type = 'client'
                 AND tli.entity_id = ot.client_id
            )`,
        [teamKey, date, branchId, date],
      );
      newEligibleCount = Number(deltaRows[0]?.count ?? 0);
    }

    const generatedCount = clients.filter(client => client.generatedInTaskList).length;
    const pendingSyncCount = clients.filter(client => client.hasPendingSync).length;
    const summary = {
      assigned: clients.filter(client => client.workspaceStatus === 'assigned').length,
      queued: clients.filter(client => client.workspaceStatus === 'queued').length,
      contacted: clients.filter(client => client.workspaceStatus === 'contacted').length,
      closed: clients.filter(client => client.workspaceStatus === 'closed').length,
    };
    const cycle = await getPlanningDayCycle(pool, branchId, date, teamKey);

    return res.json({
      teamKey,
      date,
      taskListGenerated,
      taskListGeneratedAt,
      newEligibleCount,
      generatedCount,
      pendingSyncCount,
      clients,
      summary,
      cycle,
    });
  } catch (err: any) {
    if (err instanceof PlanningCurationError) return sendPlanningCurationError(res, err);
    console.error('Failed to load contact targets dashboard:', err);
    return res.status(500).json({ error: err.message || 'Failed to load contact targets dashboard' });
  }
});

export default router;
