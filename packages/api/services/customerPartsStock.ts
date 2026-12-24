// The parts a customer holds and has not mounted yet (device-installation.md
// §8.3-8.6). Nothing is stored: entries come from contracts and results, and the
// results in force take parts out. Editing or reverting a result
// therefore moves the stock back by itself.
import type { PoolClient } from 'pg';
import { DELIVERED_PART_USED_SQL, deliveryBalances } from './maintenanceApproval.js';

type Queryable = Pick<PoolClient, 'query'>;

// `used` matches by catalog part, or by name when the part has no catalog row.
// Contract lines are used up first, then installation deliveries, then maintenance
// deliveries: maintenance names the delivery it mounts, so its own rows go last.
const STOCK_CTE = `
  WITH installation_parts AS (
    SELECT vtr.id AS result_id, ot.id AS open_task_id, ot.device_id, item.ordinality AS position,
           COALESCE(vtr.closed_at::date::text, ot.updated_at::date::text) AS received_at,
           item.part->>'source' AS source,
           item.part->>'placement_state' AS placement_state,
           NULLIF(item.part->>'spare_part_id', '')::int AS spare_part_id,
           item.part->>'part_name' AS part_name,
           item.part->>'part_code' AS part_code,
           item.part->>'maintenance_type' AS maintenance_type,
           COALESCE((item.part->>'quantity')::numeric, 1)::int AS quantity
      FROM visit_task_device_installation_results r
      JOIN visit_task_results vtr ON vtr.id = r.visit_task_result_id AND vtr.reverted_at IS NULL
      LEFT JOIN visit_tasks vt ON vt.id = vtr.visit_task_id
      JOIN open_tasks ot ON ot.id = COALESCE(vt.source_open_task_id, vtr.open_task_id)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.installation_parts) = 'array' THEN r.installation_parts ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS item(part, ordinality)
     WHERE ot.client_id = $1 AND r.outcome = 'installed_successfully'
  ),
  -- Contract accessories and installation deliveries a maintenance mounted.
  maintenance_from_stock AS (
    SELECT p.spare_part_id, p.part_name_snapshot AS part_name, (link->>'quantity')::int AS quantity
      FROM open_tasks ot
      JOIN emergency_result_parts p ON p.open_task_id = ot.id
      JOIN visit_task_results r ON r.visit_task_id = p.visit_task_id AND r.reverted_at IS NULL
      JOIN LATERAL (
        SELECT payload FROM task_result_effects
         WHERE visit_task_result_id = r.id AND effect_type = ot.task_type ORDER BY id DESC LIMIT 1
      ) e ON true
      CROSS JOIN LATERAL jsonb_array_elements(e.payload->'detail'->'links') link
     WHERE ot.client_id = $1 AND link->>'id' = p.id::text AND link->>'stock' = 'true'
  ),
  entries AS (
    -- Accessories sold with a contract. is_installed = confirmed by hand before
    -- installation results were counted.
    SELECT 1 AS source_rank, cli.id::bigint AS entry_id,
           'contract'::text AS source_type, c.id::text AS source_id,
           'عقد #' || COALESCE(c.contract_number, c.id::text) AS source_label,
           c.contract_date::text AS received_at,
           COALESCE('spare_part_' || cli.spare_part_id::text, 'line_item_' || cli.id::text) AS stock_key,
           COALESCE(sp.maintenance_type, 'Accessory') AS maintenance_type,
           cli.spare_part_id AS item_id,
           COALESCE(sp.name, cli.description, 'قطعة غير معرّفة') AS item_name,
           sp.code AS item_code, cli.quantity::int AS quantity,
           (SELECT MIN(d.id) FROM installed_devices d WHERE d.contract_id = c.id)::int AS device_id
      FROM contract_line_items cli
      JOIN contracts c ON c.id = cli.contract_id
      LEFT JOIN spare_parts sp ON sp.id = cli.spare_part_id
     WHERE c.customer_id = $1 AND cli.item_type = 'accessory'
       AND COALESCE(cli.is_installed, FALSE) = FALSE
       AND c.status IN ('active', 'completed')
    UNION ALL
    -- Maintenance parts handed over without mounting, less what a later
    -- maintenance mounted from them.
    SELECT 3, p.id::bigint, 'emergency_maintenance', ot.id::text,
           CASE ot.task_type WHEN 'periodic_maintenance' THEN 'مهمة دورية #' ELSE 'مهمة طارئة #' END || ot.id::text,
           COALESCE(vtr.closed_at::date::text, fv.scheduled_date::text, ot.updated_at::date::text),
           COALESCE('spare_part_' || p.spare_part_id::text, 'emergency_part_' || p.id::text),
           COALESCE(p.maintenance_type, 'Accessory'),
           p.spare_part_id, p.part_name_snapshot, p.part_code_snapshot,
           GREATEST(0, p.quantity - COALESCE(used.qty, 0))::int, ot.device_id::int
      FROM emergency_result_parts p
      JOIN open_tasks ot ON ot.id = p.open_task_id
      LEFT JOIN visit_tasks vt ON vt.id = p.visit_task_id
      LEFT JOIN field_visits fv ON fv.id = vt.field_visit_id
      LEFT JOIN visit_task_results vtr ON vtr.visit_task_id = vt.id AND vtr.reverted_at IS NULL
      LEFT JOIN contracts c ON c.id = ot.contract_id
      ${DELIVERED_PART_USED_SQL}
     WHERE ot.client_id = $1 AND p.placement_state = 'customer_stock'
       AND (c.id IS NULL OR c.status IN ('active', 'completed'))
    UNION ALL
    -- Parts handed over during an installation without mounting.
    SELECT 2, ip.result_id::bigint * 1000 + ip.position, 'device_installation', ip.open_task_id::text,
           'مهمة تركيب #' || ip.open_task_id::text, ip.received_at,
           COALESCE('spare_part_' || ip.spare_part_id::text, 'installation_part_' || ip.result_id || '_' || ip.position),
           COALESCE(ip.maintenance_type, 'Accessory'),
           ip.spare_part_id, COALESCE(ip.part_name, 'قطعة غير معرّفة'), ip.part_code, ip.quantity, ip.device_id::int
      FROM installation_parts ip
     WHERE ip.placement_state = 'customer_stock' AND ip.source <> 'customer_stock'
  ),
  used AS (
    SELECT COALESCE('spare_part_' || spare_part_id::text, 'name_' || part_name) AS match_key,
           SUM(quantity)::int AS quantity
      FROM (
        SELECT spare_part_id, part_name, quantity FROM installation_parts
         WHERE source = 'customer_stock' AND placement_state = 'installed'
        UNION ALL
        SELECT spare_part_id, part_name, quantity FROM maintenance_from_stock
      ) mounted
     GROUP BY 1
  ),
  stock AS (
    SELECT e.*,
           LEAST(e.quantity, GREATEST(0, SUM(e.quantity) OVER (
             PARTITION BY e.match_key ORDER BY e.source_rank, e.received_at, e.entry_id
           ) - COALESCE(u.quantity, 0)))::int AS remaining
      FROM (SELECT entries.*, COALESCE('spare_part_' || item_id::text, 'name_' || item_name) AS match_key FROM entries) e
      LEFT JOIN used u ON u.match_key = e.match_key
  )`;

