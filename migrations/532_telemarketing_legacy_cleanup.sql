-- 532: Telemarketing leftovers (DEC-034 D5, D6 — 2026-12-13)
--
-- D5  Four permission keys no route checks are removed, with their grants:
--       telemarketing.appointments.create  old booking, retired; booking uses
--                                          telemarketing.appointments.book
--       telemarketing.appointments.view    old booking, retired
--       telemarketing.calls.view_history   a client's call log follows the
--                                          client's own permission
--       telemarketing.targets.view         its route (/api/contact-targets) was
--                                          removed in 383885b (2026-11-22)
-- D6  telemarketing_appointments (no code reads or writes it; empty on staging
--     2026-12-14) is renamed to _archived_telemarketing_appointments. If a
--     dependency turns up, rename it back; dropping it is a later decision.

BEGIN;

-- ── D5 ─────────────────────────────────────────────────────────────────────
DELETE FROM public.role_permission_grants
 WHERE permission_id IN (
   SELECT id FROM public.permissions
    WHERE key IN ('telemarketing.appointments.create', 'telemarketing.appointments.view',
                  'telemarketing.calls.view_history', 'telemarketing.targets.view'));

DELETE FROM public.role_permissions
 WHERE permission_id IN (
   SELECT id FROM public.permissions
    WHERE key IN ('telemarketing.appointments.create', 'telemarketing.appointments.view',
                  'telemarketing.calls.view_history', 'telemarketing.targets.view'));

DELETE FROM public.permissions
 WHERE key IN ('telemarketing.appointments.create', 'telemarketing.appointments.view',
               'telemarketing.calls.view_history', 'telemarketing.targets.view');

-- ── D6 ─────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.telemarketing_appointments') IS NOT NULL
     AND to_regclass('public._archived_telemarketing_appointments') IS NULL THEN
    ALTER TABLE public.telemarketing_appointments RENAME TO _archived_telemarketing_appointments;
    COMMENT ON TABLE public._archived_telemarketing_appointments IS
      'DEC-034 D6 (migration 532): archived — the old telemarketing booking table, unused since 2026-06-10. Dropping it is a later decision.';
  END IF;
END $$;

COMMIT;
