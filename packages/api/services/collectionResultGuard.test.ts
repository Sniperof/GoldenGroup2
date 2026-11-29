import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { applyInstallmentCollectionResult } from './visitTaskResultReflection.js';

test('a recorded collection blocks another save before any installment or financial write', async () => {
  const db = {
    async query(sql: string) {
      if (sql.includes('FOR UPDATE OF ot') && !sql.includes('JOIN field_visits')) {
        return { rows: [{ id: 8 }] };
      }
      if (sql.includes('JOIN field_visits')) {
        return { rows: [{ task_type: 'installment_collection', installment_id: 3 }] };
      }
      if (sql.includes('SELECT s.reversed_at')) {
        return { rows: [{ reversed_at: null }] };
      }
      assert.fail(`Unexpected query after finding an existing result: ${sql}`);
    },
  } as unknown as PoolClient;

  await assert.rejects(
    applyInstallmentCollectionResult(7, { final_decision: 'paid_full' }, 42, db),
    { name: 'ResultValidationError', status: 409 },
  );
});
