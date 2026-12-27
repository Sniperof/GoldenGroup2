/**
 * Visit permissions over HTTP (2026-12-26), on a disposable schema-only clone:
 * own-team editing (migration 539), branch checks on the side reads, the client
 * file's visits list, and the maintenance result key.
 *
 *   tsx scripts/verify-visit-permissions-http.ts
 *
 * Creates golden_crm_visit_verify_<hex> on the local server and drops it again.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { DATABASE_URL } from '../packages/api/config/env.js';

const source = new URL(DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(source.hostname)) throw new Error('Local databases only');

if (!/^\/golden_crm_visit_verify_[a-f0-9]{8}$/.test(source.pathname)) {
  const name = `golden_crm_visit_verify_${randomUUID().slice(0, 8)}`;
  const target = new URL(source);
  target.pathname = `/${name}`;
  const env = {
    ...process.env, PGHOST: source.hostname, PGPORT: source.port || '5432',
    PGUSER: decodeURIComponent(source.username), PGPASSWORD: decodeURIComponent(source.password),
  };
  const bin = (tool: string) => (process.platform === 'win32' ? `C:/Program Files/PostgreSQL/18/bin/${tool}.exe` : tool);
  const admin = new pg.Client({ connectionString: source.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  try {
    const schema = execFileSync(bin('pg_dump'), ['--schema-only', '--no-owner', '--no-privileges', source.pathname.slice(1)],
      { env, maxBuffer: 256 * 1024 * 1024 });
    execFileSync(bin('psql'), ['-q', '-v', 'ON_ERROR_STOP=1', '-d', name], { env, input: schema, stdio: ['pipe', 'ignore', 'inherit'] });
    execFileSync(process.execPath, [...process.execArgv, process.argv[1]], {
      env: { ...process.env, DATABASE_URL: target.toString() }, stdio: 'inherit',
    });
  } finally {
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
  process.exit(0);
}

const { default: express } = await import('express');
const { default: jwt } = await import('jsonwebtoken');
const { JWT_SECRET } = await import('../packages/api/config/env.js');
const { default: pool } = await import('../packages/api/db.js');
const { default: fieldVisits } = await import('../packages/api/routes/fieldVisits.js');
const { default: emergencyResult } = await import('../packages/api/routes/emergencyResult.js');

type Scope = 'GLOBAL' | 'BRANCH' | 'ASSIGNED';
const db = await pool.connect();
const id = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params)).rows[0].id);

await db.query('BEGIN');
await db.query('SET LOCAL session_replication_role = replica');
const keys = ['field_visits.view', 'field_visits.edit', 'field_visits.my_visits.view', 'tasks.results.record',
  'marketing_visits.update_result', 'clients.visits.view'];
for (const key of keys) {
  await db.query(`INSERT INTO permissions(key, module, sub_module, action, display_name, display_order, allowed_scopes)
    VALUES ($1,'field_visits','visits','test',$1,1,$2)`,
  [key, key === 'field_visits.edit' ? ['GLOBAL', 'BRANCH'] : ['GLOBAL', 'BRANCH', 'ASSIGNED']]);
}
await db.query(readFileSync('migrations/539_visit_edit_own_team_scope.sql', 'utf8'));
assert.deepEqual((await db.query("SELECT allowed_scopes FROM permissions WHERE key = 'field_visits.edit'")).rows[0].allowed_scopes,
  ['GLOBAL', 'BRANCH', 'ASSIGNED']);
const branchA = await id("INSERT INTO branches(name) VALUES ('A') RETURNING id");
const branchB = await id("INSERT INTO branches(name) VALUES ('B') RETURNING id");
const client = await id("INSERT INTO clients(name, mobile, branch_id) VALUES ('Visit permissions','0999000091',$1) RETURNING id", [branchA]);

async function user(name: string, branch: number, grants: Record<string, Scope>) {
  const roleId = await id('INSERT INTO roles(name, display_name, branch_id) VALUES ($1,$1,$2) RETURNING id', [name, branch]);
  for (const [key, scope] of Object.entries(grants)) {
    await db.query('INSERT INTO role_permission_grants(role_id, permission_id, scope_type) SELECT $1, id, $3 FROM permissions WHERE key = $2',
      [roleId, key, scope]);
  }
  const employee = await id('INSERT INTO employees(name, mobile, branch_id) VALUES ($1,$1,$2) RETURNING id', [name, branch]);
  const userId = await id(`INSERT INTO hr_users(name, username, password_hash, role, role_id, employee_id)
    VALUES ($1,$1,'unused','staff',$2,$3) RETURNING id`, [name, roleId, employee]);
  await db.query('INSERT INTO user_branch_assignments(user_id,branch_id,is_primary) VALUES ($1,$2,true)', [userId, branch]);
  return { userId, employee, token: jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '5m' }) };
}
const field: Record<string, Scope> = {
  'field_visits.edit': 'ASSIGNED', 'field_visits.my_visits.view': 'ASSIGNED',
  'tasks.results.record': 'ASSIGNED', 'clients.visits.view': 'ASSIGNED',
};
const mine = await user('vp_mine', branchA, field);
const other = await user('vp_other', branchA, field);
const manager = await user('vp_manager', branchA, { 'clients.visits.view': 'BRANCH', 'tasks.results.record': 'BRANCH' });
const supervisor = await user('vp_supervisor', branchA, { 'field_visits.view': 'BRANCH', 'field_visits.edit': 'BRANCH' });
const older = await user('vp_older', branchA, { 'marketing_visits.update_result': 'BRANCH' });
const outsider = await user('vp_outsider', branchB, {
  'field_visits.view': 'BRANCH', 'field_visits.edit': 'BRANCH', 'clients.visits.view': 'BRANCH', 'tasks.results.record': 'BRANCH',
});

const newVisit = (time: string) => id(`INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date, scheduled_time, team_snapshot)
  VALUES ('service','service',$1,$2,'scheduled','2026-12-26',$4,$3) RETURNING id`,
[branchA, client, JSON.stringify({ supervisorEmployeeId: mine.employee }), time]);
const visit = await newVisit('10:00');
const second = await newVisit('14:00');
const task = await id(`INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status)
  VALUES ($1,$2,'emergency_maintenance','maintenance','in_execution') RETURNING id`, [client, branchA]);
const attempt = await id(`INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status, sequence_no)
  VALUES ($1,$2,'emergency_maintenance','maintenance','in_progress',1) RETURNING id`, [visit, task]);
await db.query('COMMIT');

const app = express();
app.use(express.json());
app.use('/field-visits', fieldVisits);
app.use('/emergency-result', emergencyResult);
const server = app.listen(0, '127.0.0.1');
try {
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  async function call(method: string, path: string, who: { token: string }, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null, raw: raw.slice(0, 300) };
  }
  async function expect(status: number, method: string, path: string, who: { token: string }, body?: unknown) {
    const result = await call(method, path, who, body);
    assert.equal(result.status, status, `${method} ${path}: ${result.raw}`);
    return result.body;
  }
  const at = { lat: 33.5, lng: 36.3, accuracy: 5 };

  // Own team only, with no view of the branch.
  await expect(403, 'GET', '/field-visits?date=2026-12-26', mine);
  assert.equal((await expect(200, 'GET', '/field-visits/my-visits?date=2026-12-26', mine)).length, 2);
  assert.equal((await expect(200, 'GET', `/field-visits/${visit}`, mine)).canExecute, true);
  await expect(403, 'GET', `/field-visits/${visit}`, other);
  for (const who of [other, outsider]) {
    await expect(403, 'POST', `/field-visits/${visit}/start`, who, at);
    await expect(403, 'POST', `/field-visits/${visit}/cancel`, who, { cancellationReasonId: 1 });
  }
  await expect(200, 'POST', `/field-visits/${visit}/start`, mine, at);
  await expect(403, 'POST', `/field-visits/${visit}/survey/skip`, other, { skipReason: 'x' });
  await expect(200, 'POST', `/field-visits/${visit}/survey/skip`, mine, { skipReason: 'probe' });
  await expect(403, 'POST', `/field-visits/${visit}/referral-sheet`, other, { targetCandidates: 2 });
  await expect(403, 'POST', `/field-visits/${visit}/end`, other, at);
  // A branch grant works as before.
  assert.equal((await expect(200, 'GET', `/field-visits/${second}`, supervisor)).canExecute, true);
  await expect(200, 'POST', `/field-visits/${second}/start`, supervisor, at);

  // Side reads follow the visit's branch.
  for (const path of [`/field-visits/${visit}/geo`, `/field-visits/${visit}/source`, `/field-visits/visit-tasks/${attempt}/direct-suggestions`]) {
    await expect(403, 'GET', path, outsider);
    await expect(200, 'GET', path, supervisor);
  }

  // The client file lists the visits under its own key.
  const file = `/field-visits?clientId=${client}`;
  assert.equal((await expect(200, 'GET', file, manager)).length, 2);
  assert.equal((await expect(200, 'GET', file, outsider)).length, 0);
  assert.equal((await expect(200, 'GET', file, mine)).length, 0, 'an assigned grant needs the client to be the actor\'s');
  await expect(403, 'GET', '/field-visits?date=2026-12-26', manager);

  // Maintenance: the unified key passes the permission gate (the empty draft is then refused as data).
  const approve = `/emergency-result/${task}/approve?visitId=${visit}&visitTaskId=${attempt}`;
  for (const who of [mine, manager, older]) {
    const result = await call('POST', approve, who, {});
    assert.ok([400, 409, 422].includes(result.status), `approve reached the data check: ${result.status} ${result.raw}`);
  }
  for (const who of [other, outsider, supervisor]) await expect(403, 'POST', approve, who, {});
  await expect(200, 'POST', `/field-visits/${visit}/end`, mine, at);
  console.log('HTTP: own-team visit editing, side reads, client file visits and maintenance key passed');
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.release();
  await pool.end();
}
