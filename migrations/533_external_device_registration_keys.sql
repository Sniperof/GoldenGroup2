-- One receipt per registration attempt. Device serial is optional and is not an idempotency key.
BEGIN;
CREATE TABLE IF NOT EXISTS external_device_registration_keys (
  submission_key uuid PRIMARY KEY,
  actor_id integer NOT NULL REFERENCES hr_users(id),
  device_id integer NOT NULL UNIQUE REFERENCES installed_devices(id) ON DELETE CASCADE,
  payload_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
