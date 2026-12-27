// One-off correction (2026-12-28): parts of migrated maintenance visits repeated
// by each run of the migration.
//
// visit_task_emergency_parts_used holds migrated visits only: the application
// reads it and never writes it. Every run inserted the parts of the same results
// again without removing the earlier ones. All rows of one run share created_at,
// so a result with several created_at values holds several copies.
//
// The first copy is kept whole (a part listed twice inside one copy is real) and
// the later ones are deleted, only when every copy is identical. Results whose
// copies differ, or whose recorded cost equals the sum of all copies, are left
// for a person to decide.
//
// Dry run by default, in a read-only session. --apply writes every deleted row
// to a journal, and --undo <journal> puts them back with their own ids.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { PoolClient } from 'pg';
import pool from '../packages/api/db.js';

const TABLE = 'visit_task_emergency_parts_used';
const COLUMNS = ['id', 'visit_task_result_id', 'spare_part_id', 'part_name_snapshot', 'quantity', 'unit_price',
  'created_at', 'old_part_removed', 'linked_problem_id'];
const BATCH = 500;

export type PartsVerdict = 'ready' | 'copies_differ' | 'cost_matches_all_copies';
export interface RepeatedParts { resultId: number; copies: number; extraRows: number; extraValue: number; verdict: PartsVerdict }

export async function findRepeatedParts(
  db: Pick<PoolClient, 'query'>, resultIds: number[] | null = null,
): Promise<RepeatedParts[]> {
  const { rows } = await db.query(
    `WITH copies AS (
       SELECT visit_task_result_id AS result_id, created_at, COUNT(*)::int AS n,
              SUM(quantity * COALESCE(unit_price, 0)) AS value,
              ARRAY_AGG(line ORDER BY line) AS lines
         FROM (SELECT p.*, jsonb_build_array(spare_part_id, part_name_snapshot, quantity, unit_price,
                                             old_part_removed, linked_problem_id)::text AS line
                 FROM ${TABLE} p
                WHERE $1::bigint[] IS NULL OR visit_task_result_id = ANY($1)) p
        GROUP BY 1, 2
     ), results AS (
       SELECT result_id, COUNT(*)::int AS copies, COUNT(DISTINCT lines)::int AS kinds, SUM(n)::int AS total_rows,
              SUM(value) AS total_value,
              (ARRAY_AGG(n ORDER BY created_at))[1] AS kept_rows,
              (ARRAY_AGG(value ORDER BY created_at))[1] AS kept_value
         FROM copies GROUP BY 1 HAVING COUNT(*) > 1
     )
     SELECT r.result_id AS "resultId", r.copies, r.total_rows - r.kept_rows AS "extraRows",
            r.total_value - r.kept_value AS "extraValue",
            CASE WHEN r.kinds > 1 THEN 'copies_differ'
                 WHEN r.total_value <> r.kept_value AND EXISTS (
                   SELECT 1 FROM visit_task_emergency_financials f
                    WHERE f.visit_task_result_id = r.result_id AND f.total_cost = r.total_value) THEN 'cost_matches_all_copies'
                 ELSE 'ready' END AS verdict
       FROM results r ORDER BY r.result_id`,
    [resultIds],
  );
  return rows.map((r: any) => ({ ...r, resultId: Number(r.resultId), extraValue: Number(r.extraValue) }));
}

/** One deleted row, every value as text so that nothing is rounded on the way back. */
export type DeletedPart = Record<string, string | null>;

