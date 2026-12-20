import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTeamCapability, type CapabilityFacts } from './teamCapability.js';

type Row = Partial<CapabilityFacts> & { id: number; clientId: number; taskType: string };
const facts = (r: Row): CapabilityFacts => ({
  clientId: r.clientId,
  zoneId: r.zoneId ?? 100,
  taskType: r.taskType,
  committedToTeam: r.committedToTeam ?? false,
  excluded: r.excluded ?? false,
});
const ids = (rows: Row[]) => rows.map(r => r.id);

const COLLECTION = ['installment_collection', 'gift_delivery'];
const STANDARD = ['installment_collection', 'gift_delivery', 'periodic_maintenance', 'device_demo', 'emergency_maintenance'];
const EMERGENCY = ['emergency_maintenance'];

test('D6: a team takes a grain only when it can do every task in it', () => {
  const rows: Row[] = [
    { id: 1, clientId: 7, taskType: 'installment_collection' },              // Ahmad: clean
    { id: 2, clientId: 8, taskType: 'installment_collection' },              // Omar: mixed
    { id: 3, clientId: 8, taskType: 'periodic_maintenance' },
  ];
  const collection = applyTeamCapability(rows, COLLECTION, facts);
  assert.deepEqual(ids(collection.kept), [1]);
  assert.deepEqual(collection.blockedGrains, [{ clientId: 8, zoneId: 100, blockingTaskTypes: ['periodic_maintenance'] }]);

  const standard = applyTeamCapability(rows, STANDARD, facts);
  assert.deepEqual(ids(standard.kept), [1, 2, 3]);
  assert.deepEqual(standard.blockedGrains, []);
});

test('the grain is per location: the same client elsewhere is a separate grain', () => {
  const rows: Row[] = [
    { id: 1, clientId: 8, zoneId: 100, taskType: 'installment_collection' },
    { id: 2, clientId: 8, zoneId: 200, taskType: 'periodic_maintenance' },
  ];
  assert.deepEqual(ids(applyTeamCapability(rows, COLLECTION, facts).kept), [1]);
});

test('DEF-044 (D7 cancelled): emergency maintenance is an ordinary grain task', () => {
  const rows: Row[] = [
    { id: 1, clientId: 9, taskType: 'installment_collection' },
    { id: 2, clientId: 9, taskType: 'emergency_maintenance' },
  ];
  // A collection team cannot do the emergency task, so the whole grain is left.
  const collection = applyTeamCapability(rows, COLLECTION, facts);
  assert.deepEqual(ids(collection.kept), []);
  assert.deepEqual(collection.blockedGrains, [{ clientId: 9, zoneId: 100, blockingTaskTypes: ['emergency_maintenance'] }]);
  // The emergency team cannot do the collection, so it does not take the grain either.
  const emergency = applyTeamCapability(rows, EMERGENCY, facts);
  assert.deepEqual(ids(emergency.kept), []);
  assert.deepEqual(emergency.blockedGrains, [{ clientId: 9, zoneId: 100, blockingTaskTypes: ['installment_collection'] }]);
  // A team that can do both takes the whole grain.
  assert.deepEqual(ids(applyTeamCapability(rows, STANDARD, facts).kept), [1, 2]);
});

test('DEF-044: the emergency team takes a grain whose only task is emergency maintenance', () => {
  const rows: Row[] = [
    { id: 1, clientId: 4, taskType: 'emergency_maintenance' },
    { id: 2, clientId: 4, taskType: 'emergency_maintenance', zoneId: 200 },
  ];
  assert.deepEqual(ids(applyTeamCapability(rows, EMERGENCY, facts).kept), [1, 2]);
});

test('emergency team takes only emergency maintenance, and only a grain it can do whole', () => {
  const rows: Row[] = [
    { id: 1, clientId: 1, taskType: 'device_demo' },
    { id: 2, clientId: 2, taskType: 'emergency_maintenance' },
    { id: 3, clientId: 2, taskType: 'periodic_maintenance' },
    { id: 4, clientId: 3, taskType: 'emergency_maintenance' },
  ];
  // Client 2 also has periodic maintenance, so its grain goes to a team that can do both.
  assert.deepEqual(ids(applyTeamCapability(rows, EMERGENCY, facts).kept), [4]);
  assert.deepEqual(ids(applyTeamCapability(rows, STANDARD, facts).kept), [1, 2, 3, 4]);
});

test('excluded tasks never block; committed tasks are always kept', () => {
  const rows: Row[] = [
    { id: 1, clientId: 8, taskType: 'installment_collection' },
    { id: 2, clientId: 8, taskType: 'periodic_maintenance', excluded: true },
    { id: 3, clientId: 5, taskType: 'device_demo', committedToTeam: true },
  ];
  assert.deepEqual(ids(applyTeamCapability(rows, COLLECTION, facts).kept), [1, 3]);
});
