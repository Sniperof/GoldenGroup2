import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { PoolClient } from 'pg';
import { DATABASE_URL, JWT_SECRET } from '../packages/api/config/env.js';
import openTasks from '../packages/api/routes/openTasks.js';
import schedules from '../packages/api/routes/schedules.js';

export async function verifyOfficeCollectionHttp(db: PoolClient) {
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
  const branch = await id("INSERT INTO branches(name) VALUES ('HTTP office') RETURNING id");
  const otherBranch = await id("INSERT INTO branches(name) VALUES ('HTTP other') RETURNING id");
  const client = await id(
    "INSERT INTO clients(name, mobile, branch_id) VALUES ('HTTP test', '0999000041', $1) RETURNING id", [branch],
  );
  const collectorRole = await id(
    "INSERT INTO roles(name, display_name, branch_id) VALUES ('http_collector','HTTP collector',$1) RETURNING id", [branch],
  );
  const otherRole = await id(
    "INSERT INTO roles(name, display_name, branch_id) VALUES ('http_other','HTTP other',$1) RETURNING id", [otherBranch],
  );
  const viewerRole = await id(
    "INSERT INTO roles(name, display_name, branch_id) VALUES ('http_viewer','HTTP viewer',$1) RETURNING id", [branch],
  );
  for (const key of ['open_tasks.view', 'collections.reverse', 'planning.manage']) {
    await db.query(
      `INSERT INTO permissions(key, module, sub_module, action, display_name, display_order, allowed_scopes)
       VALUES ($1,'tasks','collections','test',$1,1,ARRAY['BRANCH']) ON CONFLICT (key) DO NOTHING`, [key],
    );
  }
  await db.query(
    `INSERT INTO role_permission_grants(role_id, permission_id, scope_type)
     SELECT r.role_id, p.id, 'BRANCH' FROM permissions p
       CROSS JOIN unnest(ARRAY[$1::int,$3::int]) r(role_id)
       WHERE p.key IN ('open_tasks.view','collections.record_office','collections.reverse','planning.manage')
     UNION ALL
     SELECT $2::int, id, 'BRANCH' FROM permissions WHERE key = 'open_tasks.view'`,
    [collectorRole, viewerRole, otherRole],
  );
  async function createStaff(username: string, role: number, assignedBranch: number | null) {
    const userId = await id(
      `INSERT INTO hr_users(name, username, password_hash, role, role_id)
       VALUES ($1,$1,'unused','staff',$2) RETURNING id`, [username, role],
    );
    if (assignedBranch != null) await db.query(
      'INSERT INTO user_branch_assignments(user_id,branch_id,is_primary) VALUES ($1,$2,true)', [userId, assignedBranch],
    );
    return jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '5m' });
  }
  const collector = await createStaff('http_collector', collectorRole, branch);
  const viewer = await createStaff('http_viewer', viewerRole, branch);
  const otherCollector = await createStaff('http_other_collector', otherRole, otherBranch);
  const unassigned = await createStaff('http_unassigned', collectorRole, null);
  const contract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type, payment_type, installments_count, final_price)
     VALUES ($1,$2,'active','direct','installments',1,1000) RETURNING id`, [client, branch],
  );
  const installment = await id(
    `INSERT INTO contract_installments(contract_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
     VALUES ($1,1,CURRENT_DATE,1000,1000,true) RETURNING id`, [contract],
  );
  const task = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, installment_id)
     VALUES ($1,$2,'installment_collection','collection','scheduled',$3,$4) RETURNING id`,
    [client, branch, contract, installment],
  );
  const date = '2026-11-30';
  const visit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date, scheduled_time)
     VALUES ('service','service',$1,$2,'scheduled',$3,'10:00') RETURNING id`, [branch, client, date],
  );
  await db.query(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'installment_collection','service','pending')`, [visit, task],
  );
  await db.query('COMMIT');

  const app = express();
  app.use(express.json());
  app.use('/open-tasks', openTasks);
  app.use('/schedules', schedules);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    async function request(path: string, token: string | null, expected: number, body?: unknown) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body == null ? 'GET' : 'POST',
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const raw = await response.text();
      assert.equal(response.status, expected, `${path}: ${raw.slice(0, 400)}`);
      return JSON.parse(raw);
    }
    const officePath = `/open-tasks/${task}/office-collection`;
    const clientPath = `/open-tasks/client/${client}`;
    const noticePath = `/schedules/${date}/office-collection-notices`;
    const body = { final_decision: 'paid_full', payment_method: 'cash', paid_amount_syp: 1000, submissionKey: randomUUID() };
    await request(officePath, null, 401, body);
    await request(officePath, viewer, 403, body);
    await request(officePath, otherCollector, 403, body);
    await request(officePath, unassigned, 403, body);
    const [taskRow] = await request(clientPath, collector, 200);
    assert.equal(Number(taskRow.id), task);
    assert.equal(taskRow.officeCollection.canRecord, true);
    assert.equal(Number(taskRow.activeVisit.id), visit);
    const [viewerTask] = await request(clientPath, viewer, 200);
    assert.equal(viewerTask.officeCollection.canRecord, false);
    const quote = await request(`${officePath}/quote`, collector, 200);
    assert.equal(quote.remainingBalance, 1000);
    await request(officePath, collector, 409, body);
    const confirmed = { ...body, confirmedVisitId: visit };
    const result = await request(officePath, collector, 200, confirmed);
    assert.equal(result.remainingAfterSyp, 0);
    assert.deepEqual(await request(officePath, collector, 200, confirmed), result);
    const [collectedTask] = await request(clientPath, collector, 200);
    assert.equal(collectedTask.activeVisit, null);
    assert.equal(collectedTask.officeCollection.result.paidAmountSyp, 1000);
    const details = await request(`/open-tasks/${task}`, collector, 200);
    assert.equal(details.officeCollection.result.id, result.visitTaskResultId);
    assert.equal(details.officeCollection.result.canReverse, true);
    const notices = await request(noticePath, collector, 200);
    assert.equal(notices.find((notice: { visitId: string }) => notice.visitId === String(visit))?.scheduledTime, '10:00');
    assert.deepEqual(await request(noticePath, otherCollector, 200), []);
    const reversalPath = `${officePath}/${result.visitTaskResultId}/reverse`;
    const { rows: [{ id: revertReasonId }] } = await db.query(
      "SELECT id FROM system_lists WHERE category = 'result_revert_reasons' AND value = 'wrong_amount'",
    );
    await request(reversalPath, viewer, 403, { reasonId: revertReasonId });
    // The reason comes from its list (migr 521): free text is refused.
    await request(reversalPath, collector, 400, { reason: 'HTTP verification' });
    await request(reversalPath, collector, 200, { reasonId: revertReasonId, reasonNote: 'HTTP verification' });
    const { rows: [{ stamped }] } = await db.query(
      `SELECT count(*)::int AS stamped FROM task_activity_log
        WHERE event_type = 'result_reverted' AND reason_id = $1 AND reason LIKE '% — HTTP verification'`, [revertReasonId],
    );
    assert.ok(stamped >= 1, 'the revert log row carries the list reason');
    const [reversedTask] = await request(clientPath, collector, 200);
    assert.equal(reversedTask.status, 'open');
    assert.ok(reversedTask.officeCollection.result.reversedAt);
    assert.equal((await request(`${officePath}/quote`, collector, 200)).remainingBalance, 1000);
    console.log('HTTP: authenticated office collection, branch isolation, client task list, planning notice and reversal passed');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
