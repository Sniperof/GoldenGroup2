// When the nightly plan close must run. Kept apart from the job so that it can
// be tested without a clock or a database.
//
// 'full'  closes every plan up to and including today: the configured time has
//         just been reached.
// 'older' closes plans of past days only: at boot and once each new day, so a
//         run missed because of a restart is made up a few hours later at most.

import { todayInDamascus } from './planningPastDayLock.js';

export type PlanningCloseScope = 'full' | 'older';

export interface PlanningCloseState {
  /** The previous tick; null before the first one. */
  last: { date: string; time: string } | null;
  pending: PlanningCloseScope | null;
  failures: number;
}

/** The setting is a Damascus hour; the production server's own clock is UTC. */
export function damascusClock(now: Date = new Date()): { date: string; time: string } {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Damascus', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
  return { date: todayInDamascus(now), time };
}

export const MAX_CLOSE_ATTEMPTS = 5;

export const initialPlanningCloseState = (): PlanningCloseState => ({ last: null, pending: 'older', failures: 0 });

/**
 * `now` and `closeTime` are HH:MM in Damascus (see damascusClock). The close is due when the
 * configured time falls between two ticks, not only when a tick lands on that
 * exact minute. Moving the setting to an hour already past closes nothing today.
 */
export function advancePlanningClose(
  state: PlanningCloseState, date: string, now: string, closeTime: string,
): PlanningCloseState {
  const last = { date, time: now };
  if (!state.last) return { ...state, last };
  const newDay = state.last.date !== date;
  if (now >= closeTime && (newDay || state.last.time < closeTime)) return { last, pending: 'full', failures: 0 };
  if (newDay) return { last, pending: 'older', failures: 0 };
  return { ...state, last };
}

/** A failed run is tried again on the next ticks, then left for the next day. */
export function settlePlanningClose(state: PlanningCloseState, succeeded: boolean): PlanningCloseState {
  if (succeeded) return { ...state, pending: null, failures: 0 };
  const failures = state.failures + 1;
  return failures >= MAX_CLOSE_ATTEMPTS
    ? { ...state, pending: null, failures: 0 }
    : { ...state, failures };
}
