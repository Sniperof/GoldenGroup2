import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveContractWriteStatus } from './contractLifecycle.js';

test('contract create/edit cannot activate a contract from client input', () => {
  assert.equal(deriveContractWriteStatus('active'), 'draft');
  assert.equal(deriveContractWriteStatus('draft'), 'draft');
  assert.equal(deriveContractWriteStatus(undefined), 'draft');
  assert.equal(deriveContractWriteStatus(null), 'draft');
});

test('contract create/edit cannot reach a terminal state from client input', () => {
  // discarded = /reject (contracts.close), cancelled = /cancel on an active
  // contract, completed = financial settlement. None is a plain write.
  assert.equal(deriveContractWriteStatus('cancelled'), 'draft');
  assert.equal(deriveContractWriteStatus('completed'), 'draft');
  assert.equal(deriveContractWriteStatus('discarded'), 'draft');
});
