import {inspectMaintenance,isMaintenance} from './maintenanceReversal.js';
import {readingKeys,validateReading} from './maintenanceApproval.js';
// ============================================================
// resultCorrection.ts — simple correction of a recorded result (DEC-023 D17)
// ============================================================
// A field is corrected in place, without a revert, when its value stays in the
// result rows and nothing was written from it into a device, contract, money,
// task, date or performance report. The list below is the D17 table, by task
// type; every other field goes through the revert (D1).
//
//   * who / when: the same as a revert — visit results: field_visits.edit_results
//     on the visit branch, inside the visit window (D7/D8), never after closed;
//     office results: the key that recorded them, in the task branch, inside the
//     window from the result (DEC-027 §3);
//   * reason: required;
//   * history: the snapshot trigger keeps the version in
//     visit_task_result_revisions (with the reason), and one result_corrected
//     event per field goes to the task log (before, after, reason, who);
//   * the visit does not enter edit mode (D6) and its completion is untouched;
//   * a technical reading is corrected on the row the result created, found
//     through its effects journal (D2); results before the journal cannot.
// Photos are add-only in D17; no screen adds photos yet, so they are not here.
// ============================================================

import type { PoolClient } from 'pg';
import { evaluateMembraneEfficiency, membraneEfficiencyIssueMessage } from '@golden-crm/shared';
import { assertVisitEditable, loadVisitEditState } from './visitResultRevert.js';
import { getTaskResultEditWindowHours, isWithinEditWindow } from './taskResultEditWindow.js';
import { TECH_STATE_COLUMN_MAP } from './visitTaskResultReflection.js';

export class ResultCorrectionError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.name = 'ResultCorrectionError';
    this.status = status;
  }
}

type Db = Pick<PoolClient, 'query'>;

interface Target { table: string; column: string }
interface FieldDef {
  key: string;
  label: string;
  kind: 'text' | 'required_text' | 'choice';
  /** Every copy of the value; the first one is read, all are written. */
  targets: Target[];
  options?: Array<{ value: string; label: string }>;
}

const RESULT_NOTES: Target = { table: 'visit_task_results', column: 'closing_notes' };
const notes = (...copies: Target[]): FieldDef => ({
  key: 'notes', label: 'الملاحظات', kind: 'text', targets: [RESULT_NOTES, ...copies],
});
const technicalNotes = (table: string): FieldDef => ({
  key: 'technical_notes', label: 'الملاحظات الفنية', kind: 'text', targets: [{ table, column: 'technical_notes' }],
});

/** D17 by task type. `reading` marks the types whose journal names a reading. */
export const CORRECTABLE_RESULT_FIELDS: Record<string, { fields: FieldDef[]; reading?: boolean }> = {
  emergency_maintenance:{fields:[]}, periodic_maintenance:{fields:[]},
  installment_collection: { fields: [notes({ table: 'visit_task_installment_collection_results', column: 'notes' })] },
  device_delivery: {
    fields: [
      notes({ table: 'visit_task_device_delivery_results', column: 'notes' }),
      {
        key: 'delivery_condition', label: 'حالة الجهاز عند التسليم', kind: 'choice',
        targets: [{ table: 'visit_task_device_delivery_results', column: 'delivery_condition' }],
        options: [
          { value: 'perfect', label: 'سليم' },
          { value: 'minor_damage', label: 'ضرر بسيط' },
          { value: 'missing_accessories', label: 'ملحقات ناقصة' },
        ],
      },
    ],
  },
  gift_delivery: { fields: [notes({ table: 'visit_task_gift_delivery_results', column: 'notes' })] },
  golden_warranty_card_delivery: { fields: [notes()] },
  golden_warranty_offer: { fields: [notes()] },
  device_demo: { fields: [notes({ table: 'visit_task_device_demo_results', column: 'closing_notes' })] },
  device_installation: {
    fields: [
      // The installation window writes one note into both columns.
      notes({ table: 'visit_task_device_installation_results', column: 'technical_notes' }),
      {
        key: 'receiver_name', label: 'اسم المستلم', kind: 'required_text',
        targets: [{ table: 'visit_task_device_installation_results', column: 'receiver_name' }],
      },
    ],
  },
  device_activation: {
    fields: [
      notes(),
      { key: 'training_notes', label: 'ملاحظات التدريب', kind: 'text',
        targets: [{ table: 'visit_task_device_activation_results', column: 'training_notes' }] },
    ],
    reading: true,
  },
  // The checkup window has one note; the result notes fall back to it (closing ?? notes ?? technical).
  device_checkup: {
    fields: [notes({ table: 'visit_task_device_checkup_results', column: 'technical_notes' })], reading: true,
  },
  device_disconnection: { fields: [notes(), technicalNotes('visit_task_device_disconnection_results')] },
  device_retrieval: { fields: [notes(), technicalNotes('visit_task_device_retrieval_results')] },
  device_return: { fields: [notes(), technicalNotes('visit_task_device_return_results')] },
  device_transfer: { fields: [notes(), technicalNotes('visit_task_device_transfer_results')] },
};

