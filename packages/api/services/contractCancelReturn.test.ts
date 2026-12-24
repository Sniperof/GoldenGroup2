import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEVICE_AT_CUSTOMER_STATUSES,
  isDeviceAtCustomer,
  openContractCancelReturnRetrieval,
} from './contractCancelReturn.js';
import {
  assertCanRecordSuccessfulDeviceTaskResult,
  DeviceTaskEligibilityError,
  retrievableDeviceStatuses,
} from './deviceTaskEligibilityGuard.js';

// Cancelling a contract with the device at the customer opens a retrieval that
// returns the device to the company (04a cancellation matrix), like a trial's.

test('only a device at the customer gets a return retrieval', () => {
  assert.deepEqual([...DEVICE_AT_CUSTOMER_STATUSES], ['delivered', 'installed', 'active', 'faulty', 'out_of_service']);
  for (const status of ['registered', 'pending_delivery', 'delivery_suspended', 'in_workshop', 'ready', 'retrieved', 'contract_cancelled', null]) {
    assert.equal(isDeviceAtCustomer(status), false, String(status));
  }
});

function recordingDb(openRetrieval: boolean) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (/SELECT id FROM open_tasks/.test(sql)) return { rows: openRetrieval ? [{ id: 9 }] : [] };
      if (/INSERT INTO open_tasks/.test(sql)) return { rows: [{ id: 77 }] };
      return { rows: [] };
    },
  };
}

test('the cancel opens one system retrieval with the fixed return purpose', async () => {
  const db = recordingDb(false);
  const snapshots: unknown[][] = [];
  const id = await openContractCancelReturnRetrieval(
    db as any,
    { contractId: 5, deviceId: 6, clientId: 7, branchId: 8, dueDate: '2026-12-23' },
    async (...args) => { snapshots.push(args.slice(1)); },
  );
  assert.equal(id, 77);
  const insert = db.calls.find((call) => /INSERT INTO open_tasks/.test(call.sql))!;
  assert.match(insert.sql, /'device_retrieval', 'service', 'device_retrieval_contract_cancelled'/);
  assert.match(insert.sql, /'contract_cancel_return', \$2\)/);
  assert.deepEqual(insert.params, [7, 8, '2026-12-23', 5, 6]);
  assert.deepEqual(snapshots, [[77, 7, 5, 6]]);
});

test('an open retrieval already on the device (a trial return) is not doubled', async () => {
  const db = recordingDb(true);
  const id = await openContractCancelReturnRetrieval(db as any, { contractId: 5, deviceId: 6, clientId: 7, branchId: 8 }, async () => {});
  assert.equal(id, null);
  assert.equal(db.calls.some((call) => /INSERT/.test(call.sql)), false);
});

function stubDb(deviceStatus: string) {
  return {
    query: async (sql: string) => {
      if (/FROM installed_devices/.test(sql)) return { rows: [{ id: 1, status: deviceStatus }] };
      return { rows: [] };
    },
  } as any;
}

test('the return is recorded on a cancelled-contract device without a prior disconnection', async () => {
  const retrieval = { taskType: 'device_retrieval' as const, installedDeviceId: 1, finalDecision: 'retrieved_successfully', retrievalPurpose: 'contract_cancel_return' };
  for (const status of ['contract_cancelled', 'out_of_service']) {
    await assert.doesNotReject(assertCanRecordSuccessfulDeviceTaskResult(stubDb(status), retrieval), status);
  }
  await assert.rejects(
    assertCanRecordSuccessfulDeviceTaskResult(stubDb('retrieved'), retrieval),
    (err: any) => err instanceof DeviceTaskEligibilityError && /عقد ملغى/.test(err.message),
  );
  assert.deepEqual([...retrievableDeviceStatuses('contract_cancel_return')], ['contract_cancelled', 'out_of_service']);
});

test('a disconnection is accepted on a cancelled-contract device', async () => {
  await assert.doesNotReject(assertCanRecordSuccessfulDeviceTaskResult(stubDb('contract_cancelled'), {
    taskType: 'device_disconnection', installedDeviceId: 1, finalDecision: 'disconnected_successfully',
  }));
});