/** Deletes the later copies of these results, inside the caller's transaction. */
export async function removeCopies(db: PoolClient, resultIds: number[]): Promise<DeletedPart[]> {
  await db.query(`SELECT 1 FROM ${TABLE} WHERE visit_task_result_id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`, [resultIds]);
  // Judged again under the lock.
  const ready = (await findRepeatedParts(db, resultIds)).filter(r => r.verdict === 'ready');
  if (ready.length === 0) return [];
  const { rows } = await db.query(
    `DELETE FROM ${TABLE} p
      USING (SELECT visit_task_result_id AS result_id, MIN(created_at) AS kept_at
               FROM ${TABLE} WHERE visit_task_result_id = ANY($1::bigint[]) GROUP BY 1) k
      WHERE p.visit_task_result_id = k.result_id AND p.created_at > k.kept_at
      RETURNING ${COLUMNS.map(c => `p.${c}::text AS ${c}`).join(', ')}`,
    [ready.map(r => r.resultId)],
  );
  const expected = ready.reduce((sum, r) => sum + r.extraRows, 0);
  if (rows.length !== expected) throw new Error(`deleted ${rows.length} row(s), expected ${expected}`);
  return rows;
}

/** Puts deleted rows back; a row that is already there stays as it is. */
export async function restoreParts(db: PoolClient, deleted: DeletedPart[]): Promise<number> {
  const { rowCount } = await db.query(
    `INSERT INTO ${TABLE} (${COLUMNS.join(', ')})
     SELECT ${COLUMNS.join(', ')} FROM jsonb_populate_recordset(NULL::${TABLE}, $1::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify(deleted)],
  );
  return rowCount ?? 0;
}

async function inTransaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL lock_timeout = '5s'`);
    // A dropped connection must not leave its locks behind.
    await db.query(`SET LOCAL idle_in_transaction_session_timeout = '30s'`);
    const out = await work(db);
    await db.query('COMMIT');
    return out;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? '' : null;
};

function summary(all: RepeatedParts[]) {
  const out: Record<string, { results: number; extraRows: number; extraValue: number }> = {};
  for (const r of all) {
    const s = out[r.verdict] ??= { results: 0, extraRows: 0, extraValue: 0 };
    s.results += 1; s.extraRows += r.extraRows; s.extraValue += r.extraValue;
  }
  return out;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const undoFile = arg('--undo');
  const { rows: [target] } = await pool.query('SELECT current_database() AS db');
  if ((apply || undoFile) && arg('--confirm-db') !== target.db) throw new Error(`writing needs --confirm-db ${target.db}`);

  if (undoFile) {
    const rows = fs.readFileSync(undoFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as DeletedPart);
    let restored = 0;
    for (let i = 0; i < rows.length; i += 5000) restored += await inTransaction(db => restoreParts(db, rows.slice(i, i + 5000)));
    console.log('UNDO', target.db, { rows: rows.length, restored });
    return;
  }

  const db = await pool.connect();
  let all: RepeatedParts[];
  try {
    await db.query('BEGIN READ ONLY');
    all = await findRepeatedParts(db);
    await db.query('ROLLBACK');
  } finally { db.release(); }
  console.log(`${apply ? 'APPLY' : 'DRY RUN, nothing is written'} on ${target.db}: ${all.length} result(s)`, summary(all));
  const out = arg('--out');
  if (out) fs.writeFileSync(out, JSON.stringify(all));
  if (!apply) return;

  const journal = arg('--journal');
  if (!journal) throw new Error('--apply needs --journal <new file>');
  const fd = fs.openSync(path.resolve(journal), 'wx');
  const ids = all.filter(r => r.verdict === 'ready').map(r => r.resultId).slice(0, Number(arg('--limit') ?? 0) || undefined);
  let deleted = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    deleted += await inTransaction(async (tx) => {
      const rows = await removeCopies(tx, ids.slice(i, i + BATCH));
      // Written before the commit: undo ignores rows whose deletion never happened.
      fs.writeSync(fd, rows.map(r => `${JSON.stringify(r)}\n`).join(''));
      return rows.length;
    });
  }
  fs.closeSync(fd);
  console.log('RESULT', { results: ids.length, deletedRows: deleted });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error((err as Error).message); process.exitCode = 1; }).finally(() => pool.end());
}
