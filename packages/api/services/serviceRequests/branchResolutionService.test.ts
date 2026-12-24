import assert from 'node:assert/strict';
import test from 'node:test';
import { pickNearestBranch, resolveBranchForServiceGeoUnit } from './branchResolutionService.js';

function db(rows: Array<{ branchId: number; branchName: string; containsPlace?: boolean; coverageLevel?: number | null }>) {
  return {
    async query() {
      return { rows };
    },
  } as any;
}

test('returns no_coverage without rejecting the geography', async () => {
  const result = await resolveBranchForServiceGeoUnit(1234, db([]));

  assert.equal(result.status, 'no_coverage');
  assert.equal(result.branchId, null);
  assert.equal(result.geoUnitId, 1234);
});

test('resolves one matching branch and marks multiple matches ambiguous', async () => {
  const resolved = await resolveBranchForServiceGeoUnit(1234, db([{ branchId: 7, branchName: 'فرع دمشق' }]));
  const ambiguous = await resolveBranchForServiceGeoUnit(1234, db([
    { branchId: 7, branchName: 'فرع دمشق' },
    { branchId: 8, branchName: 'فرع حمص' },
  ]));

  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.branchId, 7);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.branchId, null);
});

test('the branch covering the place itself beats one covering only its governorate', async () => {
  const result = await resolveBranchForServiceGeoUnit(2861, db([
    { branchId: 1002, branchName: 'طرطوس', containsPlace: true, coverageLevel: 3 },
    { branchId: 1007, branchName: 'إدارة مركزية', containsPlace: true, coverageLevel: 1 },
  ] as any));
  assert.equal(result.status, 'resolved');
  assert.equal(result.branchId, 1002);
  assert.equal(result.candidates.length, 2, 'every touching branch stays a candidate');
});

test("a tie at the same depth goes to the employee's branch only when it is one of them", async () => {
  const tied = [
    { branchId: 7, branchName: 'أ', containsPlace: true, coverageLevel: 2 },
    { branchId: 8, branchName: 'ب', containsPlace: true, coverageLevel: 2 },
  ] as any;
  assert.equal((await resolveBranchForServiceGeoUnit(1, db(tied), { preferBranchId: 8 })).branchId, 8);
  const other = await resolveBranchForServiceGeoUnit(1, db(tied), { preferBranchId: 9 });
  assert.equal(other.status, 'ambiguous');
  assert.equal((await resolveBranchForServiceGeoUnit(1, db(tied))).status, 'ambiguous');
});

test('a branch covering only part of the place loses to one covering all of it', () => {
  const picked = pickNearestBranch([
    { branchId: 7, branchName: 'أ', containsPlace: false, coverageLevel: null },
    { branchId: 8, branchName: 'ب', containsPlace: true, coverageLevel: 1 },
  ]);
  assert.deepEqual(picked, { branchId: 8, by: 'nearest' });
});
