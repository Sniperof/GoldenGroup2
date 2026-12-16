/**
 * Isolated PostgreSQL checks for the result migrations and collection lifecycle.
 * Reads the local golden_crm_srv schema, creates a temporary local database,
 * runs the verification scripts, then drops the temporary database.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { DATABASE_URL } from '../packages/api/config/env.js';

const source = new URL(DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(source.hostname)
    || source.pathname !== '/golden_crm_srv') {
  throw new Error('Clone probe requires the local golden_crm_srv schema source');
}

const dbName = `golden_crm_result_verify_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
const maintenance = new URL(source);
maintenance.pathname = '/postgres';
const target = new URL(source);
target.pathname = `/${dbName}`;
const admin = new pg.Client({ connectionString: maintenance.toString() });
const dumpFile = path.join(os.tmpdir(), `${dbName}.sql`);
const pgBin = 'C:\\Program Files\\PostgreSQL\\18\\bin';
const toolEnv = { ...process.env, PGPASSWORD: decodeURIComponent(source.password) };
let created = false;

function runTool(executable: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
  const run = spawnSync(path.join(pgBin, executable), args, {
    env: { ...toolEnv, ...extraEnv },
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (run.error || run.status !== 0) {
    throw new Error(`${executable} failed: ${run.error?.message ?? run.stderr?.slice(-1500)}`);
  }
  return run;
}

try {
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  created = true;
  runTool('pg_dump.exe', [
    '-h', source.hostname, '-p', source.port || '5432', '-U', decodeURIComponent(source.username),
    '-d', source.pathname.slice(1), '--schema-only', '--no-owner', '--no-acl', '-f', dumpFile,
  ]);
  runTool('psql.exe', [
    '-h', target.hostname, '-p', target.port || '5432', '-U', decodeURIComponent(target.username),
    '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-f', dumpFile,
  ]);

  for (const script of ['verify-task-result-migration.ts', 'verify-collection-reversal-postgres.ts']) {
    const probe = spawnSync(process.execPath, [
      path.resolve('node_modules/tsx/dist/cli.mjs'),
      path.resolve('scripts', script),
    ], {
      env: { ...process.env, TASK_RESULT_VERIFY_DB: dbName, DATABASE_URL: target.toString(), JWT_SECRET: randomUUID() },
      stdio: 'inherit',
      timeout: 120_000,
    });
    if (probe.error || probe.status !== 0) {
      throw new Error(`${script} failed: ${probe.error?.message ?? probe.status}`);
    }
  }
} finally {
  if (created) await admin.query(`DROP DATABASE ${dbName}`);
  await admin.end();
  if (fs.existsSync(dumpFile)) fs.unlinkSync(dumpFile);
}
