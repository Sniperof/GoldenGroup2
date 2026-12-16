-- 525_team_move_from_team.sql
--
-- DEC-028 D10: a 'team_moved' event names the team the employee actually left.
-- 524 listed every other team of the day that still holds the employee, so
-- after chained moves (D8: team_0 → team_4 → team_6) the team_6 join read
-- "from team_0، team_4". The team left is the other team the employee joined
-- most recently (latest joinedAt for them), or, when none has a join time, the
-- team they were planned in.
--
-- Only the function body changes; the trigger from 524 keeps calling it.

BEGIN;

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
    SELECT t.team, j.key AS employee_key, public.safe_int(j.key) AS employee_id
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
    -- The team the employee left: of the other teams holding them, the one
    -- they joined last; a team with no join time for them is where they started.
    SELECT public.day_team_label(o.team, NULL)
      INTO v_from
      FROM jsonb_array_elements(v_new_teams) AS o(team)
     WHERE o.team->>'key' IS DISTINCT FROM v_row.team->>'key'
       AND EXISTS (
         SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(o.team->'members') = 'object' THEN o.team->'members' ELSE '{}'::jsonb END) AS m(slot, ids)
          WHERE jsonb_typeof(m.ids) = 'array' AND m.ids @> to_jsonb(v_row.employee_id)
       )
     ORDER BY CASE WHEN jsonb_typeof(o.team->'joinedAt') = 'object' THEN o.team->'joinedAt'->>v_row.employee_key END DESC NULLS LAST,
              o.team->>'key'
     LIMIT 1;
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

COMMIT;
