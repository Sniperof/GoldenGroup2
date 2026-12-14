import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { CallOutcomeError, recordTelemarketingCall, type TelemarketingCallInput } from './telemarketingCallOutcome.js';

// DEC-034 D1/D2/D4 — the call transaction against the real schema (migration 531).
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
    `SELECT id FROM system_lists WHERE category = 'customer_followup_reasons' AND is_active = TRUE
      ORDER BY display_order LIMIT 1`,
  );
  if (!clients[0] || !users[0] || !reasons[0]) return null;
  const clientId = Number(clients[0].id);
  const branchId = Number(clients[0].branch_id);
  const date = '2099-03-04';
  const taskListId = 'dec034-list';

  // Two numbers: only the called one may change status.
  await db.query(
    `UPDATE clients SET contacts = $2::jsonb WHERE id = $1`,
    [clientId, JSON.stringify([
      { id: 'dec034-a', type: 'mobile', number: '0990000001', status: 'active', isPrimary: true },
      { id: 'dec034-b', type: 'mobile', number: '0990000002', status: 'active', isPrimary: false },
    ])],
  );

  const insertTask = async (taskType: string, family: string, reason: string) => {
    const { rows } = await db.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, last_waiting_status,
                               assigned_team_key, assigned_for_date, notes, priority)
       VALUES ($1, $2, $3, $4, $5, 'in_scheduling', 'open', 'team_0', $6::date, 'ملاحظة أصلية', 'low') RETURNING id`,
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
       VALUES ($1, $2, 'client', $3, 'زبون اختبار', '0990000001', 'pending', $4, $5)`,
      [`dec034-item-${suffix}`, taskListId, clientId, contactTargetId, taskId],
    );
  }
  return {
    clientId, branchId, userId: Number(users[0].id), reasonId: Number(reasons[0].id),
    taskListId, itemId: 'dec034-item-a', contactTargetId, demoTaskId, giftTaskId,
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
      t.skip('Needs a client, an HR user and an active customer_followup_reasons item');
      return;
    }
    await run(db, fx);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

const baseInput = (fx: Fixture, outcome: string): TelemarketingCallInput => ({
  taskListId: fx.taskListId,
  item: {
    id: fx.itemId,
    entity_type: 'client',
    entity_id: fx.clientId,
    open_task_id: fx.demoTaskId,
    contact_target_id: fx.contactTargetId,
  },
  teamKey: 'team_0',
  branchId: fx.branchId,
  userId: fx.userId,
  callerRole: null,
  outcome,
  contactId: 'dec034-a',
  contactNumber: '0990000001',
  communicationChannel: 'whatsapp_call',
});

const countCalls = async (db: PoolClient, fx: Fixture) => {
  const { rows: [row] } = await db.query(
    `SELECT (SELECT COUNT(*) FROM telemarketing_call_logs WHERE task_list_id = $1)::int AS tm,
            (SELECT COUNT(*) FROM customer_call_logs WHERE source_id = ANY($2::text[]))::int AS customer`,
    [fx.taskListId, ['dec034-item-a', 'dec034-item-b']],
  );
  return row;
};

