// The device's part events (device_installed_parts) and what they leave on it.

export interface DevicePartEvent {
  id: number;
  openTaskId: number | null;
  taskType: string | null;
  sparePartId: number | null;
  partNameSnapshot: string | null;
  partCodeSnapshot: string | null;
  maintenanceType: string | null;
  quantity: number | null;
  lineTotal: number | string | null;
  eventType: string;
  eventDate: string | null;
  notes: string | null;
  createdAt: string | null;
}

/** Maintenance rows carry no event date: the day they were recorded stands in. */
export function partEventDate(event: DevicePartEvent): string {
  return event.eventDate ?? event.createdAt ?? '';
}

export function sortPartEvents(events: DevicePartEvent[]): DevicePartEvent[] {
  const time = (event: DevicePartEvent) => new Date(partEventDate(event)).getTime() || 0;
  return [...events].sort((a, b) => time(b) - time(a) || b.id - a.id);
}

/** The last event of each part, without the parts whose last event is a removal. */
export function currentDeviceParts(events: DevicePartEvent[]): DevicePartEvent[] {
  const last = new Map<string, DevicePartEvent>();
  for (const event of sortPartEvents(events)) {
    const key = event.sparePartId != null ? `id:${event.sparePartId}` : `name:${(event.partNameSnapshot ?? '').trim()}`;
    if (!last.has(key)) last.set(key, event);
  }
  return [...last.values()].filter(event => event.eventType !== 'removed');
}
