-- 524_employee_team_move_activity.sql
--
-- DEC-028 D10: moving an employee to a new team after their team's plan ended
-- (and undoing that move) is an event on the employee's timeline (480).
--
-- A move is recorded in day_schedules.teams[*].joinedAt ({ "<employeeId>": iso })
-- by the schedule save; this trigger turns the change of those keys into log
-- rows, so every path that writes the schedule is covered and the actor comes
-- from the usual app.actor_id setting:
--   * a key that appears in a team's joinedAt   → 'team_moved'
--   * a key that disappears from a team's joinedAt → 'team_move_undone'
-- Values are readable team labels resolved when the event happens.

BEGIN;

ALTER TABLE public.employee_activity_log
  DROP CONSTRAINT IF EXISTS employee_activity_log_event_type_check;
ALTER TABLE public.employee_activity_log
  ADD CONSTRAINT employee_activity_log_event_type_check CHECK (event_type IN (
    'created', 'field_changed', 'status_changed', 'branch_transferred',
    'account_created', 'account_role_changed', 'account_activated',
    'account_deactivated', 'account_password_changed', 'account_linked',
    'account_unlinked', 'visit_crew_added', 'visit_crew_removed',
    'team_moved', 'team_move_undone'
  ));

-- Readable label of one keyed team of a day: «<type> — <lead> (<date>)».
CREATE OR REPLACE FUNCTION public.day_team_label(p_team jsonb, p_date text)
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_type_name text;
  v_lead_slot text;
  v_lead integer;
  v_lead_name text;
BEGIN
  SELECT tt.name,
         (SELECT s.slot_key FROM public.team_type_slots s
           WHERE s.team_type_id = tt.id AND s.slot_function = 'lead' LIMIT 1)
    INTO v_type_name, v_lead_slot
    FROM public.team_types tt
   WHERE tt.key = p_team->>'teamType';

  IF v_lead_slot IS NOT NULL THEN
    v_lead := public.safe_int(p_team->'members'->v_lead_slot->>0);
    IF v_lead IS NOT NULL THEN
      SELECT name INTO v_lead_name FROM public.employees WHERE id = v_lead;
    END IF;
  END IF;

  RETURN concat_ws(' — ', COALESCE(v_type_name, 'فريق'), v_lead_name)
         || CASE WHEN p_date IS NOT NULL THEN concat(' (', p_date, ')') ELSE '' END;
END;
$$;

CREATE OR REPLACE FUNCTION public.log_employee_team_moves()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_old_teams jsonb := CASE WHEN TG_OP = 'UPDATE' AND jsonb_typeof(OLD.teams) = 'array' THEN OLD.teams ELSE '[]'::jsonb END;
  v_new_teams jsonb := CASE WHEN jsonb_typeof(NEW.teams) = 'array' THEN NEW.teams ELSE '[]'::jsonb END;
  v_row record;
  v_from text;
BEGIN
  -- New joins: (team key, employee) present now and not before.
  FOR v_row IN
    SELECT t.team, public.safe_int(j.key) AS employee_id
      FROM jsonb_array_elements(v_new_teams) AS t(team)
      CROSS JOIN LATERAL jsonb_object_keys(
        CASE WHEN jsonb_typeof(t.team->'joinedAt') = 'object' THEN t.team->'joinedAt' ELSE '{}'::jsonb END
      ) AS j(key)
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_old_teams) AS o(team)
        WHERE o.team->>'key' = t.team->>'key'
          AND jsonb_typeof(o.team->'joinedAt') = 'object'
          AND o.team->'joinedAt' ? j.key
     )
  LOOP
    CONTINUE WHEN v_row.employee_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.employees WHERE id = v_row.employee_id);
    -- The team(s) the employee left: every other team of the day that holds them.
    SELECT string_agg(public.day_team_label(o.team, NULL), '، ')
      INTO v_from
      FROM jsonb_array_elements(v_new_teams) AS o(team)
     WHERE o.team->>'key' IS DISTINCT FROM v_row.team->>'key'
       AND EXISTS (
         SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(o.team->'members') = 'object' THEN o.team->'members' ELSE '{}'::jsonb END) AS m(slot, ids)
          WHERE jsonb_typeof(m.ids) = 'array' AND m.ids @> to_jsonb(v_row.employee_id)
       );
    PERFORM public.write_employee_activity(
      v_row.employee_id, 'team_moved', NULL, v_from, public.day_team_label(v_row.team, NEW.date));
  END LOOP;

  -- Undone joins: (team key, employee) present before and gone now.
  FOR v_row IN
    SELECT t.team, public.safe_int(j.key) AS employee_id
      FROM jsonb_array_elements(v_old_teams) AS t(team)
      CROSS JOIN LATERAL jsonb_object_keys(
        CASE WHEN jsonb_typeof(t.team->'joinedAt') = 'object' THEN t.team->'joinedAt' ELSE '{}'::jsonb END
      ) AS j(key)
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_new_teams) AS n(team)
        WHERE n.team->>'key' = t.team->>'key'
          AND jsonb_typeof(n.team->'joinedAt') = 'object'
          AND n.team->'joinedAt' ? j.key
     )
  LOOP
    CONTINUE WHEN v_row.employee_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.employees WHERE id = v_row.employee_id);
    PERFORM public.write_employee_activity(
      v_row.employee_id, 'team_move_undone', NULL, public.day_team_label(v_row.team, NEW.date), NULL);
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_employee_team_moves ON public.day_schedules;
CREATE TRIGGER trg_log_employee_team_moves
  AFTER INSERT OR UPDATE OF teams ON public.day_schedules
  FOR EACH ROW
  EXECUTE FUNCTION public.log_employee_team_moves();

COMMIT;
