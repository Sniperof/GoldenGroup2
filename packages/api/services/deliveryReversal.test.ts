import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { reverseOfficeDeviceDelivery } from './deliveryReversal.js';

// The correction window is read through the shared pool, not the fake client.
// No row = the default window, so these tests need no database (as in CI).
test.before(() => { test.mock.method(pool, 'query', async () => ({ rows: [] })); });

type Blocker = 'expired' | 'device-changed' | 'installation-booked' | 'installation-changed'
  | 'later-result' | 'task-in-visit' | 'possession-changed' | 'other-branch' | 'no-journal';

const deviceAfter = {
  status: 'delivered', customer_id: 40, delivery_date: '2026-11-29', installation_geo_unit_id: 7,
  installation_address_text: 'الحي', installation_lat: null, installation_lng: null,
};
const deviceBefore = { ...deviceAfter, status: 'pending_delivery', delivery_date: null };

function fixture(blocker?: Blocker, opts: { detached?: boolean } = {}) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE')) return { rows: [] };
      if (sql.includes('FROM open_tasks ot') && sql.includes('JOIN visit_task_results r')) return { rows: [{
        branch_id: 9, client_branch_id: blocker === 'other-branch' ? 4 : 9, open_task_status: 'completed',
        last_waiting_status: 'open', cancellation_reason: null, device_id: 31,
        result_id: 12, reverted_at: null, final_decision: 'delivered_successfully', created_at: '2026-11-29T10:00:00Z',
        correction_expired: blocker === 'expired',
      }] };
      if (sql.startsWith('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE')) return { rows: [] };
      if (sql.startsWith('SELECT reverted_at FROM visit_task_results')) return { rows: [{ reverted_at: null }] };
      if (sql.includes('FROM task_result_effects')) {
        return { rows: blocker === 'no-journal' ? [] : [{ id: '15', payload: {
          device: { id: 31, before: deviceBefore, after: deviceAfter },
          openTask: {
            id: 8,
            before: { status: opts.detached ? 'scheduled' : 'open', last_waiting_status: 'open', cancellation_reason: null },
            after: { status: 'completed', last_waiting_status: 'open', cancellation_reason: null },
          },
          visitTask: null,
          possession: { closed: [{ id: 3, end_at: '2026-11-29 10:00:00+03' }], createdId: 4 },
          createdInstallationTaskId: 50,
          detachedBooking: opts.detached ? { visitId: '77' } : null,
        } }] };
      }
      if (sql.startsWith('SELECT vt.field_visit_id FROM visit_tasks vt')) {
        return { rows: blocker === 'task-in-visit' ? [{ field_visit_id: 66 }] : [] };
      }
      if (sql.includes('FROM installed_devices WHERE id = $1 FOR UPDATE')) {
        return { rows: [blocker === 'device-changed' ? { ...deviceAfter, status: 'installed' } : deviceAfter] };
      }
      // DEC-023 D3 general rule: a later result on the same device / contract / installment.
      if (sql.startsWith('SELECT r.id, r.execution_channel')) {
        return { rows: blocker === 'later-result' ? [{ id: 90, execution_channel: 'field_visit', field_visit_id: 5, label: 'تركيب جهاز' }] : [] };
      }
      if (sql.startsWith('SELECT status, source_context_type')) {
        return { rows: [{ status: blocker === 'installation-changed' ? 'needs_follow_up' : 'open', source_context_type: 'device_delivery', source_context_id: 8 }] };
      }
      // DEC-023 D4: the created installation task's visit attempts.
      if (sql.startsWith('SELECT vt.id, vt.field_visit_id')) {
        return { rows: blocker === 'installation-booked'
          ? [{ id: 5, field_visit_id: 123, has_result: false, own_visit_id: null }] : [] };
      }
      if (sql.startsWith('SELECT end_at FROM device_possession_log')) return { rows: [{ end_at: null }] };
      if (sql.startsWith('SELECT end_at::text FROM device_possession_log')) {
        return { rows: [{ end_at: blocker === 'possession-changed' ? '2026-11-29 11:00:00+03' : '2026-11-29 10:00:00+03' }] };
      }
      if (sql.startsWith("SELECT set_config('app.change_context'")) {
        writes.push({ sql, params });
        return { rows: [] };
      }
      if (/^(INSERT|UPDATE|DELETE)/.test(sql)) {
        writes.push({ sql, params });
        if (sql.startsWith('DELETE FROM device_possession_log')) return { rows: [{ id: 4, device_id: 31, holder_type: 'customer' }] };
        if (sql.includes("'device_delivery_reversal'")) return { rows: [{ id: '100' }] };
        if (sql.startsWith('UPDATE open_tasks SET status = \'cancelled\'')) return { rows: [{ id: 50 }] };
        return { rows: [] };
      }
      assert.fail(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;
  return { db, writes };
}

