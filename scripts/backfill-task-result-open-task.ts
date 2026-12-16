/**
 * DEC-027 / migration 508: resumable backfill of visit_task_results.open_task_id.
 *
 * Dry run by default. After migration 508, run with --apply to update only
 * rows whose visit_task has a source_open_task_id. Migrated gift results with
 * no source stay NULL by design. Each batch commits independently.
 *
 *   pnpm exec tsx scripts/backfill-task-result-open-task.ts
 *   pnpm exec tsx scripts/backfill-task-result-open-task.ts --apply
 */
import pool from '../packages/api/db.js';

const apply = process.argv.includes('--apply');
const sizeArg = process.argv.find(arg => arg.startsWith('--batch-size='));
const batchSize = sizeArg ? Number(sizeArg.slice('--batch-size='.length)) : 200;
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
  throw new Error('--batch-size must be an integer from 1 to 1000');
}

async function counts() {
  const { rows: [row] } = await pool.query<{
    pending: string;
    no_source: string;
    linked: string;
  }>(`
    SELECT
      COUNT(*) FILTER (WHERE r.open_task_id IS NULL AND vt.source_open_task_id IS NOT NULL) AS pending,
      COUNT(*) FILTER (WHERE r.open_task_id IS NULL AND vt.source_open_task_id IS NULL) AS no_source,
      COUNT(*) FILTER (WHERE r.open_task_id IS NOT NULL) AS linked
    FROM visit_task_results r
    JOIN visit_tasks vt ON vt.id = r.visit_task_id
  `);
  return {
    pending: Number(row.pending),
    noSource: Number(row.no_source),
    linked: Number(row.linked),
  };
}

async function run() {
  const before = await counts();
  console.log(`Before: ${JSON.stringify(before)}`);
  if (!apply) {
    console.log('Dry run only. Use --apply after checking the target database.');
    return;
  }

  let total = 0;
  while (true) {
    const client = await pool.connect();
    let updated = 0;
    try {
      await client.query('BEGIN');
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
      `, [batchSize]);
      updated = rowCount ?? 0;
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (updated === 0) break;
    total += updated;
    console.log(`Linked ${total} result(s)`);
  }

  const after = await counts();
  console.log(`After: ${JSON.stringify(after)}`);
  if (after.pending > 0) {
    throw new Error(`${after.pending} eligible result(s) remain; retry when concurrent locks clear`);
  }
}

try {
  await run();
} finally {
  await pool.end();
}
