// ============================================================
// resultReason.ts — the reason of a result revert or correction, chosen from
// an admin-managed list (owner decision 2026-12-02, migration 521)
// ============================================================
// Two separate lists: result_revert_reasons and result_correction_reasons.
// The request sends { reasonId, reasonNote }; 'other' requires the note. The
// services keep receiving the readable text («label — note»); the list row id
// is set as app.result_reason_id for the transaction and a trigger stamps it
// on the task-log rows the operation writes.
// ============================================================

import type { PoolClient } from 'pg';

export type ResultReasonKind = 'revert' | 'correction';

export const RESULT_REASON_CATEGORIES: Record<ResultReasonKind, string> = {
  revert: 'result_revert_reasons',
  correction: 'result_correction_reasons',
};

export class ResultReasonError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ResultReasonError';
  }
}

type Db = Pick<PoolClient, 'query'>;

export interface ResolvedResultReason { id: number; text: string }

export async function listResultReasons(db: Db, kind: ResultReasonKind) {
  const { rows } = await db.query(
    `SELECT id, value, COALESCE(metadata->>'label', value) AS label
       FROM system_lists WHERE category = $1 AND is_active = TRUE
      ORDER BY display_order, id`,
    [RESULT_REASON_CATEGORIES[kind]],
  );
  return rows.map(row => ({
    id: Number(row.id), value: String(row.value), label: String(row.label), requiresNote: row.value === 'other',
  }));
}

/** Reads { reasonId, reasonNote } from a request body. Throws a 400 when missing or invalid. */
export async function resolveResultReason(db: Db, kind: ResultReasonKind, body: any): Promise<ResolvedResultReason> {
  const reasonId = Number(body?.reasonId);
  const note = typeof body?.reasonNote === 'string' ? body.reasonNote.trim() : '';
  const label = kind === 'revert' ? 'سبب التراجع' : 'سبب التصحيح';
  if (!Number.isSafeInteger(reasonId) || reasonId <= 0) throw new ResultReasonError(`اختر ${label} من القائمة`);
  const { rows: [row] } = await db.query(
    `SELECT id, value, COALESCE(metadata->>'label', value) AS label
       FROM system_lists WHERE id = $1 AND category = $2 AND is_active = TRUE`,
    [reasonId, RESULT_REASON_CATEGORIES[kind]],
  );
  if (!row) throw new ResultReasonError(`${label} غير صالح أو غير فعّال`);
  if (row.value === 'other' && !note) throw new ResultReasonError('اكتب ملاحظة توضح السبب عند اختيار «أخرى»');
  return { id: Number(row.id), text: note ? `${row.label} — ${note}` : String(row.label) };
}

/** Inside the operation's transaction: the log rows it writes carry this reason id. */
export async function useResultReason(db: Db, reason: ResolvedResultReason) {
  await db.query("SELECT set_config('app.result_reason_id', $1, true)", [String(reason.id)]);
}
