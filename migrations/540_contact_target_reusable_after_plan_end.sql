-- ============================================================
-- 540: a contact closed by «إنهاء الخطة» no longer holds its day
-- ============================================================
-- One contact target per branch + customer + work location + day (DEC-005 D27)
-- also counted the rows closed when a team's plan ended. The released tasks
-- could therefore never enter another team's call list for the same day.
-- Rows closed by the end of a plan leave the uniqueness rule, so the next team
-- gets its own row and the first team's row stays as its history. Whether the
-- customer may be planned again (no call logged that day) is decided by the
-- API, see buildReleasedByPlanEndPredicate.
--
-- Deploy with the matching API: its ON CONFLICT clauses name this predicate.
-- The new indexes are weaker than the old rules, so existing rows always fit.

DROP INDEX IF EXISTS public.uq_contact_targets_customer_work_location_day;
CREATE UNIQUE INDEX uq_contact_targets_customer_work_location_day
  ON public.contact_targets (branch_id, target_type, target_id, work_location_geo_unit_id, date)
  WHERE work_location_geo_unit_id IS NOT NULL
    AND (closing_reason IS NULL OR closing_reason NOT IN ('plan_ended_manual', 'plan_ended_automatic'));

COMMENT ON INDEX public.uq_contact_targets_customer_work_location_day IS
  'DEC-005 D27: one contact target per branch + target + work location + day, rows closed by the end of a plan excepted. visit_type is derived/aggregate and not part of the grain.';

ALTER TABLE public.contact_targets
  DROP CONSTRAINT IF EXISTS uq_contact_targets_per_day_zone;
DROP INDEX IF EXISTS public.uq_contact_targets_per_day_zone;
CREATE UNIQUE INDEX uq_contact_targets_per_day_zone
  ON public.contact_targets (branch_id, target_type, target_id, visit_type, source_type, date, zone_id)
  WHERE closing_reason IS NULL OR closing_reason NOT IN ('plan_ended_manual', 'plan_ended_automatic');