export async function listCustomerPartsStock(db: Queryable, customerId: number) {
  const { rows } = await db.query(
    `${STOCK_CTE}
     SELECT stock_key AS stock_id,
            CASE MIN(maintenance_type) WHEN 'Periodic' THEN 'periodic_part' WHEN 'Emergency' THEN 'emergency_part' ELSE 'accessory' END AS item_type,
            item_id, MIN(item_name) AS item_name, MIN(item_code) AS item_code,
            SUM(remaining)::int AS quantity_available,
            MIN(received_at)::text AS first_received_at,
            MAX(received_at)::text AS last_received_at,
            COUNT(DISTINCT (source_type, source_id))::int AS sources_count,
            json_agg(DISTINCT jsonb_build_object(
              'sourceType', source_type, 'sourceId', source_id,
              'sourceLabel', source_label, 'receivedAt', received_at)) AS sources
       FROM stock
      WHERE remaining > 0
      GROUP BY stock_key, item_id
      ORDER BY MAX(received_at) DESC NULLS LAST, MIN(item_name)`,
    [customerId],
  );
  return rows;
}

/**
 * What a maintenance task may mount from the customer's stock, free of charge:
 * parts handed over by an earlier maintenance (named by `id`), then contract
 * accessories and installation deliveries (`fromCustomerStock`, by catalog part).
 * A part qualifies when it came with this device or is compatible with it.
 */
