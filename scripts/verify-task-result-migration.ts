/**
 * Rollback-only check for migration 508 against an isolated local database.
 * The script refuses non-local hosts and databases outside the allowlist.
 * Run: node_modules/.bin/tsx scripts/verify-task-result-migration.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { DATABASE_URL } from '../packages/api/config/env.js';

const url = new URL(DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
  throw new Error('Migration verification requires a local PostgreSQL host');
}
const verifyDb = process.env.TASK_RESULT_VERIFY_DB ?? 'golden_crm_dev';
if (verifyDb !== 'golden_crm_dev' && !/^golden_crm_result_verify_[a-z0-9]+$/.test(verifyDb)) {
  throw new Error('Migration verification requires an isolated test database');
}
url.pathname = `/${verifyDb}`;
const client = new pg.Client({ connectionString: url.toString() });
const migration = fs.readFileSync(
  path.resolve('migrations/508_task_result_execution_channels.sql'), 'utf8',
);
const effectsMigration = fs.readFileSync(
  path.resolve('migrations/509_task_result_effects.sql'), 'utf8',
);

try {
  await client.connect();
  const { rows: [identity] } = await client.query<{ db: string; revisions: string | null }>(
    `SELECT current_database() AS db,
            to_regclass('public.visit_task_result_revisions')::text AS revisions`,
  );
  if (identity.db !== verifyDb || !identity.revisions) {
    throw new Error('Expected a local test database with migration 475 installed');
  }

  await client.query('BEGIN');
  if (verifyDb.startsWith('golden_crm_result_verify_')) {
    // A schema-only clone has no business rows. Seed a minimal fixture with
    // FK/audit triggers disabled only for these two pre-migration rows.
    await client.query('SET LOCAL session_replication_role = replica');
    const { rows: [task] } = await client.query<{ id: number }>(
      `INSERT INTO open_tasks (client_id, branch_id) VALUES (1, 1) RETURNING id`,
    );
    const { rows: [attempt] } = await client.query<{ id: string }>(
      `INSERT INTO visit_tasks
         (field_visit_id, source_open_task_id, task_type, task_family)
       VALUES (1, $1, 'device_demo', 'marketing') RETURNING id`,
      [task.id],
    );
    await client.query(
      `INSERT INTO visit_task_results (visit_task_id, final_decision)
       VALUES ($1, 'migration_legacy_probe')`,
      [attempt.id],
    );
    await client.query('SET LOCAL session_replication_role = origin');
  }
  const { rows: [schema] } = await client.query(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
      AND table_name = 'visit_task_results' AND column_name = 'open_task_id') AS has_channels,
    to_regclass('public.task_result_effects') IS NOT NULL AS has_effects`);
  if (!schema.has_channels) await client.query(migration);
  if (!schema.has_effects) await client.query(effectsMigration);

  const { rows: [link] } = await client.query<{ task_id: number }>(
    `SELECT id AS task_id FROM open_tasks ORDER BY id LIMIT 1`,
  );
  if (link) {
    const key = randomUUID();
    const { rows: [result] } = await client.query<{ id: string }>(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision)
       VALUES ($1, 'office', $2, 'migration_probe') RETURNING id`,
      [link.task_id, key],
    );
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const { rows: [revision] } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM visit_task_result_revisions
        WHERE visit_task_result_id = $1 AND visit_task_id IS NULL`,
      [result.id],
    );
    if (revision.count !== '1') throw new Error('Office result was not snapshotted');

    const { rows: [effect] } = await client.query<{ id: string }>(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'installment_collection', '{"payments":[]}')
       RETURNING id`,
      [result.id],
    );
    await client.query('SAVEPOINT journal_update_probe');
    try {
      await client.query("UPDATE task_result_effects SET payload = '{}' WHERE id = $1", [effect.id]);
      throw new Error('An existing effect was overwritten');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'task_result_effects is append-only') throw error;
      await client.query('ROLLBACK TO SAVEPOINT journal_update_probe');
    }

    await client.query('SAVEPOINT missing_key_probe');
    try {
      await client.query(
        `INSERT INTO visit_task_results (open_task_id, execution_channel, final_decision)
         VALUES ($1, 'office', 'migration_probe')`, [link.task_id],
      );
      throw new Error('Office result without a submission key was accepted');
    } catch (error: any) {
      if (error.code !== '23514') throw error;
      await client.query('ROLLBACK TO SAVEPOINT missing_key_probe');
    }

    await client.query('SAVEPOINT duplicate_probe');
    try {
      await client.query(
        `INSERT INTO visit_task_results
           (open_task_id, execution_channel, submission_key, final_decision)
         VALUES ($1, 'office', $2, 'migration_probe')`,
        [link.task_id, key],
      );
      throw new Error('Duplicate submission key was accepted');
    } catch (error: any) {
      if (error.code !== '23505') throw error;
      await client.query('ROLLBACK TO SAVEPOINT duplicate_probe');
    }
  }

  const { rows: [legacy] } = await client.query<{ id: string; open_task_id: number }>(
    `SELECT r.id, vt.source_open_task_id AS open_task_id
       FROM visit_task_results r
       JOIN visit_tasks vt ON vt.id = r.visit_task_id
      WHERE r.open_task_id IS NULL AND vt.source_open_task_id IS NOT NULL
      ORDER BY r.id LIMIT 1`,
  );
  if (legacy) {
    const { rows: [before] } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM visit_task_result_revisions
        WHERE visit_task_result_id = $1`, [legacy.id],
    );
    const { rowCount } = await client.query(`
      WITH batch AS MATERIALIZED (
        SELECT r.id, vt.source_open_task_id
        FROM visit_task_results r
        JOIN visit_tasks vt ON vt.id = r.visit_task_id
        WHERE r.open_task_id IS NULL AND vt.source_open_task_id IS NOT NULL
        ORDER BY r.id
        LIMIT $1
        FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE visit_task_results r
         SET open_task_id = batch.source_open_task_id
        FROM batch
       WHERE r.id = batch.id
    `, [1]);
    if (rowCount !== 1) throw new Error('Expected one historical task link to be backfilled');
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const { rows: [after] } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM visit_task_result_revisions
        WHERE visit_task_result_id = $1`, [legacy.id],
    );
    if (after.count !== before.count) {
      throw new Error('Link backfill created a spurious result revision');
    }
    // Old appliers rely on this ON CONFLICT target until their cutover.
    await client.query(`
      INSERT INTO visit_task_results (visit_task_id, final_decision)
      SELECT visit_task_id, 'migration_legacy_updated'
        FROM visit_task_results WHERE id = $1
      ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE
        SET final_decision = EXCLUDED.final_decision, updated_at = now()
    `, [legacy.id]);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const { rows: [legacyRevision] } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM visit_task_result_revisions
        WHERE visit_task_result_id = $1`, [legacy.id],
    );
    if (legacyRevision.count !== '1') {
      throw new Error('Legacy ON CONFLICT path no longer produces one revision');
    }
  }

  console.log(`Migrations 508 and 509 schema checks passed (applied in probe: ${[
    !schema.has_channels && '508', !schema.has_effects && '509',
  ].filter(Boolean).join(', ') || 'none; already present in clone'})`);
} finally {
  try { await client.query('ROLLBACK'); } catch { /* no transaction opened */ }
  await client.end();
}
