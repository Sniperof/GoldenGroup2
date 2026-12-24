import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVICE_TASK_CONFIG, DEVICE_TASK_GROUPS, creationOptionsFor, deviceTaskState, type DeviceTaskType } from './deviceTaskCreation';

const ALL = DEVICE_TASK_GROUPS.flatMap(group => group.types);
const available = (device: any, tasks: any[] = []) =>
  ALL.filter(type => deviceTaskState(type, { id: 1, contractId: 5, ...device }, tasks, true).kind === 'available');

test('every task type sits in exactly one group', () => {
  assert.deepEqual([...ALL].sort(), Object.keys(DEVICE_TASK_CONFIG).sort());
  assert.equal(new Set(ALL).size, ALL.length);
});

test('the types offered follow the device status', () => {
  assert.deepEqual(available({ status: 'active' }), ['emergency_maintenance', 'periodic_maintenance', 'device_checkup', 'device_disconnection']);
  assert.deepEqual(available({ status: 'pending_delivery' }), ['device_delivery']);
  assert.deepEqual(available({ status: 'delivered' }), ['device_checkup', 'device_installation']);
  assert.deepEqual(available({ status: 'contract_cancelled' }), []);
});

test('pickup and transfer need a successful disconnection of this device', () => {
  const done = { id: 9, deviceId: 1, taskType: 'device_disconnection', status: 'completed', lastAttempt: { finalDecision: 'disconnected_successfully' } };
  assert.deepEqual(available({ status: 'out_of_service' }), []);
  assert.deepEqual(available({ status: 'out_of_service' }, [done]), ['device_retrieval', 'device_transfer']);
  assert.deepEqual(available({ status: 'out_of_service' }, [{ ...done, deviceId: 2 }]), []);
});

test('an open task of the same type is linked instead of offered again', () => {
  const open = { id: 77, deviceId: 1, taskType: 'device_checkup', status: 'scheduled' };
  assert.deepEqual(deviceTaskState('device_checkup', { id: 1, status: 'active' }, [open], true), { kind: 'open', taskId: 77 });
});

test('unavailable types explain why in Arabic, without status codes', () => {
  for (const status of ['active', 'pending_delivery', 'delivered', 'installed', 'out_of_service', 'in_workshop', 'retrieved']) {
    for (const type of ALL as DeviceTaskType[]) {
      const state = deviceTaskState(type, { id: 1, status }, [], true);
      if (state.kind === 'unavailable') assert.doesNotMatch(state.reason, /[a-z]/i);
    }
  }
  const denied = deviceTaskState('device_checkup', { id: 1, status: 'active' }, [], false);
  assert.equal(denied.kind, 'unavailable');
});

test('reasons are narrowed to the purpose, or all kept when none matches', () => {
  const items = DEVICE_TASK_CONFIG.device_retrieval.fallbackReasons;
  assert.deepEqual(creationOptionsFor('device_retrieval_maintenance', items).map(i => i.value), ['سحب الجهاز للصيانة']);
  assert.equal(creationOptionsFor('unknown', items).length, items.length);
});
