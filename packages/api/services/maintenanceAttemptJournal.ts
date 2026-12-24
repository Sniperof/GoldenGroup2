// ============================================================
// maintenanceAttemptJournal.ts — the effects journal of a maintenance attempt
// (DEC-023 D2, owner decision 2026-12-03).
// ============================================================
// The maintenance wizard keeps its state on the task, shared by every attempt
// (a re-attempt continues the first), and creates the result row only at the
// costs step. So:
//   1. ensureMaintenanceSnapshot — at the attempt's first save on any step
//      (the wizard routes, reschedule / cancel), before anything is written,
//      the whole maintenance state of the task is kept in
//      maintenance_attempt_snapshots («before the attempt»).
//   2. writeMaintenanceJournal — every save once the attempt has a result
//      appends a task_result_effects row: the snapshot it compares against,
//      the state now («after»), and what the attempt created. The newest row is
//      the attempt's whole effect; a later revert reads it with the snapshot.
// Both run inside the route's transaction.
// ============================================================

import type { PoolClient } from 'pg';

type Queryable = Pick<PoolClient, 'query'>;
type Row = Record<string, any>;

export interface MaintenanceState {
  task: Row | null;
  visitTaskStatus: string | null;
  device: Row | null;
  periodicPayload: Row | null;
  preState: Row | null;
  postState: Row | null;
  action: Row | null;
  problems: Row[];
  parts: Row[];
  installedParts: Row[];
  costs: Row | null;
  paymentEntries: Row[];
  installments: Row[];
  collectionTaskIds: number[];
  movementIds: number[];
}

/** What a save created that a snapshot of the task does not show. */
export interface MaintenanceCreated {
  followUpTaskIds?: number[];
  nextPeriodicTaskIds?: number[];
  supersededPeriodicTaskIds?: number[];
  workshopRetrievals?: unknown[];
}

const MOVEMENT_SOURCES = ['periodic_maintenance', 'emergency_maintenance', 'maintenance_installment', 'maintenance_installment_payment'];

async function one(db: Queryable, sql: string, params: unknown[]): Promise<Row | null> {
  return (await db.query(sql, params)).rows[0]?.row ?? null;
}
async function many(db: Queryable, sql: string, params: unknown[]): Promise<Row[]> {
  return (await db.query(sql, params)).rows.map((r: any) => r.row);
}
const ids = (rows: Row[]) => rows.map(r => Number(r.id));

export async function captureMaintenanceState(db: Queryable, openTaskId: number, visitTaskId: number): Promise<MaintenanceState> {
  const task = await one(db, 'SELECT to_jsonb(ot) AS row FROM open_tasks ot WHERE ot.id = $1', [openTaskId]);
  const byId = (table: string, id: unknown) => id == null ? Promise.resolve(null)
    : one(db, `SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.id = $1`, [id]);
  const costs = await byId('emergency_result_costs', task?.em_costs_id);
  const { rows: [attempt] } = await db.query('SELECT status FROM visit_tasks WHERE id = $1', [visitTaskId]);
  return {
    task,
    visitTaskStatus: attempt?.status ?? null,
    periodicPayload:task?.task_type==='periodic_maintenance'
      ? await one(db,'SELECT to_jsonb(p) AS row FROM open_task_periodic_payload p WHERE p.open_task_id=$1',[openTaskId]):null,
    device: await byId('installed_devices', task?.device_id),
    preState: await byId('device_technical_states', task?.em_pre_state_id),
    postState: await byId('device_technical_states', task?.em_post_state_id),
    action: await byId('emergency_maintenance_actions', task?.em_action_id),
    problems: await many(db, 'SELECT to_jsonb(p) AS row FROM service_request_problems p WHERE p.open_task_id = $1 ORDER BY p.id', [openTaskId]),
    parts: await many(db, 'SELECT to_jsonb(p) AS row FROM emergency_result_parts p WHERE p.open_task_id = $1 ORDER BY p.id', [openTaskId]),
    installedParts: await many(db, 'SELECT to_jsonb(p) AS row FROM device_installed_parts p WHERE p.open_task_id = $1 ORDER BY p.id', [openTaskId]),
    costs,
    paymentEntries: costs ? await many(db, 'SELECT to_jsonb(e) AS row FROM emergency_payment_entries e WHERE e.costs_id = $1 ORDER BY e.id', [costs.id]) : [],
    installments: await many(db, 'SELECT to_jsonb(i) AS row FROM emergency_installments i WHERE i.open_task_id = $1 ORDER BY i.id', [openTaskId]),
    collectionTaskIds: ids((await db.query(
      `SELECT ot.id FROM open_tasks ot
         JOIN emergency_installments i ON i.id = ot.maintenance_installment_id
        WHERE i.open_task_id = $1 ORDER BY ot.id`, [openTaskId],
    )).rows),
    movementIds: ids((await db.query(
      'SELECT id FROM financial_movements WHERE source_id = $1 AND source_type = ANY($2::text[]) ORDER BY id',
      [openTaskId, MOVEMENT_SOURCES],
    )).rows),
  };
}

