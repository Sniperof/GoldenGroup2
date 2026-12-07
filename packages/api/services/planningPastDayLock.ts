// Planning past-day lock (planning stage 2, decided 2026-11-23).
//
// A day's team schedule and route assignments are a plan for executing that
// day. Once the day has passed (Damascus calendar), saving them is rejected:
// a save re-runs syncAssignedTasks, which would assign open tasks to a day
// that is already over and leave them stranded as `assigned`. Reading stays
// allowed; historical corrections belong to the visit record, not the plan.
// The planning-day close cycle already locks CLOSED days; this also covers a
// past day whose close never ran.

export const PAST_DAY_LOCKED = 'PAST_DAY_LOCKED';

export function todayInDamascus(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Damascus',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const byType = new Map(parts.map(part => [part.type, part.value]));
  return `${byType.get('year')}-${byType.get('month')}-${byType.get('day')}`;
}

/** A real calendar day (YYYY-MM-DD): Date.parse rolls 2026-02-30 over to March, so round-trip it. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** True when `date` (YYYY-MM-DD) is before today in Damascus. */
export function isPastPlanningDay(date: string, now: Date = new Date()): boolean {
  return date < todayInDamascus(now);
}

export const PAST_DAY_LOCKED_RESPONSE = {
  error: 'لا يمكن تعديل خطة يوم مضى. يمكن عرضها فقط.',
  code: PAST_DAY_LOCKED,
} as const;
