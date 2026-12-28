import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import pool from '../db.js';
import { logger } from '../logger.js';
import { closePlanningDayCycle, closePlans, findExpiredPlans } from './planningDayCycle.js';

after(() => pool.end());

// Not the first customer: planningDayCycle.integration.test.ts uses that one and
// may run at the same time, and a customer holds one waiting demo task at most.
const FREE_CLIENT = `SELECT c.id, c.branch_id FROM clients c
  WHERE c.branch_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM open_tasks o WHERE o.client_id = c.id AND o.task_type = 'device_demo')
  ORDER BY c.id DESC LIMIT 1`;

test('one plan that fails to close does not keep the others open', async (t) => {
  t.mock.method(logger, 'error', () => undefined);
  const seen: string[] = [];
  const plans = ['team_1', 'team_2', 'team_3', 'team_4'].map(teamKey => ({ branchId: 1, date: '2026-01-01', teamKey }));
  const summary = { contactTargetsClosed: 2, taskListsClosed: 0, linksClosed: 0, tasksReleased: 0, preservedBookings: 0, activeLocks: 0 };
  const result = await closePlans(plans, async ({ teamKey }) => {
    seen.push(teamKey);
    if (teamKey === 'team_2') throw new Error('locked');
    return { alreadyClosed: teamKey === 'team_3', summary };
  });
  assert.deepEqual(seen, ['team_1', 'team_2', 'team_3', 'team_4']);
  assert.deepEqual(result, { cyclesClosed: 2, contactTargetsClosed: 4, failed: 1 });
});

test('the nightly close finds a scheduling task left behind, and not a migrated one', async (t) => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [client] } = await db.query(FREE_CLIENT);
    if (!client) { t.skip('needs a customer'); return; }
    const addTask = async (key: string) => Number((await db.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, source, assigned_team_key, assigned_for_date)
       VALUES ($1,$2,'device_demo','marketing','new_lead','in_scheduling','system',$3,CURRENT_DATE - 1) RETURNING id`,
      [client.id, client.branch_id, key])).rows[0].id);
    const found = async (key: string) => (await findExpiredPlans(db, false)).filter(p => p.teamKey === key).length;

    // The day is the caller's, not the database clock's.
    const plans = async (today: string) => (await findExpiredPlans(db, true, today)).filter(p => p.date > today).length;
    assert.equal(await plans('2026-12-20'), 0, 'nothing after the given day');

    await addTask('team_999901');
    assert.equal(await found('team_999901'), 0, 'never on a call list here');

    // Its contact was closed by something else and nothing else of the plan is open.
    const left = await addTask('team_999902');
    const { rows: [target] } = await db.query(
      `INSERT INTO contact_targets (branch_id, target_type, target_id, target_stage, visit_type, source_type, source_id, status, date, team_key)
       VALUES ($1,'client',$2,'lead','marketing','lead',$2,'closed',CURRENT_DATE - 1,'team_999902') RETURNING id`,
      [client.branch_id, client.id]);
    await db.query(
      `INSERT INTO contact_target_open_tasks (contact_target_id, open_task_id, branch_id, team_key, date, link_status)
       VALUES ($1,$2,$3,'team_999902',CURRENT_DATE - 1,'closed')`, [target.id, left, client.branch_id]);
    assert.equal(await found('team_999902'), 1);

    // A live booking keeps it.
    const { rows: [visit] } = await db.query(
      `INSERT INTO field_visits (visit_type, visit_family, client_id, branch_id, scheduled_date, status)
       VALUES ('marketing','marketing',$1,$2,CURRENT_DATE - 1,'scheduled') RETURNING id`, [client.id, client.branch_id]);
    await db.query(
      `INSERT INTO visit_tasks (field_visit_id, source_open_task_id, task_type, task_family, status)
       VALUES ($1,$2,'device_demo','marketing','pending')`, [visit.id, left]);
    assert.equal(await found('team_999902'), 0);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('a task that reached a plan after it was closed is released by the next close', async (t) => {
  const { rows: [client] } = await pool.query(FREE_CLIENT);
  if (!client) { t.skip('needs a customer'); return; }
  const plan = { branchId: Number(client.branch_id), date: '2099-12-29', teamKey: 'solo_999998' };
  const close = () => closePlanningDayCycle({ ...plan, closedBy: null, reason: 'plan_ended_automatic' });
  let taskId: number | null = null;
  try {
    assert.equal((await close()).alreadyClosed, false);
    taskId = Number((await pool.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, source,
                               last_waiting_status, assigned_team_key, assigned_for_date)
       VALUES ($1,$2,'device_demo','marketing','new_lead','assigned','system','needs_follow_up',$3,$4) RETURNING id`,
      [client.id, plan.branchId, plan.teamKey, plan.date])).rows[0].id);
    assert.equal((await close()).alreadyClosed, true);
    const { rows: [task] } = await pool.query('SELECT status, assigned_team_key AS team FROM open_tasks WHERE id = $1', [taskId]);
    assert.deepEqual(task, { status: 'needs_follow_up', team: null });
  } finally {
    if (taskId != null) {
      await pool.query('DELETE FROM task_activity_log WHERE task_id = $1', [taskId]);
      await pool.query('DELETE FROM open_tasks WHERE id = $1', [taskId]);
    }
    await pool.query('DELETE FROM planning_day_cycles WHERE branch_id = $1 AND planning_date = $2::date AND team_key = $3',
      [plan.branchId, plan.date, plan.teamKey]);
  }
});
