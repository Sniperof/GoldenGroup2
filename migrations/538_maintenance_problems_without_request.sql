-- ============================================================
-- 538: a diagnosed fault may belong to a maintenance task directly
-- ============================================================
-- periodic-maintenance.md, decision 8: maintenance created without a service
-- request (periodic, or a manual emergency) keeps its faults on the task itself.
-- Every fault still has at least one parent; a promoted request's faults have both.
-- No data is changed. 537 is reserved by another branch.

ALTER TABLE public.service_request_problems
  ALTER COLUMN service_request_id DROP NOT NULL;

ALTER TABLE public.service_request_problems
  DROP CONSTRAINT IF EXISTS service_request_problems_parent_check;
ALTER TABLE public.service_request_problems
  ADD CONSTRAINT service_request_problems_parent_check
  CHECK (service_request_id IS NOT NULL OR open_task_id IS NOT NULL);

COMMENT ON TABLE public.service_request_problems IS
  'Diagnosed problems list. Born on a service request (service_request_id is permanent, open_task_id is set at promote), or directly on a maintenance task that has no request (open_task_id only). See maintenance.md §٠.١٩ and periodic-maintenance.md decision 8.';
