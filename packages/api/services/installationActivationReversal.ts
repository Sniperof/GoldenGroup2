// ============================================================
// installationActivationReversal.ts — reverting a visit installation or
// activation result (DEC-023 D1–D5, D11, D12)
// ============================================================
// Both are visit-only task types. Each revert reads the effects journal the
// result wrote (D2) and refuses when anything moved since (D3):
//   installation — the device fields, the parts it booked, its ledger lines,
//     the activation task it created (cancelled with it, or released from the
//     same visit when it waits there with no result — D4);
//   activation — the device status and activated_at, the contract warranty the
//     device trigger activated, the first periodic maintenance task, and no
//     golden warranty bought since.
// Money is reversed through the ledger, never deleted (D5/D13): the parts
// charge gets an opposite «discount», the payment an opposite «refund».
// ============================================================

import type { PoolClient } from 'pg';
import { customerStockShortage } from './customerPartsStock.js';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import {
  cancelCreatedTaskAttempts, createdTaskBlockerMessage, findLaterAttempt, findLaterDependentResult, inspectCreatedTask,
  laterDependentResultMessage,
  isVisitRevert, journalMatchesTarget, RELEASABLE_CREATED_TASK_STATUSES, restoreVisitAttempt, restoredTaskStatus,
  type ResultRevertTarget,
} from './resultRevertChannel.js';

export class DeviceStageReversalError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.name = 'DeviceStageReversalError';
    this.status = status;
  }
}

type Row = Record<string, any>;
const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');
/** Compares the way the journal stored values (JSON; jsonb reorders keys). */
const sortKeys = (value: any): any => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]))
    : value;
const asJson = (value: unknown) => JSON.stringify(sortKeys(JSON.parse(JSON.stringify(value ?? null))));
const fail = (message: string, status = 409): never => { throw new DeviceStageReversalError(message, status); };

interface StageJournal {
  device: { id: number; before: Row; after: Row };
  openTask: { id: number; before: Row; after: Row };
  visitTask: { id: number; before: string; after: string } | null;
}

