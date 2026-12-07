-- 527: Periodic maintenance commitment status (DEC-031, 2026-12-07)
--
-- Every periodic task moves through three states measured from its ORIGINAL
-- due date: neutral (before due - grace days) → within (due - grace ..
-- due + grace, both ends included) → outside (after that). The state a
-- periodic was executed in is frozen on it.
--   D2  grace days: admin setting periodic_commitment_grace_days (default 30).
--   D3  original_due_date frozen at creation by a trigger, whatever path
--       inserted the payload; later edits of open_tasks.due_date never reach it.
--   D5  the executed state, the visit date and the grace applied are frozen
--       (written by the app in generateNextPeriodicMaintenanceTask).
--   D6  periodics executed before this migration are classified once here,
--       marked commitment_source = 'backfill'.
--   D9  installed_devices.periodic_tracking.view, granted to the holders of
--       installed_devices.view at their scope.

BEGIN;

-- ── 1) Setting (D2) ────────────────────────────────────────────────────────
INSERT INTO public.system_settings (key, value, value_type, category, description, is_editable)
VALUES
  ('periodic_commitment_grace_days', '30', 'integer', 'periodic_maintenance',
   'Days on each side of the original due date that form the commitment window; before it neutral, after it outside.', true)
ON CONFLICT (key) DO NOTHING;

-- ── 2) Columns ─────────────────────────────────────────────────────────────
ALTER TABLE public.open_task_periodic_payload
  ADD COLUMN IF NOT EXISTS original_due_date        DATE,
  ADD COLUMN IF NOT EXISTS commitment_status        VARCHAR(10),
  ADD COLUMN IF NOT EXISTS commitment_visit_date    DATE,
  ADD COLUMN IF NOT EXISTS commitment_grace_days    INTEGER,
  ADD COLUMN IF NOT EXISTS commitment_source        VARCHAR(10),
  ADD COLUMN IF NOT EXISTS commitment_classified_at TIMESTAMPTZ;

ALTER TABLE public.open_task_periodic_payload
  DROP CONSTRAINT IF EXISTS open_task_periodic_payload_commitment_check,
  ADD CONSTRAINT open_task_periodic_payload_commitment_check CHECK (
    (commitment_status IS NULL
       AND commitment_visit_date IS NULL AND commitment_grace_days IS NULL
       AND commitment_source IS NULL AND commitment_classified_at IS NULL)
    OR (commitment_status IN ('neutral', 'within', 'outside')
       AND commitment_visit_date IS NOT NULL
       AND commitment_grace_days IS NOT NULL AND commitment_grace_days >= 0
       AND commitment_source IN ('execution', 'backfill')
       AND commitment_classified_at IS NOT NULL)
  );

COMMENT ON COLUMN public.open_task_periodic_payload.original_due_date IS
  'DEC-031 D3: due date at creation; never follows later edits of open_tasks.due_date.';
COMMENT ON COLUMN public.open_task_periodic_payload.commitment_status IS
  'DEC-031 D5: state the periodic was executed in (neutral/within/outside); NULL while not executed.';

-- ── 3) Freeze the original due date (D3) ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.freeze_periodic_original_due_date()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.original_due_date IS NOT NULL THEN
    NEW.original_due_date := OLD.original_due_date;
  ELSIF NEW.original_due_date IS NULL THEN
    SELECT ot.due_date::date INTO NEW.original_due_date
      FROM public.open_tasks ot
     WHERE ot.id = NEW.open_task_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_freeze_periodic_original_due_date ON public.open_task_periodic_payload;
CREATE TRIGGER trg_freeze_periodic_original_due_date
  BEFORE INSERT OR UPDATE ON public.open_task_periodic_payload
  FOR EACH ROW
  EXECUTE FUNCTION public.freeze_periodic_original_due_date();

-- Existing periodics: the current due date is the best available original.
UPDATE public.open_task_periodic_payload p
   SET original_due_date = ot.due_date::date
  FROM public.open_tasks ot
 WHERE ot.id = p.open_task_id
   AND p.original_due_date IS NULL;

-- ── 4) Classify periodics executed before today (D6) ───────────────────────
-- Executed = completed (performed), or closed as covered within an emergency.
-- Execution day = the latest visit of the executing task, else the day the
-- task was last touched.
WITH executed AS (
  SELECT p.open_task_id,
         p.original_due_date,
         COALESCE(
           (SELECT fv.scheduled_date::date
              FROM public.visit_tasks vt
              JOIN public.field_visits fv ON fv.id = vt.field_visit_id
             WHERE vt.source_open_task_id = COALESCE(p.superseded_by_open_task_id, ot.id)
             ORDER BY vt.id DESC
             LIMIT 1),
           COALESCE(ot.last_attempt_at, ot.updated_at)::date
         ) AS visit_date
    FROM public.open_task_periodic_payload p
    JOIN public.open_tasks ot ON ot.id = p.open_task_id
   WHERE ot.task_type = 'periodic_maintenance'
     AND p.commitment_status IS NULL
     AND p.original_due_date IS NOT NULL
     AND (ot.status = 'completed'
          OR (ot.status = 'closed' AND p.superseded_reason = 'superseded_within_emergency'))
)
UPDATE public.open_task_periodic_payload p
   SET commitment_status = CASE
         WHEN e.visit_date < e.original_due_date - 30 THEN 'neutral'
         WHEN e.visit_date <= e.original_due_date + 30 THEN 'within'
         ELSE 'outside'
       END,
       commitment_visit_date = e.visit_date,
       commitment_grace_days = 30,
       commitment_source = 'backfill',
       commitment_classified_at = NOW()
  FROM executed e
 WHERE e.open_task_id = p.open_task_id;

CREATE INDEX IF NOT EXISTS idx_periodic_payload_commitment_status
  ON public.open_task_periodic_payload (commitment_status)
  WHERE commitment_status IS NOT NULL;

-- ── 5) Permission (D9) ─────────────────────────────────────────────────────
INSERT INTO public.permissions
  (key, module, sub_module, action, display_name, display_order, allowed_scopes)
VALUES
  ('installed_devices.periodic_tracking.view', 'devices', 'installed_device_periodic_tracking', 'view',
   'عرض متابعة الصيانة الدورية للأجهزة', 225, ARRAY['GLOBAL','BRANCH'])
ON CONFLICT (key) DO UPDATE
SET module = EXCLUDED.module,
    sub_module = EXCLUDED.sub_module,
    action = EXCLUDED.action,
    display_name = EXCLUDED.display_name,
    display_order = EXCLUDED.display_order,
    allowed_scopes = EXCLUDED.allowed_scopes;

INSERT INTO public.role_permission_grants (role_id, permission_id, scope_type)
SELECT DISTINCT ON (g.role_id) g.role_id, target.id, g.scope_type
  FROM public.role_permission_grants g
  JOIN public.permissions source ON source.id = g.permission_id
                                AND source.key = 'installed_devices.view'
 CROSS JOIN (SELECT id FROM public.permissions WHERE key = 'installed_devices.periodic_tracking.view') target
 WHERE g.scope_type IN ('GLOBAL', 'BRANCH')
 ORDER BY g.role_id, CASE g.scope_type WHEN 'GLOBAL' THEN 1 ELSE 2 END
ON CONFLICT (role_id, permission_id) DO NOTHING;

COMMIT;
