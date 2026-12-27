import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { correctOne, findCandidates, undoOne } from '../../../scripts/close-served-periodic-tasks.js';

// Runs the correction and its undo on a private device. Everything happens in
// one transaction that is always rolled back, so nothing stays in the database.
test('a served migrated periodic is completed, followed by the right date, and can be restored', async (t) => {
  t.after(() => pool.end());
  const db: PoolClient = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [geo] } = await db.query(`SELECT id FROM geo_units WHERE level IN (3,4) AND status = 'active' LIMIT 1`);
    const { rows: [contract] } = await db.query('SELECT id, customer_id, branch_id FROM contracts WHERE customer_id IS NOT NULL AND branch_id IS NOT NULL LIMIT 1');
    const { rows: [model] } = await db.query('SELECT id FROM device_models LIMIT 1');
    if (!geo || !contract || !model) { t.skip('needs a zone, a contract and a device model'); return; }

    const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
    const ago = async (days: number) => (await one('SELECT (CURRENT_DATE - $1::int)::text AS d', [days])).d as string;

    // External devices under an agreement: a contract holds only one device.
    const addDevice = async (address: string | null = 'عنوان اختبار') => {
      const id = Number((await one(
        `INSERT INTO installed_devices (customer_id, branch_id, device_model_id, device_source, status,
           activated_at, installation_geo_unit_id, installation_address_text)
         VALUES ($1,$2,$3,'external','active',NOW() - INTERVAL '3 years',$4,$5) RETURNING id`,
        [contract.customer_id, contract.branch_id, model.id, geo.id, address])).id);
      await db.query(
        `INSERT INTO service_agreements (customer_id, customer_name, branch_id, installed_device_id, status, agreement_date, start_date)
         VALUES ($1,'اختبار',$2,$3,'active',CURRENT_DATE - 900,CURRENT_DATE - 900)`,
        [contract.customer_id, contract.branch_id, id]);
      return id;
    };
    const addTask = async (deviceId: number, due: string, status = 'open', legacy: string | null = 'contract_periodic_task') =>
      Number((await one(
        `INSERT INTO open_tasks (client_id, branch_id, device_id, task_type, task_family, reason, status, due_date, source, source_legacy_type)
         VALUES ($1,$2,$3,'periodic_maintenance','maintenance','other',$4,$5,'system',$6) RETURNING id`,
        [contract.customer_id, contract.branch_id, deviceId, status, due, legacy])).id);
    const addVisit = async (day: string, deviceId: number | null, taskId: number | null, decision: string | null = 'performed') => {
      const visit = await one(
        `INSERT INTO field_visits (visit_type, visit_family, client_id, branch_id, scheduled_date, status)
         VALUES ('service','service',$1,$2,$3,$4) RETURNING id`,
        [contract.customer_id, contract.branch_id, day, decision ? 'completed' : 'scheduled']);
      const vt = await one(
        `INSERT INTO visit_tasks (field_visit_id, source_open_task_id, device_id, task_type, task_family, status)
         VALUES ($1,$2,$3,'periodic_maintenance','maintenance',$4) RETURNING id`,
        [visit.id, taskId, deviceId, decision ? 'completed' : 'pending']);
      if (decision) await db.query('INSERT INTO visit_task_results (visit_task_id, final_decision, closed_at) VALUES ($1,$2,NOW())', [vt.id, decision]);
      return Number(vt.id);
    };
    const verdict = async (taskId: number) => (await findCandidates(db, taskId))[0]?.verdict ?? null;
    const task = (id: number) => one('SELECT status, due_date::date::text AS due FROM open_tasks WHERE id = $1', [id]);

    // ── The case itself: due long ago, performed 100 days ago, so due in 80 days.
    const device = await addDevice();
    const served = await addTask(device, await ago(110), 'in_scheduling');
    const visitTask = await addVisit(await ago(100), device, null);
    const day = await ago(0);
    const target = await one(
      `INSERT INTO contact_targets (branch_id, target_type, target_id, target_stage, visit_type, source_type, source_id, status, date, team_key)
       VALUES ($1,'client',$2,'lead','service','lead',$2,'in_call_list',$3,'team_90') RETURNING id`,
      [contract.branch_id, contract.customer_id, day]);
    await db.query(
      `INSERT INTO contact_target_open_tasks (contact_target_id, open_task_id, branch_id, team_key, date, link_status)
       VALUES ($1,$2,$3,'team_90',$4,'ready')`, [target.id, served, contract.branch_id, day]);
    await db.query(`INSERT INTO telemarketing_task_lists (id, team_key, date) VALUES ('test_served_list','team_90',$1)`, [day]);
    await db.query(
      `INSERT INTO telemarketing_task_list_items (id, task_list_id, entity_type, entity_id, name, mobile, contact_target_id, open_task_id)
       VALUES ('test_served_item','test_served_list','client',$1,'اختبار','0',$2,$3)`, [contract.customer_id, target.id, served]);

    assert.equal(await verdict(served), 'ready');
    const entry = await correctOne(db, served);
    const expected = (await one('SELECT (CURRENT_DATE + 80)::text AS d')).d;
    assert.equal((await task(served)).status, 'completed');
    assert.deepEqual(await task(entry.nextTaskId), { status: 'open', due: expected });
    assert.equal((await one('SELECT source_open_task_id AS s FROM visit_tasks WHERE id = $1', [visitTask])).s, served);
    assert.equal((await one('SELECT link_status AS s FROM contact_target_open_tasks WHERE open_task_id = $1', [served])).s, 'closed');
    assert.equal((await one('SELECT status AS s FROM contact_targets WHERE id = $1', [target.id])).s, 'closed');
    assert.equal(await verdict(served), null, 'a second run finds nothing');
    assert.equal(await verdict(entry.nextTaskId), null, 'the new periodic is not a candidate');

    await undoOne(db, entry);
    assert.equal((await task(served)).status, 'in_scheduling');
    assert.equal(await task(entry.nextTaskId), undefined);
    assert.equal((await one('SELECT source_open_task_id AS s FROM visit_tasks WHERE id = $1', [visitTask])).s, null);
    assert.equal((await one('SELECT status AS s FROM contact_targets WHERE id = $1', [target.id])).s, 'in_call_list');
    assert.equal((await one('SELECT count(*)::int AS n FROM open_task_periodic_payload WHERE open_task_id = $1', [served])).n, 0);

    // A next periodic somebody already works on is never removed.
    const again = await correctOne(db, served);
    await db.query(`UPDATE open_tasks SET status = 'assigned' WHERE id = $1`, [again.nextTaskId]);
    await db.query('SAVEPOINT used');
    await assert.rejects(undoOne(db, again), /next_task_was_used/);
    await db.query('ROLLBACK TO SAVEPOINT used');

    // ── What must be left alone.
    const variant = async (address?: string | null) => {
      const d = await addDevice(address);
      return { d, id: await addTask(d, await ago(110)), vt: await addVisit(await ago(100), d, null) };
    };
    const booked = await variant();
    await addVisit(await ago(-1), null, booked.id, null);
    assert.equal(await verdict(booked.id), 'booked_visit');
    const noAddress = await variant(null);
    assert.equal(await verdict(noAddress.id), 'device_fields_incomplete');
    const twice = await variant();
    await addVisit(await ago(110), twice.d, null);
    assert.equal(await verdict(twice.id), 'close_visits');
    const overdue = await addDevice();
    const overdueTask = await addTask(overdue, await ago(400));
    await addVisit(await ago(200), overdue, null);
    assert.equal(await verdict(overdueTask), null, 'really due: the call is right');
    const refused = await addDevice();
    const refusedTask = await addTask(refused, await ago(110));
    await addVisit(await ago(100), refused, null, 'rescheduled');
    assert.equal(await verdict(refusedTask), null, 'a visit without performed work proves nothing');
    const native = await addDevice();
    const nativeTask = await addTask(native, await ago(110), 'open', null);
    await addVisit(await ago(100), native, null);
    assert.equal(await verdict(nativeTask), 'not_migrated');
    const unknown = await variant();
    await addVisit(await ago(50), null, null);
    assert.equal(await verdict(unknown.id), 'later_visit_without_device');
    await assert.rejects(correctOne(db, unknown.id), /later_visit_without_device/);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
