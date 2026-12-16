import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthContext } from '@golden-crm/shared';
import { canRecordOfficeCollection, canRecordOfficeTaskResult, canReverseOfficeCollection } from './officeCollectionPolicy.js';

const branchGrant = { permission: 'collections.record_office', scope: 'BRANCH' as const };
const actor = (patch: Partial<AuthContext> = {}): AuthContext => ({
  userId: 21, roleId: 5, isSuperAdmin: false,
  actingBranchId: 9, allowedBranchIds: [9], grants: [branchGrant], ...patch,
});

test('office collection needs a BRANCH grant and the task must match the selected assigned branch', () => {
  assert.equal(canRecordOfficeCollection(actor(), 9), true);
  assert.equal(canRecordOfficeCollection(actor({ grants: [] }), 9), false);
  assert.equal(canRecordOfficeCollection(actor({ grants: [{ ...branchGrant, scope: 'GLOBAL' }] }), 9), false);
  assert.equal(canRecordOfficeCollection(actor({ grants: [{ ...branchGrant, scope: 'ASSIGNED' }] }), 9), false);
  assert.equal(canRecordOfficeCollection(actor({ allowedBranchIds: [] }), 9), false);
  assert.equal(canRecordOfficeCollection(actor({ allowedBranchIds: [9, 4], actingBranchId: 4 }), 9), false);
  assert.equal(canRecordOfficeCollection(actor({ allowedBranchIds: [9, 4], actingBranchId: null }), 9), false);
});

test('super admin still acts in an assigned office branch and recording is separate from reversal', () => {
  assert.equal(canRecordOfficeCollection(actor({ isSuperAdmin: true, grants: [] }), 9), true);
  assert.equal(canRecordOfficeCollection(actor({ isSuperAdmin: true, grants: [], allowedBranchIds: [4] }), 9), false);
  assert.equal(canReverseOfficeCollection(actor(), 9), false);
  assert.equal(canReverseOfficeCollection(actor({ grants: [{ permission: 'collections.reverse', scope: 'BRANCH' }] }), 9), true);
  assert.equal(canReverseOfficeCollection(actor({ grants: [{ permission: 'collections.reverse', scope: 'GLOBAL' }] }), 4), false);
});

test('office task results use their own BRANCH key, separate from office collection', () => {
  const resultGrant = { permission: 'tasks.results.record_office', scope: 'BRANCH' as const };
  assert.equal(canRecordOfficeTaskResult(actor({ grants: [resultGrant] }), 9), true);
  assert.equal(canRecordOfficeTaskResult(actor(), 9), false);
  assert.equal(canRecordOfficeCollection(actor({ grants: [resultGrant] }), 9), false);
  assert.equal(canRecordOfficeTaskResult(actor({ grants: [{ ...resultGrant, scope: 'GLOBAL' }] }), 9), false);
  assert.equal(canRecordOfficeTaskResult(actor({ grants: [{ permission: 'tasks.results.record', scope: 'BRANCH' }] }), 9), false);
  assert.equal(canRecordOfficeTaskResult(actor({ grants: [resultGrant], allowedBranchIds: [9, 4], actingBranchId: 4 }), 9), false);
});
