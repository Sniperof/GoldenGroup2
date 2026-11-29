-- Keep office warranty collections and their refunds tied to the original result.
ALTER TABLE public.device_warranty_payments
  ADD COLUMN visit_task_result_id bigint REFERENCES public.visit_task_results(id) ON DELETE RESTRICT,
  ADD COLUMN reverses_entry_id integer REFERENCES public.device_warranty_payments(id) ON DELETE RESTRICT,
  ADD CONSTRAINT warranty_payment_reversal_check CHECK (
    reverses_entry_id IS NULL OR
    (entry_type = 'refund' AND visit_task_result_id IS NOT NULL AND installment_id IS NOT NULL)
  );

CREATE UNIQUE INDEX uq_warranty_payment_reversal
  ON public.device_warranty_payments (reverses_entry_id) WHERE reverses_entry_id IS NOT NULL;

CREATE INDEX idx_warranty_payment_result
  ON public.device_warranty_payments (visit_task_result_id) WHERE visit_task_result_id IS NOT NULL;

CREATE FUNCTION public.protect_warranty_collection_payment()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.visit_task_result_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'عالج الدفعة المرتبطة بنتيجة المهمة من خلال عكس التحصيل';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_protect_warranty_collection_payment
  BEFORE UPDATE OR DELETE ON public.device_warranty_payments
  FOR EACH ROW EXECUTE FUNCTION public.protect_warranty_collection_payment();
