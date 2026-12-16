-- 529: Migrated past visits are exempt from the person-slot check (2026-12-13)
--
-- The migration team could not load 15,439 maintenance visits from the old
-- system: the people check added in 478 ("a team member already has another
-- visit in this slot") rejects them. The old system never prevented a person
-- from having two visits at the same time, and the 493k visits migrated on
-- 2026-10-15 (before 478 reached staging on 2026-10-29) already hold 3,655
-- such same-slot groups (8,187 visits), all of them migrated.
--
-- Decision: a migrated visit (source_legacy_type set) dated before today is a
-- record of the past, not a booking, so the people check skips it. Everything
-- else is unchanged:
--   * visits created in the system are checked exactly as before;
--   * a migrated visit dated today or later is still checked (it is a real
--     appointment);
--   * the team-key check is unchanged (migrated visits carry no teamKey).
-- The body below is 507's function with one added condition.

BEGIN;

CREATE OR REPLACE FUNCTION public.enforce_field_visit_team_slot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  new_team_key text;
  new_slot_time text;
  new_members integer[];
  people_changed boolean;
  lock_key text;
BEGIN
  IF NEW.status = 'cancelled' THEN
    RETURN NEW;
  END IF;

  -- After a whole-team swap the visit occupies the new team's key; a
  -- per-member swap keeps the original key (same team, substituted member).
  new_team_key := NULLIF(COALESCE(NEW.reassigned_team_snapshot->>'teamKey', NEW.team_snapshot->>'teamKey'), '');
  new_slot_time := NULLIF(substring(COALESCE(NEW.scheduled_time, '') from 1 for 5), '');

  IF NEW.branch_id IS NULL OR NEW.scheduled_date IS NULL OR new_slot_time IS NULL THEN
    RETURN NEW;
  END IF;

  lock_key := concat_ws('|', NEW.branch_id::text, NEW.scheduled_date::text, new_slot_time);
  PERFORM pg_advisory_xact_lock(hashtextextended(lock_key, 0));

  IF new_team_key IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.field_visits fv
      LEFT JOIN public.contact_targets ct ON ct.latest_visit_id = fv.id
     WHERE fv.id <> NEW.id
       AND fv.status <> 'cancelled'
       AND fv.branch_id = NEW.branch_id
       AND fv.scheduled_date = NEW.scheduled_date
       AND COALESCE(NULLIF(fv.reassigned_team_snapshot->>'teamKey', ''),
                    NULLIF(fv.team_snapshot->>'teamKey', ''), ct.team_key) = new_team_key
       AND substring(COALESCE(fv.scheduled_time, '') from 1 for 5) = new_slot_time
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      CONSTRAINT = 'uq_field_visits_team_slot',
      MESSAGE = 'field visit team slot is already occupied';
  END IF;

  -- People check only when the crew, the slot or the visit itself is new, so
  -- a status change on a legacy row never trips over historical overlaps.
  people_changed := TG_OP = 'INSERT'
    OR NEW.team_snapshot IS DISTINCT FROM OLD.team_snapshot
    OR NEW.reassigned_team_snapshot IS DISTINCT FROM OLD.reassigned_team_snapshot
    OR NEW.reassigned_supervisor_id IS DISTINCT FROM OLD.reassigned_supervisor_id
    OR NEW.reassigned_technician_id IS DISTINCT FROM OLD.reassigned_technician_id
    OR NEW.reassigned_trainee_id IS DISTINCT FROM OLD.reassigned_trainee_id
    OR NEW.scheduled_date IS DISTINCT FROM OLD.scheduled_date
    OR NEW.scheduled_time IS DISTINCT FROM OLD.scheduled_time
    OR NEW.branch_id IS DISTINCT FROM OLD.branch_id;

  -- 529: a migrated visit dated in the past is a historical record, not a
  -- booking; the old system allowed same-slot overlaps for one person.
  IF NEW.source_legacy_type IS NOT NULL AND NEW.scheduled_date < CURRENT_DATE THEN
    people_changed := FALSE;
  END IF;

  IF people_changed THEN
    new_members := public.field_visit_member_ids(
      NEW.team_snapshot, NEW.reassigned_supervisor_id,
      NEW.reassigned_technician_id, NEW.reassigned_trainee_id, NEW.reassigned_team_snapshot
    );
    IF cardinality(new_members) > 0 AND EXISTS (
      SELECT 1
        FROM public.field_visits fv
       WHERE fv.id <> NEW.id
         AND fv.status <> 'cancelled'
         AND fv.branch_id = NEW.branch_id
         AND fv.scheduled_date = NEW.scheduled_date
         AND substring(COALESCE(fv.scheduled_time, '') from 1 for 5) = new_slot_time
         AND public.field_visit_member_ids(
               fv.team_snapshot, fv.reassigned_supervisor_id,
               fv.reassigned_technician_id, fv.reassigned_trainee_id, fv.reassigned_team_snapshot
             ) && new_members
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = '23505',
        CONSTRAINT = 'uq_field_visits_team_slot',
        MESSAGE = 'a team member already has another visit in this slot';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMIT;
