import type { PoolClient } from 'pg';

export class FollowUpDateError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** A real 'YYYY-MM-DD' day, or an error the user can read. */
export function parseFollowUpDate(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new FollowUpDateError('موعد المتابعة غير صالح', 400);
  }
  return text;
}

/**
 * Sets or changes the follow-up date of a task that waits for follow-up
 * (task-detail-page.md §3.1). Runs inside the caller's transaction.
 * The time belonged to the old day, so it is cleared with it; the log keeps both.
 */
export async function setFollowUpDate(
  db: PoolClient,
  taskId: number,
  date: string,
  actor: { userId: number | null; role: string | null },
  canEdit: (branchId: number) => boolean,
): Promise<void> {
  const { rows: [task] } = await db.query(
    `SELECT branch_id, status, expected_date::text AS expected_date, expected_time::text AS expected_time,
            $2::date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Damascus')::date AS is_past
       FROM open_tasks WHERE id = $1 FOR UPDATE`,
    [taskId, date],
  );
  if (!task) throw new FollowUpDateError('المهمة غير موجودة', 404);
  if (!canEdit(task.branch_id)) throw new FollowUpDateError('ليس لديك صلاحية الوصول لهذه المهمة', 403);
  if (task.status !== 'needs_follow_up') {
    throw new FollowUpDateError('تغيّرت حالة المهمة ولم تعد بحاجة متابعة. حدّث الصفحة.', 409);
  }
  if (task.is_past) throw new FollowUpDateError('اختر تاريخ اليوم أو بعده', 400);
  if (task.expected_date === date) return;

  await db.query(
    'UPDATE open_tasks SET expected_date = $2::date, expected_time = NULL, updated_at = NOW() WHERE id = $1',
    [taskId, date],
  );
  const previous = [task.expected_date, task.expected_time?.slice(0, 5)].filter(Boolean).join(' ') || null;
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, context)
     VALUES ($1, 'rescheduled', $2, $3, $4, $5, 'follow_up_date')`,
    [taskId, actor.userId, actor.role, previous, date],
  );
}