// Tables and columns above are constants; they are the only identifiers interpolated.
const whereKey = (table: string) => (table === 'visit_task_results' ? 'id' : 'visit_task_result_id');

interface LoadedResult {
  id: number;
  openTaskId: number;
  taskType: string;
  channel: string;
  visitId: number | null;
  createdAt: string;
  taskBranchId: number;
  clientBranchId: number | null;
}

async function loadResult(db: Db, openTaskId: number, resultId: number, lock: boolean): Promise<LoadedResult> {
  const { rows: [row] } = await db.query(
    `SELECT r.id, r.execution_channel, r.created_at, r.reverted_at,
            ot.id AS open_task_id, ot.task_type, ot.branch_id, c.branch_id AS client_branch_id,
            vt.field_visit_id
       FROM visit_task_results r
       LEFT JOIN visit_tasks vt ON vt.id = r.visit_task_id
       JOIN open_tasks ot ON ot.id = COALESCE(r.open_task_id, vt.source_open_task_id)
       LEFT JOIN clients c ON c.id = ot.client_id
      WHERE r.id = $1
      ${lock ? 'FOR UPDATE OF r' : ''}`,
    [resultId],
  );
  if (!row || Number(row.open_task_id) !== openTaskId) throw new ResultCorrectionError('النتيجة غير موجودة لهذه المهمة', 404);
  if (row.reverted_at) throw new ResultCorrectionError('هذه النتيجة متراجَع عنها — لا تُصحَّح');
  return {
    id: Number(row.id),
    openTaskId: Number(row.open_task_id),
    taskType: String(row.task_type),
    channel: String(row.execution_channel ?? 'field_visit'),
    visitId: row.field_visit_id == null ? null : Number(row.field_visit_id),
    createdAt: row.created_at,
    taskBranchId: Number(row.branch_id),
    clientBranchId: row.client_branch_id == null ? null : Number(row.client_branch_id),
  };
}

export interface CorrectionAuthorizer {
  maintenance?:(db:Db,visitId:number,lock:boolean)=>Promise<boolean>;
  /** field_visits.edit_results on the visit branch. */
  visit: (branchId: number) => boolean;
  /** The office key that records this task type, in the task branch. */
  office: (taskType: string, branchId: number) => boolean;
}

