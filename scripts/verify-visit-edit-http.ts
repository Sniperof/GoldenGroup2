/**
 * DEC-023 over HTTP on the disposable clone: revert a visit result, re-enter
 * it inside the edit session, pull the task the new result created (D4/D6),
 * record its result and finish the session. Runs from
 * verify-collection-reversal-postgres.ts after the PostgreSQL checks.
 */
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { PoolClient } from 'pg';
import { DATABASE_URL, JWT_SECRET } from '../packages/api/config/env.js';
import fieldVisits from '../packages/api/routes/fieldVisits.js';
import openTasks from '../packages/api/routes/openTasks.js';
import { requireAuth } from '../packages/api/middleware/auth.js';
import { readFileSync } from 'node:fs';

export async function verifyVisitEditHttp(db: PoolClient) {
  const target = new URL(DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(target.hostname)
      || !/^\/golden_crm_result_verify_[a-f0-9]{8}$/.test(target.pathname)) {
    throw new Error('HTTP verification requires the disposable local PostgreSQL clone');
  }
  async function id(sql: string, params: unknown[] = []) {
    const { rows: [row] } = await db.query<{ id: number | string }>(sql, params);
    return Number(row.id);
  }

  // DEC-023 D17 (migr 520) on the disposable clone when the source schema predates it.
  const { rowCount: has520 } = await db.query(
    "SELECT 1 FROM pg_constraint WHERE conname = 'task_activity_log_event_type_check' AND pg_get_constraintdef(oid) LIKE '%result_corrected%'",
  );
  if (!has520) {
    await db.query('BEGIN');
    await db.query(readFileSync('migrations/520_result_simple_correction.sql', 'utf8'));
    await db.query('COMMIT');
  }

  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  const branch = await id("INSERT INTO branches(name) VALUES ('HTTP visit edit') RETURNING id");
  const client = await id(
    "INSERT INTO clients(name, mobile, branch_id) VALUES ('HTTP visit edit', '0999000077', $1) RETURNING id", [branch],
  );
  const keys = ['field_visits.view', 'field_visits.edit', 'field_visits.edit_results', 'tasks.results.record'];
  for (const key of keys) {
    await db.query(
      `INSERT INTO permissions(key, module, sub_module, action, display_name, display_order, allowed_scopes)
       VALUES ($1,'field_visits','visits','test',$1,1,ARRAY['GLOBAL','BRANCH']) ON CONFLICT (key) DO NOTHING`, [key],
    );
  }
  for (const key of ['device_delivery', 'device_installation', 'device_activation']) {
    await db.query(`INSERT INTO task_type_config
      (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
       contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
      VALUES ($1, 'delivery', $1, 'short_window', 'due_date', 3, true, false, true, 3, 'contract', 'service')
      ON CONFLICT DO NOTHING`, [key]);
  }
  async function role(name: string, grantKeys: string[]) {
    const roleId = await id(
      'INSERT INTO roles(name, display_name, branch_id) VALUES ($1,$1,$2) RETURNING id', [name, branch],
    );
    await db.query(
      `INSERT INTO role_permission_grants(role_id, permission_id, scope_type)
       SELECT $1, id, 'BRANCH' FROM permissions WHERE key = ANY($2::text[])`, [roleId, grantKeys],
    );
    const userId = await id(
      `INSERT INTO hr_users(name, username, password_hash, role, role_id)
       VALUES ($1,$1,'unused','staff',$2) RETURNING id`, [name, roleId],
    );
    await db.query('INSERT INTO user_branch_assignments(user_id,branch_id,is_primary) VALUES ($1,$2,true)', [userId, branch]);
    return jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '5m' });
  }
  const editor = await role('http_result_editor', keys);
  const reasonOf = async (category: string, value: string) => Number((await db.query(
    'SELECT id FROM system_lists WHERE category = $1 AND value = $2', [category, value],
  )).rows[0].id);
  const fieldLead = await role('http_field_lead', ['field_visits.view', 'field_visits.edit', 'tasks.results.record']);

  const geo = await id("INSERT INTO geo_units(name, level) VALUES ('HTTP area', 3) RETURNING id");
  const contract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const device = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status) VALUES ($1,$2,$3,'pending_delivery') RETURNING id`,
    [contract, client, branch],
  );
  await db.query(`INSERT INTO device_possession_log(device_id, holder_type, reason) VALUES ($1,'warehouse','sale_delivery')`, [device]);
  const visit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
     VALUES ('service','service',$1,$2,'in_progress','2026-11-30') RETURNING id`, [branch, client],
  );
  const deliveryTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id, delivery_address)
     VALUES ($1,$2,'device_delivery','delivery','in_execution',$3,$4,'HTTP address') RETURNING id`, [client, branch, contract, device],
  );
  const deliveryAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status, sequence_no)
     VALUES ($1,$2,'device_delivery','service','in_progress',1) RETURNING id`, [visit, deliveryTask],
  );
  await db.query("INSERT INTO visit_surveys(field_visit_id, is_skipped, skip_reason) VALUES ($1, true, 'HTTP probe')", [visit]);
  await db.query('COMMIT');

  const app = express();
  app.use(express.json());
  app.use('/field-visits', fieldVisits);
  app.use('/open-tasks', requireAuth, openTasks);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    async function request(method: string, path: string, token: string, expected: number, body?: unknown) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const raw = await response.text();
      assert.equal(response.status, expected, `${method} ${path}: ${raw.slice(0, 400)}`);
      return raw ? JSON.parse(raw) : null;
    }
    const delivery = {
      final_decision: 'delivered_successfully', actual_delivery_date: '2026-11-30', delivery_address: 'HTTP address',
      after_delivery_action: 'create_installation_task', installation_address_same_as_delivery: true,
      installation_required_date: '2026-12-01', customer_acknowledged: true,
    };
    const resultPath = (attempt: number) => `/field-visits/${visit}/tasks/${attempt}/result`;

    // The field team records the delivery; a second save of a revertible type is refused (DEC-023 §3).
    const first = await request('POST', resultPath(deliveryAttempt), fieldLead, 200, delivery);
    await request('POST', resultPath(deliveryAttempt), fieldLead, 409, delivery);
    await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [visit]);

    const wrongTask = await reasonOf('result_revert_reasons', 'wrong_task');
    const otherRevert = await reasonOf('result_revert_reasons', 'other');
    const typing = await reasonOf('result_correction_reasons', 'typing_error');
    const otherCorrection = await reasonOf('result_correction_reasons', 'other');
    // D7: only the editor reverts; the chain preview lists the delivery alone.
    await request('POST', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert`, fieldLead, 403, { reasonId: wrongTask });
    const { chain } = await request('GET', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert-chain`, editor, 200);
    assert.deepEqual(chain.map((link: any) => link.taskType), ['device_delivery']);
    // Migr 521: free text, a correction reason, and «أخرى» without a note are refused.
    await request('POST', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert`, editor, 400, { reason: 'نص حر' });
    await request('POST', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert`, editor, 400, { reasonId: typing });
    await request('POST', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert`, editor, 400, { reasonId: otherRevert });
    const reverted = await request('POST', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert`, editor, 200,
      { reasonId: otherRevert, reasonNote: 'سُجّل على العنوان الخطأ' });
    assert.equal(reverted.visitTaskResultId, first.visitTaskResultId);
    const { rows: [{ status: firstInstallation }] } = await db.query(
      'SELECT status FROM open_tasks WHERE id = $1', [first.createdInstallationTaskId],
    );
    assert.equal(firstInstallation, 'cancelled');

    // D6/D7: the field team cannot re-enter on a completed visit; the editor can.
    await request('POST', resultPath(deliveryAttempt), fieldLead, 403, delivery);
    const redone = await request('POST', resultPath(deliveryAttempt), editor, 200, delivery);
    assert.notEqual(redone.visitTaskResultId, first.visitTaskResultId);
    const newInstallation = Number(redone.createdInstallationTaskId);
    assert.ok(newInstallation && newInstallation !== Number(first.createdInstallationTaskId));

    // Owner decision 2026-11-30: the window ends now — the open session can still be completed, a new revert cannot.
    await db.query("UPDATE field_visits SET completed_at = NOW() - interval '49 hours' WHERE id = $1", [visit]);
    const overdue = await request('GET', `/field-visits/${visit}`, editor, 200);
    assert.equal(overdue.resultEdit.open, false);
    assert.equal(overdue.resultEdit.sessionOpen, true);
    await request('POST', `/field-visits/${visit}/tasks/${deliveryAttempt}/revert`, editor, 409, { reasonId: wrongTask });

    // D4: the editor pulls the new installation task into this visit (the field team cannot here).
    const pullBody = { taskType: 'device_installation', openTaskId: newInstallation };
    await request('POST', `/field-visits/${visit}/tasks`, fieldLead, 403, pullBody);
    const pulled = await request('POST', `/field-visits/${visit}/tasks`, editor, 200, pullBody);
    // A mistaken pull can be taken back out inside the session, then pulled again.
    await request('DELETE', `/field-visits/${visit}/tasks/${pulled.visitTaskId}`, editor, 200);
    const pulledAgain = await request('POST', `/field-visits/${visit}/tasks`, editor, 200, pullBody);
    // The session cannot end while the pulled task waits.
    await request('POST', `/field-visits/${visit}/edit-session/finish`, editor, 409);
    await request('POST', resultPath(pulledAgain.visitTaskId), editor, 200, {
      final_decision: 'installed_successfully', activation_due_date: '2026-12-02',
      final_installation_geo_unit_id: geo, final_installation_address_text: 'HTTP install',
      customer_acknowledged: true, receiver_name: 'HTTP', receiver_signature: 'sig',
    });
    await request('POST', `/field-visits/${visit}/edit-session/finish`, editor, 200);

    const details = await request('GET', `/field-visits/${visit}`, editor, 200);
    assert.equal(details.resultEdit.editSessionId, null);
    assert.equal(details.resultEdit.sessionOpen, false);
    assert.equal(details.resultEdit.allowed, true);
    const byId = new Map(details.tasks.map((task: any) => [Number(task.id), task]));
    assert.equal(Number((byId.get(deliveryAttempt) as any).result_id), Number(redone.visitTaskResultId));
    assert.ok((byId.get(Number(pulledAgain.visitTaskId)) as any).result_id);
    // D5: the reverted delivery stays visible under its task, with reason and operation.
    const revertedList = (byId.get(deliveryAttempt) as any).revertedResults;
    assert.equal(revertedList.length, 1);
    assert.equal(revertedList[0].id, Number(first.visitTaskResultId));
    assert.equal(revertedList[0].reason, 'أخرى — سُجّل على العنوان الخطأ');
    assert.ok(revertedList[0].operationId);
    // Outside the session, pulling is closed again.
    await request('POST', `/field-visits/${visit}/tasks`, editor, 409, pullBody);
    const { rows: [{ redo_logs }] } = await db.query(
      `SELECT count(*)::int AS redo_logs FROM task_activity_log
        WHERE task_id = ANY($1::int[]) AND event_type = 'result_recorded' AND context = 'result_redo'`,
      [[deliveryTask, newInstallation]],
    );
    assert.equal(redo_logs, 2);

    // ── D17: simple correction, without a revert ──
    const correction = (task: number, result: number) => `/open-tasks/${task}/results/${result}/correction`;
    const deliveryResult = Number(redone.visitTaskResultId);
    const fixNotes = { reasonId: typing, changes: { notes: 'y' } };
    // Past the window (completed_at is 49 hours back): shown as blocked, refused on save.
    const blockedForm = await request('GET', correction(deliveryTask, deliveryResult), editor, 200);
    assert.equal(blockedForm.allowed, false);
    await request('POST', correction(deliveryTask, deliveryResult), editor, 409, fixNotes);
    await db.query('UPDATE field_visits SET completed_at = NOW() WHERE id = $1', [visit]);
    const form = await request('GET', correction(deliveryTask, deliveryResult), editor, 200);
    assert.equal(form.allowed, true);
    assert.deepEqual(form.fields.map((field: any) => field.key), ['notes', 'delivery_condition']);
    // Phase 2: the delivery window opens locked on the result as recorded.
    assert.equal(form.saved.decision, 'delivered_successfully');
    assert.equal(form.saved.detail.after_delivery_action, 'create_installation_task');
    assert.equal(form.saved.detail.installation_required_date, '2026-12-01');
    await request('POST', correction(deliveryTask, deliveryResult), fieldLead, 403, fixNotes);
    await request('POST', correction(deliveryTask, deliveryResult), editor, 400, { changes: { notes: 'y' } });
    await request('POST', correction(deliveryTask, deliveryResult), editor, 400,
      { reasonId: typing, changes: { final_decision: 'delivery_failed' } });
    await request('POST', correction(deliveryTask, deliveryResult), editor, 400,
      { reasonId: typing, changes: { delivery_condition: 'broken' } });
    // D5: a reverted result is not corrected.
    await request('POST', correction(deliveryTask, Number(first.visitTaskResultId)), editor, 409, fixNotes);
    // A revert reason is not a correction reason.
    await request('POST', correction(deliveryTask, deliveryResult), editor, 400, { reasonId: wrongTask, changes: { notes: 'y' } });
    const corrected = await request('POST', correction(deliveryTask, deliveryResult), editor, 200, {
      reasonId: typing, changes: { notes: 'سُلّم للابن', delivery_condition: 'minor_damage' },
    });
    assert.deepEqual([...corrected.corrected].sort(), ['delivery_condition', 'notes']);
    await request('POST', correction(deliveryTask, deliveryResult), editor, 400, {
      reasonId: typing, changes: { notes: 'سُلّم للابن' },
    });
    const { rows: [afterCorrection] } = await db.query(
      `SELECT r.closing_notes, d.notes, d.delivery_condition,
              (SELECT edit_reason FROM visit_task_result_revisions WHERE visit_task_result_id = r.id
                ORDER BY revision_no DESC LIMIT 1) AS revision_reason,
              (SELECT count(*)::int FROM task_activity_log WHERE task_id = $2 AND event_type = 'result_corrected'
                 AND context = 'result_correction' AND reason = 'خطأ في الكتابة' AND reason_id = $4) AS events,
              (SELECT count(*)::int FROM task_activity_log WHERE task_id = $2 AND event_type = 'result_edited') AS edited,
              (SELECT status FROM field_visits WHERE id = $3) AS visit_status,
              (SELECT count(*)::int FROM field_visit_edit_sessions WHERE field_visit_id = $3 AND finished_at IS NULL) AS sessions
         FROM visit_task_results r JOIN visit_task_device_delivery_results d ON d.visit_task_result_id = r.id
        WHERE r.id = $1`,
      [deliveryResult, deliveryTask, visit, typing],
    );
    assert.deepEqual(afterCorrection, {
      closing_notes: 'سُلّم للابن', notes: 'سُلّم للابن', delivery_condition: 'minor_damage',
      revision_reason: 'خطأ في الكتابة', events: 2, edited: 0, visit_status: 'completed', sessions: 0,
    });
    // Installation: the receiver name is corrected, never emptied.
    const installationResult = Number((byId.get(Number(pulledAgain.visitTaskId)) as any).result_id);
    const installForm = await request('GET', correction(newInstallation, installationResult), editor, 200);
    // One note in the installation window: the result row and technical_notes are one field.
    assert.deepEqual(installForm.fields.map((field: any) => field.key), ['notes', 'receiver_name']);
    assert.deepEqual(
      [installForm.saved.decision, installForm.saved.detail.receiver_name, installForm.saved.detail.final_installation_address_text],
      ['installed_successfully', 'HTTP', 'HTTP install'],
    );
    await request('POST', correction(newInstallation, installationResult), editor, 200,
      { reasonId: typing, changes: { notes: 'تركيب على الحائط الشرقي' } });
    const { rows: [installNotes] } = await db.query(
      `SELECT r.closing_notes, d.technical_notes FROM visit_task_results r
         JOIN visit_task_device_installation_results d ON d.visit_task_result_id = r.id WHERE r.id = $1`, [installationResult],
    );
    assert.deepEqual(installNotes, { closing_notes: 'تركيب على الحائط الشرقي', technical_notes: 'تركيب على الحائط الشرقي' });
    await request('POST', correction(newInstallation, installationResult), editor, 400,
      { reasonId: typing, changes: { receiver_name: ' ' } });
    await request('POST', correction(newInstallation, installationResult), editor, 200,
      { reasonId: otherCorrection, reasonNote: 'اسم المستلم خطأ', changes: { receiver_name: 'المستلم الصحيح' } });
    const { rows: [{ receiver_name }] } = await db.query(
      'SELECT receiver_name FROM visit_task_device_installation_results WHERE visit_task_result_id = $1', [installationResult],
    );
    assert.equal(receiver_name, 'المستلم الصحيح');
    // A task id that does not own the result is refused.
    await request('GET', correction(deliveryTask, installationResult), editor, 404);
    console.log('HTTP: visit revert, editor-only re-entry, pull of the created task in edit mode (and undo), finish session, simple correction (D17) passed');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