/** Shared part: lock, load the result and its journal, the common D3 checks. */
async function loadStage<T extends StageJournal>(
  db: PoolClient, openTaskId: number, target: ResultRevertTarget, taskType: string, reason: string,
) {
  const why = (reason ?? '').trim();
  if (!why) fail('سبب التراجع مطلوب', 400);
  // Installation is visit-only; activation also comes from the customer (DEC-027 D8).
  const visit = isVisitRevert(target);
  if (!visit && taskType !== 'device_activation') fail('هذا النوع يُسجَّل في الزيارة فقط', 400);

  await db.query('SELECT id FROM open_tasks WHERE id = $1 FOR UPDATE', [openTaskId]);
  const windowHours = visit ? 0 : await getTaskResultEditWindowHours();
  const { rows: [t] } = await db.query(
    `SELECT ot.branch_id, c.branch_id AS client_branch_id, ot.status AS open_task_status,
            ot.last_waiting_status, ot.cancellation_reason,
            ot.device_id, r.id AS result_id, r.reverted_at, r.final_decision, r.created_at,
            r.created_at <= clock_timestamp() - make_interval(hours => $5::int) AS correction_expired
       FROM open_tasks ot
       JOIN clients c ON c.id = ot.client_id
       JOIN visit_task_results r ON r.open_task_id = ot.id
      WHERE ot.id = $1 AND r.id = $2 AND ot.task_type = $3
        AND (($4::bigint IS NOT NULL AND r.execution_channel = 'field_visit' AND r.visit_task_id = $4)
          OR ($4::bigint IS NULL AND r.execution_channel IN ('office', 'customer_self')))`,
    [openTaskId, target.resultId, taskType, target.visitTaskId ?? null, windowHours],
  );
  if (!t) fail('لا توجد نتيجة بهذا الرقم على المهمة', 404);
  if (!t.branch_id || (!visit && Number(t.branch_id) !== Number(t.client_branch_id))
      || !target.authorizeBranch(Number(t.branch_id))) {
    fail('ليست لديك صلاحية التراجع في هذا الفرع', 403);
  }
  if (t.reverted_at) fail('تم التراجع عن هذه النتيجة سابقاً');
  if (!visit && t.correction_expired) fail('انتهت مهلة تصحيح هذه النتيجة');
  await db.query('SELECT id FROM visit_task_results WHERE id = $1 FOR UPDATE', [t.result_id]);
  const { rows: [again] } = await db.query('SELECT reverted_at FROM visit_task_results WHERE id = $1', [t.result_id]);
  if (again?.reverted_at) fail('تم التراجع عن هذه النتيجة سابقاً');

  const resultId = Number(t.result_id);
  const { rows: [journal] } = await db.query<{ id: string; payload: T }>(
    `SELECT id, payload FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = $2 ORDER BY id DESC LIMIT 1`,
    [resultId, taskType],
  );
  const effects = journal?.payload;
  if (!effects || !journalMatchesTarget(effects, target) || effects.openTask?.id !== openTaskId
      || effects.device?.id !== Number(t.device_id)) {
    fail('لا يوجد سجل آثار مكتمل للتراجع عن هذه النتيجة');
  }

  const after = effects!.openTask.after;
  if (!same(after.status, t.open_task_status) || !same(after.last_waiting_status, t.last_waiting_status)
      || !same(after.cancellation_reason, t.cancellation_reason)) {
    fail('تغيّرت حالة المهمة منذ تسجيل النتيجة');
  }
  const laterAttempt = await findLaterAttempt(db, openTaskId, target, t.created_at);
  if (laterAttempt) fail(`لا يمكن التراجع لأن المهمة دخلت الزيارة #${laterAttempt.field_visit_id}`);
  // D3 (general rule): a later result elsewhere on the same device / contract / installment.
  const dependent = await findLaterDependentResult(db, openTaskId, resultId, target);
  if (dependent) fail(laterDependentResultMessage(dependent));

  return { why, t, resultId, journalId: journal!.id, effects: effects! };
}

/** One numbered operation (D11), recorded before every log write. */
async function openOperation(db: PoolClient, resultId: number, effectType: string, payload: Row, why: string) {
  const { rows: [operation] } = await db.query<{ id: string }>(
    `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
     VALUES ($1, $2, $3::jsonb) RETURNING id`,
    [resultId, effectType, JSON.stringify(payload)],
  );
  const operationId = Number(operation.id);
  await db.query(
    `SELECT set_config('app.change_context', 'result_revert', true),
            set_config('app.reference_id', $1, true),
            set_config('app.change_reason', $2, true)`,
    [String(operationId), why],
  );
  return operationId;
}

/** Created task (activation / periodic): check it can leave with the revert. */
async function inspectOwnedTask(
  db: PoolClient, taskId: number, target: ResultRevertTarget, label: string,
  owned: (task: Row) => boolean,
) {
  const { rows: [task] } = await db.query('SELECT * FROM open_tasks WHERE id = $1 FOR UPDATE', [taskId]);
  const created = await inspectCreatedTask(db, taskId, target);
  if (created.blocker) fail(createdTaskBlockerMessage(label, taskId, created.blocker));
  const allowed = created.attemptIds.length > 0 ? RELEASABLE_CREATED_TASK_STATUSES : ['open'];
  if (!task || !allowed.includes(String(task.status)) || !owned(task)) {
    fail(`لا يمكن التراجع لأن ${label} #${taskId} تغيّرت`);
  }
  return { attemptIds: created.attemptIds, status: String(task.status) };
}

