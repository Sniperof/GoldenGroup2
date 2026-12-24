import { canDecideMaintenance } from './serviceRequests/maintenanceDecision.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { AuthContext, ScopeType } from '@golden-crm/shared';
import { checkRegistrationScope, RegistrationError } from './externalDeviceRegistration.js';

function context(scope?: ScopeType, branches = [1, 2]): AuthContext {
  return {
    userId: 7, roleId: 1, actingBranchId: 1, isSuperAdmin: false, allowedBranchIds: branches,
    grants: scope ? ['installed_devices.create_external', 'service_requests.review', 'periodic_maintenance.review',
      'contracts.edit', 'installed_devices.update_service_data', 'device_models.lookup', 'geo_units.lookup'].map(permission => ({ permission, scope })) : [],
  };
}

test('registration enforces customer and service branches and separate agreement rights', () => {
  for (const ctx of [context(), context('BRANCH', [1]), context('BRANCH', [2]), context('ASSIGNED')]) {
    assert.throws(() => checkRegistrationScope(ctx, 1, 2, false), RegistrationError);
  }
  for (const ctx of [context('GLOBAL', []), context('BRANCH'), { ...context(), isSuperAdmin: true }]) {
    checkRegistrationScope(ctx, 1, 2, true);
  }
  const creator = context('GLOBAL');
  creator.grants = creator.grants.filter(g => g.permission !== 'contracts.edit');
  checkRegistrationScope(creator, 1, 2, false);
  assert.throws(() => checkRegistrationScope(creator, 1, 2, true), /اتفاق/);
});

