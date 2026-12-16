/**
 * Owner decision 2026-12-03 over HTTP on the disposable clone: until the
 * maintenance revert exists (DEC-027 §3), a maintenance result is saved again
 * after the visit completes only by the results editor (DEC-023 D7), inside the
 * edit window (D8), with a reason from the revert list (D18) — on the wizard
 * routes (/emergency-result) and on the unified reschedule / cancel route.
 * Before completion the field team documents as before.
 * Runs from verify-collection-reversal-postgres.ts after the PostgreSQL checks.
 */
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { PoolClient } from 'pg';
import { DATABASE_URL, JWT_SECRET } from '../packages/api/config/env.js';
import fieldVisits from '../packages/api/routes/fieldVisits.js';
import emergencyResult from '../packages/api/routes/emergencyResult.js';

export async function verifyMaintenanceEditHttp(db: PoolClient) {
  const target = new URL(DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(target.hostname)
      || !/^\/golden_crm_result_verify_[a-f0-9]{8}$/.test(target.pathname)) {
    throw new Error('HTTP verification requires the disposable local PostgreSQL clone');
  }
  async function id(sql: string, params: unknown[] = []) {
    const { rows: [row] } = await db.query<{ id: number | string }>(sql, params);
    return Number(row.id);
  }

  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  const branch = await id("INSERT INTO branches(name) VALUES ('HTTP maintenance edit') RETURNING id");
  const client = await id(
    "INSERT INTO clients(name, mobile, branch_id) VALUES ('HTTP maintenance edit', '0999000078', $1) RETURNING id", [branch],
  );
  const keys = ['field_visits.view', 'field_visits.edit', 'field_visits.edit_results', 'tasks.results.record', 'marketing_visits.update_result'];
  for (const key of keys) {
    await db.query(
      `INSERT INTO permissions(key, module, sub_module, action, display_name, display_order, allowed_scopes)
       VALUES ($1,'field_visits','visits','test',$1,1,ARRAY['GLOBAL','BRANCH']) ON CONFLICT (key) DO NOTHING`, [key],
    );
  }
  async function role(name: string, grantKeys: string[]) {
    const roleId = await id('INSERT INTO roles(name, display_name, branch_id) VALUES ($1,$1,$2) RETURNING id', [name, branch]);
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
  // The editor holds only the edit key: the guard must not ask it for the recording keys.
  const editor = await role('http_mt_editor', ['field_visits.view', 'field_visits.edit_results']);
  const fieldLead = await role('http_mt_field_lead', ['field_visits.view', 'tasks.results.record', 'marketing_visits.update_result']);
  const reasonOf = async (category: string, value: string) => Number((await db.query(
    'SELECT id FROM system_lists WHERE category = $1 AND value = $2', [category, value],
  )).rows[0].id);
  const rescheduleReason = await id(
    `INSERT INTO system_lists(category, value, is_active) VALUES ('emergency_maintenance_reschedule_reasons', 'probe_mt_later', TRUE)
     ON CONFLICT (category, value) DO UPDATE SET is_active = TRUE RETURNING id`,
  );
  const visit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
     VALUES ('service','service',$1,$2,'in_progress','2026-12-02') RETURNING id`, [branch, client],
  );
  const contract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const device = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status) VALUES ($1,$2,$3,'active') RETURNING id`,
    [contract, client, branch],
  );
  const task = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id)
     VALUES ($1,$2,'emergency_maintenance','maintenance','in_execution',$3,$4) RETURNING id`, [client, branch, contract, device],
  );
  const attempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status, sequence_no)
     VALUES ($1,$2,'emergency_maintenance','maintenance','in_progress',1) RETURNING id`, [visit, task],
  );
  await db.query("INSERT INTO visit_surveys(field_visit_id, is_skipped, skip_reason) VALUES ($1, true, 'HTTP probe')", [visit]);
  await db.query('COMMIT');

  const app = express();
  app.use(express.json());
  app.use('/field-visits', fieldVisits);
  app.use('/emergency-result', emergencyResult);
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
    const resultPath = `/field-visits/${visit}/tasks/${attempt}/result`;
    const reschedule = { final_decision: 'rescheduled', reason_code_id: rescheduleReason, expected_date: '2030-01-05' };
    const wizard = (extra = '') => `/emergency-result/${task}/pre-state?visitId=${visit}&visitTaskId=${attempt}${extra}`;
    const reading = { additionalNotes: 'HTTP probe reading' };

    // While the visit is open the field team documents, and saves again, as before.
    await request('POST', resultPath, fieldLead, 200, reschedule);
    await request('POST', resultPath, fieldLead, 200, { ...reschedule, expected_date: '2030-01-06' });
    await request('PUT', wizard(), editor, 403, reading);

    await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [visit]);
    const wrongDate = await reasonOf('result_revert_reasons', 'wrong_date');
    const other = await reasonOf('result_revert_reasons', 'other');
    const correctionReason = await reasonOf('result_correction_reasons', 'typing_error');

    // After completion: the field team no longer saves it again, on either route.
    await request('POST', resultPath, fieldLead, 403, reschedule);
    await request('PUT', wizard(), fieldLead, 403, reading);
    // The editor needs a reason from the revert list; «أخرى» needs its note.
    await request('POST', resultPath, editor, 400, reschedule);
    await request('POST', resultPath, editor, 400, { ...reschedule, reasonId: correctionReason });
    await request('POST', resultPath, editor, 400, { ...reschedule, reasonId: other });
    await request('PUT', wizard(), editor, 400, reading);
    await request('PUT', wizard(`&editReasonId=${correctionReason}`), editor, 400, reading);

    await request('POST', resultPath, editor, 200, { ...reschedule, expected_date: '2030-01-07', reasonId: wrongDate });
    const { rows: [edited] } = await db.query(
      `SELECT ot.expected_date::text AS expected,
              (SELECT count(*)::int FROM task_activity_log l
                WHERE l.task_id = ot.id AND l.context = 'result_edit' AND l.reason = $2) AS logged
         FROM open_tasks ot WHERE ot.id = $1`,
      [task, 'التاريخ المسجّل غير صحيح'],
    );
    assert.equal(edited.expected, '2030-01-07');
    assert.ok(edited.logged > 0, 'the edit is in the task log with its reason');
    // The wizard route lets the editor through with the reason, and saves.
    await request('PUT', wizard(`&editReasonId=${wrongDate}`), editor, 200, reading);
    const { rows: [savedReading] } = await db.query(
      `SELECT ts.additional_notes FROM open_tasks ot JOIN device_technical_states ts ON ts.id = ot.em_pre_state_id WHERE ot.id = $1`,
      [task],
    );
    assert.equal(savedReading?.additional_notes, 'HTTP probe reading');

    // The costs step: a legacy follow-up task is created and journaled as created.
    // The old form value «High» is stored as the column's «high» (it used to fail).
    const costsPath = `/emergency-result/${task}/costs?visitId=${visit}&visitTaskId=${attempt}&editReasonId=${wrongDate}`;
    await request('PUT', costsPath, editor, 200, { finalDecision: 'needs_followup', followUpPriority: 'High' });

    // D2 journal (owner decision 2026-12-03): one picture of the task before the
    // attempt, taken at its first save (the reschedule), and a journal row for
    // every save once the result existed — reschedule ×3, reading, costs.
    const { rows: snapshots } = await db.query(
      `SELECT id, trusted, snapshot->'preState' AS pre, snapshot->>'visitTaskStatus' AS attempt_status,
              snapshot->'task'->>'status' AS task_status
         FROM maintenance_attempt_snapshots WHERE visit_task_id = $1`, [attempt],
    );
    assert.equal(snapshots.length, 1, 'one picture per attempt');
    assert.deepEqual(
      { trusted: snapshots[0].trusted, pre: snapshots[0].pre, attempt: snapshots[0].attempt_status, task: snapshots[0].task_status },
      { trusted: true, pre: null, attempt: 'in_progress', task: 'in_execution' },
    );
    const { rows: journal } = await db.query(
      `SELECT e.payload FROM task_result_effects e
         JOIN visit_task_results r ON r.id = e.visit_task_result_id
        WHERE r.visit_task_id = $1 AND e.effect_type = 'emergency_maintenance' ORDER BY e.id`, [attempt],
    );
    assert.equal(journal.length, 5);
    assert.ok(journal.every(row => Number(row.payload.snapshotId) === Number(snapshots[0].id) && row.payload.blocked === null));
    const last = journal[journal.length - 1].payload;
    assert.equal(last.after.preState.additional_notes, 'HTTP probe reading');
    assert.equal(last.after.task.expected_date, '2030-01-07');
    const { rows: [followUp] } = await db.query(
      'SELECT c.follow_up_task_id FROM open_tasks ot JOIN emergency_result_costs c ON c.id = ot.em_costs_id WHERE ot.id = $1', [task],
    );
    assert.ok(followUp.follow_up_task_id);
    assert.deepEqual(last.created.followUpTaskIds, [Number(followUp.follow_up_task_id)]);
    assert.equal(last.after.costs.follow_up_task_id, Number(followUp.follow_up_task_id));

    // Re-save, still needing follow-up: the same follow-up task, with the new priority (no duplicate).
    await request('PUT', costsPath, editor, 200, { finalDecision: 'needs_followup', followUpPriority: 'low', followUpExpectedDate: '2030-02-01' });
    const followUps = async () => (await db.query(
      `SELECT id, status, priority, expected_date::text AS expected FROM open_tasks
        WHERE source = 'emergency_follow_up' AND contract_id = $1 ORDER BY id`, [contract],
    )).rows;
    assert.deepEqual(await followUps(), [
      { id: Number(followUp.follow_up_task_id), status: 'needs_follow_up', priority: 'low', expected: '2030-02-01' },
    ]);

    // Re-save as resolved, with the periodic task this emergency already closed:
    // the follow-up not yet in a visit is cancelled, and the periodic one is not
    // closed a second time (it used to fail with HTTP 500).
    // The schema clone has no task type rows: inserted as the setup is, without triggers.
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    const periodic = await id(
      `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id)
       VALUES ($1,$2,'periodic_maintenance','maintenance','closed',$3,$4) RETURNING id`, [client, branch, contract, device],
    );
    await db.query(
      `INSERT INTO open_task_periodic_payload(open_task_id, superseded_by_open_task_id, superseded_reason, superseded_at)
       VALUES ($1,$2,'superseded_within_emergency',NOW())`, [periodic, task],
    );
    await db.query('COMMIT');
    const resolved = await request('PUT', costsPath, editor, 200, { finalDecision: 'resolved', coveredPeriodicTaskId: periodic });
    assert.equal(resolved.supersededPeriodicTask?.nextPeriodicTask?.skippedReason, 'already_superseded');
    const [cancelled] = await followUps();
    assert.equal(cancelled.status, 'cancelled');
    const { rows: [costsAfter] } = await db.query(
      'SELECT c.follow_up_task_id FROM open_tasks ot JOIN emergency_result_costs c ON c.id = ot.em_costs_id WHERE ot.id = $1', [task],
    );
    assert.equal(costsAfter.follow_up_task_id, null);

    // Past the window (D8): refused on both routes, also for the editor.
    await db.query("UPDATE field_visits SET completed_at = NOW() - interval '400 hours' WHERE id = $1", [visit]);
    await request('POST', resultPath, editor, 409, { ...reschedule, reasonId: wrongDate });
    await request('PUT', wizard(`&editReasonId=${wrongDate}`), editor, 409, reading);
    // A closed visit stays closed to everyone (D9).
    await db.query("UPDATE field_visits SET status = 'closed', completed_at = NOW() WHERE id = $1", [visit]);
    await request('PUT', wizard(`&editReasonId=${wrongDate}`), editor, 409, reading);

    // An attempt created before the journal started may have written steps
    // already: its picture is not trusted and its journal says why (D10).
    const oldVisit = await id(
      `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
       VALUES ('service','service',$1,$2,'in_progress','2026-12-02') RETURNING id`, [branch, client],
    );
    // Its own contract and device: one device per contract, one active emergency task per device.
    const oldContract = await id(
      `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
    );
    // Triggers are on here: the contract may already have created its device.
    const oldDevice = await id(
      `WITH made AS (
         INSERT INTO installed_devices(contract_id, customer_id, branch_id, status)
         SELECT $1,$2,$3,'active' WHERE NOT EXISTS (SELECT 1 FROM installed_devices WHERE contract_id = $1)
         RETURNING id)
       SELECT id FROM made UNION ALL SELECT id FROM installed_devices WHERE contract_id = $1`,
      [oldContract, client, branch],
    );
    const oldTask = await id(
      `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id)
       VALUES ($1,$2,'emergency_maintenance','maintenance','in_execution',$3,$4) RETURNING id`, [client, branch, oldContract, oldDevice],
    );
    const oldAttempt = await id(
      `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status, sequence_no, created_at)
       VALUES ($1,$2,'emergency_maintenance','maintenance','in_progress',1, maintenance_journal_since() - interval '1 day') RETURNING id`,
      [oldVisit, oldTask],
    );
    await request('POST', `/field-visits/${oldVisit}/tasks/${oldAttempt}/result`, fieldLead, 200, reschedule);
    const { rows: [old] } = await db.query(
      `SELECT s.trusted, e.payload->>'blocked' AS blocked
         FROM maintenance_attempt_snapshots s
         JOIN visit_task_results r ON r.visit_task_id = s.visit_task_id
         JOIN task_result_effects e ON e.visit_task_result_id = r.id
        WHERE s.visit_task_id = $1`, [oldAttempt],
    );
    assert.deepEqual(old, { trusted: false, blocked: 'بدأت المحاولة قبل سجل آثار الصيانة' });
    console.log('HTTP: maintenance result after completion — field team refused, editor with a listed reason inside the window, log reason, window and closed visit refused; attempt journal (one picture at first save, a row per save, follow-up recorded, older attempt untrusted); re-save keeps one follow-up (old priority values accepted, cancelled when no longer needed) and skips the already-superseded periodic passed');
  } finally {
    server.close();
  }
}
