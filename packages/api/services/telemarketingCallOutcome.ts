// DEC-034 D1/D2/D4 — everything a call leaves behind is written by the server,
// in the caller's transaction.
//
//   D1  POST /telemarketing/call-logs is the only request the workspace sends
//       after a call: both call tables, the task links, the chosen number's
//       status, the follow-up and the card status are written together, or
//       nothing is. The browser no longer writes customer_call_logs, open_tasks
//       or clients.contacts because of a call.
//   D2  a follow-up acts on the tasks the telemarketer picks (at least one):
//       they become needs_follow_up with the date, priority and waiting reason;
//       the others are untouched; the contact target stays contacted.
//   D4  the communication channel comes from a fixed list; the legacy
//       communication_method column is derived from it.
//   +   (2026-12-14) the follow-up reason is mandatory, from
//       customer_followup_reasons, and is kept on the call itself
//       (customer_call_logs.followup_reason_*, migration 531).
//
// Access, branch, contact-control and the target lock are checked by the
// route before this runs; this module owns the data rules.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  OUTCOME_MAP,
  PHONE_STATUS_TO_CONTACT_ENTRY,
  OPEN_TASK_PRE_SCHEDULE_CANCELLABLE_STATUSES,
  isFollowUpOutcomeCode,
  normaliseOutcomeCode,
  type PhoneStatusUpdate,
  type TelemarketingOutcomeCode,
} from '@golden-crm/shared';
import { markContactTargetFirstContact } from './contactTargetLocks.js';
import { syncContactTargetSiblingItems } from './taskListItemSync.js';

export const FOLLOWUP_REASON_CATEGORY = 'customer_followup_reasons';


// ── D4: communication channel ───────────────────────────────────────────────
export const COMMUNICATION_CHANNELS = ['cellular_call', 'cellular_text', 'whatsapp_call', 'whatsapp_text'] as const;
export const COMMUNICATION_METHODS = ['phone', 'cellular_text', 'whatsapp_text', 'whatsapp_voice'] as const;
export type CommunicationChannel = typeof COMMUNICATION_CHANNELS[number];
export type CommunicationMethod = typeof COMMUNICATION_METHODS[number];

const CHANNEL_TO_METHOD: Record<CommunicationChannel, CommunicationMethod> = {
  cellular_call: 'phone',
  cellular_text: 'cellular_text',
  whatsapp_call: 'whatsapp_voice',
  whatsapp_text: 'whatsapp_text',
};
const METHOD_TO_CHANNEL: Record<CommunicationMethod, CommunicationChannel> = {
  phone: 'cellular_call',
  cellular_text: 'cellular_text',
  whatsapp_voice: 'whatsapp_call',
  whatsapp_text: 'whatsapp_text',
};

export class CallOutcomeError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'CallOutcomeError';
  }
}

/**
 * Resolves the pair (channel, method) from a request. The channel is the
 * source; a legacy body that only sends the method is still accepted. Nothing
 * sent means a cellular call. Any other value is rejected (D4).
 */
export function resolveCommunication(
  channel: unknown,
  method?: unknown,
): { channel: CommunicationChannel; method: CommunicationMethod } {
  if (channel != null && channel !== '') {
    if (!(COMMUNICATION_CHANNELS as readonly string[]).includes(String(channel))) {
      throw new CallOutcomeError('وسيلة الاتصال غير صالحة', 400, 'INVALID_COMMUNICATION_CHANNEL');
    }
    const c = channel as CommunicationChannel;
    return { channel: c, method: CHANNEL_TO_METHOD[c] };
  }
  if (method != null && method !== '') {
    if (!(COMMUNICATION_METHODS as readonly string[]).includes(String(method))) {
      throw new CallOutcomeError('وسيلة الاتصال غير صالحة', 400, 'INVALID_COMMUNICATION_METHOD');
    }
    const m = method as CommunicationMethod;
    return { channel: METHOD_TO_CHANNEL[m], method: m };
  }
  return { channel: 'cellular_call', method: 'phone' };
}

export function isFollowUpOutcome(outcome: string): boolean {
  return isFollowUpOutcomeCode(outcome);
}

export interface ResolvedFollowUpReason {
  id: number;
  label: string;
}

