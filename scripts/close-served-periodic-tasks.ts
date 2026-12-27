// One-off correction (2026-12-27): migrated periodic tasks still open although
// a migrated visit already performed the maintenance.
//
// The tasks were copied on 15 October from visits up to July; the visits of
// July–October arrived in December without a link to their task. The task kept
// its old due date, so planning took customers whose maintenance is not due.
//
// For each such device, in its own transaction:
//   1. the last performed visit is linked to the task;
//   2. the task is completed;
//   3. the application's own function creates the next periodic: visit date +
//      interval. Any other date rolls the device back;
//   4. the task leaves its call list, and a contact with nothing left to book
//      is closed.
//
// Dry run by default: one SELECT in a read-only session. --apply writes a
// journal, and --undo <journal> restores what nobody has touched since.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { PoolClient } from 'pg';
import pool from '../packages/api/db.js';
import { generateNextPeriodicMaintenanceTask } from '../packages/api/services/periodicMaintenanceTasks.js';

const FINAL = `('completed','closed','cancelled')`;
const OPEN_CONTACT = `('new','queued','in_call_list','contacted')`;
/** A next date closer than this is a normal call, not an early one. */
const EARLY_DAYS = 20;
const REASON = 'تصحيح بيانات منقولة: نُفذت الصيانة في زيارة سابقة لم تكن مربوطة بالمهمة';

export type Verdict =
  | 'ready' | 'booked_visit' | 'task_has_visits' | 'visit_linked_elsewhere' | 'close_visits'
  | 'later_visit_without_device' | 'device_not_active' | 'device_fields_incomplete'
  | 'no_service_basis' | 'contact_in_call' | 'not_migrated';

export interface Candidate {
  taskId: number; clientId: number; clientName: string; branchId: number; branchName: string;
  deviceId: number; status: string; dueDate: string; planDate: string | null;
  visitTaskId: number; visitId: number; visitDate: string; intervalDays: number; nextDue: string;
  verdict: Verdict;
}

