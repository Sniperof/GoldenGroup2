/**
 * Production seed — creates the superadmin user with no branch.
 * The superadmin logs in and creates branches from the UI.
 *
 * The password of a new account comes from SUPERADMIN_INITIAL_PASSWORD. There
 * is no default and it is never printed. Pass it for this one run only; do not
 * keep it in .env, which every app container loads.
 *
 * Safe to run multiple times: if the username already exists, the account is
 * left exactly as it is (password, name, role and status) and no password is
 * needed. This script does not recover a lost password or a disabled account.
 * Does NOT touch other users or any other data.
 *
 * Run with SUPERADMIN_INITIAL_PASSWORD exported in the shell:
 *   docker compose run --rm --no-deps -e SUPERADMIN_INITIAL_PASSWORD app \
 *     node ./node_modules/tsx/dist/cli.mjs packages/api/seed-superadmin.ts
 */

import bcrypt from 'bcryptjs';
import pool from './db.js';

const SUPERADMIN_USERNAME = 'superadmin';
const SUPERADMIN_NAME     = 'Super Admin';
const PASSWORD_VARIABLE   = 'SUPERADMIN_INITIAL_PASSWORD';
const BCRYPT_ROUNDS       = 10;

async function reportExistingAccount(): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT is_active, is_super_admin FROM hr_users WHERE username = $1`,
    [SUPERADMIN_USERNAME],
  );
  if (!rows[0]) return false;

  console.log(`✓ "${SUPERADMIN_USERNAME}" already exists — nothing changed, password included.`);
  if (!rows[0].is_active) console.warn('⚠ This account is disabled.');
  if (!rows[0].is_super_admin) console.warn('⚠ This account is not a super admin.');
  return true;
}

async function main() {
  console.log('\n=== Golden CRM — Seed Superadmin ===\n');

  const { rows: roleRows } = await pool.query(
    `SELECT id FROM roles WHERE name = 'SYSTEM_ADMIN' LIMIT 1`,
  );

  if (!roleRows[0]) {
    console.error('✗ SYSTEM_ADMIN role not found — run migrations first.');
    process.exit(1);
  }

  if (await reportExistingAccount()) {
    await pool.end();
    return;
  }

  const password = process.env[PASSWORD_VARIABLE];
  if (!password?.trim()) {
    console.error(`✗ ${PASSWORD_VARIABLE} is not set — no account was created.`);
    console.error('  Set it to the password you want for the new account, then run again.');
    process.exit(1);
  }

  const roleId = roleRows[0].id;
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  // DO NOTHING, never DO UPDATE: if another run created the account after the
  // check above, that account and its password stay.
  const { rows: createdRows } = await pool.query(
    `INSERT INTO hr_users
       (name, username, password_hash, role, role_id, is_active, is_super_admin)
     VALUES ($1, $2, $3, 'SYSTEM_ADMIN', $4, TRUE, TRUE)
     ON CONFLICT (username) DO NOTHING
     RETURNING id`,
    [SUPERADMIN_NAME, SUPERADMIN_USERNAME, passwordHash, roleId],
  );

  if (createdRows[0]) {
    console.log('✓ Superadmin created');
    console.log(`  username : ${SUPERADMIN_USERNAME}`);
    console.log(`  password : the value you set in ${PASSWORD_VARIABLE}`);
    console.log('\n  Next: log in and create branches from the UI.\n');
  } else {
    await reportExistingAccount();
  }

  await pool.end();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
