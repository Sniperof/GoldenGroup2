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
      'contracts.edit', 'device_models.lookup', 'geo_units.lookup'].map(permission => ({ permission, scope })) : [],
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
    CREATE TABLE hr_users(id int primary key,employee_id int);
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
    CREATE TABLE device_possession_log(device_id int unique,holder_type text,holder_id int,start_at timestamp,
      reason text,notes text,created_by int);
    CREATE TABLE service_requests(id bigint primary key,public_ref_number text,request_type text,status text,
      installed_device_id int,contract_id int,device_source text,beneficiary_client_id int,beneficiary_candidate_id int,
      submission_type text,requester_client_id int,branch_id int,reviewed_by_user_id int,escalated_at timestamp,
      reported_device_snapshot jsonb,branch_resolution_status text,branch_resolution_reason text,updated_at timestamp,created_at timestamp);
    CREATE TABLE service_request_audit_log(service_request_id bigint,event_type text,event_payload jsonb,
      actor_user_id int,actor_role text,note text);
    CREATE TABLE service_agreements(id serial primary key,agreement_number text,customer_id int,customer_name text,
      branch_id int,installed_device_id int,agreement_date date,external_device_model_name text,external_device_serial text,
      external_device_notes text,maintenance_plan text,visits_count int,fee_syp numeric,status text,start_date date,
      end_date date,created_by int,notes text,activated_at timestamp,cancelled_at timestamp,closing_employee_id int);
    CREATE UNIQUE INDEX uidx_service_agreements_active_device ON service_agreements(installed_device_id) WHERE status='active';
    CREATE TABLE service_agreement_payments(id serial primary key,agreement_id int,method text,currency text,amount_value numeric,
      exchange_rate numeric,amount_syp numeric,reference_number text,barter_name text,barter_value_syp numeric,
      transfer_company_id int,received_by_employee_id int,notes text,entry_type text,received_at timestamp);
    CREATE TABLE financial_movements(id serial primary key,client_id int,occurred_at timestamp,kind text,amount_syp numeric,
      currency text,amount_original numeric,exchange_rate numeric,source_type text,source_id int,source_ref_id int,contract_id int,
      description text,reference_no text,occurred_branch_id int,recorded_by int,notes text);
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
  const base = { customerId: 10, serviceBranchId: 2, status: 'faulty', deviceModelId: 1,
    installationGeoUnitId: 3, installationAddressText: 'address', submissionKey: randomUUID() };
  const full = { ...base, serviceRequestId: 11,
    serviceAgreement: { feeSyp: 100, payments: [{ method: 'cash', amountValue: 25, amountSyp: 25 }] } };
  const counts = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM installed_devices) devices, (SELECT count(*)::int FROM device_possession_log) holders,
    (SELECT count(*)::int FROM service_agreements) agreements, (SELECT count(*)::int FROM service_agreement_payments) payments,
    (SELECT count(*)::int FROM financial_movements) movements, (SELECT count(*)::int FROM service_request_audit_log) links`)).rows[0];
  assert.equal((await run({ ...base, serviceBranchId: 1, installationGeoUnitId: 2 })).code, 400);
  assert.equal((await run({ ...base, status: '' })).code, 400);
  assert.equal((await run({ ...base, deviceModelId: 999 })).code, 400);
  assert.equal((await run({ ...base, serviceBranchId: 3 })).code, 403);
  assert.equal((await run(full, context('BRANCH', [1]))).code, 403);
  assert.equal((await run({ ...full, serviceRequestId: 14 })).code, 409);
  const noReview = context('GLOBAL');
  noReview.grants = noReview.grants.filter(g => g.permission !== 'service_requests.review');
  assert.equal((await run(full, noReview)).code, 403);
  const results = await Promise.all([run(full), run(full)]);
  assert.deepEqual(results.map(r => r.code).sort(), [200, 201]);
  assert.equal(results[0].result.id, results[1].result.id);
  assert.deepEqual(await counts(), { devices: 1, holders: 1, agreements: 1, payments: 1, movements: 2, links: 1 });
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
  assert.deepEqual(await counts(), { devices: 3, holders: 3, agreements: 2, payments: 1, movements: 2, links: 2 });
});
