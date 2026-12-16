-- DEC-027 / DEC-023 D15: reverting a golden warranty offer recorded in the office.
--
-- 1) The warranty it created is cancelled with its own reason, so the audit
--    stays apart from a manual cancellation.
-- 2) The payments taken at activation are refunded with a link to the entry
--    they reverse. Those payments belong to the warranty, not to an
--    installment, so a reversal no longer requires installment_id (migr 510
--    wrote the rule for installment collections only).

DO $$
DECLARE c record;
BEGIN
  -- The constraint name differs between environments; drop any check on the reason list.
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.device_warranties'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%cancellation_reason%contract_cancelled%'
  LOOP
    EXECUTE format('ALTER TABLE public.device_warranties DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.device_warranties
  ADD CONSTRAINT device_warranties_cancellation_reason_check CHECK (
    cancellation_reason IS NULL
    OR cancellation_reason IN ('contract_cancelled', 'device_retrieved', 'manual', 'result_reverted')
  );

ALTER TABLE public.device_warranty_payments
  DROP CONSTRAINT IF EXISTS warranty_payment_reversal_check;
ALTER TABLE public.device_warranty_payments
  ADD CONSTRAINT warranty_payment_reversal_check CHECK (
    reverses_entry_id IS NULL
    OR (entry_type = 'refund' AND visit_task_result_id IS NOT NULL)
  );