test('a follow-up acts on the picked task only and keeps the reason on the call', async (t) => {
  await withFixture(t, async (db, fx) => {
    const result = await recordTelemarketingCall(db, {
      ...baseInput(fx, 'currently_busy'),
      followUp: { taskIds: [fx.giftTaskId], reasonId: fx.reasonId, dueDate: '2099-04-01', priority: 'high' },
    });
    assert.deepEqual(result.followUp?.taskIds, [fx.giftTaskId]);

    const { rows: tasks } = await db.query(
      `SELECT id, status, expected_date::text AS expected, priority, waiting_reason_id, waiting_reason_text, notes
         FROM open_tasks WHERE id = ANY($1::int[])`,
      [[fx.demoTaskId, fx.giftTaskId]],
    );
    const gift = tasks.find(r => Number(r.id) === fx.giftTaskId);
    const demo = tasks.find(r => Number(r.id) === fx.demoTaskId);
    assert.equal(gift.status, 'needs_follow_up');
    assert.equal(gift.expected, '2099-04-01');
    assert.equal(gift.priority, 'high');
    assert.equal(Number(gift.waiting_reason_id), fx.reasonId);
    assert.ok(gift.waiting_reason_text);
    assert.equal(gift.notes, 'ملاحظة أصلية', 'the task notes are no longer overwritten');
    assert.equal(demo.status, 'in_scheduling', 'an unpicked task is untouched');
    assert.equal(demo.priority, 'low');

    const { rows: [call] } = await db.query(
      `SELECT followup_reason_id, followup_reason_label, communication_channel, outcome
         FROM customer_call_logs WHERE id = $1`, [result.customerCallId]);
    assert.equal(Number(call.followup_reason_id), fx.reasonId);
    assert.ok(call.followup_reason_label);
    assert.equal(call.communication_channel, 'whatsapp_call');

    const { rows: [tmCall] } = await db.query(
      `SELECT communication_method FROM telemarketing_call_logs WHERE id = $1`, [result.callLog.id]);
    assert.equal(tmCall.communication_method, 'whatsapp_voice', 'D4: method derived from the channel');

    const { rows: links } = await db.query(
      `SELECT task_id, is_primary FROM call_task_links WHERE call_id = $1 ORDER BY task_id`, [result.customerCallId]);
    assert.deepEqual(
      links.map(l => [Number(l.task_id), l.is_primary]).sort((a, b) => Number(a[0]) - Number(b[0])),
      [[fx.demoTaskId, false], [fx.giftTaskId, true]].sort((a, b) => Number(a[0]) - Number(b[0])),
    );

    const { rows: [target] } = await db.query(
      `SELECT status, latest_call_outcome FROM contact_targets WHERE id = $1`, [fx.contactTargetId]);
    assert.equal(target.status, 'contacted', 'a follow-up never closes the target');
    assert.equal(target.latest_call_outcome, 'currently_busy');

    const { rows: items } = await db.query(
      `SELECT status, call_outcome FROM telemarketing_task_list_items WHERE task_list_id = $1 ORDER BY id`,
      [fx.taskListId]);
    assert.deepEqual(items.map(i => [i.status, i.call_outcome]), [
      ['pending', 'currently_busy'], ['pending', 'currently_busy'],
    ]);
  });
});

test('a follow-up without a reason or without a task is refused before anything is written', async (t) => {
  await withFixture(t, async (db, fx) => {
    const before = await countCalls(db, fx);
    await assert.rejects(
      recordTelemarketingCall(db, { ...baseInput(fx, 'customer_requested_followup'), followUp: { taskIds: [fx.giftTaskId] } }),
      (err: unknown) => err instanceof CallOutcomeError && err.code === 'FOLLOWUP_REASON_REQUIRED',
    );
    await assert.rejects(
      recordTelemarketingCall(db, { ...baseInput(fx, 'currently_busy'), followUp: { taskIds: [], reasonId: fx.reasonId } }),
      (err: unknown) => err instanceof CallOutcomeError && err.code === 'FOLLOWUP_TASKS_REQUIRED',
    );
    assert.deepEqual(await countCalls(db, fx), before);
  });
});

test('a follow-up on a task outside the card is a 409', async (t) => {
  await withFixture(t, async (db, fx) => {
    await assert.rejects(
      recordTelemarketingCall(db, {
        ...baseInput(fx, 'currently_busy'),
        followUp: { taskIds: [fx.giftTaskId, 999999999], reasonId: fx.reasonId },
      }),
      (err: unknown) => err instanceof CallOutcomeError && err.status === 409,
    );
  });
});

test('a not-reached call changes the status of the called number only', async (t) => {
  await withFixture(t, async (db, fx) => {
    await recordTelemarketingCall(db, {
      ...baseInput(fx, 'not_in_service'),
      communicationChannel: 'cellular_call',
      phoneStatusUpdate: 'not_in_use',
    });
    const { rows: [client] } = await db.query(`SELECT contacts FROM clients WHERE id = $1`, [fx.clientId]);
    const byId = Object.fromEntries((client.contacts as any[]).map(c => [c.id, c.status]));
    assert.deepEqual(byId, { 'dec034-a': 'unused', 'dec034-b': 'active' });
    assert.equal((client.contacts as any[])[0].isPrimary, true, 'the other fields are kept');
  });
});

test('a service request that already wrote the client call log adds only the reports row', async (t) => {
  await withFixture(t, async (db, fx) => {
    const before = await countCalls(db, fx);
    const result = await recordTelemarketingCall(db, { ...baseInput(fx, 'service_request'), customerCallRecorded: true });
    assert.equal(result.customerCallId, null);
    const after = await countCalls(db, fx);
    assert.equal(after.tm, before.tm + 1);
    assert.equal(after.customer, before.customer);
  });
});

test('an unknown channel is rejected', async (t) => {
  await withFixture(t, async (db, fx) => {
    await assert.rejects(
      recordTelemarketingCall(db, { ...baseInput(fx, 'no_answer'), communicationChannel: 'fax' }),
      (err: unknown) => err instanceof CallOutcomeError && err.status === 400,
    );
  });
});

test.after(async () => {
  await pool.end();
});
