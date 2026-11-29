-- DEC-023 D11: a revert is one numbered operation recorded on each affected
-- task. The task log gains the event type that records it (result_reverted),
-- written with context 'result_revert', the reason and the operation number.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.
ALTER TABLE public.task_activity_log
  DROP CONSTRAINT task_activity_log_event_type_check,
  ADD CONSTRAINT task_activity_log_event_type_check CHECK (event_type IN (
    'status_change', 'note_added', 'rescheduled', 'assigned', 'reassigned',
    'call_made', 'priority_changed', 'team_assigned', 'team_changed',
    'lifecycle_skip', 'created', 'result_recorded', 'result_edited',
    'result_reverted'
  ));
