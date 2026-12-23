import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { reverseOfficeGoldenCardDelivery } from './goldenCardDeliveryReversal.js';

// The correction window is read through the shared pool, not the fake client.
// No row = the default window, so these tests need no database (as in CI).
test.before(() => { test.mock.method(pool, 'query', async () => ({ rows: [] })); });

type Blocker = 'expired' | 'other-branch' | 'no-journal' | 'task-changed' | 'task-in-visit' | 'card-changed';

function fixture(blocker?: Blocker) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE')) return { rows: [] };
      if (sql.includes('JOIN visit_task_results r ON r.open_task_id = ot.id')) return { rows: [{
        branch_id: 9, client_branch_id: blocker === 'other-branch' ? 4 : 9,
        open_task_status: blocker === 'task-changed' ? 'open' : 'completed', last_waiting_status: 'open',
        cancellation_reason: null, result_id: 12, reverted_at: null, final_decision: 'delivered',
        created_at: '2026-11-29T10:00:00Z', correction_expired: blocker === 'expired',
      }] };
      if (sql.startsWith('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE')) return { rows: [] };
      if (sql.startsWith('SELECT reverted_at FROM visit_task_results')) return { rows: [{ reverted_at: null }] };
      if (sql.includes('FROM task_result_effects')) {
        return { rows: blocker === 'no-journal' ? [] : [{ id: '15', payload: {
          cards: [{ warrantyId: 31, before: { linkStatus: 'active', cardDeliveryTaskId: null }, after: { linkStatus: 'delivered', cardDeliveryTaskId: 8 } }],
          openTask: { id: 8, before: { status: 'open', last_waiting_status: null, cancellation_reason: null },
            after: { status: 'completed', last_waiting_status: 'open', cancellation_reason: null } },
          visitTask: null,
          detachedBooking: null,
        } }] };
      }
      if (sql.startsWith('SELECT r.id, r.execution_channel')) return { rows: [] };
      if (sql.startsWith('SELECT vt.field_visit_id FROM visit_tasks vt')) return { rows: blocker === 'task-in-visit' ? [{ field_visit_id: 66 }] : [] };
      if (sql.includes('FROM open_task_golden_warranties link')) {
        return { rows: [{ warrantyId: 31, linkStatus: 'delivered', cardDeliveryTaskId: blocker === 'card-changed' ? null : 8 }] };
      }
      if (sql.startsWith("SELECT set_config('app.change_context'")) {
        writes.push({ sql, params });
        return { rows: [] };
      }
      if (/^(INSERT|UPDATE)/.test(sql)) {
        writes.push({ sql, params });
        return { rows: sql.includes("'golden_warranty_card_delivery_reversal'") ? [{ id: '100' }] : [] };
      }
      assert.fail(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;
  return { db, writes };
}

const allow = { resultId: 12, authorizeBranch: () => true };

for (const [blocker, status] of [
  ['expired', 409], ['other-branch', 403], ['no-journal', 409], ['task-changed', 409], ['task-in-visit', 409], ['card-changed', 409],
] as const) {
  test(`office card revert refuses ${blocker} before writing`, async () => {
    const { db, writes } = fixture(blocker);
    await assert.rejects(reverseOfficeGoldenCardDelivery(db, 8, allow, 'خطأ', 1), { status });
    assert.deepEqual(writes, []);
  });
}

test('office card revert clears the card stamp and reactivates the link as one numbered operation', async () => {
  const { db, writes } = fixture();
  const result = await reverseOfficeGoldenCardDelivery(db, 8, allow, 'الكرت لم يُسلَّم', 1);
  assert.deepEqual(result, { visitTaskResultId: 12, operationId: 100, openTaskStatus: 'open', warrantyIds: [31] });
  const at = (match: string) => writes.findIndex(w => w.sql.includes(match));
  assert.deepEqual(writes[at('UPDATE device_warranties')].params, [31, null]);
  assert.deepEqual(writes[at('UPDATE open_task_golden_warranties')].params, [8, 31, 'active']);
  assert.ok(at("set_config('app.change_context'") > at("'golden_warranty_card_delivery_reversal'"));
  const reverted = writes[at("'result_reverted'")];
  assert.equal(reverted.params[2], 'delivered');
  assert.equal(reverted.params[5], 100);
  assert.deepEqual(writes[at('SET reverted_at = clock_timestamp()')].params, [12, 1, 'الكرت لم يُسلَّم', 100]);
});