// Run against a fresh disposable local PostgreSQL database only. Use real route handlers
// after authentication, with fixture grants instead of employee credentials.
test('external registration and request linkage are atomic and replay safe', {
  skip: process.env.EXTERNAL_REGISTRATION_TEST !== '1',
}, async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/external_registration_test');
  const db = (await import('../db.js')).default;
  t.after(() => db.end());
  assert.equal((await db.query('SELECT current_database() name')).rows[0].name, 'external_registration_test');
  const devices = (await import('../routes/installedDevices.js')).default;
  const agreements = (await import('../routes/serviceAgreements.js')).default;
  await db.query(`
    CREATE TABLE hr_users(id int primary key,employee_id int,name text);
    CREATE TABLE contracts(id int primary key,contract_number text,customer_name text);
    -- Agreements seed their first periodic visit; its tables come later in this fixture, so it is off here.
    CREATE TABLE system_settings(key text,value text);
    INSERT INTO system_settings VALUES('periodic_auto_generate_enabled','false');
    CREATE TABLE result_receipts(id serial primary key,office_movement_id int unique,branch_id int,client_id int,
      snapshot jsonb,voided_at timestamp);
    CREATE FUNCTION result_receipts_since() RETURNS timestamptz LANGUAGE sql AS 'SELECT ''2026-01-01''::timestamptz';
    CREATE TABLE clients(id int primary key,name text,branch_id int,deleted_at timestamp);
    CREATE TABLE branches(id int primary key,name text,status text,location_geo_id int);
    CREATE TABLE geo_units(id int primary key,parent_id int,level int,name text,status text);
    CREATE TABLE branch_geo_coverage(branch_id int,geo_unit_id int);
    CREATE TABLE device_models(id int primary key,name_ar text,name text,deleted_at timestamp);
    CREATE TABLE departments(branch_id int,device_model_ids jsonb);
    CREATE TABLE installed_devices(id serial primary key,contract_id int,customer_id int,branch_id int,
      device_source text,device_model_id int,device_model_name text,external_device_name text,
      external_device_serial text,external_device_notes text,serial_number text,status text,
      installation_geo_unit_id int,installation_address_text text,installation_lat numeric,installation_lng numeric,
      is_golden_warranty bool,warranty_months int,warranty_visits int);
    CREATE TABLE device_possession_log(device_id int unique,holder_type text,holder_id int,end_at timestamp,start_at timestamp,
      reason text,notes text,created_by int);
    CREATE TABLE service_requests(id bigint primary key,public_ref_number text,request_type text,status text,
      installed_device_id int,contract_id int,device_source text,beneficiary_client_id int,beneficiary_candidate_id int,
      submission_type text,requester_client_id int,branch_id int,reviewed_by_user_id int,escalated_at timestamp,
      reported_device_snapshot jsonb,branch_resolution_status text,branch_resolution_reason text,updated_at timestamp,created_at timestamp);
    CREATE TABLE service_request_problems(service_request_id bigint, installed_device_id int, deleted_at timestamp);
    CREATE TABLE service_request_audit_log(service_request_id bigint,event_type text,event_payload jsonb,
      actor_user_id int,actor_role text,note text);
    CREATE TABLE service_agreements(id serial primary key,agreement_number text,customer_id int,customer_name text,
      branch_id int,installed_device_id int,agreement_date date,external_device_model_name text,external_device_serial text,
      external_device_notes text,maintenance_plan text,visits_count int,fee_syp numeric,status text,start_date date,
      end_date date,created_by int,notes text,activated_at timestamp,cancelled_at timestamp,closing_employee_id int);
    CREATE UNIQUE INDEX uidx_service_agreements_active_device ON service_agreements(installed_device_id) WHERE status='active';
    CREATE TABLE service_agreement_payments(id serial primary key,agreement_id int,method text,currency text,amount_value numeric,
      exchange_rate numeric,amount_syp numeric,reference_number text,barter_name text,barter_value_syp numeric,
      transfer_company_id int,received_by_employee_id int,notes text,entry_type text,received_at timestamp,submission_key uuid);
    CREATE TABLE financial_movements(id serial primary key,client_id int,occurred_at timestamp,kind text,amount_syp numeric,
      currency text,amount_original numeric,exchange_rate numeric,source_type text,source_id int,source_ref_id int,contract_id int,
      description text,reference_no text,occurred_branch_id int,recorded_by int,notes text,reverses_id int,
      created_at timestamptz default now());
    CREATE UNIQUE INDEX movements_source ON financial_movements(source_type,source_ref_id,kind) WHERE source_ref_id IS NOT NULL;
    INSERT INTO hr_users VALUES(7,70);
    INSERT INTO clients VALUES(10,'fixture',1,null);
    INSERT INTO branches VALUES(1,'A','active',1),(2,'B','active',3),(3,'C','active',99);
    INSERT INTO geo_units VALUES(1,null,1,'A','active'),(2,1,2,'B','active'),(3,2,3,'C','active'),(4,3,4,'D','active');
    INSERT INTO device_models VALUES(1,'test','test',null);
    INSERT INTO departments VALUES(1,'[1]'),(2,'[1]'),(3,'[1]');
    INSERT INTO service_requests(id,request_type,status,branch_id,beneficiary_client_id,reviewed_by_user_id)
      VALUES(11,'emergency_maintenance','in_review',1,10,7),(12,'periodic_maintenance','in_review',1,10,7),
            (13,'periodic_maintenance','in_review',1,10,7),(14,'emergency_maintenance','received',1,10,null);
  `);
  const migration = readFileSync(new URL('../../../migrations/533_external_device_registration_keys.sql', import.meta.url), 'utf8');
  await db.query(migration);
  await db.query(migration);
  async function run(body: any, authContext = context('GLOBAL'), path = '/external') {
    const router = path === '/' ? agreements : devices;
    const route = router.stack.find((layer: any) => layer.route?.path === path && layer.route.methods.post)!.route;
    let code = 200;
    let result: any;
    const res = { status(n: number) { code = n; return this; }, json(value: any) { result = value; } };
    await (route as any).stack.at(-1).handle({ body, authContext, user: { id: 7 } }, res, (e: unknown) => { throw e; });
    return { code, result };
  }
  // Exercise the real Express routes, including typed and record permission gates.
  // Replace only credential verification with a synthetic authenticated session.
  const express = (await import('express')).default;
  const requests = (await import('../routes/serviceRequests.js')).default;
  const app = express();
  app.use(express.json());
  const roles: Record<string, AuthContext> = {
    central: context('GLOBAL'), branch: context('BRANCH', [1]), missing: context(),
    reviewer: context('GLOBAL'), supervisor: { ...context(), isSuperAdmin: true },
  };
  roles.central.grants.push({ permission: 'service_requests.create', scope: 'GLOBAL' });
  roles.central.grants.push({ permission: 'service_requests.decide', scope: 'GLOBAL' });
  roles.branch.grants.push({ permission: 'service_requests.decide', scope: 'BRANCH' });
  roles.reviewer.grants.push(...roles.central.grants, { permission: 'open_tasks.edit', scope: 'GLOBAL' });
  for (const router of [requests, devices]) {
    const auth = router.stack.find((layer: any) => layer.name === 'requireAuth')!;
    assert.ok(auth);
    auth.handle = (req: any, _res: any, next: any) => {
      req.user = { id: 7 };
      req.authContext = roles[req.headers['x-test-role']] ?? roles.missing;
      next();
    };
  }
  app.use('/api/service-requests', requests);
  app.use('/api/installed-devices', devices);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await new Promise(resolve => server.once('listening', () => resolve(true)));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  async function post(path: string, body: unknown, role = 'central') {
    const res = await fetch('http://127.0.0.1:' + (address as import('net').AddressInfo).port + '/api/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-role': role }, body: JSON.stringify(body),
    });
    const data = await res.text();
    assert.ok(res.status < 500, data);
    return { code: res.status, result: JSON.parse(data) };
  }
  const base = { customerId: 10, serviceBranchId: 2, status: 'faulty', deviceModelId: 1,
    installationGeoUnitId: 3, installationAddressText: 'address', submissionKey: randomUUID() };
  const full = { ...base, serviceRequestId: 11,
    serviceAgreement: { feeSyp: 100, payments: [{ method: 'cash', amountValue: 25, amountSyp: 25 }] } };
  const counts = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM installed_devices) devices, (SELECT count(*)::int FROM device_possession_log) holders,
    (SELECT count(*)::int FROM service_agreements) agreements, (SELECT count(*)::int FROM service_agreement_payments) payments,
    (SELECT count(*)::int FROM financial_movements) movements, (SELECT count(*)::int FROM result_receipts) receipts, (SELECT count(*)::int FROM service_request_audit_log) links`)).rows[0];
  assert.equal((await run({ ...base, serviceBranchId: 1, installationGeoUnitId: 2 })).code, 400);
  assert.equal((await run({ ...base, status: '' })).code, 400);
  assert.equal((await run({ ...base, deviceModelId: 999 })).code, 400);
  assert.equal((await run({ ...base, serviceBranchId: 3 })).code, 403);
  assert.equal((await run(full, context('BRANCH', [1]))).code, 403);
  assert.equal((await run({ ...full, serviceRequestId: 14 })).code, 409);
  const noReview = context('GLOBAL');
  noReview.grants = noReview.grants.filter(g => g.permission !== 'service_requests.review');
  assert.equal((await run(full, noReview)).code, 403);
  const results = await Promise.all([post('installed-devices/external', full), post('installed-devices/external', full)]);
  assert.deepEqual(results.map(r => r.code).sort(), [200, 201]);
  assert.equal(results[0].result.id, results[1].result.id);
  assert.deepEqual(await counts(), { devices: 1, holders: 1, agreements: 1, payments: 1, movements: 2, receipts: 1, links: 1 });
  assert.equal((await run({ ...full, submissionKey: randomUUID() })).code, 409);
  assert.deepEqual((await db.query(`SELECT d.branch_id,d.contract_id,d.serial_number,r.device_source,r.branch_id request_branch,
    a.branch_id agreement_branch,l.holder_id,l.reason FROM installed_devices d
    JOIN device_possession_log l ON d.id=l.device_id JOIN service_agreements a ON a.installed_device_id=d.id
    JOIN service_requests r ON r.installed_device_id=d.id WHERE r.id=11`)).rows[0], {
      branch_id: 2, contract_id: null, serial_number: null, device_source: 'external_device',
      request_branch: 2, agreement_branch: 2, holder_id: 10, reason: 'external_registration',
    });
  const before = await counts();
  await db.query('ALTER TABLE service_request_audit_log ADD CONSTRAINT simulated_failure CHECK(service_request_id <> 13)');
  await assert.rejects(run({ ...full, serviceRequestId: 13, submissionKey: randomUUID() }), /simulated_failure/);
  assert.deepEqual(await counts(), before);
  const periodic = await run({ ...base, serviceRequestId: 12, submissionKey: randomUUID(), installationGeoUnitId: 4, serialNumber: ' X1 ' });
  assert.equal(periodic.code, 201);
  assert.equal((await run({ ...base, submissionKey: randomUUID(), serialNumber: 'x1' })).code, 409);
  const later = { customerId: 10, customerName: 'fixture', installedDeviceId: periodic.result.id, agreementDate: '2026-12-01' };
  assert.equal((await run(later, context('BRANCH', [1]), '/')).code, 403);
  assert.equal((await run({ ...later, branchId: 1 }, context('GLOBAL'), '/')).code, 400);
  assert.equal((await run(later, context('GLOBAL'), '/')).result.branchId, 2);
  assert.equal((await run(later, context('GLOBAL'), '/')).code, 409);
  const independent = { ...base, serviceBranchId: undefined, submissionKey: randomUUID() };
  assert.equal((await run(independent)).code, 201);
  assert.equal((await run(independent)).code, 200);
  assert.equal((await run({ ...independent, status: 'active' })).code, 409);
  assert.deepEqual(await counts(), { devices: 3, holders: 3, agreements: 2, payments: 1, movements: 2, receipts: 1, links: 2 });

  await db.query(`
    ALTER TABLE clients ADD mobile text, ADD contacts jsonb, ADD detailed_address text, ADD governorate int,
      ADD district int, ADD neighborhood int, ADD rating text, ADD is_candidate bool;
    ALTER TABLE installed_devices ADD updated_at timestamp, ADD delivery_date date, ADD installation_date date, ADD activated_at timestamp,
      ADD contract_warranty_end_date date, ADD golden_warranty_end_date date;
    ALTER TABLE service_requests ADD channel text, ADD problem_description text, ADD requested_action_type_id int,
      ADD service_address jsonb, ADD priority text, ADD device_location_decision text, ADD device_location_decided_by_user_id int,
      ADD device_location_decided_at timestamp, ADD triage_outcome text, ADD linked_open_task_id int, ADD closed_at timestamp;
    ALTER TABLE service_request_problems ADD id serial primary key, ADD open_task_id int, ADD status text default 'reported',
      ADD problem_type_id int, ADD updated_at timestamp;
    CREATE TABLE open_tasks(id serial primary key,client_id int,branch_id int,contract_id int,task_type text,task_family text,
      reason text,status text,source text,creation_origin text,priority text,notes text,created_by int,device_id int,
      source_service_request_id bigint,due_date date,client_snapshot jsonb,contract_snapshot jsonb,device_snapshot jsonb);
    CREATE UNIQUE INDEX open_tasks_unique_active_emergency_per_device ON open_tasks(device_id)
      WHERE task_type='emergency_maintenance' AND status NOT IN ('completed','closed','cancelled');
    CREATE TABLE open_task_emergency_payload(open_task_id int,source_service_request_id bigint,reported_problem_snapshot text,
      reported_action_type_id int);
    CREATE TABLE field_visits(id int primary key,status text);
    CREATE TABLE visit_tasks(id int primary key,source_open_task_id int,field_visit_id int,status text);
    CREATE TABLE visit_task_results(visit_task_id int,reverted_at timestamp,final_decision text);
    CREATE TABLE task_activity_log(created_at timestamptz default now(),id serial,task_id int,event_type text,performed_by int,role text,old_value text,new_value text,reason text);
    INSERT INTO service_requests(id,request_type,status,branch_id,beneficiary_client_id,reviewed_by_user_id,installed_device_id)
      SELECT n,'emergency_maintenance','in_review',2,10,7,installed_device_id FROM service_requests CROSS JOIN generate_series(21,25) n WHERE id=11;
    INSERT INTO service_request_problems(service_request_id,installed_device_id,problem_type_id)
      SELECT id,installed_device_id,1 FROM service_requests WHERE id>=21;
    INSERT INTO service_request_problems(service_request_id,installed_device_id,problem_type_id)
      SELECT id,installed_device_id,2 FROM service_requests WHERE id=23;
  `);
  const decision = { deviceLocationDecision: 'registered_location_confirmed' };
  const handoff = (id: number, role='central', payload: any=decision) => post('service-requests/'+id+'/promote', payload, role);
  assert.equal((await handoff(21, 'missing')).code, 403);
  assert.equal((await handoff(21, 'branch')).code, 403);
  assert.equal((await handoff(12)).code, 403);
  assert.equal((await handoff(21, 'central', {})).result.error, 'device_location_decision_required');
  await db.query('UPDATE service_requests SET escalated_at=NOW() WHERE id=21');
  assert.equal((await handoff(21)).code, 423);
  await db.query('UPDATE service_requests SET escalated_at=NULL WHERE id=21');
  assert.equal((await handoff(21,'supervisor',{ ...decision, splitAuthorized:true })).code,409);
  const competing = await Promise.all([handoff(21),handoff(22)]);
  assert.deepEqual(competing.map(r=>r.code).sort(),[200,409],JSON.stringify(competing));
  const task = competing.find(r=>r.code===200)!.result.newOpenTaskId;
  roles.decider = context();
  roles.decider.grants = [{ permission: 'service_requests.decide', scope: 'GLOBAL' }];
  roles.localDecider = context();
  roles.localDecider.grants = [{ permission: 'service_requests.decide', scope: 'BRANCH' }];
  const merge = (id: number, role = 'decider', target = task) =>
    post('service-requests/'+id+'/merge', { ...decision, existingOpenTaskId: target }, role);
  await db.query("UPDATE open_tasks SET status='in_scheduling'");
  assert.equal((await merge(23,'branch')).code,403);
  assert.equal((await merge(23,'missing')).code,403);
  assert.equal((await merge(23,'localDecider')).code,403);
  assert.equal((await merge(23,'decider',Number(task)+99)).result.error,'existing_task_not_active');
  await db.query('UPDATE open_tasks SET branch_id=1');
  assert.equal((await merge(23)).result.error,'task_subject_changed');
  await db.query('UPDATE open_tasks SET branch_id=2, client_id=99');
  assert.equal((await merge(23)).result.error,'task_subject_changed');
  await db.query('UPDATE open_tasks SET client_id=10');
  assert.equal((await db.query('SELECT status FROM service_requests WHERE id=23')).rows[0].status,'in_review');
  assert.equal((await merge(23)).code,200);
  assert.equal((await db.query('SELECT * FROM service_request_problems WHERE open_task_id IS NOT NULL')).rowCount,2);
  assert.equal((await db.query("SELECT * FROM open_tasks WHERE status='in_scheduling' AND branch_id=2")).rowCount,1);
  // Attach the still-pending report from the race to an already planned visit.
  const pendingId = competing[0].code === 409 ? 21 : 22;
  await db.query(`
    ALTER TABLE open_tasks ADD assigned_team_key text, ADD assigned_for_date date, ADD assigned_scope_id int;
    ALTER TABLE field_visits ADD scheduled_date date, ADD scheduled_time text, ADD team_snapshot jsonb;
    UPDATE open_tasks SET status='scheduled', assigned_team_key='crew-7', assigned_for_date='2026-12-19', assigned_scope_id=42;
    INSERT INTO field_visits VALUES(1,'scheduled','2026-12-19','10:30','{"id":7}');
    INSERT INTO visit_tasks VALUES(1,1,1,'scheduled');
  `);
  const plan = async () => (await db.query(`
    SELECT to_jsonb(ot) AS task, to_jsonb(vt) AS attempt, to_jsonb(fv) AS visit
      FROM open_tasks ot JOIN visit_tasks vt ON vt.source_open_task_id=ot.id
      JOIN field_visits fv ON fv.id=vt.field_visit_id WHERE ot.id=$1`,[task])).rows;
  const beforeMerge = await plan();
  assert.equal(beforeMerge.length,1);
  const merged = await merge(pendingId);
  assert.equal(merged.code,200);
  assert.equal(merged.result.mergedIntoOpenTaskId,task);
  assert.deepEqual(await plan(),beforeMerge);
  await db.query("UPDATE field_visits SET status='in_progress'");
  const inProgress = await plan();
  assert.equal((await merge(24)).result.error,'merge_wait');
  assert.deepEqual(await plan(),inProgress);
  await db.query("UPDATE field_visits SET status='ended'; INSERT INTO visit_task_results VALUES(1,now(),null)");
  assert.equal((await merge(24)).result.error,'merge_wait');
  await db.query("UPDATE open_tasks SET status='needs_follow_up'; UPDATE visit_task_results SET reverted_at=null");
  assert.equal((await merge(24,'supervisor')).code,200);
  await db.query("INSERT INTO field_visits(id,status) VALUES(2,'in_progress'); INSERT INTO visit_tasks VALUES(2,1,2,'scheduled')");
  assert.equal((await merge(25)).result.error,'merge_wait');
  assert.equal((await db.query('SELECT status FROM service_requests WHERE id=25')).rows[0].status,'in_review');
  assert.equal((await db.query('SELECT * FROM open_tasks')).rowCount,1);

  const deviceId = results[0].result.id;
  const visitLock = await db.connect();
  try {
    await visitLock.query('BEGIN');
    await visitLock.query("UPDATE field_visits SET status='ended' WHERE id=2");
    assert.equal((await merge(25)).result.error,'merge_wait');
  } finally { await visitLock.query('ROLLBACK'); visitLock.release(); }
  const completion = 'installed-devices/'+deviceId+'/complete-service-data';
  const fields = { ...base, installationAddressText: 'new address' };
  assert.equal((await post(completion, fields)).code,409);
  await db.query('UPDATE installed_devices SET installation_address_text=null WHERE id=$1',[deviceId]);
  assert.equal((await post(completion, fields,'branch')).code,403);
  roles.contracts = context('GLOBAL');
  roles.contracts.grants = roles.contracts.grants.filter(g=>g.permission !== 'installed_devices.update_service_data');
  assert.equal((await post(completion, fields,'contracts')).code,403);
  assert.equal((await post(completion, fields)).code,200);
  assert.equal((await post(completion, fields)).code,409);
  const { confirmRestoredOperation, lockMaintenanceDevice } = await import('./maintenanceDevice.js');
  // Install the real first-activation and warranty triggers from the baseline.
  const baseline = readFileSync(new URL('../../../migrations/001_initial_schema.sql', import.meta.url),'utf8');
  await db.query(`
    CREATE TABLE device_warranties(device_id int, warranty_type text,status text,months int,activated_at timestamptz,start_date date,end_date date);
    INSERT INTO device_warranties(device_id,warranty_type,status,months) VALUES(${Number(deviceId)},'contract','pending',12);
    INSERT INTO visit_task_results VALUES(2,null,'resolved');
  `);
  for (const fn of ['trg_installed_device_activation_snapshot','trg_cascade_warranty_activation']) {
    const start = baseline.indexOf('CREATE FUNCTION public.'+fn+'()');
    assert.ok(start>0);
    await db.query(baseline.slice(start,baseline.indexOf('$;',start)+3));
    const definition = baseline.split('\n').find(line => line.startsWith('CREATE TRIGGER ') && line.includes('FUNCTION public.'+fn+'()'));
    assert.ok(definition);
    await db.query(definition);
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    assert.equal((await lockMaintenanceDevice(client,10,deviceId,null))?.branch_id,2);
    assert.equal(await lockMaintenanceDevice(client,11,deviceId,null),null);
    assert.equal(await lockMaintenanceDevice(client,10,null,null),null);
    assert.equal(await confirmRestoredOperation(client,task,2,deviceId,7),false);
    await client.query("UPDATE service_request_problems SET status='resolved' WHERE open_task_id=$1",[task]);
    assert.equal(await confirmRestoredOperation(client,task,1,deviceId,7),false);
    assert.equal(await confirmRestoredOperation(client,task,2,deviceId,7),false);
    assert.equal((await client.query('SELECT status FROM device_warranties')).rows[0].status,'pending');
    await client.query('ROLLBACK');
    await client.query(readFileSync(new URL('../../../migrations/534_repair_preserves_activation.sql',import.meta.url),'utf8'));
    await client.query('BEGIN');
    await client.query("UPDATE service_request_problems SET status='resolved' WHERE open_task_id=$1",[task]);
    assert.equal(await confirmRestoredOperation(client,task,2,deviceId,7),true);
    assert.equal((await client.query('SELECT status FROM device_warranties')).rows[0].status,'pending');
    assert.equal(await confirmRestoredOperation(client,task,2,deviceId,7),false);
    assert.equal((await client.query("SELECT * FROM task_activity_log WHERE old_value='faulty'")).rowCount,1);
    assert.equal((await client.query('SELECT activated_at FROM installed_devices WHERE id=$1',[deviceId])).rows[0].activated_at,null);
    assert.equal((await lockMaintenanceDevice(client,10,deviceId,null,true))?.branch_id,2);
    await client.query("UPDATE service_agreements SET end_date=current_date-1 WHERE installed_device_id=$1",[deviceId]);
    assert.equal(await lockMaintenanceDevice(client,10,deviceId,null,true),null);
    await client.query("UPDATE installed_devices SET status='installed' WHERE id=$1",[deviceId]);
    assert.equal(await confirmRestoredOperation(client,task,2,deviceId,7),false);
    await client.query("UPDATE installed_devices SET status='active' WHERE id=$1",[deviceId]);
    assert.equal((await client.query('SELECT status FROM device_warranties')).rows[0].status,'active');
    await client.query("UPDATE installed_devices SET status='out_of_service' WHERE id=$1",[deviceId]);
    assert.equal(await lockMaintenanceDevice(client,10,deviceId,null),null);
  } finally { await client.query('ROLLBACK'); client.release(); }
  assert.equal((await db.query('SELECT status FROM installed_devices WHERE id=$1',[deviceId])).rows[0].status,'faulty');

  await db.query(`
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
    CREATE SEQUENCE request_test_id START WITH 100;
    ALTER TABLE service_requests ALTER id SET DEFAULT nextval('request_test_id'), ALTER created_at SET DEFAULT NOW(),
      ADD application_source text, ADD submitted_payload jsonb, ADD requester_user_id int, ADD requester_app_account_id int,
      ADD requester_external jsonb, ADD beneficiary_external jsonb, ADD referrer_user_id int, ADD referrer_client_id int,
      ADD referrer_external jsonb, ADD submitter_tier text, ADD external_device_name text, ADD external_device_serial text,
      ADD attachments jsonb, ADD claimed_at timestamp, ADD branch_resolution_geo_unit_id int, ADD source_call_log_id uuid,
      ADD reported_device_selection text, ADD reported_device_model_id int, ADD safety_indicator_codes jsonb,
      ADD duplicate_flag bool, ADD review_required_flag bool, ADD duplicate_of_request_id bigint;
  `);
  await db.query(`
    ALTER TABLE service_requests ADD periodic_maintenance_reason_id int, ADD periodic_maintenance_reason_snapshot jsonb;
    UPDATE service_requests SET periodic_maintenance_reason_id=1,periodic_maintenance_reason_snapshot='{"label":"fixture"}' WHERE id=12;
    ALTER TABLE contracts ADD maintenance_plan text;
    ALTER TABLE open_tasks ADD created_at timestamp default now(), ADD updated_at timestamp, ADD closed_at timestamp, ADD origin text;
    CREATE TABLE open_task_periodic_payload(open_task_id int,generation_origin text,interval_days_snapshot int,
      service_agreement_id int,request_reason_id int,request_reason_snapshot jsonb,created_by int,superseded_by_open_task_id int);
  `);
  const periodicPath='service-requests/12/handoff-periodic-maintenance';
  assert.equal((await post(periodicPath,decision)).code,403);
  roles.periodic=context('GLOBAL');
  roles.periodic.grants=[{permission:'periodic_maintenance.decide',scope:'GLOBAL'}];
  assert.equal((await post(periodicPath,decision,'periodic')).result.details.reason,'device_not_active');
  await db.query("UPDATE installed_devices SET status='active' WHERE id=$1",[periodic.result.id]);
  await db.query("UPDATE service_agreements SET start_date=CURRENT_DATE+1 WHERE installed_device_id=$1",[periodic.result.id]);
  assert.equal((await post(periodicPath,decision,'periodic')).result.details.reason,'missing_active_service_agreement');
  await db.query("UPDATE service_agreements SET start_date=CURRENT_DATE WHERE installed_device_id=$1",[periodic.result.id]);
  const scheduled=await post(periodicPath,decision,'periodic');
  assert.equal(scheduled.code,200,JSON.stringify(scheduled));
  assert.equal((await post(periodicPath,decision,'periodic')).result.alreadyHandedOff,true);
  assert.equal((await db.query("SELECT * FROM open_tasks WHERE task_type='periodic_maintenance' AND branch_id=2")).rowCount,1);
  const report = {channel:'phone',requesterClientId:10,beneficiaryClientId:10,submissionType:'apply',
    submitterTier:'staff',branchId:3,problemDescription:'fixture report',deviceSource:'company_device',
    externalDeviceName:'free name',serviceAddress:{governorateId:1,subdistrictId:3,detailedAddress:'TEST'}};
  const intake = await post('service-requests',report);
  assert.equal(intake.code,201,JSON.stringify(intake));
  const readReport = async () => (await db.query('SELECT branch_id,branch_resolution_status,device_source FROM service_requests ORDER BY id DESC LIMIT 1')).rows[0];
  assert.deepEqual(await readReport(),{branch_id:2,branch_resolution_status:'resolved',device_source:'external_device'});
  assert.equal((await post('service-requests',{...report,installedDeviceId:deviceId})).code,201);
  assert.deepEqual(await readReport(),{branch_id:2,branch_resolution_status:'resolved',device_source:'external_device'});
});

test('handoff scopes are specific to type, assignment, target branch and action', () => {
  const request = { request_type:'emergency_maintenance', reviewed_by_user_id:7, branch_id:1, escalated_at:null };
  const ctx=context('GLOBAL');
  ctx.grants=[{permission:'service_requests.decide',scope:'GLOBAL'}];
  assert.ok(canDecideMaintenance(ctx,request,2));
  assert.equal(canDecideMaintenance(ctx,{...request,request_type:'periodic_maintenance'},2),false);
  assert.equal(canDecideMaintenance(ctx,{...request,escalated_at:'now'},2),false);
  assert.equal(canDecideMaintenance(ctx,{...request,reviewed_by_user_id:null},2),false);
  ctx.grants=[{permission:'service_requests.decide',scope:'ASSIGNED'},{permission:'open_tasks.edit',scope:'BRANCH'}];
  assert.equal(canDecideMaintenance(ctx,{...request,reviewed_by_user_id:9},2),false);
  assert.equal(canDecideMaintenance(ctx,request,3),false);
  assert.equal(canDecideMaintenance(ctx,request,2),true);
  ctx.grants=[{permission:'periodic_maintenance.decide',scope:'BRANCH'}];
  assert.ok(canDecideMaintenance(ctx,{...request,request_type:'periodic_maintenance'},2));
  assert.equal(canDecideMaintenance(ctx,request,2),false);
  assert.ok(canDecideMaintenance({...context(),isSuperAdmin:true},request,3));
});
