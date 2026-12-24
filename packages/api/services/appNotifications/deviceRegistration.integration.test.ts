import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../../db.js';
import { registerDeviceToken } from './deviceRegistration.js';

// Runs against the real schema; every test is one transaction, rolled back.

const TOKEN = 'fcm-dedupe-test-token';
const OLD_ID = 'samsung_SM-A515F_TP1A.220624.014))';
const NEW_ID = '3f2b8c1e-7d4a-4e6b-9c0f-5a1d2e3f4b6c';

after(() => pool.end());

async function inRollback(fn: (db: PoolClient, accounts: number[]) => Promise<void>, skip: (why: string) => void) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows } = await db.query('SELECT id FROM app_accounts ORDER BY id LIMIT 2');
    if (rows.length < 2) return skip('needs two app accounts');
    await fn(db, rows.map((row) => Number(row.id)));
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

const register = (db: PoolClient, appAccountId: number, deviceId: string, token = TOKEN) =>
  registerDeviceToken(db, { appAccountId, deviceId, platform: 'android', token, locale: 'ar' });

async function rowsFor(db: PoolClient, tokens: string[]) {
  const { rows } = await db.query(
    `SELECT app_account_id, device_id, fcm_token FROM app_notification_registrations
      WHERE fcm_token = ANY($1) ORDER BY fcm_token, device_id`,
    [tokens],
  );
  return rows.map((row) => [Number(row.app_account_id), row.device_id, row.fcm_token]);
}

test('a new device_id for the same account and token replaces the old row', async (t) => {
  await inRollback(async (db, [account]) => {
    await register(db, account, OLD_ID);
    await register(db, account, NEW_ID);
    assert.deepEqual(await rowsFor(db, [TOKEN]), [[account, NEW_ID, TOKEN]]);
  }, (why) => t.skip(why));
});

test('a handset that changed accounts leaves only the new account', async (t) => {
  await inRollback(async (db, [first, second]) => {
    await register(db, first, OLD_ID);
    await register(db, second, OLD_ID);
    assert.deepEqual(await rowsFor(db, [TOKEN]), [[second, OLD_ID, TOKEN]]);
  }, (why) => t.skip(why));
});

test('re-registering is idempotent and other devices of the account are kept', async (t) => {
  await inRollback(async (db, [account]) => {
    const otherToken = `${TOKEN}-tablet`;
    await register(db, account, 'tablet', otherToken);
    await register(db, account, NEW_ID);
    await register(db, account, NEW_ID);
    assert.deepEqual(await rowsFor(db, [TOKEN, otherToken]), [
      [account, NEW_ID, TOKEN],
      [account, 'tablet', otherToken],
    ]);
  }, (why) => t.skip(why));
});