async function cancelOwnedTask(
  db: PoolClient, taskId: number, check: { attemptIds: number[]; status: string },
  reasonCode: string, logReason: string, userId: number, operationId: number,
) {
  await cancelCreatedTaskAttempts(db, check.attemptIds);
  const { rows: [cancelled] } = await db.query(
    `UPDATE open_tasks SET status = 'cancelled', cancellation_reason = $3, updated_at = NOW()
      WHERE id = $1 AND status = $2 RETURNING id`,
    [taskId, check.status, reasonCode],
  );
  if (!cancelled) return false;
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'status_change', $2, $3, 'cancelled', $4, $5, 'result_revert', NOW())`,
    [taskId, userId, check.status, logReason, operationId],
  );
  return true;
}

/** The task waits again in the visit; logs; the result row is stamped (D5). */
async function finishStage(
  db: PoolClient, openTaskId: number, target: ResultRevertTarget, effects: StageJournal,
  t: Row, resultId: number, why: string, userId: number, operationId: number, undone: string[],
) {
  const previous = effects.openTask.before;
  const newStatus = restoredTaskStatus(effects);
  await restoreVisitAttempt(db, openTaskId, effects, target);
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
  await db.query(
    `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
     VALUES ($1, 'result_reverted', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
    [openTaskId, userId, t.final_decision ?? null, [`عملية تراجع #${operationId}`, ...undone].join(' · '), why, operationId],
  );
  await db.query(
    `UPDATE visit_task_results
        SET reverted_at = clock_timestamp(), reverted_by = $2, revert_reason = $3, revert_operation_id = $4
      WHERE id = $1`,
    [resultId, userId, why, operationId],
  );
  return newStatus;
}

// ── Installation ─────────────────────────────────────────────────────────
interface InstallationJournal extends StageJournal {
  activationTask: { id: number; created: boolean } | null;
  parts: { removed: Row[]; insertedIds: number[] };
  movements: { charge: number | null; payment: number | null };
}

const INSTALLATION_DEVICE_FIELDS = [
  'status', 'installation_date', 'installation_geo_unit_id', 'installation_address_text',
  'installation_lat', 'installation_lng',
] as const;

