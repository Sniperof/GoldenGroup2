import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { findStuck, releaseBatch, undoRelease } from '../../../scripts/release-stuck-planning-tasks.js';

// One transaction, always rolled back: nothing stays in the database.
test('a task stuck in an old plan returns to waiting, and live work is left alone', async (t) => {
  t.after(() => pool.end());
  const db: PoolClient = await pool.connect();
  try {
    await db.query('BEGIN');
    const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
    const client = await one(
      `SELECT c.id, c.branch_id FROM clients c
        WHERE c.branch_id IS NOT NULL AND c.is_active IS NOT FALSE AND c.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM field_visits f WHERE f.client_id = c.id) LIMIT 1`);
    if (!client) { t.skip('needs a customer without visits'); return; }

    const day = async (offset: number) => (await one('SELECT (CURRENT_DATE + $1::int)::text AS d', [offset])).d as string;
    const addDevice = async (status = 'active') => Number((await one(
      `INSERT INTO installed_devices (customer_id, branch_id, device_source, status)
       VALUES ($1,$2,'external',$3) RETURNING id`, [client.id, client.branch_id, status])).id);
    const addTask = async (o: { type?: string; status?: string; device?: number | null; date?: string | null; key?: string; waiting?: string | null } = {}) =>
      Number((await one(
        `INSERT INTO open_tasks (client_id, branch_id, device_id, task_type, task_family, reason, status, due_date, source,
                                 assigned_team_key, assigned_for_date, assigned_at, last_waiting_status)
         VALUES ($1,$2,$3,$8,'maintenance','other',$4,CURRENT_DATE - 40,'system',$5,$6,NOW() - INTERVAL '10 days',$7) RETURNING id`,
        [client.id, client.branch_id, o.device ?? null, o.status ?? 'in_scheduling', o.key ?? 'team_90',
          o.date === undefined ? await day(-10) : o.date, o.waiting ?? null, o.type ?? 'periodic_maintenance'])).id);
    const verdict = async (id: number) => (await findStuck(db, [id]))[0]?.verdict ?? null;
    const task = (id: number) => one(
      `SELECT status, assigned_team_key AS team, assigned_for_date::text AS date, assigned_at::text AS at FROM open_tasks WHERE id = $1`, [id]);
    const addVisit = async (o: { status: string; date: string; task?: number | null; device?: number | null; decision?: string }) => {
      const visit = await one(
        `INSERT INTO field_visits (visit_type, visit_family, client_id, branch_id, scheduled_date, status)
         VALUES ('service','service',$1,$2,$3,$4) RETURNING id`, [client.id, client.branch_id, o.date, o.status]);
      const vt = await one(
        `INSERT INTO visit_tasks (field_visit_id, source_open_task_id, device_id, task_type, task_family, status)
         VALUES ($1,$2,$3,'periodic_maintenance','maintenance',$4) RETURNING id`,
        [visit.id, o.task ?? null, o.device ?? null, o.decision ? 'completed' : 'pending']);
      if (o.decision) await db.query('INSERT INTO visit_task_results (visit_task_id, final_decision, closed_at) VALUES ($1,$2,NOW())', [vt.id, o.decision]);
    };

    // ── Every status without a visit or a call list goes back to waiting.
    // One live periodic per device, last serviced 400 days ago.
    const known = async () => {
      const id = await addDevice();
      await addVisit({ status: 'completed', date: await day(-400), device: id, decision: 'performed' });
      return id;
    };
    const waiting = await addTask({ device: await known() });
    const followUp = await addTask({ device: await known(), status: 'scheduled', waiting: 'needs_follow_up' });
    const ended = await addTask({ device: await known(), status: 'ended' });
    const before = await task(waiting);
    const entries = await releaseBatch(db, [waiting, followUp, ended]);
    assert.equal(entries.length, 3);
    assert.deepEqual(await task(waiting), { status: 'open', team: null, date: null, at: null });
    assert.equal((await task(followUp)).status, 'needs_follow_up');
    const log = await one(
      `SELECT old_value, new_value, context FROM task_activity_log WHERE task_id = $1 AND event_type = 'status_change'`, [waiting]);
    assert.deepEqual(log, { old_value: 'in_scheduling', new_value: 'open', context: 'data_correction' });
    assert.equal((await releaseBatch(db, [waiting])).length, 0, 'a second run releases nothing');

    await undoRelease(db, entries.find(e => e.taskId === waiting)!);
    assert.deepEqual(await task(waiting), before);
    await db.query(`UPDATE open_tasks SET status = 'assigned', assigned_team_key = 'team_91' WHERE id = $1`, [ended]);
    await assert.rejects(undoRelease(db, entries.find(e => e.taskId === ended)!), /task_changed/);

    // ── Work that is alive is never selected.
    assert.equal(await verdict(await addTask({ date: await day(0) })), null, 'the plan of today');
    const openPlan = await addTask({ key: 'team_92' });
    await db.query(
      `INSERT INTO planning_day_cycles (branch_id, planning_date, team_key, status) VALUES ($1,$2,'team_92','active')`,
      [client.branch_id, await day(-10)]);
    assert.equal(await verdict(openPlan), null, 'the nightly close will release it');
    const visited = await addTask({ status: 'scheduled' });
    await addVisit({ status: 'scheduled', date: await day(-10), task: visited });
    assert.equal(await verdict(visited), null, 'its visit is still open');
    const called = await addTask();
    const target = await one(
      `INSERT INTO contact_targets (branch_id, target_type, target_id, target_stage, visit_type, source_type, source_id, status, date, team_key)
       VALUES ($1,'client',$2,'lead','service','lead',$2,'in_call_list',$3,'team_90') RETURNING id`,
      [client.branch_id, client.id, await day(-10)]);
    await db.query(
      `INSERT INTO contact_target_open_tasks (contact_target_id, open_task_id, branch_id, team_key, date, link_status)
       VALUES ($1,$2,$3,'team_90',$4,'ready')`, [target.id, called, client.branch_id, await day(-10)]);
    assert.equal(await verdict(called), null, 'it is on a call list');
    await db.query(`UPDATE contact_targets SET status = 'booked' WHERE id = $1`, [target.id]);
    assert.equal(await verdict(called), 'contact_booked');

    // ── Reported, not released.
    const never = await addTask({ device: await addDevice() });
    assert.equal(await verdict(never), 'dormant', 'no periodic on record');
    const old = await addDevice();
    await addVisit({ status: 'completed', date: await day(-2000), device: old, decision: 'performed' });
    const oldTask = await addTask({ device: old });
    assert.equal(await verdict(oldTask), 'dormant', 'last periodic over five years ago');
    assert.equal((await releaseBatch(db, [never, oldTask])).length, 0);
    assert.equal((await findStuck(db, [never], true))[0].verdict, 'ready', 'the second stage takes it');
    assert.equal(await verdict(await addTask({ type: 'installment_collection' })), 'ready', 'a collection needs no service history');
    assert.equal(await verdict(await addTask({ device: await addDevice('contract_cancelled') })), 'device_not_active');
    const served = await addDevice();
    const servedTask = await addTask({ device: served });
    await addVisit({ status: 'completed', date: await day(-60), device: served, decision: 'performed' });
    assert.equal(await verdict(servedTask), 'served_recently');
    const near = await addTask({ device: await known() });
    assert.equal(await verdict(near), 'ready');
    await addVisit({ status: 'completed', date: await day(-10), decision: 'performed' });
    assert.equal(await verdict(near), 'visit_near_planned_day');
    assert.equal((await releaseBatch(db, [near, servedTask, called])).length, 0);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