const allow = { resultId: 12, authorizeBranch: () => true };

for (const [blocker, status] of [
  ['expired', 409], ['device-changed', 409], ['installation-booked', 409], ['installation-changed', 409],
  ['later-result', 409], ['task-in-visit', 409], ['possession-changed', 409], ['other-branch', 403], ['no-journal', 409],
] as const) {
  test(`office delivery revert refuses ${blocker} before writing`, async () => {
    const { db, writes } = fixture(blocker);
    await assert.rejects(reverseOfficeDeviceDelivery(db, 8, allow, 'خطأ', 1), { status });
    assert.deepEqual(writes, []);
  });
}

test('office delivery revert needs a reason', async () => {
  const { db, writes } = fixture();
  await assert.rejects(reverseOfficeDeviceDelivery(db, 8, allow, '  ', 1), { status: 400 });
  assert.deepEqual(writes, []);
});

test('office delivery revert undoes every journalled effect as one numbered operation', async () => {
  const { db, writes } = fixture();
  const result = await reverseOfficeDeviceDelivery(db, 8, allow, 'سُجّل على الزبون الخطأ', 1);
  assert.deepEqual(result, { visitTaskResultId: 12, operationId: 100, openTaskStatus: 'open', cancelledInstallationTaskId: 50 });

  const at = (match: string) => writes.findIndex(w => w.sql.includes(match));
  // Possession: the customer row is removed, the previous holder reopened.
  assert.deepEqual(writes[at('DELETE FROM device_possession_log')].params, [4]);
  assert.deepEqual(writes[at('SET end_at = NULL')].params, [[3]]);
  // Device fields go back to their recorded values.
  const device = writes[at('UPDATE installed_devices')];
  assert.equal(device.params[1], 'pending_delivery');
  assert.equal(device.params[2], null);
  // The operation is recorded before the context and every task-log write.
  const operation = at("'device_delivery_reversal'");
  assert.ok(operation < at("set_config('app.change_context'"));
  assert.ok(operation < at("'result_reverted'"));
  assert.deepEqual(writes[at("set_config('app.change_context'")].params, ['100', 'سُجّل على الزبون الخطأ']);
  // The installation task is cancelled and logged with the operation number.
  const installationLog = writes.find(w => w.sql.includes('task_activity_log') && w.params[0] === 50);
  assert.equal(installationLog?.params[3], 100);
  const reverted = writes[at("'result_reverted'")];
  assert.equal(reverted.params[2], 'delivered_successfully');
  assert.equal(reverted.params[5], 100);
  // The result row is kept and stamped.
  assert.deepEqual(writes[at('SET reverted_at = clock_timestamp()')].params, [12, 1, 'سُجّل على الزبون الخطأ', 100]);
});

test('a task detached from its visit waits again instead of returning to the old booking', async () => {
  const { db, writes } = fixture(undefined, { detached: true });
  const result = await reverseOfficeDeviceDelivery(db, 8, allow, 'تصحيح', 1);
  assert.equal(result.openTaskStatus, 'open');
  const task = writes.find(w => w.sql.startsWith('UPDATE open_tasks SET status = $2'));
  assert.equal(task?.params[1], 'open');
});
