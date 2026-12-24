import assert from 'node:assert/strict';
import test from 'node:test';
import { withRequesterAsReferrer } from './createService.js';

const base = {
  channel: 'phone',
  requestType: 'periodic_maintenance',
  requesterClientId: 1106429,
  beneficiaryClientId: 10,
  problemDescription: 'x',
} as any;

test('a staff request for another client makes the requester its intermediary', () => {
  assert.equal(withRequesterAsReferrer(base).referrerClientId, 1106429);
  assert.equal(withRequesterAsReferrer({ ...base, channel: 'client_detail_button', requestType: 'emergency_maintenance' }).referrerClientId, 1106429);
});

test('no intermediary is added when it does not apply', () => {
  const cases: Array<[string, any]> = [
    ['request for self', { ...base, beneficiaryClientId: 1106429 }],
    ['mobile app keeps its own choice', { ...base, channel: 'mobile_app' }],
    ['golden warranty has no intermediary', { ...base, requestType: 'golden_warranty' }],
    ['name nomination', { ...base, requestType: 'name_nomination' }],
    ['beneficiary not a client', { ...base, beneficiaryClientId: null, beneficiaryCandidateId: 5 }],
  ];
  for (const [name, input] of cases) {
    assert.equal(withRequesterAsReferrer(input).referrerClientId ?? null, null, name);
  }
});

test('an intermediary named by the staff surface is kept', () => {
  assert.equal(withRequesterAsReferrer({ ...base, referrerClientId: 77 }).referrerClientId, 77);
  const external = withRequesterAsReferrer({ ...base, referrerExternal: { name: 'x' } });
  assert.equal(external.referrerClientId ?? null, null);
});
