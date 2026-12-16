-- DEC-023 D2: effects recorded with each application of a task result.
-- During the transition the legacy collection reversal can allow reuse of
-- a result ID, so each application gets a separate, append-only journal row.
CREATE TABLE public.task_result_effects (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  visit_task_result_id bigint NOT NULL REFERENCES public.visit_task_results(id) ON DELETE RESTRICT,
  effect_type text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_task_result_effects_result
  ON public.task_result_effects (visit_task_result_id, id DESC);

CREATE FUNCTION public.reject_task_result_effect_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'task_result_effects is append-only';
END;
$$;

CREATE TRIGGER trg_reject_task_result_effect_change
  BEFORE UPDATE OR DELETE ON public.task_result_effects
  FOR EACH ROW EXECUTE FUNCTION public.reject_task_result_effect_change();
