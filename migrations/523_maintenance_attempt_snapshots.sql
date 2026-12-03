-- DEC-023 D2 for maintenance (owner decision 2026-12-03): the maintenance
-- wizard keeps its state on the task (shared by every attempt) and creates the
-- result row only at the costs step, so the readings, actions and parts written
-- before it have no result to journal against. The state of the task before
-- the attempt is captured here, at the attempt's first save on any step (the
-- wizard or reschedule / cancel), before anything is written. Every save after
-- the result exists journals the state against this picture
-- (services/maintenanceAttemptJournal.ts).
-- A reverted result lets the same attempt record again: the next save captures
-- a new picture, so one attempt may hold several rows (newest = current).
-- `trusted` is false for an attempt created before this migration: it may have
-- written steps already, so its picture is not «before the attempt» and its
-- result is never reverted (D10).
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

CREATE TABLE public.maintenance_attempt_snapshots (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  visit_task_id bigint NOT NULL REFERENCES public.visit_tasks(id) ON DELETE RESTRICT,
  open_task_id integer NOT NULL REFERENCES public.open_tasks(id) ON DELETE RESTRICT,
  trusted boolean NOT NULL,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_maintenance_attempt_snapshots_attempt
  ON public.maintenance_attempt_snapshots (visit_task_id, id DESC);

CREATE FUNCTION public.reject_maintenance_attempt_snapshot_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'maintenance_attempt_snapshots is append-only';
END;
$$;

CREATE TRIGGER trg_reject_maintenance_attempt_snapshot_change
  BEFORE UPDATE OR DELETE ON public.maintenance_attempt_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.reject_maintenance_attempt_snapshot_change();

-- The moment the journal starts: attempts created before it are not trusted.
DO $$
BEGIN
  EXECUTE format(
    'CREATE FUNCTION public.maintenance_journal_since() RETURNS timestamptz LANGUAGE sql IMMUTABLE AS %L',
    format('SELECT %L::timestamptz', now()));
END
$$;

COMMENT ON TABLE public.maintenance_attempt_snapshots IS
  'State of a maintenance task before an attempt (DEC-023 D2); the journal rows in task_result_effects compare against it.';
