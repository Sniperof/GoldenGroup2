// One-off correction (2026-12-28): tasks migrated in the middle of planning.
//
// They arrived as in_scheduling, scheduled, in_execution or ended for a team and
// a day of the old system, but without a call list, a visit or a planning cycle.
// Plan close never sees them and planning reads only waiting and assigned tasks,
// so no plan can take them.
//
// Each one goes back to its waiting status with the same column changes as
// closePlanningDayCycle. The database trigger writes the task log.
//
// Stage 1 (default) leaves out devices with no periodic done in the last five
// years: the branches review those first. --include-dormant releases them too.
//
// Dry run by default, in a read-only session. --apply writes a journal, and
// --undo <journal> restores the tasks nobody has touched since.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { PoolClient } from 'pg';
import pool from '../packages/api/db.js';

const IN_PROGRESS = `('in_scheduling','scheduled','waiting_execution','in_execution','ended')`;
/** Same reach as the planning window: a periodic due later is not work to release. */
const PLANNING_WINDOW_DAYS = 10;
const DORMANT_YEARS = 5;
const BATCH = 100;
const REASON = 'تصحيح بيانات منقولة: مهمة عالقة في تخطيط قديم بلا قائمة اتصال ولا زيارة';

export type StuckVerdict = 'ready' | 'contact_booked' | 'customer_inactive' | 'device_not_active'
  | 'served_recently' | 'visit_near_planned_day' | 'dormant';

export interface StuckTask {
  taskId: number; clientId: number; clientName: string; branchName: string; taskType: string;
  status: string; plannedFor: string | null; teamKey: string | null; dueDate: string | null; verdict: StuckVerdict;
}