/** Throws why the result cannot be corrected now by this user. */
async function assertCorrectable(db: Db, result: LoadedResult, authorizer: CorrectionAuthorizer, lock: boolean) {
  if (result.channel === 'field_visit') {
    if (result.visitId == null) throw new ResultCorrectionError('النتيجة غير مرتبطة بزيارة', 404);
    if(isMaintenance(result.taskType)&&!await authorizer.maintenance?.(db,result.visitId,lock))
      throw new ResultCorrectionError('الزيارة خارج نطاق صلاحيتك',403);
    const state = await loadVisitEditState(db, result.visitId, lock);
    if (state && !authorizer.visit(state.branchId)) {
      throw new ResultCorrectionError('ليست لديك صلاحية تعديل نتائج زيارات هذا الفرع', 403);
    }
    try {
      assertVisitEditable(state);
    } catch (error) {
      throw new ResultCorrectionError((error as Error).message, (error as any).status ?? 409);
    }
    return;
  }
  if (result.taskBranchId !== result.clientBranchId || !authorizer.office(result.taskType, result.taskBranchId)) {
    throw new ResultCorrectionError('ليست لديك صلاحية تصحيح نتائج المكتب في هذا الفرع', 403);
  }
  if (!isWithinEditWindow(result.createdAt, await getTaskResultEditWindowHours())) {
    throw new ResultCorrectionError('انتهت مهلة تعديل هذه النتيجة');
  }
}

