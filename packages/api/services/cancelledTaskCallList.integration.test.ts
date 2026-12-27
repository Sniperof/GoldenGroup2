import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import pool from '../db.js';
import telemarketingRouter from '../routes/telemarketing.js';
import { syncAssignedTasks } from './assignedTasks.js';
import { loadSessionUserFromToken } from './sessionUserService.js';

// Runs the real assignment, generation, cancellation trigger (migration 541)
// and booking on a far future day with its own zone and customers, then removes
// everything it created. The private zone keeps real customers out.
const DATE = '2099-12-28';
const TEAM = 'team_90';
const LIST = `tm_${DATE}_${TEAM}`;

test('a cancelled task leaves the call list, and the customer stays only for another task', async (t) => {
  const { rows: [lead] } = await pool.query(
    `SELECT id, branch_id AS "branchId" FROM employees
      WHERE branch_id IS NOT NULL ORDER BY id DESC LIMIT 1`,
  );
  const { rows: [admin] } = await pool.query(
    `SELECT id FROM hr_users WHERE is_super_admin = TRUE AND is_active = TRUE ORDER BY id LIMIT 1`,
  );
  if (!lead || !admin) {
    t.skip('needs an employee and an active super admin');
    return;
  }
  const branchId = Number(lead.branchId);
  const user = await loadSessionUserFromToken({ id: Number(admin.id) });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use('/telemarketing', telemarketingRouter);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/telemarketing`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-branch-id': String(branchId) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const generate = async () => {
    const result = await post('task-lists/generate-from-plan', { date: DATE, teamKey: TEAM });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };

  let zoneId = 0;
  let cancelledTask = 0;
  let fixtureDay = false;
  const clientIds: number[] = [];
  const taskIds: number[] = [];
  const addCustomer = async (name: string) => {
    const { rows: [client] } = await pool.query(
      `INSERT INTO clients (name, mobile, branch_id, neighborhood)
       VALUES ($1, '0000000000', $2, $3) RETURNING id`,
      [name, branchId, zoneId],
    );
    clientIds.push(Number(client.id));
    return Number(client.id);
  };
  const addTask = async (clientId: number, type: 'device_demo' | 'gift_delivery' = 'device_demo') => {
    const { rows: [task] } = await pool.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, source, due_date)
       VALUES ($1, $2, $4, $5, $6, 'open', 'system', $3::date) RETURNING id`,
      [clientId, branchId, DATE, type, ...(type === 'device_demo' ? ['marketing', 'new_lead'] : ['delivery', 'gift_delivery'])],
    );
    taskIds.push(Number(task.id));
    return Number(task.id);
  };
  const addListedTask = async (clientId: number, type?: 'gift_delivery') => {
    const id = await addTask(clientId, type);
    await pool.query(
      `UPDATE open_tasks SET status = 'assigned', assigned_team_key = $2, assigned_for_date = $3::date WHERE id = $1`,
      [id, TEAM, DATE]);
    await generate();
    return id;
  };
  const setStatus = (taskId: number, status: string) =>
    pool.query('UPDATE open_tasks SET status = $2 WHERE id = $1', [taskId, status]);
  const targetsOf = async (clientId: number) => (await pool.query(
    `SELECT status, closing_reason AS reason FROM contact_targets
      WHERE target_id = $1 AND date = $2::date ORDER BY id`,
    [clientId, DATE],
  )).rows;
  const book = (clientId: number, ids: number[]) => post('book-visit', {
    clientId,
    taskListId: LIST,
    taskListItemId: `${LIST}_task_${ids[0]}`,
    teamKey: TEAM,
    date: DATE,
    timeSlot: '10:00',
    waterSource: 'اختبار',
    selectedOpenTasks: ids.map(openTaskId => ({ openTaskId, taskType: openTaskId === cancelledTask ? 'gift_delivery' : 'device_demo' })),
  });

  const cleanup = async () => {
    await pool.query('UPDATE contact_targets SET latest_visit_id = NULL WHERE target_id = ANY($1::int[])', [clientIds]);
    await pool.query('DELETE FROM visit_tasks WHERE source_open_task_id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM field_visits WHERE client_id = ANY($1::int[])', [clientIds]);
    await pool.query('DELETE FROM customer_call_logs WHERE customer_id = ANY($1::int[])', [clientIds]);
    await pool.query(`DELETE FROM telemarketing_call_logs WHERE entity_type = 'client' AND entity_id = ANY($1::int[])`, [clientIds]);
    await pool.query('DELETE FROM telemarketing_task_lists WHERE id = $1', [LIST]);
    await pool.query('UPDATE open_tasks SET contact_target_id = NULL WHERE id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM contact_target_open_tasks WHERE open_task_id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM contact_targets WHERE target_id = ANY($1::int[]) AND date = $2::date', [clientIds, DATE]);
    await pool.query('DELETE FROM task_activity_log WHERE task_id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM open_tasks WHERE id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM clients WHERE id = ANY($1::int[])', [clientIds]);
    await pool.query('DELETE FROM planning_day_cycles WHERE planning_date = $1::date AND team_key = $2', [DATE, TEAM]);
    await pool.query('DELETE FROM route_assignments WHERE key = $1', [`${DATE}_${TEAM}`]);
    if (fixtureDay) await pool.query('DELETE FROM day_schedules WHERE date = $1', [DATE]);
    await pool.query('DELETE FROM geo_units WHERE id = $1', [zoneId]);
  };

  try {
    const { rowCount: busy } = await pool.query('SELECT 1 FROM day_schedules WHERE date = $1', [DATE]);
    assert.equal(busy, 0, 'the fixture day must be free');
    fixtureDay = true;
    const { rows: [zone] } = await pool.query(
      `INSERT INTO geo_units (name, level, parent_id)
       SELECT 'منطقة اختبار إلغاء المهمة', level, parent_id FROM geo_units
        WHERE level = (SELECT MAX(level) FROM geo_units) LIMIT 1 RETURNING id`,
    );
    zoneId = Number(zone.id);
    await pool.query(`INSERT INTO day_schedules (date, teams, solos) VALUES ($1, $2::jsonb, '[]')`,
      [DATE, JSON.stringify([{ key: TEAM, teamType: 'standard', members: { supervisor: [Number(lead.id)] } }])]);
    await pool.query(`INSERT INTO route_assignments (key, routes, extra_zones) VALUES ($1, '[]', $2::jsonb)`,
      [`${DATE}_${TEAM}`, JSON.stringify([zoneId])]);

    const single = await addCustomer('اختبار مهمة واحدة');
    const singleTask = await addTask(single);
    const several = await addCustomer('اختبار مهمتان');
    cancelledTask = await addTask(several, 'gift_delivery');
    const keptTask = await addTask(several);
    const sync = await syncAssignedTasks({ date: DATE, teamKey: TEAM, branchId, performedBy: user.id });
    for (const id of taskIds) assert.ok(sync.newlyAssignedIds.includes(id));
    await generate();
    assert.equal((await targetsOf(several)).length, 1, 'both tasks share one contact');

    await setStatus(singleTask, 'cancelled');
    await setStatus(cancelledTask, 'cancelled');
    assert.deepEqual(await targetsOf(single), [{ status: 'closed', reason: 'tasks_cancelled' }]);
    assert.equal((await targetsOf(several))[0].reason, null, 'the other task keeps the customer');
    const { rows: links } = await pool.query(
      `SELECT open_task_id AS id, link_status AS link FROM contact_target_open_tasks
        WHERE open_task_id = ANY($1::int[])`,
      [[cancelledTask, keptTask]]);
    const linkOf = (id: number) => links.find((row: any) => Number(row.id) === id)?.link;
    assert.equal(linkOf(cancelledTask), 'closed');
    assert.ok(['ready', 'queued'].includes(linkOf(keptTask)));

    // A new task for the customer whose only task was cancelled brings them back.
    const newTask = await addListedTask(single);
    const [back] = await targetsOf(single);
    assert.notEqual(back.status, 'closed');
    assert.equal(back.reason, null);

    // A follow-up call puts a task back to waiting; the customer stays for it.
    const extraTask = await addListedTask(single, 'gift_delivery');
    await setStatus(newTask, 'needs_follow_up');
    await setStatus(extraTask, 'cancelled');
    assert.notEqual((await targetsOf(single))[0].status, 'closed');

    // The server still refuses a cancelled task, and books the remaining one.
    const refused = await book(several, [cancelledTask, keptTask]);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /ملغ/);
    const booked = await book(several, [keptTask]);
    assert.ok(booked.status < 300, JSON.stringify(booked.body));
    assert.equal((await targetsOf(several))[0].status, 'closed');
  } finally {
    try {
      await cleanup();
    } finally {
      server.close();
      await pool.end();
    }
  }
});
