-- Cancelling a contract whose device is at the customer opens a retrieval that
-- returns the device to the company (04a-contract-cancellation-matrix: from
-- delivered on, the cancel opens a device_retrieval; the device is retrieved
-- only after it). Until now the cancel only marked the device
-- contract_cancelled and opened nothing, so the device stayed at the customer
-- with no task, and neither a disconnection nor a retrieval accepted it.
--
-- New retrieval purpose contract_cancel_return: like trial_return, a final exit
-- from the customer, fixed by the task and never chosen in the result form.
-- Schema and list values only. No existing row changes; contracts cancelled
-- before this get no task (their data is the data owner's call).
BEGIN;

ALTER TABLE public.open_tasks
  DROP CONSTRAINT IF EXISTS open_tasks_retrieval_purpose_check;

ALTER TABLE public.open_tasks
  ADD CONSTRAINT open_tasks_retrieval_purpose_check
  CHECK (retrieval_purpose IS NULL
         OR retrieval_purpose IN ('maintenance', 'replacement', 'trial_return', 'contract_cancel_return'));

ALTER TABLE public.visit_task_device_retrieval_results
  DROP CONSTRAINT IF EXISTS visit_task_device_retrieval_purpose_check;

ALTER TABLE public.visit_task_device_retrieval_results
  ADD CONSTRAINT visit_task_device_retrieval_purpose_check
  CHECK (retrieval_purpose IN ('maintenance', 'replacement', 'trial_return', 'contract_cancel_return'));

-- The task's reason (458's list + device_retrieval_contract_cancelled).
ALTER TABLE public.open_tasks
  DROP CONSTRAINT IF EXISTS open_tasks_reason_check;

ALTER TABLE public.open_tasks
  ADD CONSTRAINT open_tasks_reason_check
  CHECK (reason::text = ANY (ARRAY[
    'new_lead', 'follow_up', 'renewal', 'service_request', 'other',
    'device_demo', 'gift_delivery', 'sale_delivery', 'post_maintenance_return',
    'temporary_swap_delivery', 'replacement_delivery', 'manual_delivery',
    'golden_warranty_offer', 'golden_warranty_card_delivery',
    'contract_installment_due', 'maintenance_receivable_due',
    'golden_warranty_receivable_due', 'remaining_installment_balance',
    'rescheduled_collection', 'previous_task_cancelled', 'manager_followup',
    'data_correction', 'contract_cancelled', 'temporary_stop',
    'customer_request', 'technical_safety', 'replacement_preparation',
    'maintenance_preparation', 'device_checkup', 'manual_checkup',
    'device_retrieval_maintenance', 'device_retrieval_replacement',
    'device_retrieval_trial_return',
    'device_retrieval_contract_cancelled',
    'device_return_after_maintenance',
    'device_transfer_same_customer_new_address',
    'device_transfer_another_customer'
  ]::text[]));

-- The creation reason in the managed list (same pattern as the trial return).
INSERT INTO public.system_lists (category, value, is_active, display_order, metadata)
SELECT 'device_retrieval_creation_reasons', v.value, TRUE, v.ord, v.metadata::jsonb
FROM (VALUES
  ('سحب جهاز عقد ملغى', 40,
   '{"label":"سحب جهاز عقد ملغى","systemReason":"device_retrieval_contract_cancelled"}')
) AS v(value, ord, metadata)
WHERE NOT EXISTS (
  SELECT 1 FROM public.system_lists sl
   WHERE sl.category = 'device_retrieval_creation_reasons' AND sl.value = v.value
);

COMMIT;
