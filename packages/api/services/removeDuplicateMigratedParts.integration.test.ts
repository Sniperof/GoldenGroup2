import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { findRepeatedParts, removeCopies, restoreParts } from '../../../scripts/remove-duplicate-migrated-parts.js';

// One transaction, always rolled back: nothing stays in the database.
test('later identical copies of migrated parts go, everything else stays', async (t) => {
  t.after(() => pool.end());
  const db: PoolClient = await pool.connect();
  try {
    await db.query('BEGIN');
    const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
    const client = await one('SELECT id, branch_id FROM clients WHERE branch_id IS NOT NULL LIMIT 1');
    if (!client) { t.skip('needs a customer'); return; }

    const visit = await one(
      `INSERT INTO field_visits (visit_type, visit_family, client_id, branch_id, scheduled_date, status)
       VALUES ('service','service',$1,$2,'2026-10-04','completed') RETURNING id`, [client.id, client.branch_id]);
    const addResult = async () => {
      const vt = await one(
        `INSERT INTO visit_tasks (field_visit_id, task_type, task_family, status)
         VALUES ($1,'emergency_maintenance','maintenance','completed') RETURNING id`, [visit.id]);
      return Number((await one(
        `INSERT INTO visit_task_results (visit_task_id, final_decision, closed_at) VALUES ($1,'performed',NOW()) RETURNING id`, [vt.id])).id);
    };
    const RUNS = ['2026-12-13 13:30:37.242543+00', '2026-12-15 09:35:29.70946+00', '2026-12-16 10:41:41.781925+00'];
    type Line = [name: string, quantity: number, price: number | null];
    const addCopy = async (result: number, run: number, lines: Line[]) => {
      for (const [name, quantity, price] of lines) {
        await db.query(
          `INSERT INTO visit_task_emergency_parts_used (visit_task_result_id, part_name_snapshot, quantity, unit_price, created_at)
           VALUES ($1,$2,$3,$4,$5)`, [result, name, quantity, price, RUNS[run]]);
      }
    };
    const rowsOf = async (result: number) => (await db.query(
      'SELECT p.*, p.created_at::text AS at FROM visit_task_emergency_parts_used p WHERE visit_task_result_id = $1 ORDER BY id', [result])).rows;

    // The same part twice in one copy is real; the copies may arrive in any order.
    const repeated = await addResult();
    await addCopy(repeated, 0, [['cto', 1, 75000], ['cto', 1, 75000], ['pump', 2, null]]);
    await addCopy(repeated, 1, [['pump', 2, null], ['cto', 1, 75000], ['cto', 1, 75000]]);
    await addCopy(repeated, 2, [['cto', 1, 75000], ['pump', 2, null], ['cto', 1, 75000]]);

    const single = await addResult();
    await addCopy(single, 0, [['cto', 1, 75000], ['cto', 1, 75000]]);

    const differing = await addResult();
    await addCopy(differing, 0, [['seal', 1, 15000]]);
    await addCopy(differing, 1, [['other seal', 1, 10000]]);

    // The visit was charged for both copies: they may be two real lines.
    const charged = await addResult();
    await addCopy(charged, 0, [['cto', 1, 75000]]);
    await addCopy(charged, 1, [['cto', 1, 75000]]);
    await db.query('INSERT INTO visit_task_emergency_financials (visit_task_result_id, total_cost) VALUES ($1, 150000)', [charged]);

    const all = [repeated, single, differing, charged];
    const found = await findRepeatedParts(db, all);
    assert.deepEqual(found.map(r => [r.resultId, r.copies, r.extraRows, r.extraValue, r.verdict]), [
      [repeated, 3, 6, 300000, 'ready'],
      [differing, 2, 1, 10000, 'copies_differ'],
      [charged, 2, 1, 75000, 'cost_matches_all_copies'],
    ]);

    const before = await rowsOf(repeated);
    const untouched = await Promise.all([single, differing, charged].map(rowsOf));
    const deleted = await removeCopies(db, all);
    assert.equal(deleted.length, 6);
    assert.deepEqual(await rowsOf(repeated), before.slice(0, 3), 'the first copy stays whole');
    assert.deepEqual(await Promise.all([single, differing, charged].map(rowsOf)), untouched);
    assert.equal((await removeCopies(db, all)).length, 0, 'a second run finds nothing');

    // Undo from the journal's JSON gives back the very same rows, once.
    const journal = JSON.parse(JSON.stringify(deleted));
    assert.equal(await restoreParts(db, journal), 6);
    assert.equal(await restoreParts(db, journal), 0);
    assert.deepEqual(await rowsOf(repeated), before);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
