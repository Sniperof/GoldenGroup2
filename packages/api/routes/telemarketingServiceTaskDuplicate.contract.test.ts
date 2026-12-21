import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('./telemarketing.ts', import.meta.url), 'utf8');
const start = source.indexOf("router.post('/service-tasks'");
const route = source.slice(start, source.indexOf('\nrouter.', start + 10));

test('a telemarketing service task follows the one-active-task rule of the direct create route', () => {
  assert.ok(start > 0, 'service-tasks route not found');
  assert.match(route, /allow_multiple AS "allowMultiple"/);
  assert.match(route, /findActiveSameTypeTask\(dbClient, Number\(clientId\), String\(taskType\)\)/);
  assert.match(route, /code: 'ACTIVE_SAME_TYPE_TASK'/);
});

test('the check runs inside the transaction, under a client lock, before the insert', () => {
  const lock = route.indexOf("SELECT id FROM clients WHERE id = $1 FOR UPDATE");
  const check = route.indexOf('findActiveSameTypeTask(dbClient');
  const insert = route.indexOf('INSERT INTO open_tasks');
  assert.ok(route.indexOf("dbClient.query('BEGIN')") < lock, 'lock after BEGIN');
  assert.ok(lock < check && check < insert, 'lock, then check, then insert');
});
