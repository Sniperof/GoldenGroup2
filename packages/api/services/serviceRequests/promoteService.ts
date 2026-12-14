import { canDecideMaintenance, type MaintenanceSubject } from './maintenanceDecision.js';
import { maintenanceAddress } from './branchResolutionService.js';
import type { AuthContext } from '@golden-crm/shared';
import type { PoolClient } from 'pg';
import {
  acquireTx,
  commitTx,
  rollbackTx,
  appendAudit,
  type ServiceResult,
} from './_shared.js';
import { persistOpenTaskSnapshots } from '../../routes/openTasks.js';

export interface PromoteInput {
  serviceRequestId: number;
  operatorUserId: number;
  authContext: AuthContext;
  existingOpenTaskId?: number;
  mergeNote?: string | null;
  deviceLocationDecision?: 'registered_location_confirmed' | null;
}

export interface PromoteOutput {
  newOpenTaskId: number;
  installedDeviceId: number;
  externalDeviceCreated: boolean;
  branchId: number;
}

export interface PromoteCollision {
  code: 'merge_required';
  existingOpenTaskId: number;
  installedDeviceId: number;
}

export type PromoteResult =
  | ServiceResult<PromoteOutput | { mergedIntoOpenTaskId: number }>
  | { ok: false; code: 'merge_required'; existingOpenTaskId: number; installedDeviceId: number };

