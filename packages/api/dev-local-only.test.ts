import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isLocalDatabase } from './dev-local-only.js';

test('the account-reset scripts accept only a database on this machine', () => {
  assert.equal(isLocalDatabase('postgresql://u:p@localhost:5432/x'), true);
  assert.equal(isLocalDatabase('postgresql://u:p@127.0.0.1/x'), true);
  for (const url of [
    undefined, '', 'nonsense', 'postgresql://u:p@db:5432/golden_crm', 'postgresql://u:p@10.0.0.5/x',
    'postgresql://u:p@localhost.example.com/x', 'postgresql://u:p@localhost/x?host=10.0.0.5',
  ]) {
    assert.equal(isLocalDatabase(url), false, String(url));
  }
});

test('no script ships an account password, and each reset script is guarded before it connects', () => {
  for (const name of ['dev-purge-roles-users.ts', 'dev-reset-auth-users.ts', 'dev-reset-single-superadmin.ts', 'seed-superadmin.ts']) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /PASSWORD\w*\s*=\s*['"`][^'"`]*[a-z]/, `${name} holds a password`);
    if (!name.startsWith('dev-')) continue;
    const guard = source.indexOf('assertLocalDevelopment(DATABASE_URL)');
    assert.ok(guard > 0 && guard < source.indexOf('pool.connect()'), `${name} is not guarded`);
  }
});
