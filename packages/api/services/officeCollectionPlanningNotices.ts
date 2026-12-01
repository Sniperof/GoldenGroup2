import type { Pool, PoolClient } from 'pg';
import type { AuthContext } from '@golden-crm/shared';
import { resolveListAccessScope } from './authorizationService.js';

export async function loadOfficeCollectionPlanningNotices(db: Pool | PoolClient, context: AuthContext, date: string) {
  const plan = resolveListAccessScope(context, 'planning.manage');
  if (plan.scope !== 'GLOBAL' && plan.scope !== 'BRANCH') return [];
  const selected = context.actingBranchId ?? null;
  if (plan.scope === 'BRANCH' && selected != null && !plan.allowedBranchIds.includes(selected)) return [];
  const branches = selected != null ? [selected] : plan.scope === 'BRANCH' ? plan.allowedBranchIds : null;
  if (branches?.length === 0) return [];

  const { rows } = await db.query<{ visitId: string; scheduledTime: string | null; cancelledAt: string }>(
    `SELECT DISTINCT ON (visit.id)
            visit.id::text AS "visitId", visit.scheduled_time AS "scheduledTime",
            effect.recorded_at::text AS "cancelledAt"
       FROM field_visits visit
       JOIN visit_tasks attempt ON attempt.field_visit_id = visit.id
       JOIN visit_task_results result ON result.open_task_id = attempt.source_open_task_id
       JOIN task_result_effects effect ON effect.visit_task_result_id = result.id
      WHERE visit.scheduled_date = $1::date AND visit.status = 'cancelled'
        AND ($2::int[] IS NULL OR visit.branch_id = ANY($2::int[]))
        AND result.execution_channel IN ('office', 'customer_self') AND effect.effect_type IN ('installment_collection', 'device_delivery', 'gift_delivery', 'golden_warranty_card_delivery', 'golden_warranty_offer', 'device_demo', 'device_activation')
        AND effect.payload->'detachedBooking'->>'visitId' = visit.id::text
        AND effect.payload->'detachedBooking'->>'visitTaskId' = attempt.id::text
        AND effect.payload->'detachedBooking'->'visitCancelled' = 'true'::jsonb
      ORDER BY visit.id, effect.id DESC`,
    [date, branches],
  );
  return rows;
}