/** The follow-up reason is mandatory and must be an active customer_followup_reasons item. */
export async function resolveFollowUpReason(
  db: Pick<PoolClient, 'query'>,
  reasonId: unknown,
): Promise<ResolvedFollowUpReason> {
  const id = Number(reasonId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new CallOutcomeError('سبب المتابعة مطلوب', 400, 'FOLLOWUP_REASON_REQUIRED');
  }
  const { rows } = await db.query(
    `SELECT id, value, metadata
       FROM system_lists
      WHERE id = $1 AND category = $2 AND is_active = TRUE
      LIMIT 1`,
    [id, FOLLOWUP_REASON_CATEGORY],
  );
  if (!rows[0]) {
    throw new CallOutcomeError('سبب المتابعة غير صالح', 400, 'FOLLOWUP_REASON_INVALID');
  }
  const value = String(rows[0].value).trim();
  const metadata = rows[0].metadata && typeof rows[0].metadata === 'object' ? rows[0].metadata : {};
  const label = typeof metadata.label === 'string' && metadata.label.trim() ? metadata.label.trim() : value;
  return { id: Number(rows[0].id), label };
}

function parseTaskIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids = value.map((id) => Number(id));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) return [];
  return [...new Set(ids)];
}

function parseDateOnly(value: unknown, message: string, code: string): string | null {
  if (value == null || value === '') return null;
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text.slice(0, 10)) || Number.isNaN(Date.parse(text.slice(0, 10)))) {
    throw new CallOutcomeError(message, 400, code);
  }
  return text.slice(0, 10);
}

const VALID_PRIORITIES = ['high', 'medium', 'low'];

/**
 * SQL for a caller-supplied call time (see customerCalls.ts CALL_DATE_SQL):
 * an explicit zone is honoured; a bare local string is Damascus wall time.
 */
function callDateSql(param: string): string {
  return `COALESCE(
    CASE WHEN ${param}::text ~ '(Z|[+-][0-9]{2}:?[0-9]{2})$'
         THEN ${param}::timestamptz
         ELSE (${param}::timestamp AT TIME ZONE 'Asia/Damascus') END,
    NOW())`;
}

export interface TelemarketingCallInput {
  id?: unknown;
  taskListId: string;
  item: {
    id: string;
    entity_type: string;
    entity_id: number;
    open_task_id: number | null;
    contact_target_id: number | null;
  };
  teamKey: string;
  branchId: number | null;
  userId: number;
  callerRole: string | null;
  outcome: string;
  contactId?: unknown;
  contactLabel?: unknown;
  contactNumber?: unknown;
  notes?: unknown;
  communicationChannel?: unknown;
  communicationMethod?: unknown;
  answeredBy?: unknown;
  status?: unknown;
  callDate?: unknown;
  phoneStatusUpdate?: unknown;
  /**
   * The client's call log was already written by the step this call belongs to
   * (a service request created with its call context), so only the reports
   * table and the card are written here.
   */
  customerCallRecorded?: boolean;
  /**
   * DEC-034 D8: the tasks the call is about when it is not a follow-up — the
   * tasks booked by the visit this call made. Marked is_primary.
   */
  primaryTaskIds?: number[];
  followUp?: {
    taskIds?: unknown;
    reasonId?: unknown;
    dueDate?: unknown;
    priority?: unknown;
  } | null;
}

export interface TelemarketingCallResult {
  callLog: Record<string, unknown>;
  customerCallId: string | null;
  followUp: { reasonLabel: string; taskIds: number[] } | null;
}

interface CardTask {
  id: number;
  status: string;
}

/** Open (not yet booked) tasks of the card, locked for the transaction. */
async function loadCardTasks(db: PoolClient, input: TelemarketingCallInput): Promise<CardTask[]> {
  const { rows: idRows } = await db.query(
    input.item.contact_target_id != null
      ? `SELECT DISTINCT open_task_id
           FROM telemarketing_task_list_items
          WHERE task_list_id = $1 AND contact_target_id = $2 AND open_task_id IS NOT NULL`
      : `SELECT DISTINCT open_task_id
           FROM telemarketing_task_list_items
          WHERE task_list_id = $1 AND id = $2 AND open_task_id IS NOT NULL`,
    [input.taskListId, input.item.contact_target_id ?? input.item.id],
  );
  const ids = idRows.map((row: any) => Number(row.open_task_id));
  if (ids.length === 0) return [];
  const { rows } = await db.query(
    `SELECT ot.id, ot.status
       FROM open_tasks ot
      WHERE ot.id = ANY($1::int[])
        AND ot.client_id = $2
      ORDER BY ot.id
      FOR UPDATE OF ot`,
    [ids, input.item.entity_id],
  );
  return rows.map((row: any) => ({ id: Number(row.id), status: String(row.status) }));
}

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;