export async function reverseVisitDeviceInstallation(
  db: PoolClient, openTaskId: number, target: ResultRevertTarget, reason: string, userId: number,
): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string; cancelledActivationTaskId: number | null }> {
  const { why, t, resultId, journalId, effects } = await loadStage<InstallationJournal>(
    db, openTaskId, target, 'device_installation', reason,
  );

  const { rows: [device] } = await db.query(
    `SELECT status, installation_date::text, installation_geo_unit_id, installation_address_text,
            installation_lat, installation_lng
       FROM installed_devices WHERE id = $1 FOR UPDATE`,
    [effects.device.id],
  );
  if (!device || INSTALLATION_DEVICE_FIELDS.some(field => !same(device[field], effects.device.after[field]))) {
    fail('تغيّرت حالة الجهاز أو عنوان تركيبه منذ التركيب (مثل تشغيله)');
  }
  const activation = effects.activationTask?.created
    ? await inspectOwnedTask(db, effects.activationTask.id, target, 'مهمة التشغيل', task =>
      task.task_type === 'device_activation' && task.source_context_type === 'device_installation'
      && Number(task.source_context_id) === openTaskId)
    : null;
  const insertedIds = effects.parts?.insertedIds ?? [];
  if (insertedIds.length > 0) {
    const { rows: [{ count }] } = await db.query(
      'SELECT count(*)::int AS count FROM device_installed_parts WHERE id = ANY($1::bigint[]) AND open_task_id = $2',
      [insertedIds, openTaskId],
    );
    if (count !== insertedIds.length) fail('تغيّرت القطع المركّبة منذ التركيب');
  }
  const movementIds = [effects.movements?.charge, effects.movements?.payment].filter((id): id is number => id != null);
  if (movementIds.length > 0) {
    const { rowCount: reversed } = await db.query(
      'SELECT 1 FROM financial_movements WHERE reverses_id = ANY($1::bigint[]) LIMIT 1', [movementIds],
    );
    if (reversed) fail('قيود التركيب في الدفتر معكوسة سابقاً');
  }

  const { rows: [owner] } = await db.query('SELECT client_id FROM open_tasks WHERE id = $1', [openTaskId]);
  const shortageBefore = await customerStockShortage(db, Number(owner.client_id));

  // Parts this result booked leave; the rows it replaced come back.
  const { rows: removedParts } = insertedIds.length > 0
    ? await db.query('DELETE FROM device_installed_parts WHERE id = ANY($1::bigint[]) RETURNING *', [insertedIds])
    : { rows: [] as Row[] };
  for (const part of effects.parts?.removed ?? []) {
    await db.query(
      `INSERT INTO device_installed_parts SELECT * FROM jsonb_populate_record(NULL::device_installed_parts, $1::jsonb)`,
      [JSON.stringify(part)],
    );
  }
  const operationId = await openOperation(db, resultId, 'device_installation_reversal', {
    applicationEffectId: journalId, reason: why, userId, removedParts,
    restoredPartIds: (effects.parts?.removed ?? []).map(part => part.id),
    device: { id: effects.device.id, restored: effects.device.before },
  }, why);

  const before = effects.device.before;
  await db.query(
    `UPDATE installed_devices
        SET status = $2, installation_date = $3::date, installation_geo_unit_id = $4,
            installation_address_text = $5, installation_lat = $6, installation_lng = $7, updated_at = NOW()
      WHERE id = $1`,
    [effects.device.id, before.status, before.installation_date ?? null, before.installation_geo_unit_id ?? null,
     before.installation_address_text ?? null, before.installation_lat ?? null, before.installation_lng ?? null],
  );
  // D13: the parts charge gets an opposite discount, the payment a refund.
  for (const [id, kind] of [[effects.movements?.charge, 'discount'], [effects.movements?.payment, 'refund']] as const) {
    if (id == null) continue;
    await db.query(
      `INSERT INTO financial_movements (
         client_id, occurred_at, kind, amount_syp, currency, amount_original, exchange_rate,
         source_type, source_id, source_ref_id, contract_id, description, reference_no,
         occurred_branch_id, recorded_by, reverses_id, notes
       )
       SELECT client_id, NOW(), $2, amount_syp, currency, amount_original, exchange_rate,
              source_type, source_id, source_ref_id, contract_id, 'عكس: ' || description || ' — السبب: ' || $4, reference_no,
              occurred_branch_id, $3, id, $4
         FROM financial_movements WHERE id = $1`,
      [id, kind, userId, why],
    );
  }
  let cancelledActivationTaskId: number | null = null;
  if (activation && effects.activationTask) {
    const cancelled = await cancelOwnedTask(db, effects.activationTask.id, activation, 'installation_reversed',
      `أُلغيت لأن التركيب الذي أنشأها أُلغي على المهمة #${openTaskId}، عملية تراجع #${operationId}. السبب: ${why}`,
      userId, operationId);
    if (cancelled) cancelledActivationTaskId = effects.activationTask.id;
  }

  const openTaskStatus = await finishStage(db, openTaskId, target, effects, t, resultId, why, userId, operationId, [
    'الجهاز يعود إلى حالته قبل التركيب',
    removedParts.length > 0 ? `إلغاء ${removedParts.length} قطعة مركّبة` : null,
    movementIds.length > 0 ? 'عكس قيود التركيب في الدفتر' : null,
    cancelledActivationTaskId != null ? `إلغاء مهمة التشغيل #${cancelledActivationTaskId}` : null,
  ].filter((item): item is string => item != null));

  // A part this installation handed over may have been mounted since.
  if (await customerStockShortage(db, Number(owner.client_id)) > shortageBefore) {
    fail('سُلّمت للزبون في هذا التركيب قطع رُكّبت لاحقاً. تراجع أولاً عن النتيجة التي ركّبتها');
  }
  return { visitTaskResultId: resultId, operationId, openTaskStatus, cancelledActivationTaskId };
}

