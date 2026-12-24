import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { AuthContext, ScopeType } from '@golden-crm/shared';
import pool from '../db.js';
import { ACCOUNT_PROTECTED_ERROR, canManageAccount } from '../services/roleAssignmentGuard.js';
import { canEditCallLog } from './callLogPolicy.js';
import { canReachApplication } from './jobApplicationPolicy.js';

const actor = (grants: Record<string, ScopeType>, extra: Partial<AuthContext> = {}): AuthContext => ({
  userId: 7, roleId: 3, isSuperAdmin: false, allowedBranchIds: [1], actingBranchId: 1,
  grants: Object.entries(grants).map(([permission, scope]) => ({ permission, scope })),
  ...extra,
});

test('a call is edited only within the scope of the key that opens it', () => {
  const branch = actor({ 'clients.call_log.edit': 'BRANCH' });
  assert.equal(canEditCallLog(branch, { branchId: 1, callerId: 9 }), true);
  assert.equal(canEditCallLog(branch, { branchId: 2, callerId: 7 }), false);
  assert.equal(canEditCallLog(branch, { branchId: null, callerId: 7 }), false);

  const own = actor({ 'telemarketing.calls.create': 'ASSIGNED' });
  assert.equal(canEditCallLog(own, { branchId: 1, callerId: 7 }), true);
  assert.equal(canEditCallLog(own, { branchId: 1, callerId: 9 }), false);
  assert.equal(canEditCallLog(own, { branchId: 1, callerId: null }), false);

  assert.equal(canEditCallLog(actor({ 'clients.call_log.edit': 'GLOBAL' }), { branchId: 2, callerId: 9 }), true);
  assert.equal(canEditCallLog(actor({ 'clients.call_log.view': 'GLOBAL' }), { branchId: 1, callerId: 7 }), false);
});

test('an application is reached only within the scope of the permission', () => {
  for (const key of ['jobs.applications.resolve_escalation', 'jobs.applications.view_audit_logs']) {
    assert.equal(canReachApplication(actor({ [key]: 'BRANCH' }), key, 1), true);
    assert.equal(canReachApplication(actor({ [key]: 'BRANCH' }), key, 2), false);
    assert.equal(canReachApplication(actor({ [key]: 'BRANCH' }), key, null), false);
    assert.equal(canReachApplication(actor({ [key]: 'GLOBAL' }), key, 2), true);
  }
});

test('an account more powerful than the actor is out of reach, even without changing its role', async t => {
  // Role 10 is operational (no sensitive grants), role 20 manages all roles.
  t.mock.method(pool, 'query', async (_sql: string, params: unknown[]) => ({
    rows: params[0] === 20 ? [{ permission: 'admin.roles.manage', scope: 'GLOBAL' }] : [],
  }));
  const manager = actor({ 'admin.roles.users.manage': 'BRANCH' });
  const account = (roleId: number | null, extra = {}) => ({ id: 50, roleId, isSuperAdmin: false, ...extra });

  assert.equal(await canManageAccount(manager, account(10)), true);
  assert.equal(await canManageAccount(manager, account(20)), false);
  assert.equal(await canManageAccount(manager, account(10, { isSuperAdmin: true })), false);
  assert.equal(await canManageAccount(manager, account(20, { id: manager.userId })), true);
  assert.equal(await canManageAccount(actor({ 'admin.roles.manage': 'GLOBAL' }), account(20)), true);
  assert.equal(await canManageAccount(actor({}, { isSuperAdmin: true }), account(20, { isSuperAdmin: true })), true);
});

test('the endpoints ask before they write', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(read('../routes/customerCalls.ts'), /canEditCallLog\(req\.authContext!, callRows\[0\]\)[\s\S]*UPDATE customer_call_logs/);
  assert.match(read('../routes/adminApplications.ts'), /assertAppScope\([^)]*'jobs\.applications\.resolve_escalation'\)[\s\S]*is_escalated = FALSE/);
  assert.match(read('../routes/adminApplications.ts'), /assertAppScope\([^)]*'jobs\.applications\.view_audit_logs'\)[\s\S]*FROM audit_logs/);
  assert.match(read('../routes/employees.ts'), /canManageAccount\(authContext, account\)[\s\S]*await saveEmployeeSystemAccount/);
  assert.match(read('../routes/roles.ts'), /canManageAccount\(authContext[\s\S]*UPDATE hr_users SET/);
  assert.match(read('../trpc/routers/roles.ts'), /canManageAccount\(ctx\.authContext[\s\S]*UPDATE hr_users SET/);
  assert.ok(ACCOUNT_PROTECTED_ERROR);
});