export async function findCandidates(
  db: Pick<PoolClient, 'query'>, taskId: number | null = null,
): Promise<Candidate[]> {
  const { rows } = await db.query(
    `WITH performed AS MATERIALIZED (
       -- New visits carry no device of their own; the source task holds it.
       SELECT vt.id AS vt_id, vt.source_open_task_id AS src, vt.device_id AS own_device,
              COALESCE(vt.device_id, src.device_id) AS device_id,
              fv.id AS fv_id, fv.client_id, fv.scheduled_date AS day
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN visit_task_results r ON r.visit_task_id = vt.id
              AND r.reverted_at IS NULL AND r.final_decision = 'performed'
         LEFT JOIN open_tasks src ON src.id = vt.source_open_task_id
        WHERE vt.task_type = 'periodic_maintenance' AND fv.scheduled_date <= CURRENT_DATE
          -- One task needs only the visits of its device and its client.
          AND ($1::int IS NULL OR vt.id IN (
                SELECT v.id FROM visit_tasks v JOIN open_tasks o ON o.device_id = v.device_id WHERE o.id = $1
                UNION SELECT v.id FROM visit_tasks v JOIN open_tasks s ON s.id = v.source_open_task_id
                        JOIN open_tasks o ON o.device_id = s.device_id WHERE o.id = $1
                UNION SELECT v.id FROM visit_tasks v JOIN field_visits f ON f.id = v.field_visit_id
                        JOIN open_tasks o ON o.client_id = f.client_id WHERE o.id = $1))
     ), last_done AS MATERIALIZED (
       SELECT DISTINCT ON (device_id) * FROM performed
        WHERE device_id IS NOT NULL ORDER BY device_id, day DESC, vt_id DESC
     ), base AS (
       SELECT ot.*, l.vt_id, l.src, l.own_device, l.fv_id, l.day, d.status AS device_status,
              d.device_model_id, d.installation_address_text, d.installation_geo_unit_id,
              d.device_source, d.contract_id AS device_contract, d.customer_id,
              COALESCE(NULLIF(p.interval_days_snapshot, 0),
                NULLIF(FLOOR(d.warranty_months * 30.0 / NULLIF(d.warranty_visits, 0)), 0), 180)::int AS interval_days
         FROM open_tasks ot
         JOIN last_done l ON l.device_id = ot.device_id
         JOIN installed_devices d ON d.id = ot.device_id
         LEFT JOIN open_task_periodic_payload p ON p.open_task_id = ot.id
        WHERE ot.task_type = 'periodic_maintenance' AND ot.status NOT IN ${FINAL}
          AND ($1::int IS NULL OR ot.id = $1)
     )
     SELECT b.id AS "taskId", b.client_id AS "clientId", c.name AS "clientName",
            b.branch_id AS "branchId", br.name AS "branchName", b.device_id AS "deviceId",
            b.status, b.due_date::date::text AS "dueDate", b.assigned_for_date::date::text AS "planDate",
            b.vt_id AS "visitTaskId", b.fv_id AS "visitId", b.day::text AS "visitDate",
            b.interval_days AS "intervalDays", (b.day + b.interval_days)::text AS "nextDue",
            CASE
              WHEN EXISTS (SELECT 1 FROM visit_tasks v JOIN field_visits f ON f.id = v.field_visit_id
                            WHERE v.source_open_task_id = b.id AND v.status IN ('pending','in_progress')
                              AND f.status IN ('scheduled','in_progress','ended')) THEN 'booked_visit'
              -- Created here after the visit: closing it with that visit would be a false record.
              WHEN b.source_legacy_type IS DISTINCT FROM 'contract_periodic_task' THEN 'not_migrated'
              WHEN EXISTS (SELECT 1 FROM visit_tasks v WHERE v.source_open_task_id = b.id) THEN 'task_has_visits'
              WHEN b.src IS NOT NULL OR b.own_device IS NULL THEN 'visit_linked_elsewhere'
              WHEN EXISTS (SELECT 1 FROM performed x WHERE x.device_id = b.device_id
                            AND x.vt_id <> b.vt_id AND x.day > b.day - 30) THEN 'close_visits'
              WHEN EXISTS (SELECT 1 FROM performed x WHERE x.device_id IS NULL
                            AND x.client_id = b.client_id AND x.day > b.day) THEN 'later_visit_without_device'
              WHEN b.device_status <> 'active' THEN 'device_not_active'
              WHEN b.device_model_id IS NULL OR NULLIF(trim(b.installation_address_text), '') IS NULL
                OR NOT EXISTS (SELECT 1 FROM geo_units g WHERE g.id = b.installation_geo_unit_id
                                AND g.level IN (3,4) AND g.status = 'active') THEN 'device_fields_incomplete'
              WHEN (b.device_source = 'external' OR b.device_contract IS NULL)
               AND NOT EXISTS (SELECT 1 FROM service_agreements sa WHERE sa.installed_device_id = b.device_id
                                AND sa.status = 'active'
                                AND (sa.start_date IS NULL OR sa.start_date <= CURRENT_DATE)
                                AND (sa.end_date IS NULL OR sa.end_date >= CURRENT_DATE)) THEN 'no_service_basis'
              WHEN EXISTS (SELECT 1 FROM contact_target_open_tasks l
                             JOIN contact_targets ct ON ct.id = l.contact_target_id
                            WHERE l.open_task_id = b.id AND ct.status IN ${OPEN_CONTACT}
                              AND ct.locked_at > NOW() - INTERVAL '1 hour') THEN 'contact_in_call'
              ELSE 'ready'
            END AS verdict
       FROM base b
       LEFT JOIN clients c ON c.id = b.client_id
       LEFT JOIN branches br ON br.id = b.branch_id
      WHERE b.due_date::date < b.day + b.interval_days - ${EARLY_DAYS}
        AND b.day + b.interval_days > CURRENT_DATE + ${EARLY_DAYS}
      ORDER BY b.id`,
    [taskId],
  );
  return rows.map((r: any) => ({
    ...r, taskId: Number(r.taskId), clientId: Number(r.clientId), branchId: Number(r.branchId),
    deviceId: Number(r.deviceId), visitTaskId: Number(r.visitTaskId), visitId: Number(r.visitId),
    intervalDays: Number(r.intervalDays),
  }));
}

export interface JournalEntry {
  taskId: number; deviceId: number; previousStatus: string; visitTaskId: number; hadPayload: boolean;
  nextTaskId: number; nextDue: string;
  links: Array<{ id: number; status: string }>;
  contacts: Array<{ id: number; status: string; closingReason: string | null }>;
}