// ── Activation ───────────────────────────────────────────────────────────
interface ActivationJournal extends StageJournal {
  contractWarranties: { before: Row[]; after: Row[] };
  createdPeriodicTaskId: number | null;
  technicalStateId: number | null;
}

export async function reverseVisitDeviceActivation(
  db: PoolClient, openTaskId: number, target: ResultRevertTarget, reason: string, userId: number,
): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string; cancelledPeriodicTaskId: number | null }> {
  const { why, t, resultId, journalId, effects } = await loadStage<ActivationJournal>(
    db, openTaskId, target, 'device_activation', reason,
  );

  const { rows: [device] } = await db.query(
    'SELECT status, activated_at FROM installed_devices WHERE id = $1 FOR UPDATE', [effects.device.id],
  );
  if (!device || !same(device.status, effects.device.after.status)
      || asJson(device.activated_at) !== asJson(effects.device.after.activated_at)) {
    fail('تغيّرت حالة الجهاز منذ التشغيل');
  }
  const { rows: warranties } = await db.query(
    `SELECT id, status, activated_at, start_date::text, end_date::text
       FROM device_warranties WHERE device_id = $1 AND warranty_type = 'contract' ORDER BY id FOR UPDATE`,
    [effects.device.id],
  );
  if (asJson(warranties) !== asJson(effects.contractWarranties?.after ?? [])) {
    fail('تغيّرت كفالة العقد منذ التشغيل');
  }
  // D3/D15: a golden warranty bought on the running device is built on it.
  const { rows: [golden] } = await db.query(
    `SELECT id FROM device_warranties
      WHERE device_id = $1 AND warranty_type <> 'contract' AND status <> 'cancelled' AND created_at >= $2
      ORDER BY id LIMIT 1`,
    [effects.device.id, t.created_at],
  );
  if (golden) fail(`لا يمكن التراجع لأن كفالة #${golden.id} سُجّلت على الجهاز بعد تشغيله`);
  const periodic = effects.createdPeriodicTaskId != null
    ? await inspectOwnedTask(db, effects.createdPeriodicTaskId, target, 'مهمة الصيانة الدورية', task =>
      Number(task.device_id) === effects.device.id)
    : null;

  const operationId = await openOperation(db, resultId, 'device_activation_reversal', {
    applicationEffectId: journalId, reason: why, userId, voidedTechnicalStateId: effects.technicalStateId ?? null,
    device: { id: effects.device.id, restored: effects.device.before },
    contractWarranties: effects.contractWarranties?.before ?? [],
  }, why);

  await db.query(
    'UPDATE installed_devices SET status = $2, activated_at = $3, updated_at = NOW() WHERE id = $1',
    [effects.device.id, effects.device.before.status, effects.device.before.activated_at ?? null],
  );
  // D5: the baseline reading is marked void, not deleted (migr 519).
  if (effects.technicalStateId != null) {
    await db.query(
      'UPDATE device_technical_states SET voided_at = NOW(), voided_by = $2, void_operation_id = $3 WHERE id = $1 AND voided_at IS NULL',
      [effects.technicalStateId, userId, operationId],
    );
  }
  for (const warranty of effects.contractWarranties?.before ?? []) {
    await db.query(
      `UPDATE device_warranties
          SET status = $2, activated_at = $3, start_date = $4::date, end_date = $5::date, updated_at = NOW()
        WHERE id = $1`,
      [warranty.id, warranty.status, warranty.activated_at ?? null, warranty.start_date ?? null, warranty.end_date ?? null],
    );
  }
  let cancelledPeriodicTaskId: number | null = null;
  if (periodic && effects.createdPeriodicTaskId != null) {
    const cancelled = await cancelOwnedTask(db, effects.createdPeriodicTaskId, periodic, 'activation_reversed',
      `أُلغيت لأن التشغيل الذي أنشأها أُلغي على المهمة #${openTaskId}، عملية تراجع #${operationId}. السبب: ${why}`,
      userId, operationId);
    if (cancelled) cancelledPeriodicTaskId = effects.createdPeriodicTaskId;
  }

  const openTaskStatus = await finishStage(db, openTaskId, target, effects, t, resultId, why, userId, operationId, [
    'الجهاز يعود مركّباً غير مشغّل',
    (effects.contractWarranties?.before ?? []).length > 0 ? 'كفالة العقد تعود لما قبل التشغيل' : null,
    cancelledPeriodicTaskId != null ? `إلغاء مهمة الصيانة الدورية #${cancelledPeriodicTaskId}` : null,
  ].filter((item): item is string => item != null));

  return { visitTaskResultId: resultId, operationId, openTaskStatus, cancelledPeriodicTaskId };
}

