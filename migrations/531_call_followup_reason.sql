-- 531: Follow-up reason on the call itself (DEC-034 + additions, 2026-12-14)
--
-- Before: a follow-up call ("مشغول حالياً" / "طلب متابعة") saved its reason
-- only as the waiting reason of the tasks, written from the browser with a
-- separate request per task whose errors were swallowed. A telemarketer
-- without open_tasks.edit therefore saved the call with no reason at all, and a
-- follow-up recorded from the client profile (no tasks touched) never kept it.
--
-- Now the reason lives on the call, like the refusal reason (migration 530):
--   * mandatory on every follow-up call, from customer_followup_reasons;
--   * the telemarketer path also copies it to the chosen tasks as their
--     waiting reason (DEC-034 D2); the client-profile path records it on the
--     call only.

BEGIN;

ALTER TABLE public.customer_call_logs
  ADD COLUMN IF NOT EXISTS followup_reason_id    INTEGER REFERENCES public.system_lists(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS followup_reason_label TEXT;

COMMENT ON COLUMN public.customer_call_logs.followup_reason_id IS
  'customer_followup_reasons item chosen for a follow-up call (currently_busy / customer_requested_followup).';
COMMENT ON COLUMN public.customer_call_logs.followup_reason_label IS
  'Follow-up reason text as it read at call time.';

COMMIT;
