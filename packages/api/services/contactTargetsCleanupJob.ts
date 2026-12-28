// Daily planning-cycle finalization.
// The timer and manual endpoint intentionally call the same transactional
// service so contact targets, task lists, bridge links and assigned tasks can
// never be closed by divergent workflows.

import { getSystemSettingTime } from './systemSettings.js';
import { closeExpiredPlanningDayCycles } from './planningDayCycle.js';
import { advancePlanningClose, damascusClock, initialPlanningCloseState, settlePlanningClose } from './planningCloseSchedule.js';
import { runInJobContext } from '../auditContext.js';
import { logger } from '../logger.js';

let timer: NodeJS.Timeout | null = null;
let state = initialPlanningCloseState();
let running = false;

/**
 * Close complete planning cycles. At the configured end-of-day minute the
 * current planning day is included; the catch-up at boot and on each new day
 * only closes older days.
 */
export async function runContactTargetsCleanupOnce(
  includeCurrentDate = false,
  today?: string,
): Promise<{ closed: number; cyclesClosed: number; failed: number }> {
  const result = await closeExpiredPlanningDayCycles(includeCurrentDate, today);
  return {
    closed: result.contactTargetsClosed,
    cyclesClosed: result.cyclesClosed,
    failed: result.failed,
  };
}

// Each pass runs under its own job id, carried by every log line it writes.
const tick = () => runInJobContext('contactTargetsCleanup', runTick);

async function runTick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const cleanupTime = await getSystemSettingTime('contact_target_cleanup_time', '22:00');
    const clock = damascusClock();
    state = advancePlanningClose(state, clock.date, clock.time, cleanupTime.slice(0, 5));
    const scope = state.pending;
    if (!scope) return;

    let succeeded = false;
    try {
      // The day this tick saw: at 23:59 the query must not land on the next one.
      const result = await runContactTargetsCleanupOnce(scope === 'full', clock.date);
      succeeded = result.failed === 0;
      if (scope === 'full' || result.cyclesClosed > 0 || result.failed > 0) {
        logger.info({ scope, ...result }, 'Planning close finished');
      }
    } catch (err) {
      logger.error({ err, scope }, 'Planning close failed');
    }
    state = settlePlanningClose(state, succeeded);
    if (!succeeded && !state.pending) {
      logger.error({ scope }, 'Planning close given up until the next day');
    }
  } catch (err) {
    console.error('[contactTargetsCleanupJob] tick failed', err);
  } finally {
    running = false;
  }
}

export function startContactTargetsCleanupJob(): void {
  if (timer) return;
  state = initialPlanningCloseState();
  timer = setInterval(() => { void tick(); }, 60_000);
  console.log('[contactTargetsCleanupJob] started (60s tick)');
  // The first tick closes what earlier days left open.
  void tick();
}

export function stopContactTargetsCleanupJob(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
