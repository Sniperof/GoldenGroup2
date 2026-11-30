// ============================================================
// deliveryReversal.ts — reverting an office device delivery (DEC-027 §3, DEC-023 D2–D5)
// ============================================================
// An office delivery («تسليم من المقر») is undone by reading its effects
// journal, never by inferring what to undo. Before anything is written every
// effect must still be as the result left it (DEC-023 D3):
//   * the device row (status, delivery date, installation address);
//   * the possession record it opened is still the open one;
//   * the installation task it created is still open and in no visit;
//   * no later result on the same device, and the task entered no visit since.
// Then, in one operation: the installation task is cancelled, the possession
// record it opened is removed and the one it closed is reopened, the device
// fields go back, the task returns to its waiting state, and the result row is
// stamped reverted (it is kept — D5). The task log carries the operation number.
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import {
  cancelCreatedTaskAttempts, createdTaskBlockerMessage, findLaterAttempt, inspectCreatedTask, isVisitRevert,
  RELEASABLE_CREATED_TASK_STATUSES, journalMatchesTarget, restoreVisitAttempt, restoredTaskStatus,
  revertChannelParams, type ResultRevertTarget,
} from './resultRevertChannel.js';

export class DeliveryReversalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'DeliveryReversalError';
    this.status = status;
  }
}

export interface OfficeDeliveryReversalContext {
  resultId: number;
  /** The caller's subject policy, evaluated with the locked task's branch. */
  authorizeBranch: (branchId: number) => boolean;
}

export interface DeliveryReversalResult {
  visitTaskResultId: number;
  operationId: number;
  openTaskStatus: string;
  cancelledInstallationTaskId: number | null;
}

const DEVICE_FIELDS = [
  'status', 'customer_id', 'delivery_date', 'installation_geo_unit_id',
  'installation_address_text', 'installation_lat', 'installation_lng',
] as const;

interface RecordedDeliveryEffects {
  device: { id: number; before: Record<string, unknown>; after: Record<string, unknown> };
  openTask: { id: number; before: Record<string, any>; after: Record<string, any> };
  visitTask: unknown;
  possession: { closed: Array<{ id: string | number; end_at: string }>; createdId: string | number | null };
  createdInstallationTaskId: number | null;
  detachedBooking?: { visitId: string } | null;
}

const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');

