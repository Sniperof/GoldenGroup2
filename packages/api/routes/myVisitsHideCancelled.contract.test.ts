import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('./fieldVisits.ts', import.meta.url), 'utf8');

test('my visits never lists a cancelled visit', () => {
  const start = source.indexOf("router.get('/my-visits'");
  assert.ok(start > 0, 'my-visits route not found');
  const route = source.slice(start, source.indexOf('router.', start + 10));
  assert.match(route, /AND fv\.status <> 'cancelled'/);
});