// ── Device stages: checkup, disconnection, retrieval, return, transfer ──────
// Read from the shared snapshot journal (deviceStageJournal.ts). Only what the
// result changed is put back, and only while it is still as the result left it.
interface DeviceStageJournal extends StageJournal {
  warranties: { before: Row[]; after: Row[] };
  possession: { closed: Array<{ id: number; end_at: string }>; createdIds: number[] };
  taskRow: { before: Row | null; after: Row | null };
  cancelledTasks: Array<{ id: number; before: Row; after: Row | null }>;
  /** Visit lines of those tasks, and visits left empty (journals since the fix). */
  cancelledVisitTasks?: Array<{ id: number; visitId: number; before: string; after: string }>;
  cancelledVisits?: Array<{ id: number; before: string; after: string; cancellationNotes: string | null }>;
  technicalStateId: number | null;
  blocked: string | null;
}

const STAGE_TABLES = new Set(['installed_devices', 'device_warranties', 'open_tasks']);
/** Task-state columns are put back by finishStage; timestamps are not effects. */
const NOT_RESTORED = new Set(['updated_at', 'status', 'last_waiting_status', 'cancellation_reason', 'expected_date', 'expected_time']);
const changedColumns = (before: Row | null | undefined, after: Row | null | undefined, skip = new Set(['updated_at'])) =>
  Object.keys(after ?? {}).filter(key => !skip.has(key) && /^[a-z_][a-z0-9_]*$/.test(key)
    && asJson(before?.[key]) !== asJson(after?.[key]));

async function restoreColumns(db: PoolClient, table: string, id: number, snapshot: Row, columns: string[]) {
  if (!STAGE_TABLES.has(table)) throw new Error(`restoreColumns: unexpected table ${table}`);
  if (columns.length === 0) return;
  const list = columns.map(column => `"${column}"`).join(', ');
  await db.query(
    `UPDATE ${table} SET (${list}) = (SELECT ${list} FROM jsonb_populate_record(NULL::${table}, $2::jsonb)) WHERE id = $1`,
    [id, JSON.stringify(snapshot)],
  );
}

const STAGE_LABEL: Record<string, string> = {
  device_checkup: 'التشييك', device_disconnection: 'الفك', device_retrieval: 'السحب',
  device_return: 'الإرجاع', device_transfer: 'النقل',
};