export async function reverseOfficeDeviceDelivery(
  db: PoolClient,
  openTaskId: number,
  context: ResultRevertTarget,
  reason: string,
  userId: number,
): Promise<DeliveryReversalResult> {
  const why = (reason ?? '').trim();
  if (!why) throw new DeliveryReversalError('سبب التراجع مطلوب');

  // Serialize with recording, then read the target under the lock.
  await db.query('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE', [openTaskId]);
  const windowHours = await getTaskResultEditWindowHours();
  const { rows: [t] } = await db.query(
    `SELECT ot.branch_id, c.branch_id AS client_branch_id, ot.status AS open_task_status,
            ot.last_waiting_status, ot.cancellation_reason, ot.device_id,
            r.id AS result_id, r.reverted_at, r.final_decision, r.created_at,
            r.created_at <= clock_timestamp() - make_interval(hours => $3::int) AS correction_expired
       FROM open_tasks ot
       JOIN clients c ON c.id = ot.client_id
       JOIN visit_task_results r ON r.open_task_id = ot.id
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = 'device_delivery'
        AND r.execution_channel = $4 AND ($5::bigint IS NULL OR r.visit_task_id = $5)
      FOR SHARE OF c`,
    [openTaskId, context.resultId, windowHours, ...revertChannelParams(context)],
  );
  if (!t) throw new DeliveryReversalError('لا توجد نتيجة تسليم من المقر بهذا الرقم على المهمة', 404);
  if (!t.branch_id || (!isVisitRevert(context) && Number(t.branch_id) !== Number(t.client_branch_id)) || !context.authorizeBranch(Number(t.branch_id))) {
    throw new DeliveryReversalError('ليست لديك صلاحية التراجع عن تسليم المقر في هذا الفرع', 403);
  }
  if (t.reverted_at) throw new DeliveryReversalError('تم التراجع عن هذا التسليم سابقاً', 409);
  if (!isVisitRevert(context) && t.correction_expired) throw new DeliveryReversalError('انتهت مهلة تصحيح نتيجة المكتب', 409);
  // Two reversals cannot race.
  await db.query('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE', [t.result_id]);
  const { rows: [again] } = await db.query('SELECT reverted_at FROM visit_task_results WHERE id = $1', [t.result_id]);
  if (again?.reverted_at) throw new DeliveryReversalError('تم التراجع عن هذا التسليم سابقاً', 409);

  const resultId = Number(t.result_id);
  const { rows: [journal] } = await db.query<{ id: string; payload: RecordedDeliveryEffects }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'device_delivery'
      ORDER BY id DESC LIMIT 1`,
    [resultId],
  );
  const effects = journal?.payload;
  if (!effects || !journalMatchesTarget(effects, context) || effects.openTask?.id !== openTaskId
      || effects.device?.id !== Number(t.device_id)) {
    throw new DeliveryReversalError('لا يوجد سجل آثار مكتمل للتراجع عن هذا التسليم', 409);
  }

  // ── D3: nothing was built on the delivery ──────────────────────────────
  const after = effects.openTask.after;
  if (!same(after.status, t.open_task_status) || !same(after.last_waiting_status, t.last_waiting_status)
      || !same(after.cancellation_reason, t.cancellation_reason)) {
    throw new DeliveryReversalError('تغيّرت حالة المهمة منذ التسليم', 409);
  }
  const laterAttempt = await findLaterAttempt(db, openTaskId, context, t.created_at);
  if (laterAttempt) {
    throw new DeliveryReversalError(`لا يمكن التراجع لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`, 409);
  }

  const { rows: [device] } = await db.query(
    `SELECT status, customer_id, delivery_date::text, installation_geo_unit_id,
            installation_address_text, installation_lat, installation_lng
       FROM installed_devices WHERE id = $1 FOR UPDATE`,
    [effects.device.id],
  );
  if (!device || DEVICE_FIELDS.some(field => !same(device[field], effects.device.after[field]))) {
    throw new DeliveryReversalError('تغيّرت حالة الجهاز أو بياناته منذ التسليم (مثل تركيبه أو تشغيله)', 409);
  }
  const { rows: [laterResult] } = await db.query(
    `SELECT r.id, ot.task_type
       FROM visit_task_results r
       LEFT JOIN visit_tasks vt ON vt.id = r.visit_task_id
       JOIN open_tasks ot ON ot.id = COALESCE(r.open_task_id, vt.source_open_task_id)
      WHERE ot.device_id = $1 AND r.id <> $2 AND r.reverted_at IS NULL
        AND (r.created_at, r.id) > ((SELECT created_at FROM visit_task_results WHERE id = $2), $2::bigint)
      ORDER BY r.id LIMIT 1`,
    [effects.device.id, resultId],
  );
  if (laterResult) {
    throw new DeliveryReversalError(`سُجّلت نتيجة لاحقة #${laterResult.id} على الجهاز نفسه`, 409);
  }

  const installationTaskId = effects.createdInstallationTaskId ?? null;
  let installationAttemptIds: number[] = [];
  let installationStatus = 'open';
  if (installationTaskId != null) {
    const { rows: [installation] } = await db.query(
      'SELECT status, source_context_type, source_context_id FROM open_tasks WHERE id = $1 FOR UPDATE',
      [installationTaskId],
    );
    // D4: waiting in this same visit → it leaves with the revert.
    const created = await inspectCreatedTask(db, installationTaskId, context);
    if (created.blocker) {
      throw new DeliveryReversalError(createdTaskBlockerMessage('مهمة التركيب', installationTaskId, created.blocker), 409);
    }
    installationAttemptIds = created.attemptIds;
    installationStatus = String(installation?.status ?? '');
    const allowed = installationAttemptIds.length > 0 ? RELEASABLE_CREATED_TASK_STATUSES : ['open'];
    if (!installation || !allowed.includes(installationStatus) || installation.source_context_type !== 'device_delivery'
        || Number(installation.source_context_id) !== openTaskId) {
      throw new DeliveryReversalError(`لا يمكن التراجع لأن مهمة التركيب #${installationTaskId} تغيّرت`, 409);
    }
  }

  const createdPossessionId = effects.possession?.createdId ?? null;
  const closedPossessions = effects.possession?.closed ?? [];
  if (createdPossessionId != null) {
    const { rows: [created] } = await db.query(
      'SELECT end_at FROM device_possession_log WHERE id = $1 AND device_id = $2 FOR UPDATE',
      [createdPossessionId, effects.device.id],
    );
    if (!created || created.end_at != null) {
      throw new DeliveryReversalError('تغيّرت حيازة الجهاز منذ التسليم', 409);
    }
  }
  for (const closed of closedPossessions) {
    const { rows: [row] } = await db.query(
      'SELECT end_at::text FROM device_possession_log WHERE id = $1 AND device_id = $2 FOR UPDATE',
      [closed.id, effects.device.id],
    );
    if (!row || !same(row.end_at, closed.end_at)) {
      throw new DeliveryReversalError('تغيّر سجل الحيازة السابق منذ التسليم', 409);
    }
  }

  // ── The operation (DEC-023 D11). The possession row is removed first so the operation
  // keeps a copy of it; the operation is recorded before any task-log write.
  const { rows: [removedPossession] } = createdPossessionId != null
    ? await db.query('DELETE FROM device_possession_log WHERE id = $1 RETURNING *', [createdPossessionId])
    : { rows: [] as any[] };
  if (closedPossessions.length > 0) {
    await db.query(
      'UPDATE device_possession_log SET end_at = NULL WHERE id = ANY($1::bigint[])',
      [closedPossessions.map(p => Number(p.id))],
    );
  }
  const before = effects.device.before as Record<string, any>;
  const { rows: [operation] } = await db.query<{ id: string }>(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, 'device_delivery_reversal', $2::jsonb) RETURNING id`,
    [resultId, JSON.stringify({
      applicationEffectId: journal!.id, reason: why, userId,
      removedPossession: removedPossession ?? null,
      reopenedPossessionIds: closedPossessions.map(p => p.id),
      cancelledInstallationTaskId: installationTaskId,
      device: { id: effects.device.id, restored: before },
    })],
  );
  const operationId = Number(operation.id);
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(operationId), why],
  );

  await db.query(
    `UPDATE installed_devices
        SET status = $2, delivery_date = $3::date, installation_geo_unit_id = $4,
            installation_address_text = $5, installation_lat = $6, installation_lng = $7, updated_at = NOW()
      WHERE id = $1`,
    [effects.device.id, before.status, before.delivery_date ?? null, before.installation_geo_unit_id ?? null,
     before.installation_address_text ?? null, before.installation_lat ?? null, before.installation_lng ?? null],
  );

  let cancelledInstallationTaskId: number | null = null;
  if (installationTaskId != null) {
    await cancelCreatedTaskAttempts(db, installationAttemptIds);
    const { rows: [cancelled] } = await db.query(
      `UPDATE open_tasks SET status = 'cancelled', cancellation_reason = 'delivery_reversed', updated_at = NOW()
        WHERE id = $1 AND status = $2 RETURNING id`,
      [installationTaskId, installationStatus],
    );
    if (cancelled) {
      cancelledInstallationTaskId = installationTaskId;
      await db.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
         VALUES ($1, 'status_change', $2, $5, 'cancelled', $3, $4, 'result_revert', NOW())`,
        [installationTaskId, userId,
         `أُلغيت لأن التسليم الذي أنشأها أُلغي على المهمة #${openTaskId}، عملية تراجع #${operationId}. السبب: ${why}`,
         operationId, installationStatus],
      );
    }
  }

  // The task waits again. A detached appointment may have released its slot.
  const previous = effects.openTask.before;
  const newStatus = restoredTaskStatus(effects);
  await restoreVisitAttempt(db, openTaskId, effects, context);
  await db.query(
    `UPDATE open_tasks SET status = $2, last_waiting_status = $3, cancellation_reason = $4, updated_at = NOW()
      WHERE id = $1`,
    [openTaskId, newStatus, previous.last_waiting_status ?? null, previous.cancellation_reason ?? null],
  );
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'status_change', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, String(t.open_task_status ?? ''), newStatus, why, operationId],
  );
  const undone = [
    `عملية تراجع #${operationId}`,
    'الجهاز يعود بانتظار التسليم',
    removedPossession ? 'إلغاء حيازة الزبون' : null,
    cancelledInstallationTaskId != null ? `إلغاء مهمة التركيب #${cancelledInstallationTaskId}` : null,
  ].filter(Boolean).join(' · ');
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'result_reverted', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, t.final_decision ?? null, undone, why, operationId],
  );
  await db.query(
    `UPDATE visit_task_results
        SET reverted_at = clock_timestamp(), reverted_by = $2, revert_reason = $3, revert_operation_id = $4
      WHERE id = $1`,
    [resultId, userId, why, operationId],
  );

  return { visitTaskResultId: resultId, operationId, openTaskStatus: newStatus, cancelledInstallationTaskId };
}
