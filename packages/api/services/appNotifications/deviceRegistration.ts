// ============================================================
// services/appNotifications/deviceRegistration.ts
// ============================================================
// Stores one FCM token per app install. Runs inside the caller's transaction.
// ============================================================

import type { Queryable } from './notificationService.js';

export interface DeviceRegistration {
  appAccountId: number;
  deviceId: string;
  platform: string;
  token: string;
  locale: string;
}

export async function registerDeviceToken(db: Queryable, registration: DeviceRegistration): Promise<void> {
  const { appAccountId, deviceId, platform, token, locale } = registration;

  // FCM issues one token per app install, so any OTHER row holding this token
  // is stale, never concurrent. Two ways that happens:
  //   - the handset changed hands: the previous account's pushes would land on
  //     a device that person no longer controls;
  //   - the app changed the device_id it reports: the same account would get
  //     every push twice, and sign-out (keyed on device_id) would leave the
  //     old row receiving.
  await db.query(
    `DELETE FROM app_notification_registrations
      WHERE fcm_token = $1
        AND (app_account_id <> $2 OR device_id <> $3)`,
    [token, appAccountId, deviceId],
  );

  await db.query(
    `INSERT INTO app_notification_registrations
       (app_account_id, device_id, platform, fcm_token, locale)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (app_account_id, device_id) DO UPDATE
       SET fcm_token  = EXCLUDED.fcm_token,
           platform   = EXCLUDED.platform,
           locale     = EXCLUDED.locale,
           updated_at = NOW()`,
    [appAccountId, deviceId, platform, token, locale],
  );
}
