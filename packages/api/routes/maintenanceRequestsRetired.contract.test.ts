import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const route = readFileSync(new URL('./maintenanceRequests.ts', import.meta.url), 'utf8');
const webApi = readFileSync(new URL('../../web/src/lib/api.ts', import.meta.url), 'utf8');

// The legacy maintenance_requests API had no permission check and no branch
// scope; it is retired. Nothing may read or write the table through it again.
test('legacy maintenance requests API answers 410 on every method and never queries the table', () => {
  assert.match(route, /router\.all\(\['\/', '\/:id'\]/);
  assert.match(route, /res\.status\(410\)/);
  assert.doesNotMatch(route, /router\.(get|post|put|patch|delete)\(/);
  assert.doesNotMatch(route, /pool\.query|maintenance_requests\s+(WHERE|ORDER|SET|\()/);
});

test('web client no longer exposes the legacy maintenance requests API', () => {
  assert.doesNotMatch(webApi, /['`]\/maintenance-requests/);
});
