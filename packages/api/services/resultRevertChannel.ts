// ============================================================
// resultRevertChannel.ts — the parts of a result revert that depend on where
// the result was recorded (DEC-023 D1/D4, DEC-027 §3)
// ============================================================
// Every journal-driven revert service serves both channels:
//   * office: the caller passes the result id; the task branch must be the
//     client's branch; the window counts from the result (checked inside);
//   * field_visit: the caller (services/visitResultRevert.ts) has already
//     locked the visit, checked edit_results on the visit branch and the
//     window from field_visits.completed_at. The task goes back to the state it
//     had before the result and STAYS in the visit, waiting for a new result
//     (D4: a task that existed before the visit and was pulled into it).
// ============================================================

import type { PoolClient } from 'pg';

export interface ResultRevertTarget {
  resultId: number;
  /** The caller's subject policy, evaluated with the locked task's branch. */
  authorizeBranch: (branchId: number) => boolean;
  /** Present when the result was recorded in a visit (DEC-023). */
  visitTaskId?: number;
}

type Queryable = Pick<PoolClient, 'query'>;

export const isVisitRevert = (target: ResultRevertTarget) => target.visitTaskId != null;

/** Channel filter parameters for the target query: `$channel`, `$visitTaskId`. */
export function revertChannelParams(target: ResultRevertTarget): [string, number | null] {
  return isVisitRevert(target) ? ['field_visit', Number(target.visitTaskId)] : ['office', null];
}

/** The journal was written by the same channel and the same visit attempt. */
export function journalMatchesTarget(effects: { visitTask?: unknown } | null | undefined, target: ResultRevertTarget) {
  if (!effects) return false;
  if (!isVisitRevert(target)) return effects.visitTask === null;
  const visitTask = effects.visitTask as { id?: number } | null | undefined;
  return Number(visitTask?.id) === Number(target.visitTaskId);
}

/**
 * D3: the task was not taken into another execution after this result.
 * Office: any open booking, or one made after the result. Visit: a later
 * attempt in another visit.
 */
export async function findLaterAttempt(
  db: Queryable, openTaskId: number, target: ResultRevertTarget, resultCreatedAt: unknown,
): Promise<{ field_visit_id: number } | null> {
  const { rows: [later] } = isVisitRevert(target)
    ? await db.query(
      `SELECT vt.field_visit_id FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.source_open_task_id = $1 AND vt.id > $2
          AND vt.status <> 'cancelled' AND fv.status <> 'cancelled'
        ORDER BY vt.id LIMIT 1`,
      [openTaskId, target.visitTaskId],
    )
    : await db.query(
      `SELECT vt.field_visit_id FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.source_open_task_id = $1 AND vt.status <> 'cancelled' AND fv.status <> 'cancelled'
          AND (fv.status IN ('scheduled', 'in_progress', 'ended') OR vt.created_at >= $2)
        ORDER BY vt.id LIMIT 1`,
      [openTaskId, resultCreatedAt],
    );
  return later ?? null;
}

/**
 * The status the open task returns to. An office result that detached a
 * booking returns to the waiting queue (the slot may be gone); every other
 * result returns to the status it found.
 */
export function restoredTaskStatus(effects: { openTask: { before: Record<string, any> }; detachedBooking?: unknown }) {
  const previous = effects.openTask.before;
  return effects.detachedBooking
    ? (previous.last_waiting_status === 'needs_follow_up' ? 'needs_follow_up' : 'open')
    : String(previous.status);
}

/** D4: the visit attempt waits for a new result in the same visit. */
export async function restoreVisitAttempt(
  db: Queryable,
  openTaskId: number,
  effects: { visitTask?: unknown; openTask?: { before?: Record<string, any> | null } },
  target: ResultRevertTarget,
) {
  if (!isVisitRevert(target)) return;
  // A visit result may also have moved the date (rescheduled, follow-up).
  const taskBefore = effects.openTask?.before ?? {};
  if ('expected_date' in taskBefore || 'expected_time' in taskBefore) {
    await db.query(
      `UPDATE open_tasks
          SET expected_date = CASE WHEN $2 THEN $3::date ELSE expected_date END,
              expected_time = CASE WHEN $4 THEN $5 ELSE expected_time END
        WHERE id = $1`,
      [openTaskId, 'expected_date' in taskBefore, taskBefore.expected_date ?? null,
       'expected_time' in taskBefore, taskBefore.expected_time ?? null],
    );
  }
  const before = (effects.visitTask as { before?: string } | null)?.before;
  await db.query(
    `UPDATE visit_tasks SET status = $2, updated_at = NOW() WHERE id = $1`,
    [target.visitTaskId, before && before !== 'completed' && before !== 'cancelled' ? before : 'in_progress'],
  );
}

/**
 * D4: a task this result created. In a visit revert, if it waits in the SAME
 * visit with no active result it leaves the visit with the revert (its visit
 * attempt is cancelled); a result recorded on it, or an attempt in another
 * visit, blocks the revert. Office reverts are blocked by any attempt.
 */