/** Corrects one task inside the caller's transaction; throws when anything differs from the plan. */
export async function correctOne(db: PoolClient, taskId: number): Promise<JournalEntry> {
  const { rows: [task] } = await db.query(
    `SELECT id, status, device_id FROM open_tasks WHERE id = $1 FOR UPDATE`, [taskId]);
  if (!task) throw new Error('task_not_found');
  await db.query('SELECT 1 FROM installed_devices WHERE id = $1 FOR UPDATE', [task.device_id]);
  // Everything is judged again under the lock: staff may have worked on it meanwhile.
  const [plan] = await findCandidates(db, taskId);
  if (!plan) throw new Error('no_longer_a_candidate');
  if (plan.verdict !== 'ready') throw new Error(plan.verdict);

  await db.query(`SELECT set_config('app.change_context', 'data_correction', true),
                         set_config('app.change_reason', $1, true)`, [`${REASON} (${plan.visitDate})`]);
  const hadPayload = (await db.query(
    'SELECT 1 FROM open_task_periodic_payload WHERE open_task_id = $1', [taskId])).rowCount! > 0;
  const linked = await db.query(
    `UPDATE visit_tasks SET source_open_task_id = $1, updated_at = NOW()
      WHERE id = $2 AND source_open_task_id IS NULL AND device_id = $3`,
    [taskId, plan.visitTaskId, plan.deviceId]);
  if (linked.rowCount !== 1) throw new Error('visit_link_failed');
  await db.query(`UPDATE open_tasks SET status = 'completed' WHERE id = $1`, [taskId]);

  const next = await generateNextPeriodicMaintenanceTask(db, taskId, null);
  if (!next.createdTaskId) throw new Error(next.skippedReason ?? 'next_not_created');
  const { rows: [made] } = await db.query(
    'SELECT due_date::date::text AS due FROM open_tasks WHERE id = $1', [next.createdTaskId]);
  if (made.due !== plan.nextDue) throw new Error(`next_date_mismatch ${made.due} <> ${plan.nextDue}`);

  const { rows: links } = await db.query(
    `UPDATE contact_target_open_tasks l SET link_status = 'closed', updated_at = NOW()
       FROM (SELECT x.id, x.link_status FROM contact_target_open_tasks x
               JOIN contact_targets ct ON ct.id = x.contact_target_id
              WHERE x.open_task_id = $1 AND x.link_status IN ('ready','queued')
                AND ct.status IN ${OPEN_CONTACT} FOR UPDATE) old
      WHERE l.id = old.id RETURNING l.id, old.link_status AS status`, [taskId]);
  // Same rule as migration 541: close the contact only when nothing is left to book.
  const { rows: contacts } = await db.query(
    `UPDATE contact_targets ct
        SET status = 'closed', closing_reason = 'tasks_cancelled', closed_at = NOW(),
            locked_by_hr_user_id = NULL, locked_at = NULL, updated_at = NOW()
       FROM (SELECT id, status, closing_reason FROM contact_targets
              WHERE status IN ${OPEN_CONTACT}
                AND id IN (SELECT contact_target_id FROM telemarketing_task_list_items WHERE open_task_id = $1)
              FOR UPDATE) old
      WHERE ct.id = old.id
        AND NOT EXISTS (
          SELECT 1 FROM telemarketing_task_list_items i JOIN open_tasks o ON o.id = i.open_task_id
           WHERE i.contact_target_id = ct.id
             AND o.status IN ('open','needs_follow_up','assigned','in_scheduling')
             AND NOT EXISTS (SELECT 1 FROM contact_target_open_tasks l
                              WHERE l.contact_target_id = ct.id AND l.open_task_id = o.id
                                AND l.link_status = 'closed'))
      RETURNING ct.id, old.status, old.closing_reason AS "closingReason"`, [taskId]);

  return {
    taskId, deviceId: plan.deviceId, previousStatus: task.status, visitTaskId: plan.visitTaskId, hadPayload,
    nextTaskId: next.createdTaskId, nextDue: plan.nextDue,
    links: links.map((l: any) => ({ id: Number(l.id), status: l.status })),
    contacts: contacts.map((x: any) => ({ id: Number(x.id), status: x.status, closingReason: x.closingReason })),
  };
}

