/**
 * DEF-050: the one-active-task rule for task types with allow_multiple = false.
 *
 * A same-type task of the client still counts as active when either:
 *   - its own status is still open (not completed / closed / cancelled), or
 *   - it has a result but the visit that holds it has not reached field end
 *     yet (the visit is still scheduled or in progress).
 *
 * The second case closes the gap that let a second device demo be created and
 * pulled into the same visit while the first one's visit was still running.
 * A visit counts as finished from «منتهية ميدانياً» on (ended, completed,
 * not_completed, closed) or when it is cancelled.
 */

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const DONE_TASK_STATUSES = ['completed', 'closed', 'cancelled'] as const;
export const FINISHED_VISIT_STATUSES = ['ended', 'completed', 'not_completed', 'closed', 'cancelled'] as const;

export type ActiveSameTypeTask = {
  id: number;
  status: string;
  /** Set when the task is done but its visit is still running. */
  openVisitId: number | null;
};

export const ACTIVE_SAME_TYPE_TASK_SQL = `
  SELECT ot.id, ot.status, open_visit.id AS open_visit_id
    FROM open_tasks ot
    LEFT JOIN LATERAL (
      SELECT fv.id
        FROM visit_tasks vt
        JOIN field_visits fv ON fv.id = vt.field_visit_id
       WHERE vt.source_open_task_id = ot.id
         AND fv.status NOT IN ('${FINISHED_VISIT_STATUSES.join("', '")}')
       ORDER BY vt.id DESC
       LIMIT 1
    ) open_visit ON TRUE
   WHERE ot.client_id = $1
     AND ot.task_type = $2
     AND (
       ot.status NOT IN ('${DONE_TASK_STATUSES.join("', '")}')
       OR (ot.status <> 'cancelled' AND open_visit.id IS NOT NULL)
     )
   ORDER BY ot.created_at DESC
   LIMIT 1`;

export async function findActiveSameTypeTask(
  db: Queryable,
  clientId: number,
  taskType: string,
): Promise<ActiveSameTypeTask | null> {
  const { rows } = await db.query(ACTIVE_SAME_TYPE_TASK_SQL, [clientId, taskType]);
  const row = rows[0];
  if (!row) return null;
  const done = (DONE_TASK_STATUSES as readonly string[]).includes(String(row.status));
  return {
    id: Number(row.id),
    status: String(row.status),
    openVisitId: done && row.open_visit_id != null ? Number(row.open_visit_id) : null,
  };
}

/** The refusal text for an active same-type task. */
export function activeSameTypeTaskMessage(active: ActiveSameTypeTask, base: string): string {
  return active.openVisitId != null
    ? `${base} — المهمة #${active.id} سُجّلت نتيجتها لكن زيارتها #${active.openVisitId} لم تنتهِ ميدانياً بعد`
    : base;
}
