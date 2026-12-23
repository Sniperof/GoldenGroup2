import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { reverseOfficeGiftDelivery } from './giftDeliveryReversal.js';

// The correction window is read through the shared pool, not the fake client.
// No row = the default window, so these tests need no database (as in CI).
test.before(() => { test.mock.method(pool, 'query', async () => ({ rows: [] })); });

type Blocker = 'expired' | 'other-branch' | 'no-journal' | 'task-changed' | 'task-in-visit' | 'gift-changed' | 'later-event';

function fixture(blocker?: Blocker, opts: { detached?: boolean } = {}) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE')) return { rows: [] };
      if (sql.includes('JOIN visit_task_results r ON r.open_task_id = ot.id')) return { rows: [{
        branch_id: 9, client_branch_id: blocker === 'other-branch' ? 4 : 9,
        open_task_status: blocker === 'task-changed' ? 'open' : 'completed', last_waiting_status: 'open',
        cancellation_reason: null, expected_date: null, result_id: 12, reverted_at: null,
        final_decision: 'delivered_successfully', created_at: '2026-11-29T10:00:00Z', correction_expired: blocker === 'expired',
      }] };
      if (sql.startsWith('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE')) return { rows: [] };
      if (sql.startsWith('SELECT reverted_at FROM visit_task_results')) return { rows: [{ reverted_at: null }] };
      if (sql.includes('FROM task_result_effects')) {
        return { rows: blocker === 'no-journal' ? [] : [{ id: '15', payload: {
          giftRecords: [{ id: 5, before: 'delivery_task_created', after: 'delivered' }, { id: 6, before: 'delivery_task_created', after: 'delivered' }],
          openTask: {
            id: 8,
            before: { status: opts.detached ? 'scheduled' : 'needs_follow_up', last_waiting_status: 'open', cancellation_reason: null },
            after: { status: 'completed', last_waiting_status: 'open', cancellation_reason: null },
          },
          visitTask: null,
          detachedBooking: opts.detached ? { visitId: '77' } : null,
        } }] };
      }
      if (sql.startsWith('SELECT r.id, r.execution_channel')) return { rows: [] };
      if (sql.startsWith('SELECT vt.field_visit_id FROM visit_tasks vt')) return { rows: blocker === 'task-in-visit' ? [{ field_visit_id: 66 }] : [] };
      if (sql.startsWith('SELECT id, status FROM gift_records')) {
        return { rows: [{ id: 5, status: 'delivered' }, { id: 6, status: blocker === 'gift-changed' ? 'cancelled' : 'delivered' }] };
      }
      if (sql.startsWith('SELECT gift_record_id, event_type FROM gift_record_events')) {
        return { rows: blocker === 'later-event' ? [{ gift_record_id: 6, event_type: 'cancelled' }] : [] };
      }
      if (sql.startsWith("SELECT set_config('app.change_context'")) {
        writes.push({ sql, params });
        return { rows: [] };
      }
      if (/^(INSERT|UPDATE)/.test(sql)) {
        writes.push({ sql, params });
        return { rows: sql.includes("'gift_delivery_reversal'") ? [{ id: '100' }] : [] };
      }
      assert.fail(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;
  return { db, writes };
}

const allow = { resultId: 12, authorizeBranch: () => true };

for (const [blocker, status] of [
  ['expired', 409], ['other-branch', 403], ['no-journal', 409], ['task-changed', 409],
  ['task-in-visit', 409], ['gift-changed', 409], ['later-event', 409],
] as const) {
  test(`office gift revert refuses ${blocker} before writing`, async () => {
    const { db, writes } = fixture(blocker);
    await assert.rejects(reverseOfficeGiftDelivery(db, 8, allow, 'خطأ', 1), { status });
    assert.deepEqual(writes, []);
  });
}

test('office gift revert restores each gift and the task as one numbered operation', async () => {
  const { db, writes } = fixture();
  const result = await reverseOfficeGiftDelivery(db, 8, allow, 'سُلّمت للشخص الخطأ', 1);
  assert.deepEqual(result, { visitTaskResultId: 12, operationId: 100, openTaskStatus: 'needs_follow_up', giftRecordIds: [5, 6] });
  const at = (match: string) => writes.findIndex(w => w.sql.includes(match));
  const gifts = writes.filter(w => w.sql.startsWith('UPDATE gift_records'));
  assert.deepEqual(gifts.map(w => w.params.slice(0, 2)), [[5, 'delivery_task_created'], [6, 'delivery_task_created']]);
  assert.ok(at("'delivery_result_reverted'") > at("'gift_delivery_reversal'"));
  assert.ok(at("set_config('app.change_context'") > at("'gift_delivery_reversal'"));
  const reverted = writes[at("'result_reverted'")];
  assert.equal(reverted.params[2], 'delivered_successfully');
  assert.equal(reverted.params[5], 100);
  assert.deepEqual(writes[at('SET reverted_at = clock_timestamp()')].params, [12, 1, 'سُلّمت للشخص الخطأ', 100]);
});

test('a gift task detached from its visit waits again', async () => {
  const { db } = fixture(undefined, { detached: true });
  const result = await reverseOfficeGiftDelivery(db, 8, allow, 'تصحيح', 1);
  assert.equal(result.openTaskStatus, 'open');
});
