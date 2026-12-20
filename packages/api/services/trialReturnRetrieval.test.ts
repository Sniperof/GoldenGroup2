import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertCanRecordSuccessfulDeviceTaskResult,
  DeviceTaskEligibilityError,
  retrievableDeviceStatuses,
} from './deviceTaskEligibilityGuard.js';

// DEF-049: «سحب الجهاز» on a trial contract creates a trial_return retrieval
// directly, with the device still at the customer. Its result must be
// recordable without a prior disconnection; other retrievals keep the rule.

/** A db stub: the device row, and no successful disconnection on record. */
function stubDb(deviceStatus: string) {
  return {
    query: async (sql: string) => {
      if (/FROM installed_devices/.test(sql)) return { rows: [{ id: 1, status: deviceStatus }] };
      return { rows: [] };
    },
  } as any;
}

const retrieval = (purpose: string | null) => ({
  taskType: 'device_retrieval' as const,
  installedDeviceId: 1,
  finalDecision: 'retrieved_successfully',
  retrievalPurpose: purpose,
});

test('trial return: a device at the customer is retrieved without a prior disconnection', async () => {
  for (const status of ['active', 'installed', 'faulty', 'out_of_service']) {
    await assert.doesNotReject(assertCanRecordSuccessfulDeviceTaskResult(stubDb(status), retrieval('trial_return')), status);
  }
});

test('trial return: a device no longer at the customer is refused, with an Arabic status name', async () => {
  await assert.rejects(
    assertCanRecordSuccessfulDeviceTaskResult(stubDb('in_workshop'), retrieval('trial_return')),
    (err: any) => err instanceof DeviceTaskEligibilityError && /«في الورشة»/.test(err.message),
  );
});

test('maintenance / replacement retrieval still needs out_of_service and a disconnection', async () => {
  await assert.rejects(
    assertCanRecordSuccessfulDeviceTaskResult(stubDb('active'), retrieval('maintenance')),
    DeviceTaskEligibilityError,
  );
  await assert.rejects(
    assertCanRecordSuccessfulDeviceTaskResult(stubDb('out_of_service'), retrieval('replacement')),
    /قبل وجود مهمة فك ناجحة/,
  );
});

test('the applier gate follows the task purpose', () => {
  assert.deepEqual([...retrievableDeviceStatuses('trial_return')], ['active', 'installed', 'faulty', 'out_of_service']);
  assert.deepEqual([...retrievableDeviceStatuses('maintenance')], ['out_of_service']);
  assert.deepEqual([...retrievableDeviceStatuses(null)], ['out_of_service']);

  const reflection = readFileSync(new URL('./visitTaskResultReflection.ts', import.meta.url), 'utf8');
  const applier = reflection.slice(reflection.indexOf('export async function applyDeviceRetrievalResult'));
  assert.match(applier, /retrievableDeviceStatuses\(vt\.retrieval_purpose\)\.includes\(String\(vt\.device_status\)\)/);
  assert.match(applier, /retrievalPurpose: shape\.retrievalPurpose,/);
  assert.doesNotMatch(applier.slice(0, 3000), /حالته out_of_service/);
});
