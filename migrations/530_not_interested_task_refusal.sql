-- 530: "Not interested" is a refusal of chosen tasks (DEC-033, 2026-12-13)
--
-- Before: the call left no reason on the call log, the browser cancelled every
-- task of the contact target, and the server put a 7-day cooldown on the whole
-- client. Now a refusal is one server transaction:
--   D1  the telemarketer picks the refused tasks;
--   D2  marketing tasks (task_type_config.contact_target_visit_type =
--       'marketing') are cancelled; service / collection tasks go back to
--       waiting, flagged as refused;
--   D3  no client cooldown; a refused service / collection task is held out of
--       planning until refusal_deferred_until (setting
--       refused_task_deferral_days, default 7);
--   D4  the reason is on customer_call_logs, the per-task effect on
--       call_task_links;
--   D5  refusing every open task closes the contact target
--       (closing_reason = 'all_tasks_refused');
--   D6  the reason is mandatory (from not_interested_reasons).

BEGIN;

-- ── 1) Setting (D3) ────────────────────────────────────────────────────────
INSERT INTO public.system_settings (key, value, value_type, category, description, is_editable)
VALUES
  ('refused_task_deferral_days', '7', 'integer', 'telemarketing',
   'Days a service or collection task refused by the client ("not interested") stays out of planning and call lists (DEC-033 D3).', true)
ON CONFLICT (key) DO NOTHING;

-- ── 2) Reason on the call (D4, D6) ─────────────────────────────────────────
ALTER TABLE public.customer_call_logs
  ADD COLUMN IF NOT EXISTS refusal_reason_id    INTEGER REFERENCES public.system_lists(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS refusal_reason_label TEXT;

COMMENT ON COLUMN public.customer_call_logs.refusal_reason_id IS
  'DEC-033 D4/D6: not_interested_reasons item chosen for a "not interested" refusal.';
COMMENT ON COLUMN public.customer_call_logs.refusal_reason_label IS
  'DEC-033 D4: reason text as it read at call time (plus the note when the reason is «أخرى»).';

-- ── 3) Effect on each refused task (D4) ────────────────────────────────────
ALTER TABLE public.call_task_links
  ADD COLUMN IF NOT EXISTS refusal_effect         VARCHAR(20),
  ADD COLUMN IF NOT EXISTS refusal_deferred_until DATE;

ALTER TABLE public.call_task_links
  DROP CONSTRAINT IF EXISTS call_task_links_refusal_effect_check;
ALTER TABLE public.call_task_links
  ADD CONSTRAINT call_task_links_refusal_effect_check CHECK (
    (refusal_effect IS NULL AND refusal_deferred_until IS NULL)
    OR (refusal_effect = 'cancelled' AND refusal_deferred_until IS NULL)
    OR (refusal_effect = 'deferred' AND refusal_deferred_until IS NOT NULL)
  );

COMMENT ON COLUMN public.call_task_links.refusal_effect IS
  'DEC-033 D4: set when the client refused this task on this call. cancelled = marketing task cancelled; deferred = returned to waiting until refusal_deferred_until.';

-- ── 4) Refusal hold on the task (D2, D3) ───────────────────────────────────
ALTER TABLE public.open_tasks
  ADD COLUMN IF NOT EXISTS refusal_deferred_until DATE,
  ADD COLUMN IF NOT EXISTS refusal_reason         TEXT,
  ADD COLUMN IF NOT EXISTS refusal_call_id        VARCHAR(100);

COMMENT ON COLUMN public.open_tasks.refusal_deferred_until IS
  'DEC-033 D3: the task is not eligible for planning while the planning day D <= this date.';
COMMENT ON COLUMN public.open_tasks.refusal_reason IS
  'DEC-033 D2: reason of the latest client refusal of this task.';
COMMENT ON COLUMN public.open_tasks.refusal_call_id IS
  'DEC-033 D4: customer_call_logs.id of the latest refusal.';

CREATE INDEX IF NOT EXISTS idx_open_tasks_refusal_deferred_until
  ON public.open_tasks (refusal_deferred_until)
  WHERE refusal_deferred_until IS NOT NULL;

-- ── 5) New closing reason (D5) ─────────────────────────────────────────────
COMMENT ON COLUMN public.contact_targets.closing_reason IS
    'DEC-005 vocabulary: booked | manual_telemarketer | manual_supervisor | auto_closed_by_cron | cooldown_set | do_not_contact; DEC-033 D5: all_tasks_refused.';

COMMIT;
