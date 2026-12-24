/**
 * The target count of a VISIT's name sheet is a hard ceiling (owner decision
 * 2026-12-23): names beyond it were being added to benefit from gift promises.
 * A visit sheet left at 0 takes no names until its count is set.
 *
 * Sheets created by hand are never limited, whatever count they carry (same
 * decision).
 */

type Queryable = {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
};

export class ReferralSheetCapacityError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: string) {
    super(message);
  }
}

/**
 * Sets the count of a visit's sheet. It is fixed from the first name entered:
 * raising it later would simply move the ceiling. Runs inside a transaction;
 * the lock is the one additions take, so neither can slip past the other.
 */
export async function setVisitSheetTarget(
  db: Queryable, visitId: number, target: number,
): Promise<{ id: number; targetCandidates: number }> {
  const { rows } = await db.query(
    'SELECT id FROM referral_sheets WHERE field_visit_id = $1 FOR UPDATE', [visitId],
  );
  if (!rows[0]) {
    throw new ReferralSheetCapacityError('لا توجد لائحة لهذه الزيارة', 404, 'visit_referral_sheet_missing');
  }
  const { rows: countRows } = await db.query(
    'SELECT COUNT(*)::int AS total FROM candidates WHERE referral_sheet_id = $1', [rows[0].id],
  );
  if (Number(countRows[0].total) > 0) {
    throw new ReferralSheetCapacityError(
      'لا يمكن تعديل العدد بعد إدخال أول اسم في اللائحة', 409, 'visit_referral_sheet_target_locked',
    );
  }
  const { rows: updated } = await db.query(
    `UPDATE referral_sheets SET target_candidates = $1 WHERE id = $2
     RETURNING id, target_candidates AS "targetCandidates"`,
    [target, rows[0].id],
  );
  return updated[0];
}

/**
 * Must run inside the transaction that attaches the name: the row lock makes
 * two simultaneous additions wait for each other instead of both passing.
 * Counts the names themselves, never the stored counter.
 */
export async function assertReferralSheetHasRoom(db: Queryable, sheetId: number): Promise<void> {
  const { rows } = await db.query(
    `SELECT status, target_candidates AS "target", field_visit_id AS "fieldVisitId"
       FROM referral_sheets WHERE id = $1 FOR UPDATE`,
    [sheetId],
  );
  const sheet = rows[0];
  if (!sheet) {
    throw new ReferralSheetCapacityError('لائحة الأسماء المحددة غير موجودة', 400, 'candidate_referral_sheet_missing');
  }
  if (sheet.status !== 'New' && sheet.status !== 'In-Progress') {
    throw new ReferralSheetCapacityError(
      'لا يمكن إضافة أسماء إلا إلى لائحة جديدة أو قيد الجمع', 409, 'candidate_referral_sheet_closed',
    );
  }
  if (sheet.fieldVisitId == null) return;
  const target = Number(sheet.target ?? 0);
  if (target <= 0) {
    throw new ReferralSheetCapacityError(
      'لم يُحدَّد عدد الأسماء المستهدفة لهذه اللائحة في الزيارة، فلا يمكن إضافة أسماء إليها',
      409, 'candidate_referral_sheet_no_target',
    );
  }
  const { rows: countRows } = await db.query(
    'SELECT COUNT(*)::int AS total FROM candidates WHERE referral_sheet_id = $1',
    [sheetId],
  );
  if (Number(countRows[0].total) >= target) {
    throw new ReferralSheetCapacityError(
      `اكتمل عدد أسماء هذه اللائحة (${target})، ولا يمكن إضافة أسماء زيادة عليه`,
      409, 'candidate_referral_sheet_full',
    );
  }
}
