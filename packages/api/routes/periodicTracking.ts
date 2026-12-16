// DEC-031 — periodic maintenance tracking: one row per installed device with
// its current periodic, the commitment state of that periodic, and the frozen
// states of the periodics already executed.
import { Router } from 'express';
import pool from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permission.js';
import { readRequestedBranchId, resolveBranchViewAny, sendBranchViewRefusal } from '../services/branchViewService.js';
import { getPeriodicMaintenanceSettings } from '../services/systemSettings.js';
import { PERIODIC_TRACKING_PERMISSION as TRACKING_PERMISSION, trackingRowsSql } from '../services/periodicCommitmentLabels.js';

export { trackingRowsSql };

const router = Router();
router.use(requireAuth);

export const PERIODIC_TRACKING_STATES = ['outside', 'within', 'neutral', 'no_periodic', 'not_covered'] as const;
export type PeriodicTrackingState = typeof PERIODIC_TRACKING_STATES[number];

// Never interpolate raw input: whitelisted ORDER BY expressions over the inner row.
const SORT_COLUMNS: Record<string, string> = {
  state: 't."stateRank"',
  dueDate: 't."originalDueDate"',
  customerName: 't."customerName"',
  deviceModelName: 't."deviceModelName"',
  lastExecutedDate: 't."lastExecutedDate"',
};

// GET /api/periodic-tracking — server pagination + filters + per-state counts.
router.get('/', requirePermission(TRACKING_PERMISSION), async (req, res) => {
  try {
    const authContext = req.authContext!;
    const view = resolveBranchViewAny(authContext, [TRACKING_PERMISSION], readRequestedBranchId(req.header('x-branch-id')));
    if (!view.ok) return sendBranchViewRefusal(res, view);

    const settings = await getPeriodicMaintenanceSettings();
    const params: any[] = [settings.commitmentGraceDays];
    const conditions: string[] = [];
    if (view.branchIds != null) conditions.push(`d.branch_id = ANY($${params.push(view.branchIds)}::int[])`);

    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (search) {
      const ref = `$${params.push(`%${search}%`)}`;
      conditions.push(
        `(COALESCE(d.device_model_name, c.device_model_name, d.external_device_name) ILIKE ${ref}`
        + ` OR d.serial_number ILIKE ${ref}`
        + ` OR COALESCE(cl.name, c.customer_name) ILIKE ${ref}`
        + ` OR c.contract_number ILIKE ${ref})`,
      );
    }

    const toId = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
    const deviceModel = toId(req.query.deviceModel);
    if (deviceModel != null) conditions.push(`COALESCE(d.device_model_id, c.device_model_id) = $${params.push(deviceModel)}`);

    const goldenWarranty = req.query.goldenWarranty;
    if (goldenWarranty === 'yes') conditions.push('d.is_golden_warranty = TRUE');
    else if (goldenWarranty === 'no') conditions.push('d.is_golden_warranty IS NOT TRUE');

    const geoIds = typeof req.query.geoIds === 'string'
      ? req.query.geoIds.split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number)
      : [];
    if (geoIds.length > 0) conditions.push(`d.installation_geo_unit_id = ANY($${params.push(geoIds)}::int[])`);

    const deviceWhere = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const inner = trackingRowsSql(deviceWhere);

    const stateRaw = typeof req.query.state === 'string' ? req.query.state.trim() : '';
    const stateParams = [...params];
    const stateWhere = (PERIODIC_TRACKING_STATES as readonly string[]).includes(stateRaw)
      ? `WHERE t.state = $${stateParams.push(stateRaw)}`
      : '';

    const pageRaw = Number(req.query.page);
    const page = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
    const limitRaw = Number(req.query.limit);
    const limit = Math.min(100, Math.max(1, Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 25));
    const offset = (page - 1) * limit;

    const sortKey = typeof req.query.sortKey === 'string' && SORT_COLUMNS[req.query.sortKey] ? req.query.sortKey : null;
    const sortDir = req.query.sortDir === 'desc' ? 'DESC' : 'ASC';
    // Default: the most urgent first — outside, within, neutral, then the
    // devices without a periodic — and the oldest due date within each.
    const orderBy = sortKey
      ? `${SORT_COLUMNS[sortKey]} ${sortDir} NULLS LAST, t.id ASC`
      : 't."stateRank" ASC, t."originalDueDate" ASC NULLS LAST, t.id ASC';

    const pageParams = [...stateParams, limit, offset];
    const [pageResult, countsResult] = await Promise.all([
      pool.query(
        `SELECT t.* FROM (${inner}) t ${stateWhere}
          ORDER BY ${orderBy}
          LIMIT $${stateParams.length + 1} OFFSET $${stateParams.length + 2}`,
        pageParams,
      ),
      // Counts ignore the state filter so every card keeps its number.
      pool.query(`SELECT t.state, COUNT(*)::int AS n FROM (${inner}) t GROUP BY t.state`, params),
    ]);

    const counts: Record<PeriodicTrackingState, number> = { outside: 0, within: 0, neutral: 0, no_periodic: 0, not_covered: 0 };
    for (const row of countsResult.rows) {
      if ((PERIODIC_TRACKING_STATES as readonly string[]).includes(row.state)) counts[row.state as PeriodicTrackingState] = Number(row.n);
    }
    const total = stateWhere ? counts[stateRaw as PeriodicTrackingState] : Object.values(counts).reduce((a, b) => a + b, 0);

    res.json({ items: pageResult.rows, total, page, limit, counts, graceDays: settings.commitmentGraceDays });
  } catch (err: any) {
    console.error('[periodic-tracking] list failed:', err);
    res.status(500).json({ error: 'فشل تحميل متابعة الصيانة الدورية', detail: err?.message });
  }
});

export default router;
