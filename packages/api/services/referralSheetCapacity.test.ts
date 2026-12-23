import test from 'node:test';
import assert from 'node:assert/strict';
import { assertReferralSheetHasRoom, setVisitSheetTarget } from './referralSheetCapacity.js';

const db = (sheet: any, total = 0) => ({
  query: async (sql: string) => ({ rows: sql.includes('COUNT(*)') ? [{ total }] : sheet ? [sheet] : [] }),
});
const sheet = (over: any = {}) => ({ status: 'New', target: 3, fieldVisitId: 9, ...over });

test('a name fits below the target count', async () => {
  await assertReferralSheetHasRoom(db(sheet(), 2), 1);
});

test('a full sheet refuses another name, and so does one already over', async () => {
  for (const total of [3, 5]) {
    await assert.rejects(assertReferralSheetHasRoom(db(sheet(), total), 1), { status: 409, code: 'candidate_referral_sheet_full' });
  }
});

test('a visit sheet without a count takes no names', async () => {
  await assert.rejects(assertReferralSheetHasRoom(db(sheet({ target: 0 })), 1), { code: 'candidate_referral_sheet_no_target' });
});

test('a manual sheet is never limited, with or without a count', async () => {
  for (const target of [0, 3]) await assertReferralSheetHasRoom(db(sheet({ target, fieldVisitId: null }), 50), 1);
});

test('the count of a visit sheet is fixed from the first name', async () => {
  await assert.rejects(setVisitSheetTarget(db(sheet({ id: 4 }), 1), 9, 10), { status: 409, code: 'visit_referral_sheet_target_locked' });
  await assert.rejects(setVisitSheetTarget(db(null), 9, 10), { status: 404 });
  assert.equal((await setVisitSheetTarget(db(sheet({ id: 4 }), 0), 9, 10)).id, 4);
});

test('closed and missing sheets are refused', async () => {
  await assert.rejects(assertReferralSheetHasRoom(db(sheet({ status: 'Completed' })), 1), { code: 'candidate_referral_sheet_closed' });
  await assert.rejects(assertReferralSheetHasRoom(db(null), 1), { status: 400 });
});
