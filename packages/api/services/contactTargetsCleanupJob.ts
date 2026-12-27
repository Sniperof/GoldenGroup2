// Daily planning-cycle finalization.
// The timer and manual endpoint intentionally call the same transactional
// service so contact targets, task lists, bridge links and assigned tasks can
// never be closed by divergent workflows.

import { getSystemSettingTime } from './systemSettings.js';
import { closeExpiredPlanningDayCycles } from './planningDayCycle.js';
import { advancePlanningClose, initialPlanningCloseState, settlePlanningClose } from './planningCloseSchedule.js';
import { runInJobContext } from '../auditContext.js';
import { logger } from '../logger.js';

let timer: NodeJS.Timeout | null = null;
let state = initialPlanningCloseState();
let running = false;

function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function currentHhMm(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Close complete planning cycles. At the configured end-of-day minute the
 * current planning day is included; the catch-up at boot and on each new day
 * only closes older days.
 */
export async function runContactTargetsCleanupOnce(
  includeCurrentDate = false,
): Promise<{ closed: number; cyclesClosed: number; failed: number }> {
  const result = await closeExpiredPlanningDayCycles(includeCurrentDate);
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
    state = advancePlanningClose(state, todayLocal(), currentHhMm(), cleanupTime.slice(0, 5));
    const scope = state.pending;
    if (!scope) return;

    let succeeded = false;
    try {
      const result = scope === 'full'
        ? await runContactTargetsCleanupOnce(true)
        : await runContactTargetsCleanupOnce(false);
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