export async function mountableCustomerParts(db: Queryable, taskId: number, lock: boolean): Promise<any[]> {
  const { rows: [target] } = await db.query(
    `SELECT ot.client_id, d.id AS device_id, d.device_model_id FROM open_tasks ot
       JOIN installed_devices d ON d.id = ot.device_id AND d.customer_id = ot.client_id
      WHERE ot.id = $1`, [taskId]);
  if (!target) return [];
  const deliveries = await deliveryBalances(db, taskId, lock);
  const { rows: left } = await db.query(
    `${STOCK_CTE} SELECT entry_id, remaining FROM stock WHERE source_type = 'emergency_maintenance'`, [target.client_id]);
  // An installation takes parts by catalog number, so it may have used a delivery up.
  const leftById = new Map(left.map(row => [Number(row.entry_id), Number(row.remaining)]));
  const { rows: stock } = await db.query(
    `${STOCK_CTE}
     SELECT NULL::int AS id, true AS "fromCustomerStock", item_id AS "sparePartId",
            MIN(item_name) AS "partNameSnapshot", MIN(item_code) AS "partCodeSnapshot",
            MIN(stock.maintenance_type) AS "maintenanceType", SUM(remaining)::int AS remaining,
            string_agg(DISTINCT source_label, '، ') AS "sourceLabel"
       FROM stock JOIN spare_parts s ON s.id = item_id
      WHERE remaining > 0 AND source_type <> 'emergency_maintenance'
      GROUP BY item_id
     HAVING bool_or(stock.device_id = $2 OR s.compatible_device_ids @> jsonb_build_array($3::int))
      ORDER BY MIN(item_name)`, [target.client_id, target.device_id, target.device_model_id]);
  return [
    ...deliveries
      .map(row => ({ ...row, remaining: Math.min(Number(row.remaining), leftById.get(Number(row.id)) ?? Infinity) }))
      .filter(row => row.remaining > 0),
    ...stock,
  ];
}

/** Units mounted from the stock beyond what entered it. A revert must not raise it. */
export async function customerStockShortage(db: Queryable, customerId: number): Promise<number> {
  const { rows: [row] } = await db.query(
    `${STOCK_CTE} SELECT COALESCE(SUM(GREATEST(0, u.quantity - COALESCE(e.quantity, 0))), 0)::int AS shortage
       FROM used u LEFT JOIN (SELECT match_key, SUM(quantity) AS quantity FROM stock GROUP BY 1) e USING (match_key)`,
    [customerId]);
  return Number(row.shortage);
}

/** Contract accessories that task results have mounted in full. */
export async function contractLinesInstalledByTasks(db: Queryable, customerId: number): Promise<number[]> {
  const { rows } = await db.query(
    `${STOCK_CTE} SELECT entry_id FROM stock WHERE source_type = 'contract' AND remaining = 0`,
    [customerId],
  );
  return rows.map(row => Number(row.entry_id));
}
