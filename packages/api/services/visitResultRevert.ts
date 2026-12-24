import {reverseMaintenance} from './maintenanceReversal.js';
// ============================================================
// visitResultRevert.ts — «تراجع من هنا» on a visit task (DEC-023, phase 1)
// ============================================================
// D1/D2: the chain is read from the effects journals, never chosen by the
// employee. A result's chain is itself plus every result recorded IN THE SAME
// VISIT on a task it created (delivery → installation → activation, a
// collection's follow-up, ...), recursively. The chain is reverted newest
// first in one transaction; anything else built on a result blocks the whole
// revert and the blocker is named (D3).
//
//   * who: field_visits.edit_results on the visit branch (D7); reason required;
//   * when: the visit completed at least once, is not closed (D9), and the
//     window from field_visits.completed_at is still open (D8) — checked on
//     every request, never extended by edits;
//   * what: the type's journal-driven revert, as one numbered operation (D11);
//     the task goes back to its state before the result and stays in the visit
//     waiting for a new result (D4); the old result row is kept, stamped (D5);
//   * edit mode (D6): the first revert opens an edit session on the visit; the
//     editor enters the new results and finishes the session.
// ============================================================

import type { PoolClient } from 'pg';
import { getTaskResultEditWindowHours } from './taskResultEditWindow.js';
import { readVisitCompletionGuards } from './visitCompletion.js';
import { reverseVisitInstallmentCollection } from './collectionReversal.js';
import { reverseOfficeDeviceDelivery } from './deliveryReversal.js';
import { reverseOfficeGiftDelivery } from './giftDeliveryReversal.js';
import { reverseOfficeGoldenCardDelivery } from './goldenCardDeliveryReversal.js';
import { reverseOfficeGoldenOffer } from './goldenOfferReversal.js';
import { reverseOfficeDeviceDemo } from './deviceDemoReversal.js';
import {
  reverseVisitDeviceActivation, reverseVisitDeviceInstallation, reverseVisitDeviceStage,
} from './installationActivationReversal.js';
import type { ResultRevertTarget } from './resultRevertChannel.js';

export class VisitResultRevertError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.name = 'VisitResultRevertError';
    this.status = status;
  }
}

type Revert = (db: PoolClient, openTaskId: number, target: ResultRevertTarget, reason: string, userId: number)
  => Promise<{ visitTaskResultId: number; openTaskStatus: string }>;

/** Task types whose visit results can be reverted (they write an effects journal). */
export const VISIT_REVERTIBLE_TASK_TYPES: Record<string, Revert> = {
  emergency_maintenance: reverseMaintenance,
  periodic_maintenance: reverseMaintenance,
  installment_collection: (db, id, target, reason, userId) =>
    reverseVisitInstallmentCollection(db, id, { ...target, visitTaskId: Number(target.visitTaskId) }, reason, userId),
  device_delivery: reverseOfficeDeviceDelivery,
  gift_delivery: reverseOfficeGiftDelivery,
  golden_warranty_card_delivery: reverseOfficeGoldenCardDelivery,
  golden_warranty_offer: reverseOfficeGoldenOffer,
  device_demo: reverseOfficeDeviceDemo,
  device_installation: reverseVisitDeviceInstallation,
  device_activation: reverseVisitDeviceActivation,
  // Device stages read the shared snapshot journal (deviceStageJournal.ts).
  device_checkup: reverseVisitDeviceStage('device_checkup'),
  device_disconnection: reverseVisitDeviceStage('device_disconnection'),
  device_retrieval: reverseVisitDeviceStage('device_retrieval'),
  device_return: reverseVisitDeviceStage('device_return'),
  device_transfer: reverseVisitDeviceStage('device_transfer'),
};

/** D2: the tasks a result created, read from its journal. */
function createdTaskIds(taskType: string, payload: any): number[] {
  const ids: Array<number | null | undefined> = [];
  if (taskType === 'installment_collection') ids.push(payload?.createdFollowupTaskId);
  if (taskType === 'device_delivery') ids.push(payload?.createdInstallationTaskId);
  if (taskType === 'device_installation' && payload?.activationTask?.created) ids.push(payload.activationTask.id);
  if (taskType === 'device_activation') ids.push(payload?.createdPeriodicTaskId);
  if (taskType === 'golden_warranty_offer') {
    for (const warranty of payload?.warranties ?? []) ids.push(...(warranty?.collectionTaskIds ?? []));
  }
  return ids.filter((id): id is number => id != null).map(Number);
}

