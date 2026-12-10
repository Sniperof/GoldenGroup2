// The CURRENT execution location of open tasks (PL-R013): the client's current
// address for client-basis tasks, the device's installation address for
// device/contract-basis tasks. Saved copies (call-list items, contact targets,
// visit snapshots) are frozen at their own moment; screens that must show where
// the team goes now read this instead (client-address decisions, 2026-12-10).
import pool from '../db.js';

export interface CurrentTaskLocation {
  geoUnitId: number | null;
  addressText: string | null;
}

type Queryable = Pick<typeof pool, 'query'>;

/** SQL expression pieces, for callers that compute the location inline. */
export const CURRENT_LOCATION_GEO_SQL = (config: string, device: string, client: string) => `CASE
    WHEN ${config}.location_basis IN ('contract', 'device') THEN ${device}.installation_geo_unit_id
    ELSE COALESCE(${client}.neighborhood, ${client}.district)
  END`;

export const CURRENT_LOCATION_TEXT_SQL = (config: string, device: string, client: string) => `CASE
    WHEN ${config}.location_basis IN ('contract', 'device') THEN NULLIF(${device}.installation_address_text, '')
    ELSE NULLIF(${client}.detailed_address, '')
  END`;

/** Current location per open task id. */
export async function loadCurrentTaskLocations(
  taskIds: number[],
  db: Queryable = pool,
): Promise<Map<number, CurrentTaskLocation>> {
  const out = new Map<number, CurrentTaskLocation>();
  const ids = [...new Set(taskIds.map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return out;
  const { rows } = await db.query(
    `SELECT ot.id,
            ${CURRENT_LOCATION_GEO_SQL('ttc', 'inst', 'c')} AS "geoUnitId",
            ${CURRENT_LOCATION_TEXT_SQL('ttc', 'inst', 'c')} AS "addressText"
       FROM open_tasks ot
       JOIN clients c ON c.id = ot.client_id
       LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
       LEFT JOIN installed_devices inst
         ON inst.id = ot.device_id
        AND ttc.location_basis IN ('contract', 'device')
      WHERE ot.id = ANY($1::int[])`,
    [ids],
  );
  for (const r of rows) {
    out.set(Number(r.id), {
      geoUnitId: r.geoUnitId != null ? Number(r.geoUnitId) : null,
      addressText: r.addressText ?? null,
    });
  }
  return out;
}

/** Current address per client id (for call-list rows without a task). */
export async function loadCurrentClientLocations(
  clientIds: number[],
  db: Queryable = pool,
): Promise<Map<number, CurrentTaskLocation>> {
  const out = new Map<number, CurrentTaskLocation>();
  const ids = [...new Set(clientIds.map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return out;
  const { rows } = await db.query(
    `SELECT id, COALESCE(neighborhood, district) AS "geoUnitId", NULLIF(detailed_address, '') AS "addressText"
       FROM clients WHERE id = ANY($1::int[])`,
    [ids],
  );
  for (const r of rows) {
    out.set(Number(r.id), {
      geoUnitId: r.geoUnitId != null ? Number(r.geoUnitId) : null,
      addressText: r.addressText ?? null,
    });
  }
  return out;
}

/**
 * Visit statuses after the field work ended (decision 5): such a visit shows
 * the address saved with it at booking; an open visit shows the current one.
 */
export const FINISHED_VISIT_STATUSES = ['ended', 'completed', 'not_completed', 'closed'] as const;
export const FINISHED_VISIT_STATUSES_SQL = FINISHED_VISIT_STATUSES.map(s => `'${s}'`).join(', ');
