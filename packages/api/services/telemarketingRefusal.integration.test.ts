import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { recordTaskRefusal, TaskRefusalError } from './telemarketingRefusal.js';
import { buildPlanningTaskAvailablePredicate } from './planningContactTargetScope.js';

// DEC-033 — the refusal transaction against the real schema (migration 530).
// Every test runs inside one transaction that is rolled back.

interface Fixture {
  clientId: number;
  branchId: number;
  userId: number;
  reasonId: number;
  taskListId: string;
  itemId: string;
  contactTargetId: number;
  demoTaskId: number;
  giftTaskId: number;
}

async function seed(db: PoolClient): Promise<Fixture | null> {
  const { rows: clients } = await db.query(
    `SELECT id, branch_id FROM clients
      WHERE deleted_at IS NULL AND branch_id IS NOT NULL AND COALESCE(do_not_contact, FALSE) = FALSE
      ORDER BY id LIMIT 1`,
  );
  const { rows: users } = await db.query(`SELECT id FROM hr_users ORDER BY id LIMIT 1`);
  const { rows: reasons } = await db.query(
    `SELECT id FROM system_lists WHERE category = 'not_interested_reasons' AND is_active = TRUE AND value <> 'أخرى'
      ORDER BY display_order LIMIT 1`,
  );
  if (!clients[0] || !users[0] || !reasons[0]) return null;
  const clientId = Number(clients[0].id);
  const branchId = Number(clients[0].branch_id);
  const date = '2099-03-03';
  const taskListId = 'dec033-list';

  const insertTask = async (taskType: string, family: string, reason: string) => {
    const { rows } = await db.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, last_waiting_status,
                               assigned_team_key, assigned_for_date)
       VALUES ($1, $2, $3, $4, $5, 'in_scheduling', 'open', 'team_0', $6::date) RETURNING id`,
      [clientId, branchId, taskType, family, reason, date],
    );
    return Number(rows[0].id);
  };
  const demoTaskId = await insertTask('device_demo', 'marketing', 'device_demo');
  const giftTaskId = await insertTask('gift_delivery', 'delivery', 'gift_delivery');

  const { rows: targets } = await db.query(
    `INSERT INTO contact_targets (branch_id, target_type, target_id, target_stage, visit_type, source_type, source_id,
                                  team_key, status, date)
     VALUES ($1, 'client', $2, 'lead', 'mixed', 'lead', $2, 'team_0', 'in_call_list', $3::date) RETURNING id`,
    [branchId, clientId, date],
  );
  const contactTargetId = Number(targets[0].id);

  await db.query(
    `INSERT INTO telemarketing_task_lists (id, team_key, date, branch_id) VALUES ($1, 'team_0', $2, $3)`,
    [taskListId, date, branchId],
  );
  for (const [suffix, taskId] of [['a', demoTaskId], ['b', giftTaskId]] as const) {
    await db.query(
      `INSERT INTO telemarketing_task_list_items (id, task_list_id, entity_type, entity_id, name, mobile,
                                                  status, contact_target_id, open_task_id)
       VALUES ($1, $2, 'client', $3, 'زبون اختبار', '0990000000', 'pending', $4, $5)`,
      [`dec033-item-${suffix}`, taskListId, clientId, contactTargetId, taskId],
    );
    await db.query(
      `INSERT INTO contact_target_open_tasks (contact_target_id, open_task_id, branch_id, team_key, date, link_status)
       VALUES ($1, $2, $3, 'team_0', $4::date, 'queued')`,
      [contactTargetId, taskId, branchId, date],
    );
  }
  return {
    clientId, branchId, userId: Number(users[0].id), reasonId: Number(reasons[0].id),
    taskListId, itemId: 'dec033-item-a', contactTargetId, demoTaskId, giftTaskId,
  };
}

async function withFixture(
  t: { skip: (message: string) => void },
  run: (db: PoolClient, fx: Fixture) => Promise<void>,
): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const fx = await seed(db);
    if (!fx) {
      t.skip('Needs a client, an HR user and an active not_interested reason');
      return;
    }
    await run(db, fx);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

const baseInput = (fx: Fixture) => ({
  taskListId: fx.taskListId,
  itemId: fx.itemId,
  contactTargetId: fx.contactTargetId,
  clientId: fx.clientId,
  teamKey: 'team_0',
  branchId: fx.branchId,
  userId: fx.userId,
  callerRole: null,
  reasonId: fx.reasonId,
  deferralDays: 7,
});

test('partial refusal cancels the marketing task only and keeps the target open', async (t) => {
  await withFixture(t, async (db, fx) => {
    const result = await recordTaskRefusal(db, { ...baseInput(fx), refusedTaskIds: [fx.demoTaskId] });
    assert.equal(result.contactTargetClosed, false);
    assert.deepEqual(result.tasks, [{ taskId: fx.demoTaskId, effect: 'cancelled', deferredUntil: null }]);

    const { rows: tasks } = await db.query(
      `SELECT id, status, refusal_deferred_until FROM open_tasks WHERE id = ANY($1::int[]) ORDER BY id`,
      [[fx.demoTaskId, fx.giftTaskId]],
    );
    assert.equal(tasks.find(r => Number(r.id) === fx.demoTaskId).status, 'cancelled');
    assert.equal(tasks.find(r => Number(r.id) === fx.giftTaskId).status, 'in_scheduling');

    const { rows: [target] } = await db.query(
      `SELECT status, latest_call_outcome FROM contact_targets WHERE id = $1`, [fx.contactTargetId]);
    assert.equal(target.status, 'contacted');
    assert.equal(target.latest_call_outcome, 'not_interested');

    const { rows: [call] } = await db.query(
      `SELECT refusal_reason_id, refusal_reason_label FROM customer_call_logs WHERE id = $1`, [result.customerCallId]);
    assert.equal(Number(call.refusal_reason_id), fx.reasonId);
    assert.ok(call.refusal_reason_label);

    const { rows: links } = await db.query(
      `SELECT task_id, is_primary, refusal_effect FROM call_task_links WHERE call_id = $1 ORDER BY task_id`,
      [result.customerCallId]);
    assert.deepEqual(
      links.map(l => [Number(l.task_id), l.is_primary, l.refusal_effect]),
      [[fx.demoTaskId, true, 'cancelled'], [fx.giftTaskId, false, null]],
    );
  });
});

test('refusing every task defers the service task, closes the target, and planning skips the task until the date passes', async (t) => {
  await withFixture(t, async (db, fx) => {
    const result = await recordTaskRefusal(db, {
      ...baseInput(fx), refusedTaskIds: [fx.demoTaskId, fx.giftTaskId],
    });
    assert.equal(result.contactTargetClosed, true);

    const { rows: [gift] } = await db.query(
      `SELECT status, assigned_team_key, refusal_deferred_until::text AS until,
              (refusal_deferred_until = CURRENT_DATE + 7) AS "isSevenDays"
         FROM open_tasks WHERE id = $1`, [fx.giftTaskId]);
    assert.equal(gift.status, 'open');
    assert.equal(gift.assigned_team_key, null);
    assert.equal(gift.isSevenDays, true);

    const { rows: [target] } = await db.query(
      `SELECT status, closing_reason, locked_by_hr_user_id FROM contact_targets WHERE id = $1`, [fx.contactTargetId]);
    assert.equal(target.status, 'closed');
    assert.equal(target.closing_reason, 'all_tasks_refused');
    assert.equal(target.locked_by_hr_user_id, null);

    const { rows: [item] } = await db.query(
      `SELECT count(*)::int AS n FROM telemarketing_task_list_items
        WHERE task_list_id = $1 AND call_outcome = 'not_interested' AND status = 'called'`, [fx.taskListId]);
    assert.equal(item.n, 2);

    const available = buildPlanningTaskAvailablePredicate('ot', '$2', '$3');
    const eligibleOn = async (offsetDays: number) => {
      const { rows } = await db.query(
        `SELECT ${available} AS ok FROM open_tasks ot WHERE ot.id = $1`,
        [fx.giftTaskId, 'team_0', await db.query(`SELECT (CURRENT_DATE + $1::int)::text AS d`, [offsetDays])
          .then(r => r.rows[0].d)],
      );
      return rows[0].ok as boolean;
    };
    assert.equal(await eligibleOn(7), false, 'still held on the deferral date itself');
    assert.equal(await eligibleOn(8), true, 'eligible the day after');
  });
});

test('a task outside the card and a missing reason are refused before anything is written', async (t) => {
  await withFixture(t, async (db, fx) => {
    await db.query('SAVEPOINT s1');
    await assert.rejects(
      recordTaskRefusal(db, { ...baseInput(fx), refusedTaskIds: [fx.demoTaskId + 999999] }),
      (err: unknown) => err instanceof TaskRefusalError && err.code === 'REFUSAL_TASK_NOT_IN_TARGET',
    );
    await db.query('ROLLBACK TO SAVEPOINT s1');
    await assert.rejects(
      recordTaskRefusal(db, { ...baseInput(fx), reasonId: null, refusedTaskIds: [fx.demoTaskId] }),
      (err: unknown) => err instanceof TaskRefusalError && err.code === 'REFUSAL_REASON_REQUIRED',
    );
    await db.query('ROLLBACK TO SAVEPOINT s1');
    const { rows: [demo] } = await db.query(`SELECT status FROM open_tasks WHERE id = $1`, [fx.demoTaskId]);
    assert.equal(demo.status, 'in_scheduling');
  });
});