export async function promote(
  input: PromoteInput,
  db?: PoolClient,
): Promise<PromoteResult> {
  const tx = await acquireTx(db);
  try {
    // 1. Load + lock the service request.
    const { rows } = await tx.client.query<MaintenanceSubject & {
      id: number;
      status: string;
      channel: string;
      beneficiary_client_id: number | null;
      beneficiary_candidate_id: number | null;
      contract_id: number | null;
      installed_device_id: number | null;
      problem_description: string;
      requested_action_type_id: number | null;
      service_address: Record<string, unknown> | null;
      priority: string | null;
      device_location_decision: string | null;
    }>(
      `SELECT id, status, channel, request_type, escalated_at, reviewed_by_user_id, branch_id, beneficiary_client_id, beneficiary_candidate_id,
              contract_id, installed_device_id,
              problem_description, requested_action_type_id,
              service_address, priority, device_location_decision
         FROM service_requests
        WHERE id = $1
        FOR UPDATE`,
      [input.serviceRequestId],
    );
    if (rows.length === 0) {
      await rollbackTx(tx);
      return { ok: false, code: 'not_found' };
    }
    const sr = rows[0];

    if (sr.request_type !== 'emergency_maintenance' || sr.escalated_at || !sr.reviewed_by_user_id) {
      await rollbackTx(tx);
      return { ok: false, code: 'forbidden' };
    }
    if (sr.status !== 'in_review') {
      await rollbackTx(tx);
      return {
        ok: false,
        code: 'invalid_status_for_promote',
        details: { status: sr.status },
      };
    }

    // 2. SR-R004 / SR-AUTH-02 — beneficiary link required.
    // Per the constitution, candidate-only beneficiaries cannot promote
    // directly to an open_task because open_tasks.client_id FK demands
    // a real client. Operator must first convert candidate → client.
    if (sr.beneficiary_client_id == null) {
      await rollbackTx(tx);
      return {
        ok: false,
        code: 'beneficiary_client_required',
        message: 'SR-R004/SR-AUTH-02: link a client beneficiary before promote',
      };
    }
    const clientId = sr.beneficiary_client_id;

    // Never synthesize a second device at handoff, even for legacy external requests.
    const installedDeviceId = sr.installed_device_id;
    const externalDeviceCreated = false;
    if (installedDeviceId == null) {
      await rollbackTx(tx);
      return {
        ok: false,
        code: 'installed_device_id_required',
        message: 'SR-AUTH-02: link an installed device before handoff',
      };
    }

    const { rows: deviceRows } = await tx.client.query<{
      id: number;
      customer_id: number | null; status: string; contract_id: number | null; ready: boolean;
      branch_id: number | null;
      installation_geo_unit_id: number | null;
      installation_address_text: string | null;
    }>(
      `SELECT id, customer_id, branch_id, status, contract_id, installation_geo_unit_id, installation_address_text,
              device_model_id IS NOT NULL AND NULLIF(trim(installation_address_text),'') IS NOT NULL
              AND EXISTS (SELECT 1 FROM geo_units WHERE id=installation_geo_unit_id AND level IN (3,4) AND status='active')
              AND NOT EXISTS (SELECT 1 FROM device_possession_log h WHERE h.device_id=installed_devices.id
                AND h.end_at IS NULL AND (h.holder_type <> 'customer' OR h.holder_id IS DISTINCT FROM installed_devices.customer_id)) AS ready
         FROM installed_devices
        WHERE id = $1
        FOR UPDATE`,
      [installedDeviceId],
    );
    const device = deviceRows[0];
    if (!device) {
      await rollbackTx(tx);
      return { ok: false, code: 'installed_device_not_found' };
    }
    if (device.customer_id !== clientId) {
      await rollbackTx(tx);
      return {
        ok: false,
        code: 'installed_device_beneficiary_mismatch',
        message: 'The selected device must belong to the linked beneficiary.',
      };
    }

    const branchId = device.branch_id;
    if (!branchId || !canDecideMaintenance(input.authContext, sr, branchId, input.existingOpenTaskId != null)) {
      await rollbackTx(tx);
      return { ok: false, code: 'forbidden' };
    }
    if (!device.ready || !['active', 'faulty', 'installed'].includes(device.status)) {
      await rollbackTx(tx);
      return { ok: false, code: 'device_not_ready', message: 'راجع حالة الجهاز وحيازته واستكمل فرعه وطرازه وعنوانه حتى الناحية.' };
    }
    const { rows: problems } = await tx.client.query(
      `SELECT id, installed_device_id, problem_type_id, open_task_id FROM service_request_problems
        WHERE service_request_id=$1 AND deleted_at IS NULL AND status NOT IN ('cancelled','resolved','resolved_at_intake')
        ORDER BY id FOR UPDATE`, [sr.id]);
    if (!problems.length || problems.some(p => p.installed_device_id !== installedDeviceId || p.open_task_id != null)) {
      await rollbackTx(tx);
      return { ok: false, code: 'structured_problem_required', message: 'راجع الأعطال النشطة واربطها بالجهاز المحدد.' };
    }
    const { geoId: reportedGeoUnitId, detail: reportedAddressText } = maintenanceAddress(sr.service_address);
    const locationDiffers = !reportedGeoUnitId || !reportedAddressText ||
      reportedGeoUnitId !== device.installation_geo_unit_id || reportedAddressText !== device.installation_address_text?.trim();
    if (locationDiffers && input.deviceLocationDecision !== 'registered_location_confirmed') {
      await rollbackTx(tx);
      return {
        ok: false,
        code: 'device_location_decision_required',
        message: 'Confirm using the registered device location or create and complete a separate device-transfer task.',
        details: {
          reportedGeoUnitId,
          registeredGeoUnitId: device.installation_geo_unit_id,
          reportedAddressText,
          registeredAddressText: device.installation_address_text,
        },
      };
    }

    const { rows: transferRows } = await tx.client.query<{ id: number }>(
      `SELECT id
         FROM open_tasks
        WHERE task_type = 'device_transfer'
          AND device_id = $1
          AND status NOT IN ('completed', 'closed', 'cancelled')
        LIMIT 1`,
      [installedDeviceId],
    );
    if (transferRows.length > 0) {
      await rollbackTx(tx);
      return {
        ok: false,
        code: 'active_device_transfer_blocks_handoff',
        details: { openTaskId: transferRows[0].id },
      };
    }

    await tx.client.query(
      `UPDATE service_requests
          SET device_location_decision = $2,
              device_location_decided_by_user_id = $3,
              device_location_decided_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [
        sr.id,
        'registered_location_confirmed',
        input.operatorUserId,
      ],
    );

    const { rows: [existing] } = await tx.client.query(
      `SELECT id, client_id, branch_id, status FROM open_tasks WHERE task_type='emergency_maintenance'
       AND device_id=$1 AND status NOT IN ('completed','closed','cancelled') FOR UPDATE`, [installedDeviceId]);
    if (input.existingOpenTaskId != null && (!existing || Number(existing.id) !== input.existingOpenTaskId)) {
      await rollbackTx(tx);
      return { ok: false, code: 'existing_task_not_active', message: 'تغيّرت المهمة. راجع البلاغ مجدداً.' };
    }
    if (existing && (existing.client_id !== clientId || existing.branch_id !== branchId)) {
      await rollbackTx(tx);
      return { ok: false, code: 'task_subject_changed', message: 'فرع المهمة أو المستفيد لا يطابق الجهاز.' };
    }
    if (existing && !input.existingOpenTaskId) {
      await rollbackTx(tx);
      return { ok: false, code: 'merge_required', existingOpenTaskId: existing.id, installedDeviceId };
    }
    if (existing) {
      // NOWAIT avoids reversing the visit-start lock order. A busy attempt must be retried.
      const attempts = await tx.client.query(
        `SELECT vt.id, fv.status, EXISTS (SELECT 1 FROM visit_task_results vr
            WHERE vr.visit_task_id=vt.id AND vr.reverted_at IS NULL) AS saved
         FROM visit_tasks vt JOIN field_visits fv ON fv.id=vt.field_visit_id
         WHERE vt.source_open_task_id=$1 AND vt.status <> 'cancelled' AND fv.status <> 'cancelled'
         ORDER BY vt.id FOR UPDATE OF vt, fv NOWAIT`, [existing.id]);
      const pending = attempts.rows.filter(a => !a.saved);
      if (!['open','needs_follow_up','assigned','in_scheduling','scheduled','waiting_execution'].includes(existing.status)
          || pending.length > 1 || pending.some(a => a.status !== 'scheduled')) {
        await rollbackTx(tx);
        return { ok: false, code: 'merge_wait', message: 'انتظر حفظ نتيجة المحاولة الحالية ثم راجع البلاغ.' };
      }
    }

    // 6. INSERT open_task.
    // Map service_request priority (Critical/High/Normal/Low) to the
    // open_tasks CHECK domain (high/medium/low/NULL).
    const priorityMap: Record<string, 'high' | 'medium' | 'low' | null> = {
      Critical: 'high',
      High: 'high',
      Normal: 'medium',
      Low: 'low',
    };
    const openTaskPriority = sr.priority ? priorityMap[sr.priority] ?? null : null;
    // maintenance.md §٧ — emergency task due_date defaults to NOW + 48h
    // (2 days from promotion). Stored as DATE.
    let newOpenTaskId: number;
    if (!existing) {
      const { rows: taskRows } = await tx.client.query<{ id: number }>(
        `INSERT INTO open_tasks (
           client_id, branch_id, contract_id,
           task_type, task_family, reason,
           status, source, creation_origin,
           priority, notes, created_by,
           device_id,
           source_service_request_id,
           due_date
         ) VALUES (
           $1, $2, $3,
           'emergency_maintenance', 'emergency', 'service_request',
           'open', 'service_request', 'emergency_request',
           $4, $5, $6,
           $7,
           $8,
           (CURRENT_DATE + INTERVAL '2 days')::date
         )
         RETURNING id`,
        [
          clientId,
          branchId,
          device.contract_id,
          openTaskPriority,
          sr.problem_description,
          input.operatorUserId,
          installedDeviceId,
          sr.id,
        ],
      );
      newOpenTaskId = taskRows[0].id;

      // 7. Snapshots (reuse existing helper).
      await persistOpenTaskSnapshots(
        tx.client,
        newOpenTaskId,
        clientId,
        device.contract_id ?? null,
        installedDeviceId ?? null,
      );

      // 8. INSERT open_task_emergency_payload (P-MAINT-10).
      await tx.client.query(
        `INSERT INTO open_task_emergency_payload
           (open_task_id, source_service_request_id,
            reported_problem_snapshot, reported_action_type_id)
         VALUES ($1, $2, $3, $4)`,
        [newOpenTaskId, sr.id, sr.problem_description, sr.requested_action_type_id],
      );

    } else {
      newOpenTaskId = existing.id;
    }

    // Preserve each report. Only one execution row per active structured type.
    const active = await tx.client.query(
      `SELECT id, problem_type_id FROM service_request_problems WHERE open_task_id=$1
        AND installed_device_id=$2 AND deleted_at IS NULL AND status NOT IN ('cancelled','resolved','resolved_at_intake')
        ORDER BY id FOR UPDATE`, [newOpenTaskId, installedDeviceId]);
    const targets = new Map(active.rows.map(row => [row.problem_type_id, row.id]));
    const references = [];
    for (const problem of problems) {
      const match = targets.get(problem.problem_type_id);
      if (match != null) {
        references.push({ report: problem.id, execution: match });
      } else {
        await tx.client.query('UPDATE service_request_problems SET open_task_id=$2, updated_at=NOW() WHERE id=$1',
          [problem.id, newOpenTaskId]);
        targets.set(problem.problem_type_id, problem.id);
      }
    }

    // 10. Mark the service request promoted.
    await tx.client.query(
      `UPDATE service_requests
          SET status = 'promoted',
              triage_outcome = 'needs_field_intervention',
              linked_open_task_id = $2, branch_id=$3, branch_resolution_status='resolved', branch_resolution_reason='installed_device_branch',
              closed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [sr.id, newOpenTaskId, branchId],
    );

    if (existing) {
      // Record an attached-report event on the EXISTING open_task's activity log
      // (task_activity_log uses event_type CHECK so we go through 'note_added').
      await tx.client.query(
        `INSERT INTO task_activity_log
           (task_id, event_type, performed_by, role, new_value, reason)
         VALUES ($1, 'note_added', $2, 'operator', $3, $4)`,
        [
          newOpenTaskId,
          input.operatorUserId,
          sr.problem_description,
          `additional_report_attached from service_request #${sr.id}`,
        ],
      );

      // Audit on the service_request.
      await appendAudit(tx.client, {
        serviceRequestId: sr.id,
        eventType: 'status_changed',
        actorUserId: input.operatorUserId,
        actorRole: 'operator',
        payload: { from: 'in_review', to: 'promoted', via: 'merge' },
      });
      await appendAudit(tx.client, {
        serviceRequestId: sr.id,
        eventType: 'merged_into_existing_task',
        actorUserId: input.operatorUserId,
        actorRole: 'operator',
        payload: {
          merged_into_open_task_id: newOpenTaskId,
          references, previous_branch_id: sr.branch_id, branch_id: branchId, note: input.mergeNote ?? null,
        },
      });
      await commitTx(tx);
      return { ok: true, data: { mergedIntoOpenTaskId: newOpenTaskId } };
    }

    await appendAudit(tx.client, {
      serviceRequestId: sr.id,
      eventType: 'status_changed',
      actorUserId: input.operatorUserId,
      actorRole: 'operator',
      payload: { from: 'in_review', to: 'promoted', via: 'promote' },
    });
    await appendAudit(tx.client, {
      serviceRequestId: sr.id,
      eventType: 'promoted_to_task',
      actorUserId: input.operatorUserId,
      actorRole: 'operator',
      payload: {
        open_task_id: newOpenTaskId,
        branch_id: branchId,
        installed_device_id: installedDeviceId,
        external_device_created: externalDeviceCreated,
        references, previous_branch_id: sr.branch_id,
        device_location_decision: 'registered_location_confirmed',
      },
    });

    await commitTx(tx);
    return {
      ok: true,
      data: {
        newOpenTaskId,
        installedDeviceId,
        externalDeviceCreated,
        branchId,
      },
    };
  } catch (err) {
    await rollbackTx(tx);
    if ((err as { code?: string }).code === '55P03') {
      return { ok: false, code: 'merge_wait', message: 'المحاولة قيد التحديث. أعد المراجعة بعد الحفظ.' };
    }
    throw err;
  } finally {
    tx.release();
  }
}
