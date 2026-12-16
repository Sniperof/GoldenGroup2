// DEC-031 — the commitment state of a device's current periodic, shared by the
// tracking page, the installed-devices table and the device page. One SQL
// source, so the three never disagree.
import type { AuthContext } from '@golden-crm/shared';
import pool from '../db.js';
import { authorize } from './authorizationService.js';
import { getPeriodicMaintenanceSettings } from './systemSettings.js';

export const PERIODIC_TRACKING_PERMISSION = 'installed_devices.periodic_tracking.view';

/**
 * The inner row. `$1` is the grace days; filters on device columns are
 * appended by the caller into `deviceConditions`.
 */
export function trackingRowsSql(deviceWhere: string): string {
  return `
    SELECT d.id,
           d.status AS "deviceStatus",
           d.branch_id AS "branchId",
           d.serial_number AS "serialNumber",
           COALESCE(d.device_model_name, c.device_model_name, d.external_device_name) AS "deviceModelName",
           d.customer_id AS "customerId",
           COALESCE(cl.name, c.customer_name) AS "customerName",
           b.name AS "branchName",
           gu.name AS "installationGeoUnitName",
           d.is_golden_warranty AS "isGoldenWarranty",
           COALESCE(cur.interval_days_snapshot,
                    FLOOR(d.warranty_months * 30.0 / NULLIF(d.warranty_visits, 0))::int) AS "intervalDays",
           cur.id AS "currentTaskId",
           cur.status AS "currentTaskStatus",
           cur.original_due::text AS "originalDueDate",
           cur.expected_date::text AS "expectedDate",
           CASE WHEN cur.id IS NOT NULL THEN (CURRENT_DATE - cur.original_due)::int END AS "daysFromDue",
           CASE
             WHEN cur.id IS NOT NULL THEN
               CASE
                 WHEN CURRENT_DATE < cur.original_due - $1::int THEN 'neutral'
                 WHEN CURRENT_DATE <= cur.original_due + $1::int THEN 'within'
                 ELSE 'outside'
               END
             WHEN d.status = 'active' AND (d.contract_id IS NOT NULL OR active_sa.id IS NOT NULL) THEN 'no_periodic'
             ELSE 'not_covered'
           END AS state,
           CASE
             WHEN cur.id IS NOT NULL THEN
               CASE
                 WHEN CURRENT_DATE < cur.original_due - $1::int THEN 3
                 WHEN CURRENT_DATE <= cur.original_due + $1::int THEN 2
                 ELSE 1
               END
             WHEN d.status = 'active' AND (d.contract_id IS NOT NULL OR active_sa.id IS NOT NULL) THEN 4
             ELSE 5
           END AS "stateRank",
           last_exec.open_task_id AS "lastExecutedTaskId",
           last_exec.commitment_visit_date::text AS "lastExecutedDate",
           last_exec.commitment_status AS "lastExecutedState",
           last_exec.commitment_source AS "lastExecutedSource",
           COALESCE(hist.neutral, 0) AS "executedNeutral",
           COALESCE(hist.within, 0) AS "executedWithin",
           COALESCE(hist.outside, 0) AS "executedOutside"
      FROM installed_devices d
      LEFT JOIN contracts c ON c.id = d.contract_id
      LEFT JOIN clients cl ON cl.id = d.customer_id
      LEFT JOIN branches b ON b.id = d.branch_id
      LEFT JOIN geo_units gu ON gu.id = d.installation_geo_unit_id
      LEFT JOIN LATERAL (
        SELECT sa.id
          FROM service_agreements sa
         WHERE sa.installed_device_id = d.id
           AND sa.status = 'active'
           AND (sa.start_date IS NULL OR sa.start_date <= CURRENT_DATE)
           AND (sa.end_date IS NULL OR sa.end_date >= CURRENT_DATE)
         LIMIT 1
      ) active_sa ON TRUE
      LEFT JOIN LATERAL (
        SELECT ot.id, ot.status, ot.expected_date,
               COALESCE(p.original_due_date, ot.due_date::date) AS original_due,
               p.interval_days_snapshot
          FROM open_tasks ot
          LEFT JOIN open_task_periodic_payload p ON p.open_task_id = ot.id
         WHERE ot.device_id = d.id
           AND ot.task_type = 'periodic_maintenance'
           AND ot.status NOT IN ('completed', 'closed', 'cancelled')
         ORDER BY ot.created_at DESC
         LIMIT 1
      ) cur ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*) FILTER (WHERE p.commitment_status = 'neutral')::int AS neutral,
               COUNT(*) FILTER (WHERE p.commitment_status = 'within')::int  AS within,
               COUNT(*) FILTER (WHERE p.commitment_status = 'outside')::int AS outside
          FROM open_tasks ot
          JOIN open_task_periodic_payload p ON p.open_task_id = ot.id
         WHERE ot.device_id = d.id
           AND ot.task_type = 'periodic_maintenance'
           AND p.commitment_status IS NOT NULL
      ) hist ON TRUE
      LEFT JOIN LATERAL (
        SELECT p.open_task_id, p.commitment_visit_date, p.commitment_status, p.commitment_source
          FROM open_tasks ot
          JOIN open_task_periodic_payload p ON p.open_task_id = ot.id
         WHERE ot.device_id = d.id
           AND ot.task_type = 'periodic_maintenance'
           AND p.commitment_status IS NOT NULL
         ORDER BY p.commitment_visit_date DESC, p.open_task_id DESC
         LIMIT 1
      ) last_exec ON TRUE
      ${deviceWhere}`;
}

