-- DEC-023 D5: a technical reading taken by a result that was reverted is not
-- deleted (a successful checkup must keep pointing at it). It is marked void
-- by the revert operation instead, and the device / contract reading lists
-- and reports leave it out.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

ALTER TABLE public.device_technical_states
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN voided_by integer REFERENCES public.hr_users(id) ON DELETE SET NULL,
  ADD COLUMN void_operation_id bigint REFERENCES public.task_result_effects(id),
  ADD CONSTRAINT device_technical_states_void_check CHECK (
    (voided_at IS NULL AND void_operation_id IS NULL)
    OR (voided_at IS NOT NULL AND void_operation_id IS NOT NULL)
  );
