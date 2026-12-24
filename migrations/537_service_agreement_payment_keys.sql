-- 537: one row per submitted agreement payment.
-- إعادة إرسال نفس الدفعة (ضغطة مكررة أو انقطاع شبكة) لا تسجّلها مرتين. العمود اختياري:
-- الدفعات السابقة ودفعات التوقيع بلا مفتاح.
BEGIN;
ALTER TABLE public.service_agreement_payments ADD COLUMN IF NOT EXISTS submission_key uuid;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_service_agreement_payments_submission_key
  ON public.service_agreement_payments (submission_key) WHERE submission_key IS NOT NULL;
COMMIT;