/** The reading this result created, from its own journal (D2). */
async function findReading(db: Db, result: LoadedResult, lock: boolean): Promise<Record<string, any> | null> {
  if (!CORRECTABLE_RESULT_FIELDS[result.taskType]?.reading) return null;
  const { rows: [journal] } = await db.query(
    `SELECT (payload->>'technicalStateId')::int AS state_id FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = $2 ORDER BY id LIMIT 1`,
    [result.id, result.taskType],
  );
  if (journal?.state_id == null) return null;
  const { rows: [state] } = await db.query(
    `SELECT * FROM device_technical_states WHERE id = $1 AND voided_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
    [journal.state_id],
  );
  return state ?? null;
}

async function readField(db: Db, resultId: number, field: FieldDef): Promise<string | null> {
  const { table, column } = field.targets.length > 1 ? field.targets[1] : field.targets[0];
  // A copy in a detail table is the type's own value; the result row is the fallback.
  const { rows: [row] } = await db.query(
    `SELECT ${column} AS value FROM ${table} WHERE ${whereKey(table)} = $1 ORDER BY 1 LIMIT 1`, [resultId],
  );
  if (row?.value != null || field.targets.length === 1) return row?.value ?? null;
  const { rows: [base] } = await db.query(`SELECT closing_notes AS value FROM visit_task_results WHERE id = $1`, [resultId]);
  return base?.value ?? null;
}

const readingToCamel = (state: Record<string, any>) => Object.fromEntries(
  Object.entries(TECH_STATE_COLUMN_MAP).map(([camel, column]) => [camel, state[column] ?? null]),
);

const TRANSFER_INSTRUMENTS = ['sham_cash', 'syriatel_cash', 'mtn_cash', 'alharam', 'bank_transfer'];

/**
 * Phase 2 (owner decision 2026-12-02): the collection result as it was
 * recorded, so its own window can show it frozen with only the notes open.
 * Payments come from whichever ledger the receivable uses.
 */
async function loadSavedCollection(db: Db, resultId: number) {
  const { rows: [row] } = await db.query(
    `SELECT r.final_decision, s.amount_before_syp, s.paid_amount_syp, s.remaining_after_syp, s.due_today_syp,
            s.day_rate, s.next_expected_date::text AS next_expected_date, s.next_priority, s.receivable_source_type,
            COALESCE(pr.metadata->>'label', pr.value, rr.metadata->>'label', rr.value, fr.metadata->>'label', fr.value) AS reason_label
       FROM visit_task_results r
       JOIN visit_task_installment_collection_results s ON s.visit_task_result_id = r.id
       LEFT JOIN system_lists pr ON pr.id = s.partial_payment_reason_id
       LEFT JOIN system_lists rr ON rr.id = s.reschedule_reason_id
       LEFT JOIN system_lists fr ON fr.id = s.refusal_reason_id
      WHERE r.id = $1`,
    [resultId],
  );
  if (!row) return null;
  const { rows: payments } = await db.query(
    `SELECT method, currency, amount_value, exchange_rate, amount_syp, reference_number, barter_name AS barter
       FROM contract_payment_entries WHERE visit_task_result_id = $1 AND reverses_entry_id IS NULL AND entry_type <> 'refund'
     UNION ALL
     SELECT method, currency, amount_value, exchange_rate, amount_syp, reference_number, barter_name
       FROM device_warranty_payments WHERE visit_task_result_id = $1 AND reverses_entry_id IS NULL AND entry_type <> 'refund'
     UNION ALL
     SELECT method, currency, amount_value, exchange_rate, amount_syp, NULL, barter_description
       FROM emergency_payment_entries WHERE visit_task_result_id = $1 AND reverses_entry_id IS NULL AND entry_type <> 'refund'`,
    [resultId],
  );
  const amount = (value: unknown) => (value == null ? null : Number(value));
  return {
    decision: String(row.final_decision),
    amountBeforeSyp: amount(row.amount_before_syp),
    paidAmountSyp: amount(row.paid_amount_syp),
    remainingAfterSyp: amount(row.remaining_after_syp),
    dueTodaySyp: amount(row.due_today_syp),
    dayRate: amount(row.day_rate),
    reasonLabel: row.reason_label ?? null,
    nextExpectedDate: row.next_expected_date ?? null,
    nextPriority: row.next_priority ?? null,
    payments: payments.map(payment => {
      const instrument = String(payment.method ?? '');
      const category = instrument === 'barter' || payment.barter ? 'barter'
        : TRANSFER_INSTRUMENTS.includes(instrument) ? 'transfer' : 'hand';
      return {
        category, instrument,
        currency: String(payment.currency ?? '').toLowerCase() === 'usd' ? 'usd' : 'syp',
        amountValue: amount(payment.amount_value),
        exchangeRate: amount(payment.exchange_rate),
        amountSyp: amount(payment.amount_syp),
        referenceNumber: payment.reference_number ?? null,
        barterDescription: payment.barter ?? null,
      };
    }),
  };
}

/** The detail table each type writes (one row per result; a gift result has one per gift). */
const DETAIL_TABLES: Record<string, string | null> = {
  device_delivery: 'visit_task_device_delivery_results',
  device_installation: 'visit_task_device_installation_results',
  device_activation: 'visit_task_device_activation_results',
  device_checkup: 'visit_task_device_checkup_results',
  device_disconnection: 'visit_task_device_disconnection_results',
  device_retrieval: 'visit_task_device_retrieval_results',
  device_return: 'visit_task_device_return_results',
  device_transfer: 'visit_task_device_transfer_results',
  device_demo: 'visit_task_device_demo_results',
  gift_delivery: 'visit_task_gift_delivery_results',
  // These two keep what they did in the effects journal only.
  golden_warranty_card_delivery: null,
  golden_warranty_offer: null,
};

/**
 * Phase 2: the result as recorded, for every type whose window opens locked:
 * the decision, the detail row(s), the label of each *_reason_id, and the
 * type's own effects journal (what the result did, for types without a table).
 */
async function loadSavedDetail(db: Db, resultId: number, taskType: string) {
  const { rows: [result] } = await db.query(
    'SELECT final_decision, reason_code FROM visit_task_results WHERE id = $1', [resultId],
  );
  if (!result) return null;
  const table = DETAIL_TABLES[taskType];
  const details: Array<Record<string, any>> = table
    ? (await db.query(`SELECT to_jsonb(d) AS row FROM ${table} d WHERE d.visit_task_result_id = $1 ORDER BY d.id`, [resultId]))
      .rows.map(row => row.row)
    : [];
  const reasonKeys = [...new Set(details.flatMap(row => Object.keys(row)
    .filter(key => /_reason_id$|^reason_code_id$/.test(key) && row[key] != null)))];
  const reasonIds = [...new Set(details.flatMap(row => reasonKeys.map(key => Number(row[key])).filter(Number.isFinite)))];
  const labels = new Map<number, string>(reasonIds.length === 0 ? [] : (await db.query(
    `SELECT id, COALESCE(metadata->>'label', value) AS label FROM system_lists WHERE id = ANY($1::int[])`, [reasonIds],
  )).rows.map(row => [Number(row.id), String(row.label)]));
  const reasonLabels = Object.fromEntries(reasonKeys
    .map(key => [key, labels.get(Number(details[0]?.[key])) ?? null])
    .filter(([, label]) => label != null));
  const { rows: [journal] } = await db.query(
    `SELECT payload FROM task_result_effects WHERE visit_task_result_id = $1 AND effect_type = $2 ORDER BY id LIMIT 1`,
    [resultId, taskType],
  );
  return {
    decision: String(result.final_decision),
    reasonCode: result.reason_code ?? null,
    reasonLabel: (Object.values(reasonLabels)[0] as string | undefined) ?? null,
    reasonLabels,
    detail: details[0] ?? null,
    details,
    journal: journal?.payload ?? null,
    warranties: taskType === 'golden_warranty_offer' ? await loadActivatedWarranties(db, journal?.payload) : [],
  };
}

/**
 * A golden offer activation's terms, read from the warranties it created (the
 * journal names them and their payments): what the activation form had entered.
 */
async function loadActivatedWarranties(db: Db, journal: any) {
  const recorded: any[] = Array.isArray(journal?.warranties) ? journal.warranties : [];
  const ids = recorded.map(item => Number(item.warrantyId)).filter(Number.isFinite);
  if (ids.length === 0) return [];
  const paymentIds = recorded.flatMap(item => (Array.isArray(item.paymentIds) ? item.paymentIds : []))
    .map(Number).filter(Number.isFinite);
  const { rows: warranties } = await db.query(
    `SELECT id, device_id, start_date::text, end_date::text, months, total_value, payment_type, installments_count, status
       FROM device_warranties WHERE id = ANY($1::int[]) ORDER BY id`,
    [ids],
  );
  const { rows: payments } = paymentIds.length === 0 ? { rows: [] as any[] } : await db.query(
    `SELECT id, warranty_id, method, currency, amount_value, amount_syp, barter_name, barter_value_syp
       FROM device_warranty_payments WHERE id = ANY($1::int[]) ORDER BY id`,
    [paymentIds],
  );
  return warranties.map(row => ({
    warrantyId: Number(row.id),
    deviceId: Number(row.device_id),
    startDate: row.start_date,
    endDate: row.end_date,
    months: row.months != null ? Number(row.months) : null,
    totalValue: row.total_value != null ? Number(row.total_value) : null,
    paymentType: row.payment_type ?? null,
    installmentsCount: row.installments_count != null ? Number(row.installments_count) : null,
    status: row.status ?? null,
    payments: payments.filter(payment => Number(payment.warranty_id) === Number(row.id)).map(payment => ({
      method: payment.method,
      currency: payment.currency,
      amountValue: payment.amount_value != null ? Number(payment.amount_value) : null,
      amountSyp: payment.amount_syp != null ? Number(payment.amount_syp) : null,
      barterName: payment.barter_name ?? null,
    })),
  }));
}

async function loadSaved(db: Db, result: LoadedResult) {
  if (result.taskType === 'installment_collection') return loadSavedCollection(db, result.id);
  if (result.taskType in DETAIL_TABLES) return loadSavedDetail(db, result.id, result.taskType);
  return null;
}

/** What the correction form shows: the fields, their values, and whether it is allowed now. */
export async function describeResultCorrection(
  db: Db, openTaskId: number, resultId: number, authorizer: CorrectionAuthorizer,
) {
  const result = await loadResult(db, openTaskId, resultId, false);
  const spec = CORRECTABLE_RESULT_FIELDS[result.taskType];
  if (!spec) throw new ResultCorrectionError('لا توجد حقول قابلة للتصحيح البسيط لهذا النوع — استخدم التراجع');
  let blockedReason: string | null = null;
  try { await assertCorrectable(db, result, authorizer, false); } catch (error) { blockedReason = (error as Error).message; }
  if(isMaintenance(result.taskType)){
    let fields:any[]=[];
    if(!blockedReason)try{fields=(await maintenanceFields(db,result,false)).fields.map(({section,column,...publicField})=>publicField)}
    catch(e){blockedReason=(e as Error).message}
    return {resultId,taskType:result.taskType,channel:result.channel,allowed:!blockedReason,blockedReason,fields,reading:null,saved:null};
  }
  const fields = [];
  for (const field of spec.fields) {
    fields.push({ key: field.key, label: field.label, kind: field.kind, options: field.options ?? null,
      value: await readField(db, result.id, field) });
  }
  const reading = await findReading(db, result, false);
  return {
    resultId: result.id, taskType: result.taskType, channel: result.channel,
    allowed: blockedReason == null, blockedReason, fields,
    reading: reading ? { id: Number(reading.id), values: readingToCamel(reading) } : null,
    saved: await loadSaved(db, result),
  };
}

const clean = (value: unknown) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value));
const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || String(a ?? '') === String(b ?? '');

export async function correctTaskResult(
  db: PoolClient,
  input: {
    openTaskId: number; resultId: number; userId: number; reason: string;
    changes: Record<string, unknown>; reading?: Record<string, unknown> | null;
    authorizer: CorrectionAuthorizer;
  },
) {
  const why = clean(input.reason);
  if (!why) throw new ResultCorrectionError('سبب التصحيح مطلوب', 400);
  const result = await loadResult(db, input.openTaskId, input.resultId, true);
  const spec = CORRECTABLE_RESULT_FIELDS[result.taskType];
  if (!spec) throw new ResultCorrectionError('لا توجد حقول قابلة للتصحيح البسيط لهذا النوع — استخدم التراجع');
  await assertCorrectable(db, result, input.authorizer, true);

  if(isMaintenance(result.taskType)){
    if(input.reading) throw new ResultCorrectionError('حدد مرحلة القراءة',400);
    return correctMaintenance(db,result,input.changes??{},why,input.userId);
  }
  const changes = input.changes ?? {};
  const unknown = Object.keys(changes).filter(key => !spec.fields.some(field => field.key === key));
  if (unknown.length > 0) {
    throw new ResultCorrectionError(`لا يُصحَّح هذا الحقل تصحيحاً بسيطاً — استخدم التراجع (${unknown.join('، ')})`, 400);
  }

  const edits: Array<{ field: FieldDef; before: string | null; after: string | null }> = [];
  for (const field of spec.fields) {
    if (!(field.key in changes)) continue;
    const text = clean(changes[field.key]);
    const after = text === '' ? null : text;
    if (field.kind === 'required_text' && after == null) throw new ResultCorrectionError(`${field.label} لا يقبل قيمة فارغة`, 400);
    if (field.kind === 'choice' && after != null && !field.options?.some(option => option.value === after)) {
      throw new ResultCorrectionError(`${field.label}: قيمة غير صالحة`, 400);
    }
    const before = await readField(db, result.id, field);
    if (!same(before, after)) edits.push({ field, before, after });
  }

  // Reading: only the columns that changed, on the row this result created.
  let readingEdit: { id: number; before: Record<string, unknown>; after: Record<string, unknown> } | null = null;
  if (input.reading != null) {
    const state = await findReading(db, result, true);
    if (!state) throw new ResultCorrectionError('لا توجد قراءة فنية قابلة للتصحيح لهذه النتيجة', 400);
    const current = readingToCamel(state);
    const next = { ...current };
    for (const [camel, value] of Object.entries(input.reading)) {
      if (!(camel in TECH_STATE_COLUMN_MAP)) throw new ResultCorrectionError(`حقل قراءة غير معروف: ${camel}`, 400);
      next[camel] = value === '' ? null : value;
    }
    const membrane = evaluateMembraneEfficiency(next.membraneInputTds, next.membraneOutputTds);
    if (membrane.status === 'invalid') throw new ResultCorrectionError(membraneEfficiencyIssueMessage(membrane.issue), 400);
    const changed = Object.keys(next).filter(camel => !same(current[camel], next[camel]));
    if (changed.length > 0) {
      readingEdit = {
        id: Number(state.id),
        before: Object.fromEntries(changed.map(camel => [camel, current[camel]])),
        after: Object.fromEntries(changed.map(camel => [camel, next[camel]])),
      };
    }
  }

  if (edits.length === 0 && !readingEdit) throw new ResultCorrectionError('لا يوجد تغيير للحفظ', 400);

  // The snapshot trigger keeps the version with this reason; it leaves the log to us.
  await db.query(
    `SELECT set_config('app.change_context', 'result_correction', true),
            set_config('app.change_reason', $1, true)`,
    [why],
  );
  for (const { field, after } of edits) {
    for (const { table, column } of field.targets) {
      await db.query(`UPDATE ${table} SET ${column} = $2 WHERE ${whereKey(table)} = $1`, [result.id, after]);
    }
  }
  if (readingEdit) {
    const columns = Object.keys(readingEdit.after).map(camel => TECH_STATE_COLUMN_MAP[camel]);
    await db.query(
      `UPDATE device_technical_states SET ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [readingEdit.id, ...Object.values(readingEdit.after)],
    );
  }
  // Touch the result so the revision is taken at commit.
  await db.query('UPDATE visit_task_results SET updated_at = NOW() WHERE id = $1', [result.id]);

  const events: Array<{ label: string; before: string | null; after: string | null }> = edits.map(edit => ({
    label: edit.field.label, before: edit.before, after: edit.after,
  }));
  if (readingEdit) {
    events.push({ label: 'القراءة الفنية', before: JSON.stringify(readingEdit.before), after: JSON.stringify(readingEdit.after) });
  }
  for (const event of events) {
    await db.query(
      `INSERT INTO task_activity_log
         (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, tx_id, source, context)
       VALUES ($1, 'result_corrected', $2, $3, $4, $5, $6, txid_current(), 'app', 'result_correction')`,
      [result.openTaskId, input.userId, `${event.label}: ${event.before ?? '—'}`, `${event.label}: ${event.after ?? '—'}`,
        why, result.id],
    );
  }

  return {
    resultId: result.id,
    corrected: edits.map(edit => edit.field.key).concat(readingEdit ? ['reading'] : []),
  };
}
const maintenanceLabels=['نوع المصدر','عيار المصدر','ضغط المياه','كاسر الضغط','عيار الحنفية','ضغط المضخة','عيار الخرج','عيار الدخل','التدفق','حجم الكأس','ترانس التعقيم','لمبة التعقيم','سليفة التعقيم','عيار الهاي برشر','لو برشر','عيار الخزان','نوع القسام','ترانس المضخة','صباب الخامسة','التوصيلة','الملاحظات'];
async function maintenanceFields(db:Db,r:LoadedResult,lock:boolean){
  if(r.channel!=='field_visit')throw new ResultCorrectionError('سياق زيارة الصيانة مطلوب');
  let state;
  try {state=await inspectMaintenance(db,r.openTaskId,r.id,lock,false)}
  catch(e){throw new ResultCorrectionError((e as Error).message)}
  const {before,after,created,detail}=state;
  const fields:Array<{key:string;label:string;value:string|null;kind:'text';section:string;column:string}>=[];
  function field(section:string,column:string,label:string){
    const value=after[section][column];
    fields.push({key:section+'.'+column,label,value:value==null?null:String(value),kind:'text',section,column});
  }
  if(after.action&&!detail.operational) field('action','technician_notes','ملاحظات الفني');
  if(after.costs&&!detail.operational){
    field('costs','invoice_notes','ملاحظات الفاتورة الوصفية');
    if(!detail.refusal&&!created.workshopRetrievals.length&&!created.followUpTaskIds.length&&
       !['cancelled','not_performed'].includes(detail.decision)) field('costs','closing_notes','ملاحظات الإغلاق');
  }
  if(!detail.operational&&!['completed','closed','cancelled'].includes(after.task.status)){
    for(const phase of ['pre','post']){
      const k=phase+'State',row=after[k];
      if(!row||row.id===before[k]?.id||row.phase!==phase||Number(row.open_task_id)!==r.openTaskId||
         Number(row.installed_device_id)!==Number(after.task.device_id)||row.voided_at)continue;
      [...readingKeys,'additionalNotes'].forEach((key,i)=>field(k,TECH_STATE_COLUMN_MAP[key],(phase==='pre'?'قبل · ':'بعد · ')+maintenanceLabels[i]));
    }
  }
  return {fields,state};
}

