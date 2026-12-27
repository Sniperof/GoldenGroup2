import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import pool from '../db.js';
import telemarketingRouter from '../routes/telemarketing.js';
import { syncAssignedTasks } from './assignedTasks.js';
import { loadSessionUserFromToken } from './sessionUserService.js';
import { closePlanningDayCycle } from './planningDayCycle.js';

// Runs the real assignment, generation and plan close on a far future day with
// its own zone and customers, then removes everything it created. The private
// zone keeps real customers out of the fixture teams.
const DATE = '2099-12-29';
const FIRST = 'team_90';
const NEXT = 'team_91';

test('tasks of an ended plan enter another team list the same day only when the customer was not called', async (t) => {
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
  const generate = async (teamKey: string) => {
    const response = await fetch(`${base}/task-lists/generate-from-plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-branch-id': String(branchId) },
      body: JSON.stringify({ date: DATE, teamKey }),
    });
    const body: any = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };

  let zoneId = 0;
  let fixtureDay = false;
  const clientIds: number[] = [];
  const taskIds: number[] = [];
  const callIds: string[] = [];
  const addCustomer = async (name: string) => {
    const { rows: [client] } = await pool.query(
      `INSERT INTO clients (name, mobile, branch_id, neighborhood)
       VALUES ($1, '0000000000', $2, $3) RETURNING id`,
      [name, branchId, zoneId],
    );
    clientIds.push(Number(client.id));
    const { rows: [task] } = await pool.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, source, due_date)
       VALUES ($1, $2, 'device_demo', 'marketing', 'new_lead', 'open', 'system', $3::date) RETURNING id`,
      [client.id, branchId, DATE],
    );
    taskIds.push(Number(task.id));
    return { clientId: Number(client.id), taskId: Number(task.id) };
  };
  const targetsOf = async (clientId: number) => (await pool.query(
    `SELECT team_key AS team, status, closing_reason AS reason FROM contact_targets
      WHERE target_id = $1 AND date = $2::date ORDER BY id`,
    [clientId, DATE],
  )).rows;

  const cleanup = async () => {
    await pool.query('DELETE FROM telemarketing_call_logs WHERE id = ANY($1::text[])', [callIds]);
    await pool.query('DELETE FROM telemarketing_task_lists WHERE date = $1 AND team_key = ANY($2::text[])', [DATE, [FIRST, NEXT]]);
    await pool.query('UPDATE open_tasks SET contact_target_id = NULL WHERE id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM contact_target_open_tasks WHERE open_task_id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM contact_targets WHERE target_id = ANY($1::int[]) AND date = $2::date', [clientIds, DATE]);
    await pool.query('DELETE FROM task_activity_log WHERE task_id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM open_tasks WHERE id = ANY($1::int[])', [taskIds]);
    await pool.query('DELETE FROM clients WHERE id = ANY($1::int[])', [clientIds]);
    await pool.query('DELETE FROM planning_day_cycles WHERE planning_date = $1::date AND team_key = ANY($2::text[])', [DATE, [FIRST, NEXT]]);
    await pool.query('DELETE FROM route_assignments WHERE key = ANY($1::text[])', [[`${DATE}_${FIRST}`, `${DATE}_${NEXT}`]]);
    if (fixtureDay) await pool.query('DELETE FROM day_schedules WHERE date = $1', [DATE]);
    await pool.query('DELETE FROM geo_units WHERE id = $1', [zoneId]);
  };

  try {
    const { rowCount: busy } = await pool.query('SELECT 1 FROM day_schedules WHERE date = $1', [DATE]);
    assert.equal(busy, 0, 'the fixture day must be free');
    fixtureDay = true;
    const { rows: [zone] } = await pool.query(
      `INSERT INTO geo_units (name, level, parent_id)
       SELECT 'منطقة اختبار إنهاء الخطة', level, parent_id FROM geo_units
        WHERE level = (SELECT MAX(level) FROM geo_units) LIMIT 1 RETURNING id`,
    );
    zoneId = Number(zone.id);
    const team = (key: string) => ({ key, teamType: 'standard', members: { supervisor: [Number(lead.id)] } });
    await pool.query(`INSERT INTO day_schedules (date, teams, solos) VALUES ($1, $2::jsonb, '[]')`,
      [DATE, JSON.stringify([team(FIRST), team(NEXT)])]);
    for (const key of [FIRST, NEXT]) {
      await pool.query(`INSERT INTO route_assignments (key, routes, extra_zones) VALUES ($1, '[]', $2::jsonb)`,
        [`${DATE}_${key}`, JSON.stringify([zoneId])]);
    }
    const quiet = await addCustomer('اختبار لم يتصل به');
    const called = await addCustomer('اختبار اتصل به');

    const firstSync = await syncAssignedTasks({ date: DATE, teamKey: FIRST, branchId, performedBy: user.id });
    for (const { taskId } of [quiet, called]) assert.ok(firstSync.newlyAssignedIds.includes(taskId));
    await generate(FIRST);
    const callId = `test-plan-end-${Date.now()}`;
    callIds.push(callId);
    await pool.query(
      `INSERT INTO telemarketing_call_logs
         (id, entity_type, entity_id, task_list_id, team_key, outcome, timestamp, called_by, branch_id, contact_target_id)
       SELECT $1, 'client', $2, $3, $4, 'no_answer', NOW(), $5, $6, ct.id
         FROM contact_targets ct WHERE ct.target_id = $2 AND ct.date = $7::date`,
      [callId, called.clientId, `tm_${DATE}_${FIRST}`, FIRST, user.id, branchId, DATE],
    );

    await closePlanningDayCycle({ branchId, date: DATE, teamKey: FIRST, closedBy: user.id, reason: 'plan_ended_manual' });

    const nextSync = await syncAssignedTasks({ date: DATE, teamKey: NEXT, branchId, performedBy: user.id });
    assert.ok(nextSync.newlyAssignedIds.includes(quiet.taskId), 'an uncalled customer goes to the next team');
    assert.ok(!nextSync.newlyAssignedIds.includes(called.taskId), 'a called customer stays closed for the day');

    await generate(NEXT);
    const { rows: listed } = await pool.query(
      `SELECT open_task_id AS id FROM telemarketing_task_list_items WHERE task_list_id = $1`, [`tm_${DATE}_${NEXT}`]);
    const listedIds = listed.map((row: any) => Number(row.id));
    assert.ok(listedIds.includes(quiet.taskId));
    assert.ok(!listedIds.includes(called.taskId));

    assert.deepEqual(await targetsOf(quiet.clientId), [
      { team: FIRST, status: 'closed', reason: 'plan_ended_manual' },
      { team: NEXT, status: 'queued', reason: null },
    ], 'the first plan keeps its own closed row');
    assert.deepEqual(await targetsOf(called.clientId), [
      { team: FIRST, status: 'closed', reason: 'plan_ended_manual' },
    ]);

    // Even when the called customer's task is forced onto the next team (its
    // location changed after the first plan), generation leaves it out.
    await pool.query(
      `UPDATE open_tasks SET status = 'assigned', assigned_team_key = $2, assigned_for_date = $3::date WHERE id = $1`,
      [called.taskId, NEXT, DATE]);
    const again = await generate(NEXT);
    assert.ok(again.skipped.some((row: any) => Number(row.entityId) === called.clientId));

    // A live row still holds the customer: a second one is refused.
    await assert.rejects(
      pool.query(
        `INSERT INTO contact_targets (branch_id, target_type, target_id, target_stage, visit_type, source_type,
           source_id, zone_id, status, date, team_key, work_location_geo_unit_id)
         VALUES ($1, 'client', $2, 'lead', 'marketing', 'lead', $2, $3, 'new', $4::date, 'team_92', $3)`,
        [branchId, quiet.clientId, zoneId, DATE]),
      (error: any) => error.code === '23505',
    );
  } finally {
    await cleanup();
    server.close();
    await pool.end();
  }
});