export function reverseVisitDeviceStage(taskType: string) {
  return async (
    db: PoolClient, openTaskId: number, target: ResultRevertTarget, reason: string, userId: number,
  ): Promise<{ visitTaskResultId: number; operationId: number; openTaskStatus: string }> => {
    const { why, t, resultId, journalId, effects } = await loadStage<DeviceStageJournal>(db, openTaskId, target, taskType, reason);
    if (effects.blocked) fail(effects.blocked);
    const label = STAGE_LABEL[taskType] ?? taskType;

    // ── D3: everything the result changed is still as it left it ──────────
    const deviceColumns = changedColumns(effects.device.before, effects.device.after);
    const { rows: [deviceNow] } = await db.query(
      'SELECT to_jsonb(d) AS row FROM installed_devices d WHERE d.id = $1 FOR UPDATE', [effects.device.id],
    );
    if (!deviceNow || deviceColumns.some(column => asJson(deviceNow.row[column]) !== asJson(effects.device.after[column]))) {
      fail(`تغيّر الجهاز منذ ${label}`);
    }
    const warrantyChanges = (effects.warranties?.after ?? []).map(after => {
      const before = (effects.warranties?.before ?? []).find(row => Number(row.id) === Number(after.id)) ?? null;
      return { after, before, columns: before ? changedColumns(before, after) : [] };
    }).filter(change => change.columns.length > 0);
    for (const change of warrantyChanges) {
      const { rows: [now] } = await db.query(
        'SELECT to_jsonb(w) AS row FROM device_warranties w WHERE w.id = $1 FOR UPDATE', [change.after.id],
      );
      if (!now || change.columns.some(column => asJson(now.row[column]) !== asJson(change.after[column]))) {
        fail(`تغيّرت الكفالة #${change.after.id} منذ ${label}`);
      }
    }
    const taskColumns = changedColumns(effects.taskRow?.before, effects.taskRow?.after, NOT_RESTORED);
    if (taskColumns.length > 0) {
      const { rows: [taskNow] } = await db.query('SELECT to_jsonb(ot) AS row FROM open_tasks ot WHERE ot.id = $1', [openTaskId]);
      if (taskColumns.some(column => asJson(taskNow?.row[column]) !== asJson(effects.taskRow!.after![column]))) {
        fail('تغيّرت بيانات المهمة منذ تسجيل النتيجة');
      }
    }
    for (const id of effects.possession?.createdIds ?? []) {
      const { rows: [row] } = await db.query(
        'SELECT end_at FROM device_possession_log WHERE id = $1 AND device_id = $2 FOR UPDATE', [id, effects.device.id],
      );
      if (!row || row.end_at != null) fail(`تغيّرت حيازة الجهاز منذ ${label}`);
    }
    for (const closed of effects.possession?.closed ?? []) {
      const { rows: [row] } = await db.query(
        'SELECT end_at::text FROM device_possession_log WHERE id = $1 AND device_id = $2 FOR UPDATE', [closed.id, effects.device.id],
      );
      if (!row || !same(row.end_at, closed.end_at)) fail(`تغيّر سجل الحيازة السابق منذ ${label}`);
    }
    for (const task of effects.cancelledTasks ?? []) {
      const { rows: [now] } = await db.query(
        'SELECT status, cancellation_reason FROM open_tasks WHERE id = $1 FOR UPDATE', [task.id],
      );
      if (!now || !task.after || now.status !== task.after.status || !same(now.cancellation_reason, task.after.cancellation_reason)) {
        fail(`لا يمكن التراجع لأن المهمة #${task.id} التي ألغاها ${label} تغيّرت`);
      }
    }
    for (const visit of effects.cancelledVisits ?? []) {
      const { rows: [now] } = await db.query('SELECT status FROM field_visits WHERE id = $1 FOR UPDATE', [visit.id]);
      if (!now || now.status !== visit.after) fail(`لا يمكن التراجع لأن الزيارة #${visit.id} التي ألغاها ${label} تغيّرت`);
    }
    for (const line of effects.cancelledVisitTasks ?? []) {
      const { rows: [now] } = await db.query('SELECT status FROM visit_tasks WHERE id = $1 FOR UPDATE', [line.id]);
      if (!now || now.status !== line.after) fail(`لا يمكن التراجع لأن مهمة الزيارة #${line.id} التي ألغاها ${label} تغيّرت`);
    }

    // ── The operation (D11), recorded before every log write ─────────────
    const { rows: removedPossession } = (effects.possession?.createdIds ?? []).length > 0
      ? await db.query('DELETE FROM device_possession_log WHERE id = ANY($1::bigint[]) RETURNING *', [effects.possession.createdIds])
      : { rows: [] as Row[] };
    if ((effects.possession?.closed ?? []).length > 0) {
      await db.query('UPDATE device_possession_log SET end_at = NULL WHERE id = ANY($1::bigint[])',
        [effects.possession.closed.map(row => Number(row.id))]);
    }
    // A successful checkup must point at its reading (CHECK) and the reverted
    // result keeps its details (D5): the reading stays, marked void (migr 519).
    const technicalState: Row | null = null;
    const operationId = await openOperation(db, resultId, `${taskType}_reversal`, {
      applicationEffectId: journalId, reason: why, userId,
      removedPossession, removedTechnicalState: technicalState ?? null,
      device: { id: effects.device.id, columns: deviceColumns },
      warranties: warrantyChanges.map(change => ({ id: change.after.id, columns: change.columns })),
      taskColumns, restoredTaskIds: (effects.cancelledTasks ?? []).map(task => task.id),
      restoredVisitTaskIds: (effects.cancelledVisitTasks ?? []).map(line => line.id),
      restoredVisitIds: (effects.cancelledVisits ?? []).map(visit => visit.id),
      voidedTechnicalStateId: effects.technicalStateId ?? null,
    }, why);
    if (effects.technicalStateId != null) {
      await db.query(
        'UPDATE device_technical_states SET voided_at = NOW(), voided_by = $2, void_operation_id = $3 WHERE id = $1 AND voided_at IS NULL',
        [effects.technicalStateId, userId, operationId],
      );
    }

    await restoreColumns(db, 'installed_devices', effects.device.id, effects.device.before, deviceColumns);
    for (const change of warrantyChanges) {
      await restoreColumns(db, 'device_warranties', Number(change.after.id), change.before!, change.columns);
    }
    if (taskColumns.length > 0) await restoreColumns(db, 'open_tasks', openTaskId, effects.taskRow.before!, taskColumns);
    for (const task of effects.cancelledTasks ?? []) {
      await db.query(
        `UPDATE open_tasks SET status = $2, cancellation_reason = $3, last_waiting_status = $4, updated_at = NOW()
          WHERE id = $1`,
        [task.id, task.before.status, task.before.cancellation_reason ?? null, task.before.last_waiting_status ?? null],
      );
      await db.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, context, created_at)
         VALUES ($1, 'status_change', $2, $3, $4, $5, $6, 'result_revert', NOW())`,
        [task.id, userId, task.after?.status ?? null, task.before.status,
         `أُعيدت لأن ${label} الذي ألغاها أُلغي على المهمة #${openTaskId}، عملية تراجع #${operationId}. السبب: ${why}`, operationId],
      );
    }
    // The lines go back to their visits, and a visit the result emptied is
    // booked again.
    for (const visit of effects.cancelledVisits ?? []) {
      await db.query(
        'UPDATE field_visits SET status = $2, cancellation_notes = $3, updated_at = NOW() WHERE id = $1',
        [visit.id, visit.before, visit.cancellationNotes ?? null],
      );
    }
    for (const line of effects.cancelledVisitTasks ?? []) {
      await db.query('UPDATE visit_tasks SET status = $2, updated_at = NOW() WHERE id = $1', [line.id, line.before]);
    }

    const openTaskStatus = await finishStage(db, openTaskId, target, effects, t, resultId, why, userId, operationId, [
      deviceColumns.length > 0 ? 'الجهاز يعود إلى حالته قبل النتيجة' : null,
      warrantyChanges.length > 0 ? 'الكفالة تعود لما قبل النتيجة' : null,
      removedPossession.length > 0 ? 'الحيازة تعود لما قبل النتيجة' : null,
      effects.technicalStateId != null ? 'إلغاء القراءة الفنية' : null,
      (effects.cancelledTasks ?? []).length > 0 ? `إعادة ${effects.cancelledTasks.length} مهمة ألغتها النتيجة` : null,
      (effects.cancelledVisits ?? []).length > 0 ? `إعادة ${effects.cancelledVisits!.length} زيارة أُلغيت معها` : null,
    ].filter((item): item is string => item != null));
    return { visitTaskResultId: resultId, operationId, openTaskStatus };
  };
}