/** Restores one entry, only while the next periodic is still untouched. */
export async function undoOne(db: PoolClient, e: JournalEntry): Promise<void> {
  await db.query('SELECT 1 FROM open_tasks WHERE id = ANY($1::int[]) FOR UPDATE', [[e.taskId, e.nextTaskId]]);
  await db.query(`SELECT set_config('app.change_context', 'data_correction', true),
                         set_config('app.change_reason', 'تراجع عن تصحيح البيانات المنقولة', true)`);
  const removed = await db.query(
    `DELETE FROM open_tasks o WHERE o.id = $1 AND o.status = 'open' AND o.assigned_team_key IS NULL
        AND o.source_context_type = 'periodic_result' AND o.source_context_id = $2 AND o.due_date::date = $3::date
        AND NOT EXISTS (SELECT 1 FROM visit_tasks WHERE source_open_task_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM contact_target_open_tasks WHERE open_task_id = o.id)`,
    [e.nextTaskId, e.taskId, e.nextDue]);
  if (removed.rowCount !== 1) throw new Error('next_task_was_used');
  const back = await db.query(
    `UPDATE open_tasks SET status = $2 WHERE id = $1 AND status = 'completed'`, [e.taskId, e.previousStatus]);
  if (back.rowCount !== 1) throw new Error('task_changed');
  await db.query('UPDATE visit_tasks SET source_open_task_id = NULL WHERE id = $1 AND source_open_task_id = $2',
    [e.visitTaskId, e.taskId]);
  await db.query(e.hadPayload
    ? `UPDATE open_task_periodic_payload SET commitment_status = NULL, commitment_visit_date = NULL,
         commitment_grace_days = NULL, commitment_source = NULL, commitment_classified_at = NULL WHERE open_task_id = $1`
    : 'DELETE FROM open_task_periodic_payload WHERE open_task_id = $1', [e.taskId]);
  for (const l of e.links) {
    await db.query(`UPDATE contact_target_open_tasks SET link_status = $2 WHERE id = $1 AND link_status = 'closed'`, [l.id, l.status]);
  }
  for (const x of e.contacts) {
    await db.query(
      `UPDATE contact_targets SET status = $2, closing_reason = $3, closed_at = NULL
        WHERE id = $1 AND status = 'closed' AND closing_reason = 'tasks_cancelled'`, [x.id, x.status, x.closingReason]);
  }
}

async function inTransaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL lock_timeout = '5s'`);
    const out = await work(db);
    await db.query('COMMIT');
    return out;
  } catch (err) {
    await db.query('ROLLBACK');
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
  const undoFile = arg('--undo');
  const { rows: [target] } = await pool.query('SELECT current_database() AS db');
  if (apply || undoFile) {
    if (arg('--confirm-db') !== target.db) throw new Error(`writing needs --confirm-db ${target.db}`);
  }
  if (undoFile) {
    const entries = fs.readFileSync(undoFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as JournalEntry);
    const results: string[] = [];
    for (const e of entries.reverse()) {
      try { await inTransaction(db => undoOne(db, e)); results.push('restored'); }
      catch (err) { results.push((err as Error).message); console.error(`  task ${e.taskId}: ${(err as Error).message}`); }
    }
    console.log('UNDO', target.db, tally(results));
    return;
  }

  // The preview cannot write, whatever the code above does.
  const db = await pool.connect();
  let all: Candidate[];
  try {
    await db.query('BEGIN READ ONLY');
    all = await findCandidates(db);
    await db.query('ROLLBACK');
  } finally { db.release(); }
  console.log(`${apply ? 'APPLY' : 'DRY RUN, nothing is written'} on ${target.db}: ${all.length} task(s)`, tally(all.map(c => c.verdict)));
  const out = arg('--out');
  if (out) fs.writeFileSync(out, JSON.stringify(all));
  if (!apply) return;

  const journal = arg('--journal');
  if (!journal) throw new Error('--apply needs --journal <new file>');
  const fd = fs.openSync(path.resolve(journal), 'wx');
  const limit = Number(arg('--limit') ?? 0) || Infinity;
  const results: string[] = [];
  for (const c of all.filter(x => x.verdict === 'ready').slice(0, limit)) {
    try {
      const entry = await inTransaction(async (tx) => {
        const e = await correctOne(tx, c.taskId);
        // Written before the commit: an entry whose commit failed is refused by undo.
        fs.writeSync(fd, `${JSON.stringify(e)}\n`);
        return e;
      });
      results.push(entry ? 'corrected' : '');
    } catch (err) {
      results.push((err as Error).message);
      console.error(`  task ${c.taskId}: ${(err as Error).message}`);
    }
  }
  fs.closeSync(fd);
  console.log('RESULT', tally(results));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error((err as Error).message); process.exitCode = 1; }).finally(() => pool.end());
}
