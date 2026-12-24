import assert from 'node:assert/strict';
import test from 'node:test';
import { currentDeviceParts, sortPartEvents, type DevicePartEvent } from './deviceParts';

const event = (id: number, extra: Partial<DevicePartEvent>): DevicePartEvent => ({
  id, openTaskId: null, taskType: null, sparePartId: null, partNameSnapshot: null, partCodeSnapshot: null, maintenanceType: null,
  quantity: 1, lineTotal: 0, eventType: 'replaced', eventDate: null, notes: null, createdAt: null, ...extra,
});

test('each part shows its last event, and a removed part is no longer on the device', () => {
  const events = [
    event(1, { sparePartId: 5, eventType: 'installed', eventDate: '2026-01-01' }),
    event(2, { sparePartId: 5, createdAt: '2026-06-01T10:00:00Z' }),
    event(3, { partNameSnapshot: 'حنفية', eventType: 'installed', eventDate: '2026-02-01' }),
    event(4, { partNameSnapshot: 'حنفية', eventType: 'removed', eventDate: '2026-03-01' }),
  ];
  assert.deepEqual(currentDeviceParts(events).map(e => e.id), [2]);
  assert.deepEqual(sortPartEvents(events).map(e => e.id), [2, 4, 3, 1]);
});
