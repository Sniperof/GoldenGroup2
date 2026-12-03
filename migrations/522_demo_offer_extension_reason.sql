-- DEC-023 D19 gap: the demo wizard asks for the reason a customer asked for
-- more time on an offer («سبب التأجيل», from device_demo_reschedule_reasons)
-- but nothing stored it, so a correction opened the offer with the reason blank.
-- The refusal reason is already kept as text in no_closing_reason.
-- Existing offers keep NULL: their reason was never recorded.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

ALTER TABLE public.customer_device_pre_offers
  ADD COLUMN IF NOT EXISTS extension_reason_id integer
    REFERENCES public.system_lists(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.customer_device_pre_offers.extension_reason_id IS
  'Why the customer asked for more time (response_state = extension_requested); device_demo_reschedule_reasons.';
