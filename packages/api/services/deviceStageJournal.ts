// ============================================================
// deviceStageJournal.ts — one effects journal for the device stages that
// change a few known rows (DEC-023 D2): checkup, disconnection, retrieval,
// return, transfer.
// ============================================================
// The applier takes a snapshot before it writes and the journal compares it
// with a second snapshot after: the device row, the device's warranties (a
// device trigger may change them), its open possession records, the task row,
// the device's other open tasks (retrieval may cancel them) and those tasks'
// open visit lines with their visits (cancelled with them). The revert
// (installationActivationReversal.reverseVisitDeviceStage) puts back only what
// changed, and only while it is still as the result left it (D3).
// ============================================================

import type { PoolClient } from 'pg';

type Queryable = Pick<PoolClient, 'query'>;
type Row = Record<string, any>;

export interface DeviceStageSnapshot {
  device: Row | null;
  warranties: Row[];
  openPossessionIds: number[];
  task: Row | null;
  deviceTasks: Array<{ id: number; status: string; cancellation_reason: string | null; last_waiting_status: string | null }>;
  /** Open visit lines of those tasks, with their visit's state. */
  deviceVisitTasks: Array<{ id: number; status: string; visitId: number; visitStatus: string; visitCancellationNotes: string | null }>;
}

const TERMINAL = ['completed', 'closed', 'cancelled'];

export async function captureDeviceStage(db: Queryable, deviceId: number, openTaskId: number): Promise<DeviceStageSnapshot> {
  const [device, warranties, possession, task, deviceTasks, deviceVisitTasks] = [
    (await db.query('SELECT to_jsonb(d) AS row FROM installed_devices d WHERE d.id = $1', [deviceId])).rows[0]?.row ?? null,
    (await db.query('SELECT to_jsonb(w) AS row FROM device_warranties w WHERE w.device_id = $1 ORDER BY w.id', [deviceId])).rows.map(r => r.row),
    (await db.query('SELECT id FROM device_possession_log WHERE device_id = $1 AND end_at IS NULL ORDER BY id', [deviceId])).rows,
    (await db.query('SELECT to_jsonb(ot) AS row FROM open_tasks ot WHERE ot.id = $1', [openTaskId])).rows[0]?.row ?? null,
    (await db.query(
      `SELECT id, status, cancellation_reason, last_waiting_status FROM open_tasks
        WHERE device_id = $1 AND id <> $2 AND status <> ALL($3::text[]) ORDER BY id`,
      [deviceId, openTaskId, TERMINAL],
    )).rows,
    (await db.query(
      `SELECT vt.id, vt.status, fv.id AS visit_id, fv.status AS visit_status,
              fv.cancellation_notes AS visit_cancellation_notes
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
        WHERE ot.device_id = $1 AND ot.id <> $2 AND ot.status <> ALL($3::text[])
          AND vt.status IN ('pending', 'in_progress')
        ORDER BY vt.id`,
      [deviceId, openTaskId, TERMINAL],
    )).rows,
  ];
  return {
    device, warranties, task,
    openPossessionIds: possession.map((row: any) => Number(row.id)),
    deviceTasks: deviceTasks.map((row: any) => ({ ...row, id: Number(row.id) })),
    deviceVisitTasks: deviceVisitTasks.map((row: any) => ({
      id: Number(row.id),
      status: String(row.status),
      visitId: Number(row.visit_id),
      visitStatus: String(row.visit_status),
      visitCancellationNotes: row.visit_cancellation_notes ?? null,
    })),
  };
}

const TASK_STATE = ['status', 'last_waiting_status', 'cancellation_reason', 'expected_date', 'expected_time'] as const;
const pickState = (row: Row | null) => Object.fromEntries(TASK_STATE.map(key => [key, row?.[key] ?? null]));

/**
 * Writes the journal from the snapshot taken before the result. `blocked`
 * marks a result whose revert is refused (DEC-023 D12 — e.g. a contract the
 * result cancelled), so it is refused with the reason, never half reverted.
 */