async function correctMaintenance(db:PoolClient,r:LoadedResult,changes:Record<string,unknown>,why:string,user:number){
 const {fields,state}=await maintenanceFields(db,r,true);
 const payload=structuredClone(state.row.payload);
 const edits=[];
 for(const [key,value] of Object.entries(changes)){
    const f=fields.find(x=>x.key===key);
    if(!f)throw new ResultCorrectionError('الحقل محمي أو مجمد، لا يمكن تصحيحه مباشرة',400);
    const next=clean(value)||null;
    if(same(next,f.value))continue;
    payload.after[f.section][f.column]=next;
    edits.push({...f,next});
 }
 if(!edits.length)throw new ResultCorrectionError('لا يوجد تغيير للحفظ',400);
 await db.query("SELECT set_config('app.change_context','result_correction',true),set_config('app.change_reason',$1,true)",[why]);
 const tables:Record<string,string>={action:'emergency_maintenance_actions',costs:'emergency_result_costs',preState:'device_technical_states',postState:'device_technical_states'};
 for(const section of Object.keys(tables)){
   const changesHere=edits.filter(e=>e.section===section);
   if(!changesHere.length)continue;
   const row=payload.after[section];
   if(section.endsWith('State')){
     const b=readingToCamel(row);
     try{validateReading(b)}catch(e){throw new ResultCorrectionError((e as Error).message,400)}
     const check=evaluateMembraneEfficiency(b.membraneInputTds,b.membraneOutputTds);
     if(check.status==='invalid')throw new ResultCorrectionError(membraneEfficiencyIssueMessage(check.issue),400);
   }
   const cols=changesHere.map((e,i)=>e.column+'=$'+(i+2));
   const changed=await db.query(`UPDATE ${tables[section]} t SET ${cols.join(',')} WHERE id=$1 AND to_jsonb(t)=$${cols.length+2}::jsonb RETURNING to_jsonb(t) updated`,
     [row.id,...changesHere.map(e=>e.next),JSON.stringify(state.after[section])]);
   if(!changed.rowCount)throw new ResultCorrectionError('تغيّرت البيانات أثناء التصحيح');
   payload.after[section]=changed.rows[0].updated;
 }
 for(const e of edits){
   if(e.column==='closing_notes'){
     const changed=await db.query('UPDATE visit_task_results SET closing_notes=$2 WHERE id=$1 AND closing_notes IS NOT DISTINCT FROM $3',[r.id,e.next,e.value]);
     if(!changed.rowCount)throw new ResultCorrectionError('ملاحظات الإغلاق غير متطابقة');
   }
   await db.query(`INSERT INTO task_activity_log(task_id,event_type,performed_by,old_value,new_value,reason,reference_id,tx_id,source,context)
    VALUES($1,'result_corrected',$2,$3,$4,$5,$6,txid_current(),'app','result_correction')`,
   [r.openTaskId,user,e.label+' '+(e.value??'—'),e.label+' '+(e.next??'—'),why,r.id]);
 }
 await db.query('UPDATE visit_task_results SET updated_at=now() WHERE id=$1',[r.id]);
 payload.correction={previousEffect:state.row.effect,user,why,keys:edits.map(e=>e.key)};
 await db.query('INSERT INTO task_result_effects(visit_task_result_id,effect_type,payload) VALUES ($1,$2,$3::jsonb)',[r.id,r.taskType,JSON.stringify(payload)]);
 return {resultId:r.id,corrected:edits.map(e=>e.key)};
}