export async function recordTelemarketingCall(
  db: PoolClient,
  input: TelemarketingCallInput,
): Promise<TelemarketingCallResult> {
  const outcome = String(input.outcome ?? '').trim();
  if (!outcome) throw new CallOutcomeError('نتيجة المكالمة مطلوبة', 400, 'OUTCOME_REQUIRED');
  const normalised = normaliseOutcomeCode(outcome);
  const meta = OUTCOME_MAP[normalised as TelemarketingOutcomeCode];
  const isClient = input.item.entity_type === 'client';
  const clientId = isClient ? Number(input.item.entity_id) : null;
  const communication = resolveCommunication(input.communicationChannel, input.communicationMethod);
  const notes = typeof input.notes === 'string' ? input.notes : '';
  const contactId = textOrNull(input.contactId);
  const contactLabel = textOrNull(input.contactLabel);
  const contactNumber = textOrNull(input.contactNumber);
  const callDate = typeof input.callDate === 'string' && input.callDate ? input.callDate : null;

  // ── Follow-up (D2 + mandatory reason) — validated before anything is written
  const followUpOutcome = isFollowUpOutcome(outcome) && isClient;
  let followUpReason: ResolvedFollowUpReason | null = null;
  let followUpIds: number[] = [];
  let followUpDueDate: string | null = null;
  let followUpPriority: string | null = null;
  const cardTasks = isClient ? await loadCardTasks(db, input) : [];
  if (followUpOutcome) {
    const followUp = input.followUp ?? {};
    followUpReason = await resolveFollowUpReason(db, followUp.reasonId);
    followUpIds = parseTaskIds(followUp.taskIds);
    if (followUpIds.length === 0) {
      throw new CallOutcomeError('اختر مهمة واحدة على الأقل للمتابعة', 400, 'FOLLOWUP_TASKS_REQUIRED');
    }
    const openIds = new Set(
      cardTasks
        .filter((task) => (OPEN_TASK_PRE_SCHEDULE_CANCELLABLE_STATUSES as readonly string[]).includes(task.status))
        .map((task) => task.id),
    );
    if (followUpIds.some((id) => !openIds.has(id))) {
      throw new CallOutcomeError(
        'إحدى المهام المختارة ليست مفتوحة ضمن جهة الاتصال هذه',
        409,
        'FOLLOWUP_TASK_NOT_IN_TARGET',
      );
    }
    followUpDueDate = parseDateOnly(followUp.dueDate, 'موعد المتابعة غير صالح', 'FOLLOWUP_DATE_INVALID');
    if (followUp.priority != null && followUp.priority !== '') {
      if (!VALID_PRIORITIES.includes(String(followUp.priority))) {
        throw new CallOutcomeError('قيمة الأولوية غير صالحة', 400, 'FOLLOWUP_PRIORITY_INVALID');
      }
      followUpPriority = String(followUp.priority);
    }
  }

  // ── The call: reports table ───────────────────────────────────────────────
  const callLogId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : randomUUID();
  const { rows: callRows } = await db.query(
    `INSERT INTO telemarketing_call_logs (
       id, entity_type, entity_id, task_list_id, team_key, outcome,
       contact_label, contact_number, notes, timestamp, called_by,
       communication_method, branch_id, contact_target_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11, $12, $13)
     RETURNING
       id,
       entity_type AS "entityType",
       entity_id AS "entityId",
       task_list_id AS "taskListId",
       team_key AS "teamKey",
       outcome,
       contact_label AS "contactLabel",
       contact_number AS "contactNumber",
       notes,
       timestamp,
       called_by AS "calledBy",
       communication_method AS "communicationMethod",
       contact_target_id AS "contactTargetId"`,
    [
      callLogId,
      input.item.entity_type,
      input.item.entity_id,
      input.taskListId,
      input.teamKey,
      outcome,
      contactLabel,
      contactNumber,
      notes,
      input.userId,
      communication.method,
      input.branchId,
      input.item.contact_target_id,
    ],
  );

  // ── The call: the client's call log, with its task links ──────────────────
  let customerCallId: string | null = null;
  if (clientId != null && !input.customerCallRecorded) {
    customerCallId = randomUUID();
    await db.query(
      `INSERT INTO customer_call_logs (
         id, customer_id, contact_id, contact_number, contact_label,
         caller_id, caller_role, call_date, outcome, source_type, source_id,
         notes, branch_id, action_log, answered_by, communication_channel, status,
         followup_reason_id, followup_reason_label
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, ${callDateSql('$8')}, $9, 'telemarketing_task', $10,
                 $11, $12, '{}'::jsonb, $13, $14, $15, $16, $17)`,
      [
        customerCallId,
        clientId,
        contactId,
        contactNumber,
        contactLabel,
        input.userId,
        input.callerRole,
        callDate,
        outcome,
        input.item.id,
        notes || null,
        input.branchId,
        textOrNull(input.answeredBy),
        communication.channel,
        textOrNull(input.status) ?? 'completed',
        followUpReason?.id ?? null,
        followUpReason?.label ?? null,
      ],
    );

    // Every task of the card is linked (the call shows on each task page). The
    // call's subject: the follow-up tasks, else the booked tasks (D8), else the
    // item's own task.
    const primary = new Set<number>(
      followUpIds.length > 0
        ? followUpIds
        : input.primaryTaskIds && input.primaryTaskIds.length > 0
          ? input.primaryTaskIds
          : input.item.open_task_id != null ? [Number(input.item.open_task_id)] : [],
    );
    for (const task of cardTasks) {
      await db.query(
        `INSERT INTO call_task_links (call_id, task_id, task_due_date_snapshot, task_status_snapshot, is_primary)
         SELECT $1, ot.id, ot.due_date, ot.status, $3 FROM open_tasks ot WHERE ot.id = $2
         ON CONFLICT (call_id, task_id) DO NOTHING`,
        [customerCallId, task.id, primary.has(task.id)],
      );
    }
  }

  // ── The chosen number's status (only that entry of clients.contacts) ─────
  const phoneStatus = input.phoneStatusUpdate as Exclude<PhoneStatusUpdate, 'none'> | null | undefined;
  if (clientId != null && meta?.requiresPhoneStatusUpdate && phoneStatus && contactId) {
    const contactStatus = PHONE_STATUS_TO_CONTACT_ENTRY[phoneStatus];
    if (!contactStatus) {
      throw new CallOutcomeError('حالة الرقم غير صالحة', 400, 'INVALID_PHONE_STATUS');
    }
    await db.query(
      `UPDATE clients c
          SET contacts = (
                SELECT jsonb_agg(
                         CASE WHEN entry->>'id' = $2 THEN jsonb_set(entry, '{status}', to_jsonb($3::text)) ELSE entry END
                         ORDER BY ord)
                  FROM jsonb_array_elements(c.contacts) WITH ORDINALITY AS t(entry, ord)
              )
        WHERE c.id = $1
          AND jsonb_typeof(c.contacts) = 'array'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.contacts) e WHERE e->>'id' = $2)`,
      [clientId, contactId, contactStatus],
    );
  }

  // ── Follow-up on the chosen tasks (D2) ────────────────────────────────────
  if (followUpReason) {
    const before = new Map(cardTasks.map((task) => [task.id, task.status]));
    for (const taskId of followUpIds) {
      await db.query(
        `UPDATE open_tasks
            SET status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                priority = COALESCE($3, priority),
                waiting_reason_id = $4,
                waiting_reason_text = $5,
                updated_at = NOW()
          WHERE id = $1`,
        [taskId, followUpDueDate, followUpPriority, followUpReason.id, followUpReason.label],
      );
      const oldStatus = before.get(taskId) ?? null;
      const reasonText = followUpDueDate
        ? `متابعة — ${followUpReason.label} — موعد المتابعة ${followUpDueDate}`
        : `متابعة — ${followUpReason.label}`;
      await db.query(
        `INSERT INTO task_activity_log (task_id, event_type, performed_by, role, old_value, new_value, reason)
         VALUES ($1, 'status_change', $2, $3, $4, 'needs_follow_up', $5)`,
        [taskId, input.userId, input.callerRole, oldStatus, reasonText],
      );
    }
  }

  // ── The card: item status (booking sets «booked» after the visit is made) ──
  if (normalised !== 'booked_marketing_appointment' && meta) {
    await db.query(
      `UPDATE telemarketing_task_list_items
          SET status = $3, call_outcome = $4
        WHERE task_list_id = $1 AND id = $2`,
      [input.taskListId, input.item.id, meta.itemStatusAfterSave, outcome],
    );
    await syncContactTargetSiblingItems(db, input.taskListId, input.item.id);
  }

  // ── The contact target: contacted, latest outcome ─────────────────────────
  if (input.item.contact_target_id != null) {
    await markContactTargetFirstContact(db, input.item.contact_target_id, input.userId);
    await db.query(
      `UPDATE contact_targets
          SET latest_call_outcome = $1,
              status = CASE WHEN status IN ('new', 'queued', 'in_call_list') THEN 'contacted' ELSE status END,
              updated_at = NOW()
        WHERE id = $2`,
      [outcome, input.item.contact_target_id],
    );
  }

  return {
    callLog: callRows[0],
    customerCallId,
    followUp: followUpReason ? { reasonLabel: followUpReason.label, taskIds: followUpIds } : null,
  };
}