export async function writeDeviceStageJournal(db: Queryable, input: {
  resultId: number;
  taskType: string;
  deviceId: number;
  openTaskId: number;
  visitTaskId: number;
  visitTaskBefore: string;
  before: DeviceStageSnapshot;
  technicalStateId?: number | null;
  blocked?: string | null;
}) {
  const after = await captureDeviceStage(db, input.deviceId, input.openTaskId);
  const { rows: [attempt] } = await db.query('SELECT status FROM visit_tasks WHERE id = $1', [input.visitTaskId]);
  const { rows: closed } = input.before.openPossessionIds.length > 0 ? await db.query(
    `SELECT id, end_at::text FROM device_possession_log
      WHERE id = ANY($1::bigint[]) AND end_at IS NOT NULL ORDER BY id`,
    [input.before.openPossessionIds],
  ) : { rows: [] as any[] };
  const createdPossessionIds = after.openPossessionIds.filter(id => !input.before.openPossessionIds.includes(id));
  const changedTasks = input.before.deviceTasks
    .map(task => ({ before: task, after: after.deviceTasks.find(row => row.id === task.id) ?? null }))
    .filter(pair => pair.after == null || pair.after.status !== pair.before.status);
  const { rows: cancelledAfter } = changedTasks.length > 0 ? await db.query(
    'SELECT id, status, cancellation_reason, last_waiting_status FROM open_tasks WHERE id = ANY($1::bigint[])',
    [changedTasks.map(pair => pair.before.id)],
  ) : { rows: [] as any[] };
  // The lines (and the visits they emptied) that left with those tasks.
  const linesBefore = input.before.deviceVisitTasks ?? [];
  const { rows: linesAfter } = linesBefore.length > 0 ? await db.query(
    `SELECT vt.id, vt.status, fv.id AS visit_id, fv.status AS visit_status
       FROM visit_tasks vt JOIN field_visits fv ON fv.id = vt.field_visit_id
      WHERE vt.id = ANY($1::bigint[])`,
    [linesBefore.map(line => line.id)],
  ) : { rows: [] as any[] };
  const cancelledVisitTasks = linesBefore
    .map(line => ({ line, now: linesAfter.find((row: any) => Number(row.id) === line.id) }))
    .filter(pair => pair.now && pair.now.status !== pair.line.status)
    .map(pair => ({ id: pair.line.id, visitId: pair.line.visitId, before: pair.line.status, after: String(pair.now.status) }));
  const cancelledVisits = [...new Map(linesBefore.map(line => [line.visitId, line])).values()]
    .map(line => ({ line, now: linesAfter.find((row: any) => Number(row.visit_id) === line.visitId) }))
    .filter(pair => pair.now && pair.now.visit_status !== pair.line.visitStatus)
    .map(pair => ({
      id: pair.line.visitId,
      before: pair.line.visitStatus,
      after: String(pair.now.visit_status),
      cancellationNotes: pair.line.visitCancellationNotes,
    }));

  await db.query(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [input.resultId, input.taskType, JSON.stringify({
      device: { id: input.deviceId, before: input.before.device, after: after.device },
      warranties: { before: input.before.warranties, after: after.warranties },
      possession: {
        closed: closed.map((row: any) => ({ id: Number(row.id), end_at: row.end_at })),
        createdIds: createdPossessionIds,
      },
      openTask: { id: input.openTaskId, before: pickState(input.before.task), after: pickState(after.task) },
      taskRow: { before: input.before.task, after: after.task },
      visitTask: { id: input.visitTaskId, before: input.visitTaskBefore, after: attempt?.status ?? null },
      cancelledTasks: changedTasks.map(pair => ({
        id: pair.before.id,
        before: pair.before,
        after: cancelledAfter.find((row: any) => Number(row.id) === pair.before.id) ?? null,
      })),
      cancelledVisitTasks,
      cancelledVisits,
      technicalStateId: input.technicalStateId ?? null,
      blocked: input.blocked ?? null,
    })],
  );
}