/** The attempt's current snapshot: the newest one taken after its last reverted result. */
async function currentSnapshot(db: Queryable, visitTaskId: number) {
  const { rows: [row] } = await db.query(
    `SELECT s.id, s.trusted FROM maintenance_attempt_snapshots s
      WHERE s.visit_task_id = $1
        AND s.captured_at > COALESCE(
          (SELECT max(r.reverted_at) FROM visit_task_results r WHERE r.visit_task_id = $1), '-infinity')
      ORDER BY s.id DESC LIMIT 1`,
    [visitTaskId],
  );
  return row ? { id: Number(row.id), trusted: Boolean(row.trusted) } : null;
}

/**
 * Before the first write of an attempt: keeps the state of the task. Locks the
 * attempt row so two first saves cannot both capture. An attempt created before
 * the journal started is not trusted (it may have written steps already).
 */
export async function ensureMaintenanceSnapshot(db: Queryable, { visitTaskId, openTaskId }: { visitTaskId: number; openTaskId: number }) {
  await db.query('SELECT id FROM visit_tasks WHERE id = $1 FOR UPDATE', [visitTaskId]);
  const existing = await currentSnapshot(db, visitTaskId);
  if (existing) return existing;
  const state = await captureMaintenanceState(db, openTaskId, visitTaskId);
  const { rows: [row] } = await db.query(
    `INSERT INTO maintenance_attempt_snapshots (visit_task_id, open_task_id, trusted, snapshot)
     SELECT $1, $2, vt.created_at >= maintenance_journal_since(), $3::jsonb
       FROM visit_tasks vt WHERE vt.id = $1
     RETURNING id, trusted`,
    [visitTaskId, openTaskId, JSON.stringify(state)],
  );
  return { id: Number(row.id), trusted: Boolean(row.trusted) };
}

const union = (a: number[] | undefined, b: number[] | undefined) =>
  [...new Set([...(a ?? []), ...(b ?? [])].map(Number).filter(Number.isFinite))];

/**
 * After a save: once the attempt has a result, journals the state now against
 * the snapshot. `created` adds to what earlier saves of the same result created.
 */
export async function writeMaintenanceJournal(db: Queryable, input: {
  visitTaskId: number;
  openTaskId: number;
  taskType: string;
  created?: MaintenanceCreated;
  detail?: Record<string, unknown>;
}) {
  const { rows: [result] } = await db.query(
    'SELECT id FROM visit_task_results WHERE visit_task_id = $1 AND reverted_at IS NULL',
    [input.visitTaskId],
  );
  if (!result) return null;
  const snapshot = await currentSnapshot(db, input.visitTaskId);
  const { rows: [previous] } = await db.query(
    `SELECT payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = $2 ORDER BY id DESC LIMIT 1`,
    [result.id, input.taskType],
  );
  const earlier: MaintenanceCreated = previous?.payload?.created ?? {};
  const now: MaintenanceCreated = input.created ?? {};
  const created: MaintenanceCreated = {
    followUpTaskIds: union(earlier.followUpTaskIds, now.followUpTaskIds),
    nextPeriodicTaskIds: union(earlier.nextPeriodicTaskIds, now.nextPeriodicTaskIds),
    supersededPeriodicTaskIds: union(earlier.supersededPeriodicTaskIds, now.supersededPeriodicTaskIds),
    workshopRetrievals: [...(earlier.workshopRetrievals ?? []), ...(now.workshopRetrievals ?? [])],
  };
  const blocked = !snapshot ? 'لا توجد صورة لحالة المهمة قبل المحاولة'
    : !snapshot.trusted ? 'بدأت المحاولة قبل سجل آثار الصيانة'
      : null;
  const after = await captureMaintenanceState(db, input.openTaskId, input.visitTaskId);
  await db.query(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [result.id, input.taskType, JSON.stringify({
      snapshotId: snapshot?.id ?? null,
      openTaskId: input.openTaskId,
      visitTaskId: input.visitTaskId,
      detail: input.detail ?? previous?.payload?.detail,
      after,
      created,
      blocked,
    })],
  );
  return Number(result.id);
}
