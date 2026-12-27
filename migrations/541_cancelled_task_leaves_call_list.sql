-- ============================================================
-- 541: a cancelled task leaves its call list
-- ============================================================
-- Cancelling a task only changed open_tasks. Its link to the contact stayed
-- open, so the customer kept waiting for a call about nothing, or could not be
-- booked for the other tasks. Many flows cancel tasks (task page, client
-- edits, contract and device operations), so the rule lives on the table:
--   * the task's link to an unfinished contact is closed;
--   * a contact in a call list with no task left to book is closed with the
--     reason tasks_cancelled. It stays visible in the list as closed.
-- A contact not generated into a list yet only loses the link. Finished
-- contacts (booked, refused, closed by hand or by the end of the plan) are not
-- touched. Existing rows are not changed by this migration.

CREATE OR REPLACE FUNCTION public.release_cancelled_task_from_call_list()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.contact_target_open_tasks link
     SET link_status = 'closed', updated_at = NOW()
    FROM public.contact_targets ct
   WHERE link.open_task_id = NEW.id
     AND link.link_status IN ('ready', 'queued')
     AND ct.id = link.contact_target_id
     AND ct.status IN ('new', 'queued', 'in_call_list', 'contacted');

  UPDATE public.contact_targets ct
     SET status = 'closed',
         closing_reason = 'tasks_cancelled',
         closed_by = public.audit_actor_id(),
         closed_at = NOW(),
         locked_by_hr_user_id = NULL,
         locked_at = NULL,
         updated_at = NOW()
   WHERE ct.status IN ('new', 'queued', 'in_call_list', 'contacted')
     AND ct.id IN (
       SELECT item.contact_target_id
         FROM public.telemarketing_task_list_items item
        WHERE item.open_task_id = NEW.id
          AND item.contact_target_id IS NOT NULL
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.telemarketing_task_list_items other_item
         JOIN public.open_tasks other_task ON other_task.id = other_item.open_task_id
        WHERE other_item.contact_target_id = ct.id
          -- A follow-up call puts the task back to waiting; it can still be booked.
          AND other_task.status IN ('open', 'needs_follow_up', 'assigned', 'in_scheduling')
          -- A task the client refused was deferred: its link is closed.
          AND NOT EXISTS (
            SELECT 1
              FROM public.contact_target_open_tasks closed_link
             WHERE closed_link.contact_target_id = ct.id
               AND closed_link.open_task_id = other_task.id
               AND closed_link.link_status = 'closed'
          )
     );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_release_cancelled_task_from_call_list ON public.open_tasks;
CREATE TRIGGER trg_release_cancelled_task_from_call_list
  AFTER UPDATE OF status ON public.open_tasks
  FOR EACH ROW
  WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.release_cancelled_task_from_call_list();
