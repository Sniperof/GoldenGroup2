import assert from 'node:assert/strict';
import test from 'node:test';
import { branchMembership, worksInBranch } from './worksInBranch';

test('a person is offered in their primary and extra branches only', () => {
  const both = branchMembership({ branch_id: 1, branch_ids: [1, 3] });
  assert.deepEqual([1, 2, 3].map(id => worksInBranch(both, id)), [true, false, true]);
  assert.equal(worksInBranch(branchMembership({ branchId: 1 }), 2), false);
  assert.equal(worksInBranch(branchMembership({}), 2), true);
});
