import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import pool from '../db.js';
import { contractLinesInstalledByTasks, listCustomerPartsStock } from './customerPartsStock.js';

// Customer stock against the live dev database, in a rolled-back transaction.
after(() => pool.end());

test('an installation takes contract accessories out of the stock, a revert puts them back', async (t) => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [result] } = await db.query(
      `SELECT r.visit_task_result_id AS id, ot.client_id FROM visit_task_device_installation_results r
         JOIN visit_task_results vtr ON vtr.id = r.visit_task_result_id AND vtr.reverted_at IS NULL
         JOIN visit_tasks vt ON vt.id = vtr.visit_task_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
        WHERE r.outcome = 'installed_successfully'
          AND EXISTS (SELECT 1 FROM contracts c WHERE c.customer_id = ot.client_id AND c.status = 'active')
        ORDER BY r.id LIMIT 1`,
    );
    const { rows: spare } = await db.query('SELECT id, name FROM spare_parts ORDER BY id DESC LIMIT 2');
    if (!result || spare.length < 2) { t.skip('No installation result with an active contract'); return; }
    const customer = Number(result.client_id);
    const { rows: [contract] } = await db.query(
      `SELECT id FROM contracts WHERE customer_id = $1 AND status = 'active' ORDER BY id LIMIT 1`, [customer]);
    const { rows: [line] } = await db.query(
      `INSERT INTO contract_line_items (contract_id, item_type, spare_part_id, description, quantity, unit_price, total_price)
       VALUES ($1, 'accessory', $2, 'اختبار', 2, 0, 0) RETURNING id`, [contract.id, spare[0].id]);
    const setParts = (parts: object[]) => db.query(
      'UPDATE visit_task_device_installation_results SET installation_parts = $2::jsonb WHERE visit_task_result_id = $1',
      [result.id, JSON.stringify(parts)]);
    const stockOf = async (id: number) => Number(
      (await listCustomerPartsStock(db, customer)).find(row => Number(row.item_id) === id)?.quantity_available ?? 0);
    const installed = async () => (await contractLinesInstalledByTasks(db, customer)).includes(Number(line.id));
    const mounted = (quantity: number) => ({
      source: 'customer_stock', placement_state: 'installed', spare_part_id: spare[0].id, part_name: spare[0].name, quantity });

    await setParts([]);
    const base = await stockOf(spare[0].id);
    assert.ok(base >= 2);
    const otherBase = await stockOf(spare[1].id);

    // Half of the line: one stays in the stock and the line is not installed yet.
    await setParts([mounted(1)]);
    assert.equal(await stockOf(spare[0].id), base - 1);
    assert.equal(await installed(), false);

    // A part from the customer's stock left unmounted changes nothing; a company
    // part handed over enters the stock.
    await setParts([
      { ...mounted(1), placement_state: 'customer_stock' },
      { source: 'company_stock', placement_state: 'customer_stock', spare_part_id: spare[1].id, part_name: spare[1].name, quantity: 3 },
    ]);
    assert.equal(await stockOf(spare[0].id), base);
    assert.equal(await stockOf(spare[1].id), otherBase + 3);

    await setParts([mounted(base)]);
    assert.equal(await stockOf(spare[0].id), 0);
    assert.equal(await installed(), true);

    const { rows: [operation] } = await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'device_installation_reversal', '{}'::jsonb) RETURNING id`, [result.id]);
    await db.query(
      `UPDATE visit_task_results SET reverted_at = NOW(), revert_reason = 'test', revert_operation_id = $2 WHERE id = $1`,
      [result.id, operation.id]);
    assert.equal(await stockOf(spare[0].id), base);
    assert.equal(await installed(), false);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('a handed-over part leaves the stock when a later maintenance mounts it, and is counted once', async (t) => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [part] } = await db.query(
      `SELECT p.id, p.spare_part_id, p.quantity, ot.client_id, ot.id AS task_id, vtr.id AS result_id
         FROM emergency_result_parts p JOIN open_tasks ot ON ot.id = p.open_task_id
         JOIN visit_task_results vtr ON vtr.visit_task_id = p.visit_task_id AND vtr.reverted_at IS NULL
        WHERE p.placement_state = 'customer_stock' AND p.spare_part_id IS NOT NULL AND p.quantity > 1
        ORDER BY p.id LIMIT 1`);
    if (!part) { t.skip('No handed-over maintenance part'); return; }
    const row = async () => (await listCustomerPartsStock(db, Number(part.client_id)))
      .find(r => Number(r.item_id) === Number(part.spare_part_id));
    const before = await row();
    assert.ok(before.quantity_available >= part.quantity);

    await db.query('SAVEPOINT use');
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'maintenance_stock_test', $2::jsonb)`,
      [part.result_id, JSON.stringify({ detail: { links: [{ id: 0, source: Number(part.id), quantity: 1 }] } })]);
    assert.equal((await row()).quantity_available, before.quantity_available - 1);

    await db.query('ROLLBACK TO SAVEPOINT use');
    assert.equal((await row()).quantity_available, before.quantity_available);

    // A second visit on the same task must not count the part again.
    const { rows: columns } = await db.query(
      `SELECT string_agg(quote_ident(column_name), ', ') AS list FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'visit_tasks' AND column_name <> 'id' AND is_generated = 'NEVER'`);
    await db.query('SAVEPOINT second_visit');
    try {
      await db.query(
        `INSERT INTO visit_tasks (${columns[0].list}) SELECT ${columns[0].list} FROM visit_tasks
          WHERE source_open_task_id = $1 LIMIT 1`, [part.task_id]);
    } catch (err: any) {
      t.diagnostic(`second visit row refused: ${err.message}`);
      await db.query('ROLLBACK TO SAVEPOINT second_visit');
    }
    assert.equal((await row()).quantity_available, before.quantity_available);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