export type PeriodicCommitmentState = 'outside' | 'within' | 'neutral' | 'no_periodic' | 'not_covered';

/** The states an open periodic task can be in (D2). */
export type OpenPeriodicCommitmentState = 'neutral' | 'within' | 'outside';

/**
 * The live state of each given OPEN periodic task (D4: the state belongs to the
 * cycle), by the same rule as trackingRowsSql: original due ± the current grace.
 * Tasks that are not open periodic tasks are left out.
 */
export async function loadOpenPeriodicTaskStates(
  taskIds: number[],
  db: Pick<typeof pool, 'query'> = pool,
): Promise<Map<number, OpenPeriodicCommitmentState>> {
  const out = new Map<number, OpenPeriodicCommitmentState>();
  const ids = [...new Set(taskIds.map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return out;
  const { commitmentGraceDays } = await getPeriodicMaintenanceSettings();
  const { rows } = await db.query(
    `SELECT ot.id,
            CASE
              WHEN CURRENT_DATE < due.original_due - $1::int THEN 'neutral'
              WHEN CURRENT_DATE <= due.original_due + $1::int THEN 'within'
              ELSE 'outside'
            END AS state
       FROM open_tasks ot
       LEFT JOIN open_task_periodic_payload p ON p.open_task_id = ot.id
       CROSS JOIN LATERAL (SELECT COALESCE(p.original_due_date, ot.due_date::date) AS original_due) due
      WHERE ot.id = ANY($2::int[])
        AND ot.task_type = 'periodic_maintenance'
        AND ot.status NOT IN ('completed', 'closed', 'cancelled')
        AND due.original_due IS NOT NULL`,
    [commitmentGraceDays, ids],
  );
  for (const r of rows) out.set(Number(r.id), r.state);
  return out;
}

/** What a device row or the device page shows next to the device. */
export interface PeriodicCommitmentLabel {
  state: PeriodicCommitmentState;
  /** Today minus the original due date; null without a current periodic. */
  daysFromDue: number | null;
  originalDueDate: string | null;
  currentTaskId: number | null;
  graceDays: number;
  /** D11: the device is faulty — shown beside the state, the count is unchanged. */
  deviceFaulty: boolean;
  executedNeutral: number;
  executedWithin: number;
  executedOutside: number;
}

/**
 * Labels for the given devices, keyed by device id. A device whose branch the
 * user may not see the tracking for is left out (the caller shows nothing).
 */
export async function loadPeriodicCommitmentLabels(
  authContext: AuthContext,
  devices: Array<{ id: number; branchId: number | null }>,
): Promise<Map<number, PeriodicCommitmentLabel>> {
  const out = new Map<number, PeriodicCommitmentLabel>();
  const ids = devices
    .filter(d => authorize(authContext, { permission: PERIODIC_TRACKING_PERMISSION, branchId: d.branchId }).allowed)
    .map(d => Number(d.id))
    .filter(id => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return out;

  const { commitmentGraceDays } = await getPeriodicMaintenanceSettings();
  const { rows } = await pool.query(trackingRowsSql('WHERE d.id = ANY($2::int[])'), [commitmentGraceDays, ids]);
  for (const r of rows) {
    out.set(Number(r.id), {
      state: r.state,
      daysFromDue: r.daysFromDue == null ? null : Number(r.daysFromDue),
      originalDueDate: r.originalDueDate ?? null,
      currentTaskId: r.currentTaskId == null ? null : Number(r.currentTaskId),
      graceDays: commitmentGraceDays,
      deviceFaulty: r.deviceStatus === 'faulty',
      executedNeutral: Number(r.executedNeutral ?? 0),
      executedWithin: Number(r.executedWithin ?? 0),
      executedOutside: Number(r.executedOutside ?? 0),
    });
  }
  return out;
}
