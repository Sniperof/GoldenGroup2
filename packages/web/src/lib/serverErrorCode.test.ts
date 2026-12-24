import assert from 'node:assert/strict';
import test from 'node:test';
import { rethrowWithServerCode } from './serverErrorCode';

function apiError(status: number, payload: unknown) {
  return Object.assign(new Error(String((payload as any)?.error ?? 'x')), { status, payload, requestId: null });
}

test('the server code is readable as error.code, so a location decision can open its dialog', () => {
  const error = apiError(409, { error: 'device_location_decision_required', message: null, details: { registeredGeoUnitId: 2569 } });
  assert.throws(() => rethrowWithServerCode(error), (thrown: any) => {
    assert.equal(thrown.code, 'device_location_decision_required');
    assert.deepEqual(thrown.details, { registeredGeoUnitId: 2569 });
    return true;
  });
});

test("the server's Arabic message replaces the bare code in the text", () => {
  const error = apiError(400, { error: 'periodic_maintenance_ineligible', message: 'الجهاز غير فعال.', details: { reason: 'device_not_active' } });
  assert.throws(() => rethrowWithServerCode(error), (thrown: any) => {
    assert.equal(thrown.message, 'الجهاز غير فعال.');
    assert.equal(thrown.code, 'periodic_maintenance_ineligible');
    return true;
  });
});

test('an error without a server payload is rethrown unchanged', () => {
  const error = new Error('network down');
  assert.throws(() => rethrowWithServerCode(error), (thrown: any) => thrown === error && thrown.code === undefined);
});
