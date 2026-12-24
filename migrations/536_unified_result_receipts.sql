-- Unified result receipts: additive only. No legacy backfill.
-- The migration transaction defines the prospective activation instant.
DO $$
BEGIN
  EXECUTE format('CREATE FUNCTION public.result_receipts_since() RETURNS timestamptz LANGUAGE sql IMMUTABLE AS %L',
    format('SELECT %L::timestamptz', clock_timestamp()));
END $$;

CREATE TABLE public.result_receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  receipt_number text GENERATED ALWAYS AS ('GG-' || lpad(id::text, greatest(8, length(id::text)), '0')) STORED UNIQUE,
  visit_task_result_id bigint REFERENCES public.visit_task_results(id) ON DELETE RESTRICT,
  office_movement_id integer REFERENCES public.financial_movements(id) ON DELETE RESTRICT,
  open_task_id integer,
  branch_id integer NOT NULL,
  client_id integer,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  replaces_receipt_id bigint REFERENCES public.result_receipts(id) ON DELETE RESTRICT,
  voided_at timestamptz,
  void_reason text,
  CHECK ((visit_task_result_id IS NOT NULL) <> (office_movement_id IS NOT NULL)),
  CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE UNIQUE INDEX uq_result_receipts_result_active ON public.result_receipts(visit_task_result_id)
  WHERE visit_task_result_id IS NOT NULL AND voided_at IS NULL;
CREATE UNIQUE INDEX uq_result_receipts_movement ON public.result_receipts(office_movement_id)
  WHERE office_movement_id IS NOT NULL;
CREATE UNIQUE INDEX uq_result_receipts_replacement ON public.result_receipts(replaces_receipt_id)
  WHERE replaces_receipt_id IS NOT NULL;
CREATE INDEX idx_result_receipts_task ON public.result_receipts(open_task_id, issued_at, id);
CREATE INDEX idx_result_receipts_branch ON public.result_receipts(branch_id, issued_at, id);

CREATE FUNCTION public.protect_result_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Issued receipt cannot be deleted';
  END IF;
  IF OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL OR NEW.void_reason IS NULL
      OR to_jsonb(NEW) - ARRAY['voided_at','void_reason','receipt_number'] IS DISTINCT FROM
         to_jsonb(OLD) - ARRAY['voided_at','void_reason','receipt_number'] THEN
    RAISE EXCEPTION 'Issued receipt is immutable; only a one-time void is allowed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_protect_result_receipt BEFORE UPDATE OR DELETE ON public.result_receipts
FOR EACH ROW EXECUTE FUNCTION public.protect_result_receipt();

-- Existing reversal operations remain authoritative. These triggers only mark
-- already-issued documents; they never create or change financial/stock entries.
CREATE FUNCTION public.void_receipt_on_result_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reverted_at IS NULL AND NEW.reverted_at IS NOT NULL THEN
    UPDATE public.result_receipts SET voided_at = NEW.reverted_at,
      void_reason = COALESCE(NULLIF(NEW.revert_reason,''),'Result reversed')
      WHERE visit_task_result_id=NEW.id AND voided_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_void_receipt_on_result_reversal AFTER UPDATE OF reverted_at ON public.visit_task_results
FOR EACH ROW EXECUTE FUNCTION public.void_receipt_on_result_reversal();

CREATE FUNCTION public.void_receipt_on_movement_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reverses_id IS NOT NULL THEN
    UPDATE public.result_receipts SET voided_at=NEW.created_at,
      void_reason='Reversed financial movement'
      WHERE office_movement_id=NEW.reverses_id AND voided_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_void_receipt_on_movement_reversal AFTER INSERT ON public.financial_movements
FOR EACH ROW EXECUTE FUNCTION public.void_receipt_on_movement_reversal();