export interface ChainLink {
  visitTaskId: number;
  openTaskId: number;
  taskType: string;
  label: string | null;
  resultId: number;
  journaled: boolean;
}

/** D1/D2: the chain to revert, newest result first. */
export async function loadRevertChain(
  db: Pick<PoolClient, 'query'>, visitId: number, visitTaskId: number,
): Promise<ChainLink[]> {
  const readLink = async (where: string, param: number) => (await db.query(
    `SELECT vt.id AS visit_task_id, vt.source_open_task_id, vt.task_type, ttc.arabic_label,
            r.id AS result_id, r.created_at, e.payload,
            e.id IS NOT NULL AS journaled
       FROM visit_tasks vt
       JOIN visit_task_results r ON r.visit_task_id = vt.id AND r.reverted_at IS NULL
       LEFT JOIN task_type_config ttc ON ttc.task_type = vt.task_type
       LEFT JOIN LATERAL (
         SELECT id, payload FROM task_result_effects
          WHERE visit_task_result_id = r.id AND effect_type = vt.task_type ORDER BY id DESC LIMIT 1
       ) e ON true
      WHERE vt.field_visit_id = $1 AND ${where}`,
    [visitId, param],
  )).rows;
  const seen = new Set<number>();
  const links: Array<ChainLink & { createdAt: string }> = [];
  const queue = await readLink('vt.id = $2', visitTaskId);
  while (queue.length > 0) {
    const row = queue.shift();
    if (seen.has(Number(row.result_id))) continue;
    seen.add(Number(row.result_id));
    links.push({
      visitTaskId: Number(row.visit_task_id), openTaskId: Number(row.source_open_task_id),
      taskType: String(row.task_type), label: row.arabic_label ?? null, resultId: Number(row.result_id),
      journaled: Boolean(row.journaled), createdAt: row.created_at,
    });
    for (const taskId of createdTaskIds(String(row.task_type), row.payload)) {
      queue.push(...await readLink('vt.source_open_task_id = $2', taskId));
    }
  }
  // Newest first; the chosen result is the oldest link by construction.
  return links
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || b.resultId - a.resultId)
    .map(({ createdAt: _createdAt, ...link }) => link);
}

export interface VisitEditState {
  status: string;
  branchId: number;
  completedAt: string | null;
  windowEndsAt: string | null;
  windowOpen: boolean;
  editSessionId: number | null;
}

/** Reads (and, inside a transaction, locks) the visit's edit state. */
export async function loadVisitEditState(
  db: Pick<PoolClient, 'query'>, visitId: number, lock = false,
): Promise<VisitEditState | null> {
  const windowHours = await getTaskResultEditWindowHours();
  const { rows: [visit] } = await db.query(
    `SELECT fv.status, fv.branch_id, fv.completed_at,
            fv.completed_at + make_interval(hours => $2::int) AS window_ends_at,
            fv.completed_at IS NOT NULL
              AND clock_timestamp() < fv.completed_at + make_interval(hours => $2::int) AS window_open,
            (SELECT s.id FROM field_visit_edit_sessions s
              WHERE s.field_visit_id = fv.id AND s.finished_at IS NULL) AS edit_session_id
       FROM field_visits fv WHERE fv.id = $1
       ${lock ? 'FOR UPDATE OF fv' : ''}`,
    [visitId, windowHours],
  );
  if (!visit) return null;
  return {
    status: String(visit.status),
    branchId: Number(visit.branch_id),
    completedAt: visit.completed_at,
    windowEndsAt: visit.window_ends_at,
    windowOpen: Boolean(visit.window_open),
    editSessionId: visit.edit_session_id == null ? null : Number(visit.edit_session_id),
  };
}

/**
 * D8/D9: results of this visit can still be corrected. Throws the reason otherwise.
 * completingSession (owner decision 2026-11-30): past the window, an edit
 * session that is still open may be completed — re-entry, pull, finish — so a
 * revert is never left half done; a NEW revert stays refused.
 */
export function assertVisitEditable(
  state: VisitEditState | null, options: { completingSession?: boolean } = {},
): asserts state is VisitEditState {
  if (!state) throw new VisitResultRevertError('الزيارة غير موجودة', 404);
  if (state.status === 'closed') throw new VisitResultRevertError('الزيارة مُقفلة — لا يمكن تعديل نتائجها');
  if (state.status !== 'completed' || !state.completedAt) {
    throw new VisitResultRevertError('تعديل النتائج متاح بعد اكتمال الزيارة');
  }
  if (!state.windowOpen && !(options.completingSession && state.editSessionId != null)) {
    throw new VisitResultRevertError('انتهت مهلة تعديل نتائج هذه الزيارة');
  }
}