export async function findStuck(
  db: Pick<PoolClient, 'query'>, ids: number[] | null = null, includeDormant = false,
): Promise<StuckTask[]> {
  const { rows } = await db.query(
    `WITH stuck AS MATERIALIZED (
       SELECT ot.* FROM open_tasks ot
        WHERE ot.status IN ${IN_PROGRESS}
          AND ($1::int[] IS NULL OR ot.id = ANY($1))
          AND (ot.assigned_for_date IS NULL OR ot.assigned_for_date < CURRENT_DATE)
          AND NOT EXISTS (SELECT 1 FROM visit_tasks v JOIN field_visits f ON f.id = v.field_visit_id
                           WHERE v.source_open_task_id = ot.id AND v.status <> 'cancelled'
                             AND f.status IN ('scheduled','in_progress','ended'))
          AND NOT EXISTS (SELECT 1 FROM contact_target_open_tasks l JOIN contact_targets ct ON ct.id = l.contact_target_id
                           WHERE l.open_task_id = ot.id AND ct.status IN ('new','queued','in_call_list','contacted'))
          -- The nightly close releases the tasks of a plan that is still open.
          AND NOT EXISTS (SELECT 1 FROM planning_day_cycles p
                           WHERE p.branch_id = ot.branch_id AND p.planning_date = ot.assigned_for_date
                             AND p.team_key = ot.assigned_team_key AND p.status <> 'closed')
     ), last_done AS (
       -- New visits carry no device of their own; the source task holds it.
       SELECT COALESCE(vt.device_id, src.device_id) AS device_id, MAX(fv.scheduled_date) AS day
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN visit_task_results r ON r.visit_task_id = vt.id AND r.reverted_at IS NULL AND r.final_decision = 'performed'
         LEFT JOIN open_tasks src ON src.id = vt.source_open_task_id
        WHERE vt.task_type = 'periodic_maintenance' AND fv.scheduled_date <= CURRENT_DATE
        GROUP BY 1
     )
     SELECT s.id AS "taskId", s.client_id AS "clientId", c.name AS "clientName", b.name AS "branchName",
            s.task_type AS "taskType", s.status, s.assigned_for_date::date::text AS "plannedFor",
            s.assigned_team_key AS "teamKey", s.due_date::date::text AS "dueDate",
            CASE
              WHEN EXISTS (SELECT 1 FROM contact_target_open_tasks l JOIN contact_targets ct ON ct.id = l.contact_target_id
                            WHERE l.open_task_id = s.id AND ct.status = 'booked') THEN 'contact_booked'
              WHEN c.id IS NULL OR c.is_active IS FALSE OR c.deleted_at IS NOT NULL THEN 'customer_inactive'
              WHEN s.device_id IS NOT NULL AND d.status IS DISTINCT FROM 'active' THEN 'device_not_active'
              WHEN s.task_type = 'periodic_maintenance' AND l.day
                 + COALESCE(NULLIF(p.interval_days_snapshot, 0),
                     NULLIF(FLOOR(d.warranty_months * 30.0 / NULLIF(d.warranty_visits, 0)), 0), 180)::int
                 > CURRENT_DATE + ${PLANNING_WINDOW_DAYS} THEN 'served_recently'
              -- A visit around the planned day with no task link may be this very work.
              WHEN EXISTS (SELECT 1 FROM field_visits f
                            WHERE f.client_id = s.client_id AND f.status <> 'cancelled'
                              AND f.scheduled_date >= s.assigned_for_date - 5
                              AND (NOT EXISTS (SELECT 1 FROM visit_tasks v WHERE v.field_visit_id = f.id)
                                OR EXISTS (SELECT 1 FROM visit_tasks v WHERE v.field_visit_id = f.id
                                            AND v.source_open_task_id IS NULL AND v.task_type = s.task_type
                                            AND v.status <> 'cancelled'))) THEN 'visit_near_planned_day'
              WHEN NOT $2::boolean AND s.task_type = 'periodic_maintenance'
               AND (l.day IS NULL OR l.day <= CURRENT_DATE - INTERVAL '${DORMANT_YEARS} years') THEN 'dormant'
              ELSE 'ready'
            END AS verdict
       FROM stuck s
       LEFT JOIN clients c ON c.id = s.client_id
       LEFT JOIN branches b ON b.id = s.branch_id
       LEFT JOIN installed_devices d ON d.id = s.device_id
       LEFT JOIN open_task_periodic_payload p ON p.open_task_id = s.id
       LEFT JOIN last_done l ON l.device_id = s.device_id
      ORDER BY s.id`,
    [ids, includeDormant],
  );
  return rows.map((r: any) => ({ ...r, taskId: Number(r.taskId), clientId: Number(r.clientId) }));
}

export interface ReleaseEntry {
  taskId: number; newStatus: string; releasedAt: string;
  before: { status: string; teamKey: string | null; forDate: string | null; assignedAt: string | null; scopeId: string | null };
}

const context = (db: PoolClient, reason: string) => db.query(
  `SELECT set_config('app.change_context', 'data_correction', true), set_config('app.change_reason', $1, true)`, [reason]);

/** Releases what is still stuck among these ids, inside the caller's transaction. */
export async function releaseBatch(db: PoolClient, ids: number[], includeDormant = false): Promise<ReleaseEntry[]> {
  await context(db, REASON);
  const { rows: held } = await db.query(
    'SELECT id FROM open_tasks WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE SKIP LOCKED', [ids]);
  // Judged again under the lock: staff may have worked on them meanwhile.
  const ready = (await findStuck(db, held.map((r: any) => Number(r.id)), includeDormant))
    .filter(t => t.verdict === 'ready').map(t => t.taskId);
  if (ready.length === 0) return [];
  const { rows } = await db.query(
    `UPDATE open_tasks ot
        SET status = COALESCE(NULLIF(ot.last_waiting_status, ''), 'open'),
            assigned_team_key = NULL, assigned_for_date = NULL, assigned_at = NULL, assigned_scope_id = NULL,
            updated_at = NOW()
       FROM (SELECT id, status, assigned_team_key, assigned_for_date, assigned_at, assigned_scope_id
               FROM open_tasks WHERE id = ANY($1::int[])) old
      WHERE ot.id = old.id
      RETURNING ot.id, ot.status AS new_status, ot.updated_at::text AS released_at, old.status,
                old.assigned_team_key, old.assigned_for_date::text AS for_date,
                old.assigned_at::text AS assigned_at, old.assigned_scope_id::text AS scope_id`, [ready]);
  return rows.map((r: any) => ({
    taskId: Number(r.id), newStatus: r.new_status, releasedAt: r.released_at,
    before: { status: r.status, teamKey: r.assigned_team_key, forDate: r.for_date, assignedAt: r.assigned_at, scopeId: r.scope_id },
  }));
}

