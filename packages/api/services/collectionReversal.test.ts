import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { reverseInstallmentCollection, reverseVisitInstallmentCollection } from './collectionReversal.js';

function fixture(dependency?: 'followup' | 'payment' | 'later-result' | 'already-reversed') {
  const writes: { sql: string; params: unknown[] }[] = [];
  const followupId = dependency === 'followup' ? 9 : null;
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT id FROM open_tasks') || sql.startsWith('SELECT id FROM visit_task_installment')) return { rows: [] };
      if (sql.includes('FROM open_tasks ot')) return { rows: [{
        open_task_status: 'completed', attempt_status: 'completed', visit_status: 'completed',
        visit_task_id: 7, visit_task_result_id: 12, installment_id: 4, side_id: 13,
        paid_amount_syp: 100, created_followup_task_id: followupId,
        reversed_at: dependency === 'already-reversed' ? '2026-11-25' : null,
        last_waiting_status: null, cancellation_reason: null,
      }] };
      if (sql.startsWith('SELECT reversed_at')) return { rows: [{ reversed_at: null }] };
      if (sql.includes('SELECT id, payload FROM task_result_effects')) return { rows: [{ id: '15', payload: {
        installment: { kind: 'contract', id: 4, remainingAfter: 0 },
        payments: [{ entryId: 5, movementId: 20, fxDifferenceId: 30 }, { entryId: 6, movementId: null }],
        createdFollowupTaskId: followupId,
        openTask: { id: 8, after: { status: 'completed', last_waiting_status: null, cancellation_reason: null } },
        visitTask: { id: 7, after: 'completed' },
      } }] };
      if (sql.startsWith('SELECT field_visit_id')) return { rows: [] };
      if (sql.startsWith('SELECT r.id, r.execution_channel')) return { rows: [] };
      if (sql.startsWith('SELECT status, source_context_type')) return { rows: [{ status: 'scheduled' }] };
      if (sql.startsWith('SELECT 1 FROM visit_tasks')) return { rowCount: 1, rows: [{}] };
      if (sql.startsWith('SELECT remaining_balance')) return { rows: [{ remaining_balance: '0' }] };
      if (sql.startsWith('SELECT 1 FROM contract_payment_entries')) return { rowCount: dependency === 'payment' ? 1 : 0 };
      if (sql.startsWith('SELECT other.visit_task_result_id')) {
        return { rows: dependency === 'later-result' ? [{ visit_task_result_id: 31 }] : [] };
      }
      if (sql.startsWith('SELECT c.id, c.status')) return { rows: [{ status: 'active' }] };
      if (sql.startsWith('SELECT * FROM contract_payment_entries')) {
        assert.deepEqual(params, [12, 4, [5, 6]]);
        return { rows: [{ id: 5 }, { id: 6 }] };
      }
      if (sql.startsWith('SELECT * FROM financial_movements')) {
        assert.deepEqual(params, ['contract_payment', 5, 20]);
        return { rows: [{ id: 20 }] };
      }
      if (sql.startsWith('SELECT * FROM branch_fx_differences')) {
        assert.deepEqual(params, [5, 30]);
        return { rows: [{ id: 30 }] };
      }
      if (sql.startsWith('SELECT recompute_installment_balance')) return { rows: [] };
      if (sql.startsWith("SELECT set_config('app.change_context'")) {
        writes.push({ sql, params });
        return { rows: [] };
      }
      if (sql.startsWith('SELECT final_decision FROM visit_task_results')) return { rows: [{ final_decision: 'paid_full' }] };
      if (/^(INSERT|UPDATE)/.test(sql)) {
        writes.push({ sql, params });
        return { rows: [{ id: '100' }] };
      }
      assert.fail(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;
  return { db, writes };
}

for (const dependency of ['followup', 'payment', 'later-result', 'already-reversed'] as const) {
  test(`collection reversal refuses ${dependency} before writing`, async () => {
    const { db, writes } = fixture(dependency);
    await assert.rejects(reverseInstallmentCollection(db, 8, 'تصحيح', 1), { status: 409 });
    assert.deepEqual(writes, []);
  });
}

test('collection reversal uses the recorded payment, ledger and FX links and appends an audit entry', async () => {
  const { db, writes } = fixture();
  const result = await reverseInstallmentCollection(db, 8, 'تصحيح', 1);
  assert.deepEqual(result.reversedEntryIds, [6, 5]);
  assert.equal(writes.filter(write => write.sql.includes('INSERT INTO financial_movements')).length, 1);
  assert.equal(writes.filter(write => write.sql.includes('INSERT INTO branch_fx_differences')).length, 1);
  const audit = writes.find(write => write.sql.includes('installment_collection_reversal'));
  assert.equal(JSON.parse(String(audit?.params[1])).applicationEffectId, '15');
  // DEC-023 D11: one numbered operation; its number, context and reason reach the task log.
  const context = writes.find(write => write.sql.includes("set_config('app.change_context', 'result_revert'"));
  assert.deepEqual(context?.params, ['100', 'تصحيح']);
  const reverted = writes.find(write => write.sql.includes("'result_reverted'"));
  assert.ok(reverted, 'a result_reverted event is written');
  assert.equal(reverted.params[2], 'paid_full');
  assert.equal(reverted.params[4], 'تصحيح');
  assert.equal(reverted.params[5], 100);
  const statusChange = writes.find(write => write.sql.includes("'status_change'") && write.sql.includes("'result_revert'"));
  assert.equal(statusChange?.params[5], 100);
  // The audit row precedes every task-log write so they can carry its number.
  assert.ok(writes.indexOf(audit!) < writes.indexOf(reverted));
});

// Gap 5 (task-path audit 2026-12-05): a visit result with no payment was refused
// outright, so a wrong «تأجيل» or «رفض الدفع» stayed for good.
test('a journaled visit result with no payment is reverted without touching money', async () => {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT id FROM open_tasks') || sql.startsWith('SELECT id FROM visit_task_installment')) return { rows: [] };
      if (sql.includes('FROM open_tasks ot')) return { rows: [{
        branch_id: 3, client_id: 1, client_branch_id: 3, open_task_status: 'completed',
        last_waiting_status: 'open', cancellation_reason: null, installment_id: 4,
        visit_task_result_id: 12, result_reverted_at: null, correction_expired: false,
        side_id: 13, paid_amount_syp: null, reversed_at: null, created_followup_task_id: 9,
      }] };
      if (sql.startsWith('SELECT reversed_at')) return { rows: [{ reversed_at: null }] };
      if (sql.includes('SELECT id, payload FROM task_result_effects')) return { rows: [{ id: '15', payload: {
        installment: { kind: 'contract', id: 4, remainingAfter: 500 },
        payments: [],
        createdFollowupTaskId: 9,
        openTask: {
          id: 8,
          before: { status: 'in_execution', last_waiting_status: 'open', cancellation_reason: null },
          after: { status: 'completed', last_waiting_status: 'open', cancellation_reason: null },
        },
        visitTask: { id: 7, before: 'in_progress', after: 'completed' },
      } }] };
      if (sql.startsWith('SELECT field_visit_id')) return { rows: [] };
      if (sql.startsWith('SELECT status, source_context_type')) {
        return { rows: [{ status: 'open', source_context_type: 'collection_result', source_context_id: 12 }] };
      }
      if (sql.startsWith('SELECT 1 FROM visit_tasks')) return { rowCount: 0, rows: [] };
      if (sql.includes('SELECT r.id, r.execution_channel')) return { rows: [] };
      if (sql.startsWith('SELECT remaining_balance')) return { rows: [{ remaining_balance: '500' }] };
      if (sql.includes('SELECT other.visit_task_result_id')) return { rows: [] };
      if (sql.includes('SELECT c.id, c.status')) return { rows: [{ id: 2, status: 'completed' }] };
      if (sql.includes('FROM contract_payment_entries')) {
        assert.deepEqual(params, [12, 4, []]);
        return { rows: [] };
      }
      if (sql.includes("set_config('app.change_context'")) return { rows: [] };
      if (sql.startsWith('SELECT final_decision FROM visit_task_results')) return { rows: [{ final_decision: 'rescheduled' }] };
      if (/^\s*(INSERT|UPDATE)/.test(sql)) {
        writes.push({ sql, params });
        return { rows: [{ id: '100' }] };
      }
      assert.fail(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;

  const result = await reverseVisitInstallmentCollection(
    db, 8, { resultId: 12, visitTaskId: 7, authorizeBranch: () => true }, 'تأجيل خاطئ', 1,
  );

  assert.deepEqual(result.refundEntryIds, []);
  assert.equal(result.openTaskStatus, 'in_execution');
  // No money rows and no contract reopened.
  assert.equal(writes.some(write => /contract_payment_entries|financial_movements|branch_fx_differences|UPDATE contracts/.test(write.sql)), false);
  // The follow-up the result created is cancelled; the visit line waits for a new result.
  assert.ok(writes.some(write => write.sql.includes("cancellation_reason = 'collection_reversed'") && write.params[0] === 9));
  assert.ok(writes.some(write => /^\s*UPDATE visit_tasks/.test(write.sql) && write.params[0] === 7 && write.params[1] === 'in_progress'));
  // The result stops counting, tied to its revert operation.
  const stamp = writes.find(write => write.sql.includes('SET reverted_at = clock_timestamp()'));
  assert.deepEqual(stamp?.params, [12, 1, 'تأجيل خاطئ', 100]);
  const reverted = writes.find(write => write.sql.includes("'result_reverted'"));
  assert.match(String(reverted?.params[3]), /نتيجة بلا دفعة/);
});
