-- A confirmed repair is not first activation. Limit this exception to the
-- exact faulty device labelled by the result transaction. All other updates
-- retain the first-activation behaviour from 001. No device rows are changed.
BEGIN;
CREATE OR REPLACE FUNCTION public.trg_installed_device_activation_snapshot()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'faulty' AND NEW.status = 'active'
     AND current_setting('app.repaired_device_id', true) = NEW.id::text THEN
    NEW.activated_at := OLD.activated_at;
    RETURN NEW;
  END IF;
  IF NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active'
     AND NEW.activated_at IS NULL THEN
    NEW.activated_at := NOW();
  END IF;
  RETURN NEW;
END;
$$;
COMMIT;