export async function inspectCreatedTask(
  db: Queryable, taskId: number, target: ResultRevertTarget,
): Promise<{ attemptIds: number[]; blocker: { visitId: number; sameVisit: boolean; hasResult: boolean } | null }> {
  const { rows } = await db.query(
    `SELECT vt.id, vt.field_visit_id,
            EXISTS (SELECT 1 FROM visit_task_results r
                     WHERE r.visit_task_id = vt.id AND r.reverted_at IS NULL) AS has_result,
            (SELECT own.field_visit_id FROM visit_tasks own WHERE own.id = $2) AS own_visit_id
       FROM visit_tasks vt
      WHERE vt.source_open_task_id = $1 AND vt.status <> 'cancelled'
      ORDER BY vt.id
      FOR UPDATE OF vt`,
    [taskId, target.visitTaskId ?? null],
  );
  const blocking = rows.find((row: any) => !isVisitRevert(target) || row.has_result
    || Number(row.field_visit_id) !== Number(row.own_visit_id));
  return {
    attemptIds: rows.map((row: any) => Number(row.id)),
    blocker: blocking ? {
      visitId: Number(blocking.field_visit_id),
      sameVisit: Number(blocking.field_visit_id) === Number(blocking.own_visit_id),
      hasResult: Boolean(blocking.has_result),
    } : null,
  };
}

export function createdTaskBlockerMessage(
  label: string, taskId: number, blocker: { visitId: number; sameVisit: boolean; hasResult: boolean },
) {
  return blocker.sameVisit && blocker.hasResult
    ? `سُجّلت نتيجة ${label} #${taskId} في هذه الزيارة — تراجع عنها أولاً`
    : `لا يمكن التراجع لأن ${label} #${taskId} دخلت الزيارة #${blocker.visitId}`;
}

/** Statuses a created task may hold and still be cancelled by the revert. */
export const RELEASABLE_CREATED_TASK_STATUSES = ['open', 'needs_follow_up', 'scheduled', 'in_execution'];

export async function cancelCreatedTaskAttempts(db: Queryable, attemptIds: number[]) {
  if (attemptIds.length === 0) return;
  await db.query(
    `UPDATE visit_tasks SET status = 'cancelled', updated_at = NOW() WHERE id = ANY($1::bigint[])`,
    [attemptIds],
  );
}

/**
 * DEC-023 D3 (general rule): a result recorded after this one — in another
 * visit or from the office (inside the same visit the chain decides, D1/D2) —
 * on the same device, contract or installment is built on it. The revert is
 * refused until that result is reverted first, and the blocker is named.
 * Results reverted earlier in the same chain are already stamped, so they
 * never block their own chain.
 */
export async function findLaterDependentResult(
  db: Queryable, openTaskId: number, resultId: number, target: ResultRevertTarget,
): Promise<{ resultId: number; label: string; visitId: number | null; channel: string } | null> {
  const { rows: [later] } = await db.query(
    `SELECT r.id, r.execution_channel, vt.field_visit_id,
            COALESCE(ttc.arabic_label, other.task_type) AS label
       FROM open_tasks mine
       JOIN visit_task_results r ON r.id <> $2 AND r.reverted_at IS NULL
       LEFT JOIN visit_tasks vt ON vt.id = r.visit_task_id
       JOIN open_tasks other ON other.id = COALESCE(r.open_task_id, vt.source_open_task_id)
       LEFT JOIN task_type_config ttc ON ttc.task_type = other.task_type
      WHERE mine.id = $1
        AND ($3::bigint IS NULL OR vt.field_visit_id IS DISTINCT FROM
             (SELECT own.field_visit_id FROM visit_tasks own WHERE own.id = $3))
        AND (r.created_at, r.id) > ((SELECT created_at FROM visit_task_results WHERE id = $2), $2::bigint)
        AND (other.id = mine.id
          OR (mine.device_id IS NOT NULL AND other.device_id = mine.device_id)
          OR (mine.contract_id IS NOT NULL AND other.contract_id = mine.contract_id)
          OR (mine.installment_id IS NOT NULL AND other.installment_id = mine.installment_id)
          OR (mine.maintenance_installment_id IS NOT NULL AND other.maintenance_installment_id = mine.maintenance_installment_id)
          OR (mine.warranty_installment_id IS NOT NULL AND other.warranty_installment_id = mine.warranty_installment_id))
      ORDER BY r.created_at, r.id
      LIMIT 1`,
    [openTaskId, resultId, target.visitTaskId ?? null],
  );
  return later ? {
    resultId: Number(later.id),
    label: String(later.label),
    visitId: later.field_visit_id == null ? null : Number(later.field_visit_id),
    channel: String(later.execution_channel),
  } : null;
}

export function laterDependentResultMessage(later: { label: string; visitId: number | null; channel: string }) {
  const where = later.visitId != null ? `في الزيارة #${later.visitId}`
    : later.channel === 'customer_self' ? 'من الزبون نفسه' : 'من المكتب';
  return `لا يمكن التراجع: «${later.label}» نُفّذت ${where} بعد هذه النتيجة، على الجهاز أو العقد أو القسط نفسه — تراجع عنها أولاً`;
}