export async function revertVisitTaskResult(
  db: PoolClient,
  visitId: number,
  visitTaskId: number,
  reason: string,
  userId: number,
  authorizeBranch: (branchId: number) => boolean,
) {
  const why = (reason ?? '').trim();
  if (!why) throw new VisitResultRevertError('سبب التراجع مطلوب', 400);

  const state = await loadVisitEditState(db, visitId, true);
  if (state && !authorizeBranch(state.branchId)) {
    throw new VisitResultRevertError('ليست لديك صلاحية تعديل نتائج زيارات هذا الفرع', 403);
  }
  assertVisitEditable(state);

  const { rows: [task] } = await db.query(
    'SELECT id FROM visit_tasks WHERE id = $1 AND field_visit_id = $2', [visitTaskId, visitId],
  );
  if (!task) throw new VisitResultRevertError('المهمة غير موجودة ضمن هذه الزيارة', 404);
  const chain = await loadRevertChain(db, visitId, visitTaskId);
  if (chain.length === 0) throw new VisitResultRevertError('لا توجد نتيجة مسجّلة لهذه المهمة', 404);
  for (const link of chain) {
    const name = link.label ?? link.taskType;
    if (!VISIT_REVERTIBLE_TASK_TYPES[link.taskType] || !link.openTaskId) {
      throw new VisitResultRevertError(`التراجع عن نتيجة «${name}» غير متاح بعد`);
    }
    // D10: a result recorded before the effects journal cannot be reverted.
    if (!link.journaled) {
      throw new VisitResultRevertError(`نتيجة «${name}» سُجّلت قبل سجل الآثار — لا يمكن التراجع عنها`);
    }
  }

  // D1: newest first; one failure rolls the whole chain back (caller's transaction).
  const reverted: Array<{ visitTaskId: number; visitTaskResultId: number; operationId?: number; openTaskStatus: string }> = [];
  for (const link of chain) {
    const done = await VISIT_REVERTIBLE_TASK_TYPES[link.taskType](db, link.openTaskId, {
      resultId: link.resultId,
      visitTaskId: link.visitTaskId,
      // Authorized above on the visit branch (D7); the task branch may differ.
      authorizeBranch: () => true,
    }, why, userId);
    reverted.push({ visitTaskId: link.visitTaskId, ...done });
  }
  const result = reverted[reverted.length - 1];
  // D11: a chain is one revert — its links are grouped under the chosen result.
  if (chain.length > 1) {
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'visit_revert_chain', $2::jsonb)`,
      [result.visitTaskResultId, JSON.stringify({ visitId, reason: why, userId, links: reverted })],
    );
  }

  // D6: the first revert opens the edit session.
  const editSessionId = state.editSessionId ?? Number((await db.query(
    `INSERT INTO field_visit_edit_sessions (field_visit_id, started_by) VALUES ($1, $2) RETURNING id`,
    [visitId, userId],
  )).rows[0].id);

  return { ...result, visitId, visitTaskId, editSessionId, chain: reverted };
}

/** D6: leave edit mode once every task of the visit has a result again. */
export async function finishVisitEditSession(
  db: PoolClient, visitId: number, userId: number, authorizeBranch: (branchId: number) => boolean,
) {
  const state = await loadVisitEditState(db, visitId, true);
  if (!state) throw new VisitResultRevertError('الزيارة غير موجودة', 404);
  if (!authorizeBranch(state.branchId)) {
    throw new VisitResultRevertError('ليست لديك صلاحية تعديل نتائج زيارات هذا الفرع', 403);
  }
  if (state.editSessionId == null) throw new VisitResultRevertError('الزيارة ليست في وضع التعديل');
  // D6: finishing recomputes completion with the visit's own guards (DEC-007 D44).
  const guards = await readVisitCompletionGuards(db, visitId);
  if (guards.pendingTaskCount > 0) {
    throw new VisitResultRevertError(`سجّل نتيجة ${guards.pendingTaskCount === 1 ? 'المهمة المتبقية' : `المهام المتبقية (${guards.pendingTaskCount})`} قبل إنهاء التعديل`);
  }
  if (!guards.hasSurvey) throw new VisitResultRevertError('استبيان الزيارة مفقود — لا تكتمل الزيارة بدونه');
  await db.query(
    `UPDATE field_visit_edit_sessions SET finished_at = NOW(), finished_by = $2 WHERE id = $1`,
    [state.editSessionId, userId],
  );
  return { visitId, editSessionId: state.editSessionId };
}
