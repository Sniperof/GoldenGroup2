// The parts a customer holds and has not mounted yet (device-installation.md
// §8.3-8.6). Nothing is stored: entries come from contracts and results, and the
// results in force take parts out. Editing or reverting a result
// therefore moves the stock back by itself.
import type { PoolClient } from 'pg';
import { DELIVERED_PART_USED_SQL } from './maintenanceApproval.js';

type Queryable = Pick<PoolClient, 'query'>;

// `used` matches by catalog part, or by name when the part has no catalog row.
// Contract lines are used up before task deliveries, the oldest first.
const STOCK_CTE = `
  WITH installation_parts AS (
    SELECT vtr.id AS result_id, ot.id AS open_task_id, item.ordinality AS position,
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
           sp.code AS item_code, cli.quantity::int AS quantity
      FROM contract_line_items cli
      JOIN contracts c ON c.id = cli.contract_id
      LEFT JOIN spare_parts sp ON sp.id = cli.spare_part_id
     WHERE c.customer_id = $1 AND cli.item_type = 'accessory'
       AND COALESCE(cli.is_installed, FALSE) = FALSE
       AND c.status IN ('active', 'completed')
    UNION ALL
    -- Maintenance parts handed over without mounting, less what a later
    -- maintenance mounted from them.
    SELECT 2, p.id::bigint, 'emergency_maintenance', ot.id::text,
           'مهمة طارئة #' || ot.id::text,
           COALESCE(vtr.closed_at::date::text, fv.scheduled_date::text, ot.updated_at::date::text),
           COALESCE('spare_part_' || p.spare_part_id::text, 'emergency_part_' || p.id::text),
           COALESCE(p.maintenance_type, 'Accessory'),
           p.spare_part_id, p.part_name_snapshot, p.part_code_snapshot,
           GREATEST(0, p.quantity - COALESCE(used.qty, 0))::int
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
    SELECT 3, ip.result_id::bigint * 1000 + ip.position, 'device_installation', ip.open_task_id::text,
           'مهمة تركيب #' || ip.open_task_id::text, ip.received_at,
           COALESCE('spare_part_' || ip.spare_part_id::text, 'installation_part_' || ip.result_id || '_' || ip.position),
           COALESCE(ip.maintenance_type, 'Accessory'),
           ip.spare_part_id, COALESCE(ip.part_name, 'قطعة غير معرّفة'), ip.part_code, ip.quantity
      FROM installation_parts ip
     WHERE ip.placement_state = 'customer_stock' AND ip.source <> 'customer_stock'
  ),
  used AS (
    SELECT COALESCE('spare_part_' || spare_part_id::text, 'name_' || part_name) AS match_key,
           SUM(quantity)::int AS quantity
      FROM installation_parts
     WHERE source = 'customer_stock' AND placement_state = 'installed'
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

/** Contract accessories that installation results have mounted in full. */
export async function contractLinesInstalledByTasks(db: Queryable, customerId: number): Promise<number[]> {
  const { rows } = await db.query(
    `${STOCK_CTE} SELECT entry_id FROM stock WHERE source_type = 'contract' AND remaining = 0`,
    [customerId],
  );
  return rows.map(row => Number(row.entry_id));
}