/** Restores one task, only while nobody has changed it since the release. */
export async function undoRelease(db: PoolClient, e: ReleaseEntry): Promise<void> {
  await context(db, 'تراجع عن تحرير مهمة عالقة');
  const back = await db.query(
    `UPDATE open_tasks
        SET status = $2, assigned_team_key = $3, assigned_for_date = $4::date, assigned_at = $5::timestamptz,
            assigned_scope_id = $6, updated_at = NOW()
      WHERE id = $1 AND status = $7 AND assigned_team_key IS NULL AND updated_at = $8::timestamptz`,
    [e.taskId, e.before.status, e.before.teamKey, e.before.forDate, e.before.assignedAt, e.before.scopeId,
      e.newStatus, e.releasedAt]);
  if (back.rowCount !== 1) throw new Error('task_changed');
}

async function inTransaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL lock_timeout = '5s'`);
    // A dropped connection must not leave its locks behind.
    await db.query(`SET LOCAL idle_in_transaction_session_timeout = '30s'`);
    const out = await work(db);
    await db.query('COMMIT');
    return out;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? '' : null;
};
const tally = (values: string[]) => values.reduce<Record<string, number>>(
  (acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const includeDormant = process.argv.includes('--include-dormant');
  const undoFile = arg('--undo');
  const { rows: [target] } = await pool.query('SELECT current_database() AS db');
  if ((apply || undoFile) && arg('--confirm-db') !== target.db) throw new Error(`writing needs --confirm-db ${target.db}`);

  if (undoFile) {
    const entries = fs.readFileSync(undoFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as ReleaseEntry);
    const results: string[] = [];
    for (const e of entries) {
      try { await inTransaction(db => undoRelease(db, e)); results.push('restored'); }
      catch (err) { results.push((err as Error).message); }
    }
    console.log('UNDO', target.db, tally(results));
    return;
  }

  const db = await pool.connect();
  let all: StuckTask[];
  try {
    await db.query('BEGIN READ ONLY');
    all = await findStuck(db, null, includeDormant);
    await db.query('ROLLBACK');
  } finally { db.release(); }
  console.log(`${apply ? 'APPLY' : 'DRY RUN, nothing is written'} on ${target.db}: ${all.length} task(s)`, tally(all.map(t => t.verdict)));
  const out = arg('--out');
  if (out) fs.writeFileSync(out, JSON.stringify(all));
  if (!apply) return;

  const journal = arg('--journal');
  if (!journal) throw new Error('--apply needs --journal <new file>');
  const fd = fs.openSync(path.resolve(journal), 'wx');
  const ids = all.filter(t => t.verdict === 'ready').map(t => t.taskId).slice(0, Number(arg('--limit') ?? 0) || undefined);
  let released = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    released += await inTransaction(async (tx) => {
      const entries = await releaseBatch(tx, ids.slice(i, i + BATCH), includeDormant);
      // Written before the commit: undo refuses an entry whose commit failed.
      for (const e of entries) fs.writeSync(fd, `${JSON.stringify(e)}\n`);
      return entries.length;
    });
  }
  fs.closeSync(fd);
  console.log('RESULT', { released, skipped: ids.length - released });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error((err as Error).message); process.exitCode = 1; }).finally(() => pool.end());
}
