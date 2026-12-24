import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementHasEnded, firstPeriodicNotice, maintenancePlanLabel, todayYmd } from './serviceAgreement';

test('an active agreement past its end date is shown as ended and can be renewed', () => {
  assert.equal(agreementHasEnded({ status: 'active', endDate: '2026-11-30' }, '2026-12-23'), true);
  assert.equal(agreementHasEnded({ status: 'active', endDate: '2026-12-23' }, '2026-12-23'), false);
  assert.equal(agreementHasEnded({ status: 'active', endDate: null }, '2026-12-23'), false);
  assert.equal(agreementHasEnded({ status: 'cancelled', endDate: '2026-11-30' }, '2026-12-23'), false);
});

test('today is the local day', () => {
  assert.equal(todayYmd(new Date(2026, 0, 5, 0, 30)), '2026-01-05');
});

test('plan label and first-visit notice', () => {
  assert.equal(maintenancePlanLabel({ maintenancePlan: 'quarterly' }), 'كل 3 أشهر');
  assert.equal(maintenancePlanLabel({ maintenancePlan: null, visitsCount: 4 }), 'حسب عدد الزيارات');
  assert.equal(firstPeriodicNotice({ createdTaskId: 5, skippedReason: null }), '');
  assert.equal(firstPeriodicNotice(null), '');
  assert.match(firstPeriodicNotice({ createdTaskId: null, skippedReason: 'has_periodic_history' }), /دوريات سابقة/);
});
