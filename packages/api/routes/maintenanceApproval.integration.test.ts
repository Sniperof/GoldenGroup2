import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const url=process.env.DEF045_TEST_URL;
test('DEF-045 isolated HTTP approval, journal, correction and rollback',{skip:!url},async t=>{
  assert.equal(url,'postgresql://def045@127.0.0.1:56445/postgres');
  const schema='def045_'+process.pid;
  process.env.DATABASE_URL=url;
  let owner:import('pg').Client|undefined;
  if(process.env.DEF045_BROWSER==='1'){
    // The slot guard uses public-qualified functions. Keep them in a disposable database.
    const {Client}=await import('pg');
    owner=new Client({connectionString:url});
    await owner.connect();
    await owner.query('CREATE DATABASE '+schema);
    process.env.DATABASE_URL=url.replace(/postgres$/,schema);
  }
  process.env.PGOPTIONS='-c search_path='+schema;
  const {default:pool}=await import('../db.js');
  const {default:router}=await import('./emergencyResult.js');
  const {inspectMaintenance}=await import('../services/maintenanceReversal.js');
  const {correctTaskResult}=await import('../services/resultCorrection.js');
  const {revertVisitTaskResult}=await import('../services/visitResultRevert.js');
  const q=(sql:string,p:any[]=[])=>pool.query(sql,p);
  assert.equal((await q('select current_user u')).rows[0].u,'def045');
  await q('create schema '+schema);
  t.after(async()=>{await q('DROP SCHEMA '+schema+' CASCADE');await pool.end();if(owner){await owner.query('DROP DATABASE '+schema);await owner.end()}});
  assert.equal((await q('select current_schema() s')).rows[0].s,schema);
  // Only the base column definitions for these tables. Never load customer data or run migrations.
  const base=readFileSync(new URL('../../../migrations/001_initial_schema.sql',import.meta.url),'utf8').replace(/\r/g,'');
  for(const name of ['emergency_result_costs','emergency_maintenance_actions','device_technical_states','device_installed_parts','emergency_result_parts','emergency_payment_entries','emergency_installments']){
    const cols=base.split('CREATE TABLE public.'+name+' (')[1].split('\n);')[0].split('\n').filter(l=>!l.includes('CONSTRAINT')).join('\n').trim().replace(/,$/,'').replace('id integer NOT NULL','id serial primary key');
    await q('CREATE TABLE '+name+' ('+cols+')');
  }
  await q(`
   ALTER TABLE emergency_result_costs ADD closing_employee_id int, ADD UNIQUE(open_task_id);
   ALTER TABLE emergency_maintenance_actions ADD UNIQUE(open_task_id);
   ALTER TABLE device_technical_states ADD installed_device_id int,ADD task_type_snapshot text,ADD voided_at timestamptz,ADD voided_by int,ADD void_operation_id bigint;
   ALTER TABLE device_installed_parts ADD visit_task_id bigint;
   ALTER TABLE emergency_result_parts ADD visit_task_id bigint,ADD recommendation_status text,ADD customer_decision text,ADD execution_status text,ADD customer_refusal_reason_id int,ADD customer_refusal_reason_text text;
   ALTER TABLE emergency_payment_entries ADD visit_task_result_id bigint,ADD installment_id int,ADD reverses_entry_id int,ADD notes text;
   ALTER TABLE emergency_payment_entries ADD FOREIGN KEY(costs_id) REFERENCES emergency_result_costs(id) ON DELETE CASCADE;
   ALTER TABLE emergency_installments ADD confirmed bool NOT NULL DEFAULT false,ADD paid_amount numeric DEFAULT 0,ADD remaining_balance numeric;
   CREATE TABLE financial_movements(id serial primary key,client_id int,occurred_at timestamptz,kind text,amount_syp numeric,currency text,amount_original numeric,exchange_rate numeric,source_type text,source_id int,source_ref_id bigint,contract_id int,description text,reference_no text,occurred_branch_id int,recorded_by int,notes text,reverses_id bigint);
   CREATE UNIQUE INDEX uq_fm ON financial_movements(source_type,source_ref_id,kind) WHERE source_ref_id IS NOT NULL;
   CREATE TABLE clients(id int,name text,mobile text,branch_id int DEFAULT 1);
   CREATE TABLE contracts(id int,contract_number text);
   CREATE TABLE system_settings(key text,value text);
   CREATE TABLE system_lists(id int,value text,category text,is_active bool);
   CREATE TABLE hr_users(id int,employee_id int,is_active bool);
   CREATE TABLE installed_devices(id int,customer_id int,device_model_id int,status text);
   CREATE TABLE spare_parts(id int,compatible_device_ids jsonb,name text,code text,is_active bool DEFAULT true,deleted_at timestamptz);
   CREATE TABLE service_requests(id int,linked_open_task_id int,status text,closed_at timestamptz);
   CREATE TABLE service_request_problems(id bigserial,open_task_id int,service_request_id int,installed_device_id int,
     problem_type_id int,details text,status text,created_by_user_id int,added_during_phase text,creator_role_snapshot text,
     resolved_at timestamptz,resolution_recorded_by_user_id int,repaired_by_employee_id int,resolution_visit_task_id int,
     resolution_notes text,no_resolve_reason text,deleted_at timestamptz,created_at timestamptz DEFAULT now(),
     updated_at timestamptz,edit_count int DEFAULT 0,CHECK(service_request_id IS NOT NULL OR open_task_id IS NOT NULL));
   CREATE TABLE service_agreements(id int,installed_device_id int,agreement_number text,status text,start_date date,end_date date,agreement_date date);
   CREATE TABLE open_task_periodic_payload(open_task_id int,commitment_status text,commitment_visit_date date,commitment_grace_days int,commitment_source text,commitment_classified_at timestamp,updated_at timestamp);
   CREATE TABLE open_tasks(id int primary key,task_type text,client_id int,device_id int,status text,branch_id int,priority text,expected_date date,contract_id int,em_pre_state_id int,em_post_state_id int,em_costs_id int,em_action_id int,source_service_request_id int,team_snapshot jsonb,created_at timestamptz default now(),maintenance_installment_id int,assigned_team_key text,assigned_for_date date);
   CREATE TABLE field_visits(id bigint primary key,client_id int,branch_id int,status text,completed_at timestamptz,team_snapshot jsonb,reassigned_supervisor_id int,reassigned_technician_id int,reassigned_trainee_id int,reassigned_team_snapshot jsonb);
      CREATE TABLE team_types(id int,key text,name text,description text,is_system bool,is_active bool,sort_order int);
      CREATE TABLE team_type_slots(id int,team_type_id int,slot_key text,label text,slot_function text,counts_ownership bool,min_members int,max_members int,sort_order int);
      CREATE TABLE team_type_slot_roles(slot_id int,role_id int);
      CREATE TABLE team_type_task_types(team_type_id int,task_type text);
   CREATE TABLE visit_geo_logs(visit_id bigint,actual_start_time timestamptz,actual_end_time timestamptz);
   CREATE TABLE contact_target_open_tasks(open_task_id int,link_status text);
   CREATE TABLE visit_tasks(id bigint primary key,source_open_task_id int,field_visit_id bigint,task_type text,status text,created_at timestamptz default now(),updated_at timestamptz);
   CREATE TABLE visit_task_results(id bigserial primary key,visit_task_id bigint,open_task_id int,execution_channel text default 'field_visit',final_decision text,closing_notes text,closed_at timestamptz,closed_by int,created_at timestamptz default now(),updated_at timestamptz,reverted_at timestamptz,reverted_by int,revert_reason text,revert_operation_id bigint);
   CREATE TABLE task_type_config(task_type text,arabic_label text);
   CREATE TABLE field_visit_edit_sessions(id serial,field_visit_id bigint,finished_at timestamptz,started_by int);
   CREATE TABLE task_activity_log(task_id int,event_type text,performed_by int,old_value text,new_value text,reason text,reference_id bigint,context text,created_at timestamptz,tx_id bigint,source text);
   CREATE TABLE task_result_effects(id bigserial,visit_task_result_id bigint,effect_type text,payload jsonb);
   CREATE TABLE maintenance_attempt_snapshots(id bigserial,visit_task_id bigint,open_task_id int,trusted bool,snapshot jsonb,captured_at timestamptz default now());
   CREATE FUNCTION maintenance_journal_since() returns timestamptz language sql as $$ SELECT '-infinity'::timestamptz $$;
   INSERT INTO clients VALUES(1,'Synthetic','');
   INSERT INTO hr_users VALUES(1,11,true);
   CREATE TABLE employees(id int,status text,name text);
      CREATE TABLE roles(id int, team_slot_type text, display_name text);
      CREATE TABLE role_permission_grants(role_id int, permission_id int);
      CREATE TABLE permissions(id int,key text);
      ALTER TABLE role_permission_grants ADD scope_type text DEFAULT 'BRANCH';
   ALTER TABLE hr_users ADD role_id int, ADD branch_id int;
   ALTER TABLE open_tasks ADD service_branch_id int;
   ALTER TABLE contracts ADD service_branch_id int;
   INSERT INTO roles VALUES(80,null,'Local'),(81,null,'Global');
   INSERT INTO permissions VALUES(80,'contracts.close');
   INSERT INTO role_permission_grants VALUES(80,80,'BRANCH'),(81,80,'GLOBAL');
   INSERT INTO employees VALUES(80,'active','Local closer'),(81,'active','Global closer'),(82,'active','Other branch'),(83,'inactive','Inactive'),(84,'active','No grant');
   INSERT INTO employees VALUES(85,'active','Extra branch closer');
   INSERT INTO hr_users VALUES(180,80,true,80,1),(181,81,true,81,2),(182,82,true,80,2),(183,83,true,80,1),(184,84,true,2,1),(185,85,true,80,2);
   CREATE TABLE user_branch_assignments(id int,user_id int,branch_id int,is_primary bool,status text,created_at timestamp);
   INSERT INTO user_branch_assignments VALUES(180,180,1,true,'active',now()),
      (182,182,1,false,'inactive',now()),(185,185,2,true,'active',now()),(186,185,1,false,'active',now());
   INSERT INTO spare_parts(id,compatible_device_ids,name,code) VALUES(20,'[1]','Fixture part','F20');
   INSERT INTO installed_devices VALUES(2,1,1,'active'),(3,1,1,'active');
   INSERT INTO field_visits VALUES(10,1,1,'in_progress'),(11,1,1,'scheduled');
   INSERT INTO visit_tasks VALUES(100,5,10,'emergency_maintenance','pending'),(101,6,11,'emergency_maintenance','pending');
   INSERT INTO open_tasks VALUES(5,'emergency_maintenance',1,2,'in_execution',1),(6,'emergency_maintenance',1,3,'in_execution',1);
  `);
  // What the customer's stock is computed from.
  await q(`
    ALTER TABLE installed_devices ADD COLUMN IF NOT EXISTS contract_id int;
    ALTER TABLE contracts ADD COLUMN IF NOT EXISTS customer_id int,ADD COLUMN IF NOT EXISTS status text,ADD COLUMN IF NOT EXISTS contract_date date;
    ALTER TABLE spare_parts ADD COLUMN IF NOT EXISTS maintenance_type text;
    ALTER TABLE open_tasks ADD COLUMN IF NOT EXISTS updated_at timestamptz;
    ALTER TABLE field_visits ADD COLUMN IF NOT EXISTS scheduled_date date;
    CREATE TABLE contract_line_items(id serial,contract_id int,item_type text,spare_part_id int,description text,quantity int,is_installed bool);
    CREATE TABLE visit_task_device_installation_results(visit_task_result_id bigint,outcome text,installation_parts jsonb);
  `);
  // Receipt migration is exercised in the same disposable fixture schema as the HTTP result.
  await q(`
    CREATE TABLE IF NOT EXISTS branches(id int,name text);
    CREATE TABLE IF NOT EXISTS device_models(id int,name text,name_ar text);
    ALTER TABLE installed_devices ADD device_model_name text,ADD serial_number text;
    ALTER TABLE hr_users ADD COLUMN IF NOT EXISTS name text;
    UPDATE installed_devices SET serial_number='FIXTURE-RECEIPT-01' WHERE id=2;
    UPDATE hr_users SET name='Fixture recorder' WHERE id=1;
    ALTER TABLE financial_movements ADD created_at timestamptz DEFAULT clock_timestamp();
  `);
  const receiptSql=readFileSync(new URL('../../../migrations/536_unified_result_receipts.sql',import.meta.url),'utf8');
  await q(receiptSql.replaceAll('public.',schema+'.'));
  // Mirror the existing task-link trigger inside the isolated fixture schema.
  const linkSql=readFileSync(new URL('../../../migrations/508_task_result_execution_channels.sql',import.meta.url),'utf8');
  const startLink=linkSql.indexOf('CREATE OR REPLACE FUNCTION public.resolve_task_result_open_task()');
  const endLink=linkSql.indexOf('FOR EACH ROW EXECUTE FUNCTION public.resolve_task_result_open_task();');
  assert.ok(startLink>0 && endLink>startLink);
  await q(linkSql.slice(startLink,linkSql.indexOf(';',endLink)+1).replaceAll('public.',schema+'.'));
  const app=express();app.use(express.json());
  // Inject a synthetic session in the test app only. Keep route permission and subject guards.
  let scope='GLOBAL';
  let extraGrants:any[]=[];
  let receiptOnly=false;
  app.use((req:any,res,next)=>{req.user={id:1};req.authContext={userId:1,isSuperAdmin:scope==='ADMIN',allowedBranchIds:[1],actingBranchId:1,grants:scope==='NONE'?[]:receiptOnly?extraGrants:[...extraGrants,{permission:'field_visits.edit',scope},{permission:'tasks.results.record',scope},{permission:'marketing_visits.update_result',scope},{permission:'field_visits.edit_results',scope}]}; next()});
  const route=router.stack.find((x:any)=>x.route?.path==='/:taskId/approve').route;
  app.post('/api/emergency-result/:taskId/approve',...route.stack.map((x:any)=>x.handle));
  const {default:visitRoutes}=await import('./fieldVisits.js');
  for(const action of ['revert-chain','revert']){
    const path='/:visitId/tasks/:taskId/'+action;
    const handlers=visitRoutes.stack.find((x:any)=>x.route?.path===path).route.stack.map((x:any)=>x.handle);
    if(action==='revert-chain')app.get('/api/field-visits'+path,...handlers);
    else app.post('/api/field-visits'+path,...handlers);
  }
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const blockedRequest=async(visit:number,task:number,confirm:boolean,expected=409)=>{
    const target='http://127.0.0.1:'+(server.address() as any).port+'/api/field-visits/'+visit+'/tasks/'+task+'/';
    const response=await fetch(target+(confirm?'revert':'revert-chain'),confirm?{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reasonId:96})
    }:{});
    const body=await response.json() as {error:string};
    assert.equal(response.status,expected,JSON.stringify(body));
    return body.error;
  };
  // Owner decision 2026-12-30: the payment inside a maintenance result is reversed with it, then entered again.
  const verifyPaymentInsideResult=async()=>{
    const {loadVisitMaintenanceFinance}=await import('../services/visitMaintenanceFinance.js');
    await q('CREATE TABLE IF NOT EXISTS visit_task_emergency_financials(visit_task_result_id bigint,total_cost numeric,collected_amount numeric,payment_method text)');
    await q('CREATE TABLE IF NOT EXISTS visit_task_emergency_parts_used(id serial,visit_task_result_id bigint,part_name_snapshot text,quantity int,unit_price numeric,old_part_removed bool)');
    const url='http://127.0.0.1:'+(server.address() as any).port+'/api/field-visits/14/tasks/104/';
    const rowsOf=async(sql:string)=>(await q(sql)).rows;
    const state=async()=>({
      balance:Number((await rowsOf("SELECT COALESCE(SUM(CASE WHEN kind IN ('charge','refund') THEN amount_syp ELSE -amount_syp END),0) b FROM financial_movements WHERE source_id=8"))[0].b),
      entries:(await rowsOf('SELECT id,amount_syp::int amount,entry_type,reverses_entry_id,visit_task_result_id::int result FROM emergency_payment_entries p WHERE costs_id=(SELECT id FROM emergency_result_costs WHERE open_task_id=8) ORDER BY id')),
      costs:(await rowsOf('SELECT id,total_cost::int total,collected_amount::int paid FROM emergency_result_costs WHERE open_task_id=8'))[0],
    });
    const shownPaid=async()=>{
      const result=(await rowsOf('SELECT id FROM visit_task_results WHERE visit_task_id=104 AND reverted_at IS NULL'))[0];
      return (await loadVisitMaintenanceFinance(pool,[{id:104,task_type:'emergency_maintenance',source_open_task_id:8,result_id:result?.id}])).get(104);
    };
    const revert=async(paid:number)=>{
      const preview=await fetch(url+'revert-chain');
      const chain=(await preview.json() as any).chain;
      assert.equal(preview.status,200,JSON.stringify(chain));
      assert.equal(chain[0].reversedPaidSyp,paid);
      const done=await fetch(url+'revert',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reasonId:96})});
      assert.equal(done.status,200,JSON.stringify(await done.json()));
      assert.equal((await fetch(url+'revert',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reasonId:96})})).ok,false);
    };
    const again=(assemblyFee:number,paid:number)=>post({...draft,costs:{finalDecision:'resolved',paymentType:'cash',assemblyFee},entries:[{amountValue:paid,currency:'syp',method:'cash'}]},4);
    const start=await state();
    assert.equal(start.balance,75);
    const wrong=start.entries[0];
    await revert(25);
    let now=await state();
    assert.equal(now.balance,0);
    assert.deepEqual(now.costs,{id:start.costs.id,total:0,paid:0});
    assert.deepEqual(now.entries.map(e=>[e.amount,e.entry_type,e.reverses_entry_id]),[[25,'collection',null],[25,'refund',wrong.id]]);
    assert.equal((await rowsOf('SELECT voided_at FROM result_receipts WHERE visit_task_result_id='+wrong.result))[0].voided_at!==null,true);
    assert.equal((await shownPaid())?.attempt.paid??0,0);
    const second=await again(100,100);
    assert.equal(second.status,200,JSON.stringify(second));
    now=await state();
    assert.equal(now.balance,0);
    assert.deepEqual(now.costs,{id:start.costs.id,total:100,paid:100});
    assert.equal((await shownPaid())?.attempt.paid,100);
    assert.equal((await shownPaid())?.attempt.charge,100);
    const doc=(await rowsOf('SELECT snapshot,replaces_receipt_id FROM result_receipts WHERE visit_task_result_id='+second.body.resultId))[0];
    assert.deepEqual([doc.snapshot.financial.due,doc.snapshot.financial.paid,doc.snapshot.payments.length],[100,100,1]);
    assert.ok(doc.replaces_receipt_id);
    // The second correction starts from the emptied invoice row.
    await revert(100);
    now=await state();
    assert.equal(now.balance,0);
    assert.deepEqual(now.costs,{id:start.costs.id,total:0,paid:0});
    const third=await again(100,40);
    assert.equal(third.status,200,JSON.stringify(third));
    now=await state();
    assert.equal(now.balance,60);
    assert.deepEqual(now.costs,{id:start.costs.id,total:100,paid:40});
    assert.equal((await shownPaid())?.attempt.paid,40);
    assert.equal(now.entries.length,5);
    // An altered ledger amount stops the reversal and changes nothing.
    await assert.rejects(()=>tx(async(db:any)=>{
      await db.query("UPDATE financial_movements SET amount_syp=39 WHERE kind='payment' AND source_ref_id=$1",[-Number(third.body.resultId)]);
      await revertVisitTaskResult(db,14,104,'altered',1,()=>true);
    }),/إثبات ملكية/);
    assert.deepEqual(await state(),now);
    console.log('PASS payment inside a maintenance result: reverse, enter again, twice');
  };
  const post=async(d:any,n=0,task?:number)=>{
    const response=await fetch('http://127.0.0.1:'+(server.address() as any).port+'/api/emergency-result/'+(task??(n>=4?n+4:5+Math.min(n,2)))+'/approve?visitId='+(10+n)+'&visitTaskId='+(100+n),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...d,costs:{closingEmployeeId:80,...d.costs}})});
    return {status:response.status,body:await response.json() as any};
  };
  const draft:any={preState:{additionalNotes:'before',waterSourceTds:0,hasPressureRegulator:false},postState:{additionalNotes:'after'},actions:{technicianNotes:'draft'},parts:[],costs:{finalDecision:'needs_followup',followUpExpectedDate:'2030-01-01',transportFee:50}};
  scope='NONE';assert.equal((await post(draft)).status,403);
  scope='BRANCH';await q('UPDATE field_visits SET branch_id=2 WHERE id=10');assert.equal((await post(draft)).status,403);await q('UPDATE field_visits SET branch_id=1');
  scope='ASSIGNED';assert.equal((await post(draft)).status,403);
  scope='GLOBAL';
  for (const closingEmployeeId of [undefined,null,0,180,82,83,84]) {
    const rejected=await post({...draft,costs:{...draft.costs,closingEmployeeId}});
    assert.equal(rejected.status,400,JSON.stringify(rejected));
  }
  await q('UPDATE open_tasks SET service_branch_id=2 WHERE id=5');
  assert.equal((await post(draft)).status,400);
  await q("INSERT INTO contracts(id,service_branch_id) VALUES(45,2); UPDATE open_tasks SET service_branch_id=NULL,contract_id=45 WHERE id=5");
  assert.equal((await post(draft)).status,400);
  await q('UPDATE open_tasks SET contract_id=NULL WHERE id=5');
  assert.equal((await q('SELECT * FROM visit_task_results')).rowCount,0);
  assert.equal((await post({...draft,postState:{}})).status,400);
  const failed=await post({...draft,costs:{finalDecision:'needs_followup'}});
  assert.equal(failed.status,400,JSON.stringify(failed));
  assert.equal((await q('SELECT * FROM device_technical_states')).rowCount,0);
  const mismatched=await fetch('http://127.0.0.1:'+(server.address() as any).port+'/api/emergency-result/6/approve?visitId=10&visitTaskId=100',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(draft)
  });
  assert.equal(mismatched.status,409);
  const approved=await post({...draft,costs:{...draft.costs,closingEmployeeId:85}});
  assert.equal(approved.status,200,JSON.stringify(approved));
  assert.deepEqual((await q('SELECT closing_employee_id,recorded_by FROM emergency_result_costs WHERE open_task_id=5')).rows[0],{closing_employee_id:85,recorded_by:1});
  assert.deepEqual((await q("SELECT water_source_tds::int AS tds,has_pressure_regulator AS regulator FROM device_technical_states WHERE open_task_id=5 AND phase='pre'")).rows,[{tds:0,regulator:false}]);
  const resultId=Number(approved.body.resultId);
  const issued=(await q('SELECT * FROM result_receipts WHERE visit_task_result_id=$1',[resultId])).rows[0];
  assert.ok(issued,'approval must issue the receipt in its transaction');
  assert.equal(issued.snapshot.financial.due,50);
  assert.equal(issued.snapshot.financial.paid,0);
  assert.equal(issued.snapshot.closingEmployee,'Extra branch closer');
  assert.deepEqual(issued.snapshot.deviceSerialNumbers,['FIXTURE-RECEIPT-01']);
  const receiptRead=await import('./openTasks.js');
  const handlers=receiptRead.default.stack.find((x:any)=>x.route?.path==='/:id/receipts').route.stack.map((x:any)=>x.handle);
  app.get('/api/open-tasks/:id/receipts',...handlers);
  const readReceipt=()=>fetch('http://127.0.0.1:'+(server.address() as any).port+'/api/open-tasks/5/receipts');
  scope='NONE'; assert.equal((await readReceipt()).status,403);
  scope='BRANCH'; extraGrants=[{permission:'open_tasks.view',scope:'BRANCH'}];
  assert.equal((await readReceipt()).status,200);
  assert.equal((await (await readReceipt()).json() as any[]).length,1);
  receiptOnly=true;
  assert.deepEqual(await (await readReceipt()).json(),[]);
  receiptOnly=false;
  await q('UPDATE open_tasks SET branch_id=2 WHERE id=5');
  assert.equal((await readReceipt()).status,403);
  await q('UPDATE open_tasks SET branch_id=1 WHERE id=5');
  scope='GLOBAL';extraGrants=[];
  assert.equal((await post(draft)).status,409);
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=10");
  const check=()=>inspectMaintenance(pool,5,resultId,false,true);
  await check();
  await q("UPDATE open_tasks SET status='assigned' WHERE id=5");
  await assert.rejects(check,/الانتظار/);
  await q("UPDATE open_tasks SET status='needs_follow_up' WHERE id=5; INSERT INTO contact_target_open_tasks VALUES(5,'queued')");
  await assert.rejects(check,/التخطيط/);
  await q("UPDATE open_tasks SET status='scheduled' WHERE id=5");
  await assert.rejects(check,/الانتظار/);
  await q("UPDATE open_tasks SET status='needs_follow_up' WHERE id=5");
  const planningDb=await pool.connect();
  try{
    await planningDb.query('BEGIN');
    await assert.rejects(()=>revertVisitTaskResult(planningDb,10,100,'planned',1,()=>true),/التخطيط/);
    assert.equal((await planningDb.query('SELECT link_status FROM contact_target_open_tasks WHERE open_task_id=5')).rows[0].link_status,'queued');
  }finally{await planningDb.query('ROLLBACK');planningDb.release()}
  await q("UPDATE contact_target_open_tasks SET link_status='released'; UPDATE field_visits SET status='ended' WHERE id=11");
  await assert.rejects(check,/لاحقة/);
  assert.doesNotMatch(await blockedRequest(10,100,false),/#/);
  extraGrants=[{permission:'field_visits.my_visits.view',scope:'ASSIGNED'}];
  assert.doesNotMatch(await blockedRequest(10,100,false),/#/);
  await q('UPDATE field_visits SET reassigned_technician_id=11 WHERE id=11');
  assert.match(await blockedRequest(10,100,false),/زيارة #11/);
  extraGrants=[];
  await q('UPDATE field_visits SET client_id=99,reassigned_technician_id=NULL WHERE id=11');
  await check();
  await q('UPDATE field_visits SET client_id=1 WHERE id=11');
  await q("UPDATE field_visits SET status='scheduled' WHERE id=11");
  await check();
  // S08. Planning owns the task lock when the editor confirms. The editor must
  // observe the newly committed link even if the task status has not changed.
  const planner=await pool.connect(), editor=await pool.connect();
  try{
    await planner.query('BEGIN');
    await planner.query('SELECT id FROM open_tasks WHERE id=5 FOR UPDATE');
    await planner.query("INSERT INTO contact_target_open_tasks VALUES(5,'ready')");
    await editor.query('BEGIN');
    const pid=(await editor.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending=revertVisitTaskResult(editor,10,100,'concurrent planning',1,()=>true)
      .then(()=>null,e=>e);
    let waited=false;
    for(let i=0;i<100&&!waited;i++){
      waited=(await planner.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting',[pid])).rows[0].waiting;
      if(!waited)await new Promise(r=>setTimeout(r,10));
    }
    await planner.query('COMMIT');
    const outcome=await pending;
    assert.ok(waited);
    assert.match(outcome?.message??'',/التخطيط/);
    assert.equal((await editor.query('SELECT reverted_at FROM visit_task_results WHERE id=$1',[resultId])).rows[0].reverted_at,null);
  }finally{
    await planner.query('ROLLBACK');await editor.query('ROLLBACK');planner.release();editor.release();
  }
  await q("UPDATE contact_target_open_tasks SET link_status='released' WHERE open_task_id=5");
  const tx=async(fn:any)=>{const db=await pool.connect();try{await db.query('BEGIN');await fn(db);await db.query('COMMIT')}catch(e){await db.query('ROLLBACK');throw e}finally{db.release()}};
  const correct=(changes:Record<string,string>)=>tx((db:any)=>correctTaskResult(db,{
    openTaskId:5,resultId,userId:1,reason:'test',changes,
    authorizer:{maintenance:async()=>true,visit:()=>true,office:()=>false},
  }));
  await assert.rejects(()=>tx((db:any)=>correctTaskResult(db,{openTaskId:5,resultId,userId:2,
    reason:'forbidden',changes:{'costs.total_cost':'0'},authorizer:{maintenance:async()=>false,visit:()=>true,office:()=>false}})),{status:403});
  await q("UPDATE field_visits SET status='ended' WHERE id=11");
  await assert.rejects(()=>correct({'preState.water_source_tds':'25'}),/لاحقة/);
  await q("UPDATE field_visits SET status='scheduled' WHERE id=11");
  await assert.rejects(()=>correct({'costs.total_cost':'0'}),/محمي/);
  await assert.rejects(()=>correct({'preState.additional_notes':''}),/الملاحظات/);
  await q('UPDATE maintenance_attempt_snapshots SET trusted=false WHERE visit_task_id=100');
  await assert.rejects(check,/إثبات/);
  await q('UPDATE maintenance_attempt_snapshots SET trusted=true WHERE visit_task_id=100');
  await q('UPDATE device_technical_states SET water_source_tds=300 WHERE id=(SELECT em_pre_state_id FROM open_tasks WHERE id=5)');
  await assert.rejects(()=>correct({'preState.water_source_tds':'25'}),/تغير أثر/);
  await q('UPDATE device_technical_states SET water_source_tds=0 WHERE id=(SELECT em_pre_state_id FROM open_tasks WHERE id=5)');
  await correct({'preState.water_source_tds':'25'});
  await correct({'postState.water_source_tds':'14'});
  const {mapTechState}=await import('./emergencyResult.js');
  const efficiency=async()=>mapTechState((await q(`SELECT membrane_input_tds AS "membraneInputTds",membrane_output_tds AS "membraneOutputTds"
    FROM device_technical_states WHERE open_task_id=5 AND phase='post'`)).rows[0]).membraneEfficiency;
  await correct({'postState.membrane_input_tds':'100','postState.membrane_output_tds':'10'});
  assert.equal(await efficiency(),90);
  await correct({'postState.membrane_input_tds':'200'});
  assert.equal(await efficiency(),95);
  const values=async()=> (await q('SELECT water_source_tds FROM device_technical_states ORDER BY id')).rows
    .map(r=>r.water_source_tds==null?null:Number(r.water_source_tds));
  assert.deepEqual(await values(),[25,14]);
  await correct({'postState.water_source_tds':''});
  assert.deepEqual(await values(),[25,null]);
  await tx((db:any)=>revertVisitTaskResult(db,10,100,'test',1,()=>true));
  assert.equal((await q('SELECT count(*) n FROM device_technical_states WHERE voided_at IS NOT NULL')).rows[0].n,'2');
  assert.equal((await q('SELECT * FROM financial_movements WHERE reverses_id IS NOT NULL')).rowCount,1);
  scope='ADMIN';
  const delivery={sparePartId:20,partNameSnapshot:'Synthetic',quantity:1,unitPrice:50,executionStatus:'delivered_to_customer_stock',customerDecision:'approved'};
  const redo=await post({...draft,parts:[{...delivery,quantity:2}]});
  assert.equal(redo.status,200,JSON.stringify(redo));
  const oldDoc=(await q('SELECT id,voided_at FROM result_receipts WHERE visit_task_result_id=$1',[resultId])).rows[0];
  assert.ok(oldDoc.voided_at);
  const nextDoc=(await q('SELECT replaces_receipt_id,snapshot FROM result_receipts WHERE visit_task_result_id=$1',[redo.body.resultId])).rows[0];
  assert.equal(String(nextDoc.replaces_receipt_id),String(oldDoc.id));
  assert.equal(nextDoc.snapshot.parts[0].quantity,2);
  const sourceDeliveryId=(await q('SELECT id FROM emergency_result_parts')).rows[0].id;
  const beforeUse=await pool.connect();
  try{
    await beforeUse.query('BEGIN');
    await revertVisitTaskResult(beforeUse,10,100,'mistaken delivery',1,()=>true);
    assert.equal((await beforeUse.query('SELECT * FROM emergency_result_parts WHERE id=$1',[sourceDeliveryId])).rowCount,0);
  }finally{await beforeUse.query('ROLLBACK');beforeUse.release()}
  await q("UPDATE field_visits SET status='in_progress' WHERE id=11");
  const use={...draft,parts:[{...delivery,sourceDeliveryId,unitPrice:0,oldPart:'none',executionStatus:'replaced'}]};
  for(const patch of [{quantity:3},{sourceDeliveryId:999999}]){
    const rejected=await post({...use,parts:[{...use.parts[0],...patch}]},1);
    assert.equal(rejected.status,409,JSON.stringify(rejected));
  }
  await q('UPDATE open_tasks SET client_id=99 WHERE id=6; UPDATE installed_devices SET customer_id=99 WHERE id=3; UPDATE field_visits SET client_id=99 WHERE id=11');
  assert.equal((await post(use,1)).status,409);
  await q('UPDATE open_tasks SET client_id=1 WHERE id=6; UPDATE installed_devices SET customer_id=1 WHERE id=3; UPDATE field_visits SET client_id=1 WHERE id=11');
  const installed=await post(use,1);
  assert.equal(installed.status,200,JSON.stringify(installed));
  await assert.rejects(()=>inspectMaintenance(pool,5,Number(redo.body.resultId),false,true),/التركيب/);
  scope='ASSIGNED';
  await q('UPDATE field_visits SET reassigned_technician_id=11 WHERE id=10');
  const restricted=await blockedRequest(10,100,false);
  assert.match(restricted,/التركيب/);
  assert.doesNotMatch(restricted,/#/);
  scope='GLOBAL';
  assert.match(await blockedRequest(10,100,false),/تركيب #/);
  scope='ADMIN';
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=11");
  await inspectMaintenance(pool,6,Number(installed.body.resultId),false,true);
  const proof=await pool.connect();
  try{
    await proof.query('BEGIN');
    await proof.query('UPDATE emergency_result_parts SET spare_part_id=999 WHERE id=$1',[sourceDeliveryId]);
    await assert.rejects(()=>inspectMaintenance(proof,6,Number(installed.body.resultId),true,true),/مصدر القطعة/);
  }finally{await proof.query('ROLLBACK');proof.release()}
  const {deliveryBalances}=await import('../services/maintenanceApproval.js');
  assert.equal(Number((await deliveryBalances(pool,6,false))[0].remaining),1);
  assert.equal((await post(use,1)).status,409);
  assert.equal((await q("SELECT * FROM emergency_result_parts WHERE open_task_id=6")).rowCount,1);
  // A separate periodic task, two actual attempts, independent installment groups.
  await q(`
   ALTER TABLE emergency_result_costs ADD usd_rate_snapshot numeric,ADD usd_rate_snapshot_at timestamptz;
   ALTER TABLE emergency_installments ADD amount_usd numeric;
   ALTER TABLE emergency_payment_entries ADD entry_type text DEFAULT 'collection',ADD usd_settled numeric;
   ALTER TABLE system_lists ADD metadata jsonb,ADD display_order int;
   ALTER TABLE installed_devices ADD COLUMN IF NOT EXISTS contract_id int;
   ALTER TABLE clients ADD contacts jsonb,ADD detailed_address text,ADD governorate int,ADD district int,ADD neighborhood int,ADD rating text,ADD is_candidate bool;
   ALTER TABLE open_tasks ADD client_snapshot jsonb,ADD contract_snapshot jsonb,ADD device_snapshot jsonb;
   ALTER TABLE contracts ADD customer_name text;
   CREATE TABLE IF NOT EXISTS branches(id int,name text);
   CREATE TABLE IF NOT EXISTS device_models(id int,name text,name_ar text);
   CREATE TABLE geo_units(id int,name text);
   ALTER TABLE installed_devices ADD branch_id int, ADD COLUMN IF NOT EXISTS device_model_name text,ADD COLUMN IF NOT EXISTS serial_number text,
       ADD delivery_date date, ADD installation_date date,ADD activated_at timestamp,ADD installation_geo_unit_id int,
       ADD installation_address_text text, ADD installation_lat numeric, ADD installation_lng numeric,
       ADD contract_warranty_end_date date,ADD golden_warranty_end_date date,ADD warranty_months int,ADD warranty_visits int;
   INSERT INTO service_agreements(id,installed_device_id,status) VALUES(2,4,'active');
   CREATE TABLE exchange_rates(id serial,rate numeric,effective_from date);
   INSERT INTO exchange_rates(rate,effective_from) VALUES(10000,current_date-1);
   CREATE SEQUENCE synthetic_task START 200;
   ALTER TABLE open_tasks ALTER COLUMN id SET DEFAULT nextval('synthetic_task'),
      ADD task_family text, ADD reason text, ADD due_date date, ADD source text, ADD notes text,
      ADD created_by int,ADD origin text,ADD creation_origin text,ADD creation_reason text,
      ADD source_context_type text,ADD source_context_id int, ADD receivable_source_type text,
      ADD receivable_source_id int,ADD receivable_source_label text,ADD expected_amount_syp numeric;
   INSERT INTO system_lists VALUES(10,'fixture','periodic_partially_performed_reason',true,null),
     (11,'fixture','installment_collection_creation_reasons',true,'{"systemReason":"maintenance_receivable_due"}'),
     (12,'discount','discount_reason',true,null);
   INSERT INTO clients VALUES(2,'synthetic B','');
   INSERT INTO installed_devices VALUES(4,2,1,'active');
   INSERT INTO open_tasks(id,task_type,client_id,device_id,status,branch_id) VALUES(7,'periodic_maintenance',2,4,'in_execution',1);
   INSERT INTO field_visits VALUES(12,2,1,'in_progress'),(13,2,1,'scheduled');
   INSERT INTO visit_tasks VALUES(102,7,12,'periodic_maintenance','pending'),(103,7,13,'periodic_maintenance','pending');
  `);
  const plan={...draft,parts:[{...delivery,unitPrice:100000}],costs:{finalDecision:'partially_performed',decisionReasonId:10,followUpExpectedDate:'2030-01-03',assemblyFee:100000,paymentType:'installment'},installments:[{amountSyp:100000,dueDate:'2030-01-04'}]};
  scope='BRANCH';
  // Fail the final effects write after the parts and installment have been posted.
  await q("ALTER TABLE task_result_effects ADD CONSTRAINT fixture_fail CHECK(false) NOT VALID");
  const failedJournal=await post(plan,2);
  assert.equal(failedJournal.status,500,JSON.stringify(failedJournal));
  await q("ALTER TABLE task_result_effects DROP CONSTRAINT fixture_fail");
  for(const table of ['emergency_result_parts','emergency_result_costs','emergency_installments','visit_task_results']){
    assert.equal((await q('SELECT * FROM '+table+' WHERE open_task_id=7')).rowCount,0,table);
  }
  assert.equal((await q('SELECT * FROM financial_movements WHERE source_id=7')).rowCount,0);
  const first=await post(plan,2);
  assert.equal(first.status,200,JSON.stringify(first));
  const firstDue=(await q('SELECT * FROM emergency_installments WHERE open_task_id=7')).rows[0];
  assert.equal(Number(firstDue.amount_usd),10);
  const inspect=()=>inspectMaintenance(pool,7,Number(first.body.resultId),false,true);
  await assert.rejects(inspect,/مهمة تسديد/);
  await q("INSERT INTO system_lists(id,value,category,is_active) VALUES(96,'test','result_revert_reasons',true)");
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=12");
  const collectionId=(await q('SELECT id FROM open_tasks WHERE maintenance_installment_id=$1',[firstDue.id])).rows[0].id;
  for(const confirm of [false,true]){
    scope='NONE';
    await blockedRequest(12,102,confirm,403);
    scope='BRANCH';
    const concealed=await blockedRequest(12,102,confirm);
    assert.match(concealed,/مهمة تسديد/);
    assert.doesNotMatch(concealed,/#|[0-9]/);
    extraGrants=[{permission:'open_tasks.view',scope:'BRANCH'}];
    assert.ok((await blockedRequest(12,102,confirm)).includes('مهمة #'+collectionId));
    await q('UPDATE open_tasks SET branch_id=2 WHERE id=$1',[collectionId]);
    assert.doesNotMatch(await blockedRequest(12,102,confirm),/#/);
    scope='ADMIN';
    assert.ok((await blockedRequest(12,102,confirm)).includes('مهمة #'+collectionId));
    await q('UPDATE open_tasks SET branch_id=1 WHERE id=$1',[collectionId]);
    scope='BRANCH';
    extraGrants=[];
  }
  assert.equal((await q('SELECT reverted_at FROM visit_task_results WHERE id=$1',[first.body.resultId])).rows[0].reverted_at,null);
  await q("UPDATE open_tasks SET maintenance_installment_id=NULL WHERE maintenance_installment_id=$1",[firstDue.id]);
  await assert.rejects(inspect,/موعد مجدول/);
  await q("UPDATE field_visits SET status='cancelled' WHERE id=13");
  await inspect();
  await q("INSERT INTO emergency_payment_entries(costs_id,installment_id,method,amount_value,amount_syp) VALUES($1,$2,'cash',1000,1000)",[firstDue.costs_id,firstDue.id]);
  await q("INSERT INTO financial_movements(client_id,kind,amount_syp,source_type,source_id,source_ref_id) SELECT 2,'payment',1000,'maintenance_installment_payment',7,id FROM emergency_payment_entries WHERE installment_id=$1",[firstDue.id]);
  await assert.rejects(inspect,/قبض/);
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=12; UPDATE field_visits SET status='in_progress' WHERE id=13; INSERT INTO exchange_rates(rate,effective_from) VALUES(20000,current_date-1)");
  const second=await post({...plan,costs:{...plan.costs,discountPercentage:20,discountReasonId:12},installments:[{amountSyp:80000,dueDate:'2030-01-05'}]},3);
  assert.equal(second.status,200,JSON.stringify(second));
  assert.deepEqual((await q('SELECT amount_usd FROM emergency_installments WHERE open_task_id=7 ORDER BY id')).rows.map(r=>Number(r.amount_usd)),[10,4]);
  assert.equal(Number((await q('SELECT total_cost FROM emergency_result_costs WHERE open_task_id=7')).rows[0].total_cost),180000);
  assert.equal((await q('SELECT * FROM emergency_payment_entries WHERE installment_id=$1',[firstDue.id])).rowCount,1);
  await assert.rejects(inspect,/لاحق/);
  await assert.rejects(()=>tx((db:any)=>revertVisitTaskResult(db,12,102,'older attempt',1,()=>true)),/لاحق/);
  assert.equal((await q('SELECT * FROM visit_task_results WHERE visit_task_id IN (102,103) AND reverted_at IS NULL')).rowCount,2);
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=13; UPDATE open_tasks SET maintenance_installment_id=NULL WHERE maintenance_installment_id IS NOT NULL");
  // A full office receipt with no collection task blocks the actual reversal.
  // Roll back only the synthetic setup to exercise the unpaid path afterwards.
  const secondDue=(await q('SELECT * FROM emergency_installments WHERE open_task_id=7 AND id<>$1',[firstDue.id])).rows[0];
  await inspectMaintenance(pool,7,Number(second.body.resultId),false,true);
  const receiptDb=await pool.connect();
  try{
    await receiptDb.query('BEGIN');
    await verifyPaidInstallmentProtection(receiptDb,secondDue,Number(second.body.resultId));
    await receiptDb.query('SAVEPOINT missing_movement');
    await receiptDb.query("UPDATE financial_movements SET amount_syp=1 WHERE source_id=7 AND source_ref_id=$1 AND source_type='maintenance_installment'",[secondDue.id]);
    await assert.rejects(()=>revertVisitTaskResult(receiptDb,13,103,'wrong amount',1,()=>true),/إثبات ملكية/);
    await receiptDb.query('ROLLBACK TO SAVEPOINT missing_movement');
    const receipt=await receiptDb.query(`INSERT INTO emergency_payment_entries(costs_id,installment_id,method,amount_value,amount_syp)
      VALUES($1,$2,'cash',80000,80000) RETURNING id`,[secondDue.costs_id,secondDue.id]);
    await receiptDb.query(`INSERT INTO financial_movements(client_id,kind,amount_syp,source_type,source_id,source_ref_id)
      VALUES(2,'payment',80000,'maintenance_installment_payment',7,$1)`,[receipt.rows[0].id]);
    await assert.rejects(()=>revertVisitTaskResult(receiptDb,13,103,'wrong amount',1,()=>true),/قبض/);
    assert.equal((await receiptDb.query('SELECT reverted_at FROM visit_task_results WHERE id=$1',[second.body.resultId])).rows[0].reverted_at,null);
    assert.equal((await receiptDb.query("SELECT * FROM financial_movements WHERE kind='refund'")).rowCount,0);
    assert.equal((await receiptDb.query('SELECT amount_syp FROM emergency_payment_entries WHERE id=$1',[receipt.rows[0].id])).rows[0].amount_syp*1,80000);
    // F21: pre-existing office reversal fixtures only. No settlement API is invoked.
    const original=receipt.rows[0].id;
    const refund=(await receiptDb.query(`INSERT INTO emergency_payment_entries(costs_id,installment_id,method,amount_value,amount_syp,reverses_entry_id)
      SELECT costs_id,installment_id,method,amount_value,amount_syp,id FROM emergency_payment_entries WHERE id=$1 RETURNING id`,[original])).rows[0].id;
    const attempt=()=>revertVisitTaskResult(receiptDb,13,103,'wrong amount',1,()=>true);
    await assert.rejects(attempt,/يلزم قرار المالية/);
    await receiptDb.query(`INSERT INTO financial_movements(client_id,kind,amount_syp,source_type,source_id,source_ref_id,reverses_id)
      SELECT client_id,'refund',amount_syp,source_type,source_id,$2,id FROM financial_movements
      WHERE kind='payment' AND source_type='maintenance_installment_payment' AND source_ref_id=$1`,[original,refund]);
    const history=async()=> (await receiptDb.query(`SELECT
      (SELECT jsonb_agg(e ORDER BY e.id) FROM emergency_payment_entries e) entries,
      (SELECT jsonb_agg(m ORDER BY m.id) FROM financial_movements m) movements,
      (SELECT jsonb_agg(i ORDER BY i.id) FROM emergency_installments i) installments,
      (SELECT jsonb_agg(a ORDER BY a.id) FROM task_result_effects a) effects`)).rows[0];
    const prior=await history();
    await assert.rejects(attempt,/سبق عكس قبض/);
    await assert.rejects(attempt,/سبق عكس قبض/);
    assert.deepEqual(await history(),prior);
  }finally{await receiptDb.query('ROLLBACK');receiptDb.release()}
  await q("ALTER TABLE financial_movements ADD CONSTRAINT fixture_no_reverse CHECK(reverses_id IS NULL) NOT VALID");
  await assert.rejects(()=>tx((db:any)=>revertVisitTaskResult(db,13,103,'wrong amount',1,()=>true)),/fixture_no_reverse/);
  await q("ALTER TABLE financial_movements DROP CONSTRAINT fixture_no_reverse");
  assert.equal((await q('SELECT * FROM emergency_installments WHERE open_task_id=7')).rowCount,2);
  assert.equal((await q('SELECT reverted_at FROM visit_task_results WHERE id=$1',[second.body.resultId])).rows[0].reverted_at,null);
  await tx((db:any)=>revertVisitTaskResult(db,13,103,'wrong amount',1,()=>true));
  assert.equal(Number((await q('SELECT total_cost FROM emergency_result_costs WHERE open_task_id=7')).rows[0].total_cost),100000);
  assert.equal((await q('SELECT * FROM emergency_installments WHERE open_task_id=7')).rowCount,1);
  assert.equal((await q('SELECT * FROM emergency_result_parts WHERE open_task_id=7 AND visit_task_id=102')).rowCount,1);
  assert.equal((await q('SELECT * FROM emergency_payment_entries WHERE installment_id=$1',[firstDue.id])).rowCount,1);
  const corrected=await post({...plan,parts:[{...delivery,unitPrice:60000}],installments:[{amountSyp:60000,dueDate:'2030-01-05'}]},3);
  assert.equal(corrected.status,200,JSON.stringify(corrected));
  assert.deepEqual((await q('SELECT amount_usd FROM emergency_installments WHERE open_task_id=7 ORDER BY id')).rows.map(r=>Number(r.amount_usd)),[10,3]);
  assert.equal((await q('SELECT * FROM visit_tasks WHERE source_open_task_id=7')).rowCount,2);
  assert.equal((await q('SELECT * FROM visit_task_results WHERE visit_task_id=103 AND reverted_at IS NULL')).rowCount,1);
  assert.equal((await q('SELECT * FROM visit_task_results WHERE id=$1 AND reverted_at IS NOT NULL',[second.body.resultId])).rowCount,1);
  assert.equal((await q('SELECT * FROM task_result_effects WHERE visit_task_result_id=$1',[second.body.resultId])).rowCount,2);
  // A real partial receipt cannot be turned into a refund by reverting the task.
  await q(`
   ALTER TABLE open_tasks ADD cancellation_reason text,ADD last_waiting_status text,ADD COLUMN IF NOT EXISTS updated_at timestamptz;
   ALTER TABLE visit_task_results ADD reason_code text;
   INSERT INTO clients VALUES(3,'synthetic C',''),(4,'synthetic D','');
   INSERT INTO installed_devices VALUES(5,3,1,'active'),(6,4,1,'active'),(7,4,1,'active');
   INSERT INTO open_tasks(id,task_type,client_id,device_id,status,branch_id) VALUES(8,'emergency_maintenance',3,5,'in_execution',1),(9,'periodic_maintenance',4,6,'in_execution',1);
   INSERT INTO field_visits VALUES(14,3,1,'in_progress'),(15,4,1,'in_progress');
   INSERT INTO visit_tasks VALUES(104,8,14,'emergency_maintenance','pending'),(105,9,15,'periodic_maintenance','pending');
   INSERT INTO system_lists VALUES(20,'fixture','periodic_maintenance_reschedule_reasons',true,null);
  `);
  const cash={...draft,costs:{finalDecision:'resolved',paymentType:'cash',assemblyFee:100},entries:[{amountValue:25,currency:'syp',method:'cash'}]};
  const badPayment=await post({...cash,entries:[{amountValue:150,currency:'syp',method:'cash'}]},4);
  assert.equal(badPayment.status,400);
  assert.equal((await q('SELECT * FROM emergency_result_costs WHERE open_task_id=8')).rowCount,0);
  await q("UPDATE field_visits SET reassigned_technician_id=11 WHERE id=14");
  scope='ASSIGNED';
  const responses=await Promise.all([post(cash,4),post(cash,4)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409],JSON.stringify(responses));
  const ok=responses.find(r=>r.status===200)!;
  assert.equal(Number((await inspectMaintenance(pool,8,Number(ok.body.resultId),false,true)).detail.paid),25);
  const cashTotals=(await q('SELECT total_cost,collected_amount FROM emergency_result_costs WHERE open_task_id=8')).rows[0];
  assert.equal(Number(cashTotals.total_cost)-Number(cashTotals.collected_amount),75);
  assert.equal((await q("SELECT * FROM financial_movements WHERE source_id=8 AND kind='payment'")).rowCount,1);
  assert.equal((await q("SELECT * FROM financial_movements WHERE kind='refund'")).rowCount,0);
  // Lowering a paid attempt below its receipt must not create a refund or apply
  // a surplus to either the customer's balance or another installment.
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=14");
  const balances=async()=> (await q(`SELECT
    (SELECT jsonb_agg(p ORDER BY p.id) FROM emergency_payment_entries p) payments,
    (SELECT jsonb_agg(m ORDER BY m.id) FROM financial_movements m) movements,
    (SELECT jsonb_agg(i ORDER BY i.id) FROM emergency_installments i) installments,
    (SELECT jsonb_agg(c ORDER BY c.id) FROM emergency_result_costs c) costs`)).rows[0];
  const beforeReduction=await balances();
  await assert.rejects(()=>tx((db:any)=>correctTaskResult(db,{openTaskId:8,resultId:Number(ok.body.resultId),
    userId:1,reason:'reduce fee below receipt',changes:{'costs.assembly_fee':'10'},
    authorizer:{maintenance:async()=>true,visit:()=>true,office:()=>false}})),/محمي/);
  assert.equal((await post({...cash,costs:{...cash.costs,assemblyFee:10}},4)).status,409);
  assert.deepEqual(await balances(),beforeReduction);
  await verifyPaymentInsideResult();
  const {applyEmergencyMaintenanceLifecycleResult}=await import('../services/visitTaskResultReflection.js');
  const decision={final_decision:'rescheduled' as const,reason_code_id:20,expected_date:'2030-03-01'};
  await assert.rejects(()=>applyEmergencyMaintenanceLifecycleResult(105,{...decision,expected_date:null},1));
  const rescheduleWithDraft={...decision,parts:[delivery],preState:draft.preState,postState:draft.postState};
  const slim=await applyEmergencyMaintenanceLifecycleResult(105,rescheduleWithDraft,1);
  assert.equal((await q('SELECT * FROM emergency_result_parts WHERE open_task_id=9')).rowCount,0);
  assert.equal((await q('SELECT * FROM device_installed_parts WHERE open_task_id=9')).rowCount,0);
  await assert.rejects(()=>applyEmergencyMaintenanceLifecycleResult(105,decision,1));
  assert.equal((await q('SELECT * FROM device_technical_states WHERE open_task_id=9')).rowCount,0);
  assert.equal((await q('SELECT * FROM emergency_result_costs WHERE open_task_id=9')).rowCount,0);
  await q("UPDATE field_visits SET status='completed',completed_at=now()-interval '49 hours' WHERE id=15");
  const slimRevert=()=>tx((db:any)=>revertVisitTaskResult(db,15,105,'reschedule error',1,()=>true));
  await assert.rejects(slimRevert,/مهلة/);
  const reopen=visitRoutes.stack.find((x:any)=>x.route?.path==='/:id/reopen').route;
  app.post('/api/field-visits/:id/reopen',...reopen.stack.map((x:any)=>x.handle));
  extraGrants=[{permission:'field_visits.reopen_closed',scope:'BRANCH'}];
  const reopenRequest=()=>fetch('http://127.0.0.1:'+(server.address() as any).port+'/api/field-visits/15/reopen',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason:'test'})
  });
  await q("ALTER TABLE field_visits ADD closed_by int,ADD closed_at timestamp,ADD field_notes text,ADD updated_at timestamp; UPDATE field_visits SET status='closed' WHERE id=15");
  assert.equal((await reopenRequest()).status,409);
  const originalStamp=(await q("UPDATE field_visits SET completed_at=now()-interval '2 hours' WHERE id=15 RETURNING completed_at")).rows[0].completed_at;
  await assert.rejects(slimRevert,/مُقفلة/);
  assert.equal((await reopenRequest()).status,200);
  assert.deepEqual((await q('SELECT completed_at FROM field_visits WHERE id=15')).rows[0].completed_at,originalStamp);
  extraGrants=[];
  await q("INSERT INTO system_settings VALUES('task_result_edit_window_hours','1')");
  await assert.rejects(slimRevert,/مهلة/);
  await q("UPDATE system_settings SET value='3' WHERE key='task_result_edit_window_hours'");
  const {clearSystemSettingsCache}=await import('../services/systemSettings.js');
  clearSystemSettingsCache('task_result_edit_window_hours');
  const reversals=await Promise.allSettled([slimRevert(),slimRevert()]);
  assert.deepEqual(reversals.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.ok((await q('SELECT reverted_at FROM visit_task_results WHERE id=$1',[slim.visitTaskResultId])).rows[0].reverted_at);
  assert.equal((await q('SELECT status FROM open_tasks WHERE id=9')).rows[0].status,'in_execution');
  const audit=await q(`SELECT r.open_task_id FROM visit_task_results r
    JOIN task_result_effects e ON e.id=r.revert_operation_id AND e.visit_task_result_id=r.id
    JOIN task_activity_log a ON a.task_id=r.open_task_id AND a.reference_id=e.id
    WHERE r.reverted_at IS NOT NULL AND a.context='result_revert' AND a.event_type='result_reverted'
    ORDER BY r.open_task_id`);
  assert.deepEqual(audit.rows.map(x=>x.open_task_id),[5,7,8,8,9]);
  const {allowsMaintenanceVisit}=await import('../policies/maintenanceResultPolicy.js');
  const ctx:any={userId:1,grants:[{permission:'field_visits.edit_results',scope:'ASSIGNED'}],allowedBranchIds:[1],actingBranchId:1};
  assert.equal(await allowsMaintenanceVisit(pool,ctx,14,'field_visits.edit_results'),true);
  assert.equal(await allowsMaintenanceVisit(pool,ctx,15,'field_visits.edit_results'),false);
  assert.equal((await q("SELECT * FROM task_result_effects WHERE effect_type='maintenance_reversal'")).rowCount,5);
  assert.equal((await q('SELECT count(*) n FROM task_result_effects WHERE visit_task_result_id=$1',[resultId])).rows[0].n,'7');
  // Input used by the wizard with no prior proposal or payment.
  await q(`
   ALTER TABLE field_visits ADD COLUMN IF NOT EXISTS scheduled_date date, ADD scheduled_time text;
   ALTER TABLE visit_tasks ADD sequence_no int;
   ALTER TABLE hr_users ADD COLUMN IF NOT EXISTS name text;
   CREATE TABLE emergency_action_types(id int,arabic_label text);
   CREATE TABLE visit_task_device_retrieval_results(visit_task_result_id bigint,retrieval_purpose text);
   CREATE TABLE visit_task_device_disconnection_results(visit_task_result_id bigint,water_disconnected bool,electricity_disconnected bool,accessories_removed bool,customer_acknowledged bool);
   ALTER TABLE open_task_periodic_payload ADD original_due_date date, ADD UNIQUE(open_task_id);
   ALTER TABLE contracts ADD maintenance_plan jsonb;
   ALTER TABLE installed_devices ADD device_source text;
   ALTER TABLE geo_units ADD COLUMN IF NOT EXISTS status text, ADD level int, ADD parent_id int;
   INSERT INTO geo_units(id,name,status,level) VALUES(45,'Fixture area','active',3);
   UPDATE installed_devices SET branch_id=1,device_source='external',installation_geo_unit_id=45,installation_address_text='Fixture' WHERE id=7;
   ALTER TABLE service_agreements ADD maintenance_plan jsonb,ADD visits_count int,ADD COLUMN IF NOT EXISTS customer_id int,ADD branch_id int;
   ALTER TABLE open_task_periodic_payload ADD generation_origin text,ADD interval_days_snapshot int,ADD service_agreement_id int,ADD created_by int;
   INSERT INTO system_settings VALUES('periodic_auto_generate_enabled','true');
   INSERT INTO open_tasks(id,task_type,client_id,device_id,status,branch_id) VALUES(10,'emergency_maintenance',3,5,'in_execution',1),(11,'periodic_maintenance',4,7,'in_execution',1);
  `);
  scope='GLOBAL';
  const getResult=router.stack.find((x:any)=>x.route?.path==='/:taskId'&&x.route.methods.get).route;
  app.get('/api/emergency-result/:taskId',...getResult.stack.map((x:any)=>x.handle));
  const {default:tasksRouter}=await import('./openTasks.js');
  const getAttempts=tasksRouter.stack.find((x:any)=>x.route?.path==='/:id/attempts').route;
  app.get('/api/open-tasks/:id/attempts',...getAttempts.stack.map((x:any)=>x.handle));
  const readApi=async(path:string)=>{
    const response=await fetch('http://127.0.0.1:'+(server.address() as any).port+'/api/'+path);
    const data:any=await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    return data;
  };
  extraGrants=[{permission:'open_tasks.view',scope:'BRANCH'}];
  const historical=(await readApi('open-tasks/7/attempts')).attempts;
  assert.equal(historical.length,3);
  assert.ok(historical.find((a:any)=>Number(a.resultId)===Number(second.body.resultId)&&a.revertedAt));
  assert.equal(historical.filter((a:any)=>!a.revertedAt).length,2);
  extraGrants=[];
  const finance=async()=> (await q(`SELECT
    (SELECT jsonb_agg(p ORDER BY p.id) FROM emergency_payment_entries p) payments,
    (SELECT jsonb_agg(m ORDER BY m.id) FROM financial_movements m) movements`)).rows[0];
  const priorFinance=await finance();
  const current=await readApi('emergency-result/7');
  assert.equal(current.attempts.length,2);
  assert.equal(current.phases.costs.totalCost,160000);
  assert.deepEqual(await readApi('emergency-result/7'),current);
  assert.deepEqual(await finance(),priorFinance);
  if(process.env.DEF045_BROWSER==='1'){
    await q("INSERT INTO service_agreements(id,installed_device_id,status,customer_id,branch_id) VALUES(3,7,'active',4,1)");
    assert.equal((await q("SELECT current_database() db")).rows[0].db,schema);
    // Use only the four pure function definitions needed for slot membership.
    for(const [file,name] of [['477_task_activity_team_changed','safe_int'],['478_visit_team_reassignment','field_visit_member_ids'],['507_visit_crew_typed_snapshot','json_int_array'],['507_visit_crew_typed_snapshot','field_visit_member_ids']]){
      const sql=readFileSync(new URL('../../../migrations/'+file+'.sql',import.meta.url),'utf8');
      const start=sql.indexOf('CREATE OR REPLACE FUNCTION public.'+name+'(');
      const end=sql.indexOf('$;',start);
      assert.ok(start>=0&&end>start);
      await q(sql.slice(start,end+3));
    }
    await q(`
      CREATE TABLE day_schedules(date date, teams jsonb, solos jsonb);
      CREATE TABLE planning_day_cycles(planning_date date,team_key text,status text);
      CREATE TABLE route_assignments(key text);
      CREATE TABLE contact_targets(latest_visit_id int,team_key text);
      INSERT INTO team_types VALUES(1,'custom045','Fixture',null,false,true,1);
      INSERT INTO team_type_slots VALUES(1,1,'lead045','Lead','lead',true,1,1,1);
      INSERT INTO team_type_task_types VALUES(1,'emergency_maintenance'),(1,'periodic_maintenance');
      ALTER TABLE day_schedules ADD PRIMARY KEY(date);
      CREATE TABLE work_scopes(date date,team_key text);
      CREATE TABLE planning_task_exclusions(planning_date date,team_key text,team_snapshot jsonb,exclusion_scope text,revoked_at timestamp);
      CREATE TABLE branch_team_types(branch_id int,team_type_id int);
      INSERT INTO branch_team_types VALUES(1,1);
      INSERT INTO team_type_slot_roles VALUES(1,1);
      ALTER TABLE task_type_config ADD task_family text, ADD is_active bool;
      INSERT INTO task_type_config SELECT task_type,'Fixture','service',true FROM team_type_task_types;
      ALTER TABLE open_tasks ADD assigned_at timestamptz, ADD assigned_by int, ADD assigned_via text;
      ALTER TABLE field_visits ALTER id ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 16),
        ADD visit_type text,ADD visit_family text,ADD origin_type text,ADD origin_id int,
        ADD customer_snapshot jsonb,ADD appointment_booked_at timestamp,ADD booked_by_telemarketer_id int,
        ADD telemarketer_notes text,ADD answered_by text,ADD field_instructions text,ADD booking_call_log_id text,
        ADD created_by int;
      ALTER TABLE visit_tasks ALTER id ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 106),ADD task_family text;
      ALTER TABLE field_visits ADD team_responsible_user_id int;
      ALTER TABLE visit_geo_logs ADD UNIQUE(visit_id), ADD actual_start_lat numeric, ADD actual_start_lng numeric,
        ADD actual_start_accuracy int, ADD location_missing boolean, ADD location_missing_reason int,
        ADD started_by int, ADD created_at timestamptz, ADD updated_at timestamptz;
      CREATE TABLE visit_scheduled_alerts(visit_id int,resolved_at timestamptz);
      CREATE TABLE visit_sources(visit_id int primary key, source_type text, source_label text, actor_employee_ids int[]);
      ALTER TABLE hr_users ADD role text;
      CREATE TABLE client_assignments(client_id int, hr_user_id int);
      ALTER TABLE employees ADD branch_id int;
      INSERT INTO employees(id,status,branch_id) VALUES(11,'active',1);
      UPDATE open_tasks SET status='in_scheduling' WHERE id IN (10,11);
    `);
    // Real auth/session middleware for browser requests, isolated from the service test identity.
    const {default:bcrypt}=await import('bcryptjs');
    const {randomUUID}=await import('node:crypto');
    const pass=randomUUID();
    await q(`
      ALTER TABLE hr_users ADD username text,ADD password_hash text,ADD is_super_admin boolean DEFAULT false;
      ALTER TABLE permissions ADD allowed_scopes text[] DEFAULT ARRAY['BRANCH'];
      INSERT INTO roles VALUES(1,null,'Fixture'),(2,null,'Observer');
      UPDATE hr_users SET username='field045',name='Fixture',role='fixture',role_id=1,branch_id=1 WHERE id=1;
      INSERT INTO hr_users(id,employee_id,is_active,name,role,role_id,username,branch_id)
        VALUES(2,12,true,'Observer','fixture',2,'observer045',1);
      INSERT INTO user_branch_assignments VALUES(1,1,1,true,'active',now()),(2,2,1,true,'active',now());
      INSERT INTO permissions(id,key) VALUES(1,'field_visits.view'),(2,'field_visits.edit'),(3,'tasks.results.record'),(4,'marketing_visits.update_result');
      INSERT INTO role_permission_grants(role_id,permission_id) VALUES(1,1),(1,2),(1,3),(1,4),(2,1);
    `);
    await q('UPDATE hr_users SET password_hash=$1 WHERE id IN (1,2)',[await bcrypt.hash(pass,6)]);
    const {default:auth}=await import('./auth.js');
    const {requireAuth}=await import('../middleware/auth.js');
    const {requireNotHQOnly}=await import('../middleware/permission.js');
    const browserApp=express();
    browserApp.use(express.json());
    browserApp.use('/api/auth',auth);
    browserApp.use('/api/field-visits',requireAuth,requireNotHQOnly,visitRoutes);
    browserApp.use('/api/emergency-result',router);
    browserApp.use('/fixture',requireAuth);
    const {default:telemarketing}=await import('./telemarketing.js');
    const {default:schedules}=await import('./schedules.js');
    browserApp.use('/api/schedules',requireAuth,requireNotHQOnly,schedules);
    browserApp.use('/api/telemarketing',requireAuth,requireNotHQOnly,telemarketing);
    await q(`
      INSERT INTO permissions(id,key) VALUES(5,'telemarketing.calls.create'),(6,'telemarketing.appointments.book'),
        (7,'telemarketing.lists.view'),(8,'field_visits.my_visits.view');
      INSERT INTO role_permission_grants(role_id,permission_id) VALUES(1,5),(1,6),(1,7),(1,8);
      ALTER TABLE clients ADD PRIMARY KEY(id), ADD do_not_contact bool DEFAULT false, ADD cooldown_until date, ADD referral_address_text text;
      ALTER TABLE task_type_config ADD location_basis text DEFAULT 'device';
      ALTER TABLE contact_targets ADD id int PRIMARY KEY,ADD date date,ADD branch_id int,ADD target_type text,
        ADD target_id int,ADD status text,ADD first_contacted_at timestamp,ADD first_contacted_by_hr_user_id int,
        ADD locked_at timestamp,ADD locked_by_hr_user_id int,ADD updated_at timestamp,ADD latest_call_outcome text,
        ADD closing_reason text,ADD closed_at timestamp, ADD work_location_geo_unit_id int;
      CREATE TABLE telemarketing_task_lists(id text,branch_id int,team_key text,date text,status text);
      CREATE TABLE telemarketing_task_list_items(id text,task_list_id text,entity_type text,entity_id int,
        contact_target_id int,open_task_id int,address_text text,status text,call_outcome text);
      CREATE TABLE customer_call_logs(id text primary key, customer_id int, contact_id text, contact_number text, contact_label text,
        caller_id int, caller_role text, call_date timestamp, outcome text, source_type text, source_id text,
        notes text, branch_id int, action_log jsonb, answered_by text, communication_channel text, status text,
        followup_reason_id int, followup_reason_label text);
      CREATE TABLE call_task_links(call_id text,task_id int,task_due_date_snapshot date,task_status_snapshot text,is_primary boolean,primary key(call_id,task_id));
      CREATE TABLE telemarketing_call_logs(id text,entity_type text,entity_id int,task_list_id text,team_key text,
        outcome text,contact_label text,contact_number text,notes text,timestamp timestamp,called_by int,
        communication_method text,branch_id int,contact_target_id int);

      ALTER TABLE employees ADD role text;
      ALTER TABLE roles ADD name text DEFAULT 'fixture';
      UPDATE employees SET name='Fixture Lead' WHERE id=11;
      INSERT INTO permissions(id,key) VALUES(9,'planning.manage'),(10,'routes.assign.view'),(11,'planning.schedule.appear');
      INSERT INTO role_permission_grants(role_id,permission_id) VALUES(1,9),(1,10),(1,11);

      ALTER TABLE installed_devices ADD external_device_serial text, ADD external_device_name text;
      ALTER TABLE visit_tasks ADD device_id int;
      ALTER TABLE visit_scheduled_alerts ADD responsible_user_id int;
      ALTER TABLE field_visits ADD created_at timestamp DEFAULT now();
    `);
    browserApp.get('/fixture-fault-count/:id',async(req,res)=>{
      const count=await q(`SELECT
        (SELECT count(*)::int FROM service_request_problems WHERE open_task_id=$1) AS n,
        (SELECT count(*)::int FROM service_request_problems WHERE open_task_id=$1 AND status IN ('reported','confirmed')) AS unresolved,
        (SELECT count(*)::int FROM emergency_installments WHERE open_task_id=$1) AS installments,
        (SELECT count(*)::int FROM visit_task_results r JOIN visit_tasks v ON v.id=r.visit_task_id WHERE v.source_open_task_id=$1) AS results`,[req.params.id]);
      res.json(count.rows[0]);
    });
    browserApp.get('/fixture/:id',async(req,res)=>{
      const {rows}=await q(`SELECT f.id::int,f.status,c.name client_name,
        json_agg(json_build_object('id',v.id,'source_open_task_id',v.source_open_task_id,
        'task_type',v.task_type,'status',v.status,'result_id',r.id)) tasks
        FROM field_visits f JOIN clients c ON c.id=f.client_id JOIN visit_tasks v ON v.field_visit_id=f.id
        LEFT JOIN visit_task_results r ON r.visit_task_id=v.id AND r.reverted_at IS NULL
        WHERE f.id=$1 AND f.id IN (16,17) GROUP BY f.id,c.name`,[req.params.id]);
      res.json(rows[0]);
    });
    const browserServer=browserApp.listen(0,'127.0.0.1');
    t.after(()=>browserServer.close());
    await new Promise(resolve=>browserServer.once('listening',resolve));
    const {spawn}=await import('node:child_process');
    const runBrowser=async(phase:string)=>{
    const child=spawn(process.execPath,['packages/web/maintenanceApproval.browser.cjs'],{
      env:{...process.env,FIXTURE_PHASE:phase,FIXTURE_PASSWORD:pass,FIXTURE_PORT:String((browserServer.address() as any).port)},stdio:'inherit'
    });
    assert.equal(await new Promise((resolve,reject)=>{
      child.once('error',reject);
      child.once('exit',resolve);
    }),0);
    };
    await runBrowser('schedule');
    const team=(await q("SELECT teams FROM day_schedules WHERE date='2035-05-01'")).rows[0].teams[0];
    assert.equal(team.key,'team_0');
    assert.deepEqual(team.members.lead045,[11]);
    // DEF-044 list generation stays outside this fixture.
    await q(`
      INSERT INTO route_assignments VALUES('2035-05-01_team_0');
      INSERT INTO telemarketing_task_lists VALUES('fixture',1,'team_0','2035-05-01','open');
      INSERT INTO contact_targets(id,team_key,date,branch_id,target_type,target_id,status)
        VALUES(31,'team_0','2035-05-01',1,'client',3,'queued'),(41,'team_0','2035-05-01',1,'client',4,'queued');
      INSERT INTO telemarketing_task_list_items VALUES
        ('i10','fixture','client',3,31,10,'A','pending',null),('i11','fixture','client',4,41,11,'B','pending',null);
    `);
    await q(`
      ALTER TABLE service_requests ADD beneficiary_client_id int;
      CREATE TABLE service_request_audit_log(service_request_id int,event_type text,event_payload jsonb,actor_user_id int,actor_role text,note text);
      INSERT INTO service_requests(id,linked_open_task_id,status,beneficiary_client_id) VALUES(45,10,'promoted',3),(46,11,'promoted',4);
      UPDATE open_tasks SET source_service_request_id=CASE id WHEN 10 THEN 45 ELSE 46 END WHERE id IN (10,11);
      INSERT INTO service_request_problems(open_task_id,service_request_id,installed_device_id,problem_type_id,details,status,added_during_phase,created_by_user_id,creator_role_snapshot) SELECT id,source_service_request_id,device_id,45,'Existing fault',CASE WHEN id=10 THEN 'reported' ELSE 'confirmed' END,'intake',1,'operator' FROM open_tasks WHERE id IN (10,11);
    `);
    await runBrowser('visits');
    const browserReceipts=(await q("SELECT open_task_id,snapshot FROM result_receipts WHERE open_task_id IN (10,11) AND voided_at IS NULL ORDER BY open_task_id")).rows;
    assert.equal(browserReceipts.length,2,'each approved browser result issues exactly one receipt');
    assert.deepEqual(browserReceipts.map(r=>[r.open_task_id,r.snapshot.financial.due,r.snapshot.financial.paid]),[[10,210000,0],[11,180000,0]]);
    assert.ok(browserReceipts.every(r=>r.snapshot.installments.length>0&&r.snapshot.closingEmployee));
    assert.equal(browserReceipts[1].snapshot.parts.length,1);
    console.log('PASS browser receipts: emergency/periodic, zero paid, separate installments, closer and parts');
    const savedFaults = await q("SELECT open_task_id,details,status,resolution_visit_task_id,no_resolve_reason,resolution_notes FROM service_request_problems ORDER BY open_task_id,details");
    assert.deepEqual(savedFaults.rows.map((r:any)=>[r.open_task_id,r.details,r.status,Number(r.resolution_visit_task_id),r.no_resolve_reason,r.resolution_notes]),
      [[10,'Draft A','resolved',106,null,'repair Draft A'],[10,'Draft B','resolved',106,null,'repair Draft B'],[10,'Existing fault','resolved',106,null,'repair Existing fault'],[11,'Draft A','resolved',107,null,'repair Draft A'],[11,'Draft B','resolved',107,null,'repair Draft B'],[11,'Draft C','resolved',107,null,'repair Draft C'],[11,'Draft D','resolved',107,null,'repair Draft D'],[11,'Existing fault','resolved',107,null,'repair Existing fault']]);
    assert.equal((await q("SELECT * FROM service_request_audit_log WHERE event_type='problem_added'")).rowCount,6);
    const periodicPlan=await q("SELECT amount_syp,confirmed FROM emergency_installments WHERE open_task_id=11");
    assert.ok(periodicPlan.rows.every(i=>i.confirmed));
    assert.equal(periodicPlan.rows.reduce((sum,i)=>sum+Number(i.amount_syp),0),180000);
    assert.equal((await q("SELECT * FROM visit_task_results WHERE visit_task_id=107 AND reverted_at IS NULL")).rowCount,1);
    console.log('PASS distinct persisted field discoveries and confirmed periodic installment plan');
    assert.equal((await q("SELECT * FROM contact_targets WHERE status='closed' AND closing_reason='booked' AND first_contacted_by_hr_user_id=1")).rowCount,2);
    assert.equal((await q("SELECT * FROM field_visits f JOIN telemarketing_call_logs l ON l.id=f.booking_call_log_id AND l.entity_id=f.client_id JOIN customer_call_logs c ON c.customer_id=f.client_id AND c.caller_id=l.called_by AND c.outcome=l.outcome JOIN call_task_links k ON k.call_id=c.id AND k.is_primary JOIN visit_tasks v ON v.field_visit_id=f.id AND v.source_open_task_id=k.task_id WHERE f.id IN (16,17)")).rowCount,2);
    assert.equal((await q("SELECT * FROM visit_geo_logs WHERE visit_id IN (16,17) AND NOT location_missing")).rowCount,2);
  } else {
    await q(`
      INSERT INTO field_visits VALUES(16,3,1,'in_progress'),(17,4,1,'in_progress');
      INSERT INTO visit_tasks VALUES(106,10,16,'emergency_maintenance','pending'),(107,11,17,'periodic_maintenance','pending');
    `);
    for(const [index,finalDecision] of ['resolved','performed'].entries()){
      if(index===1){
        assert.equal((await post({...draft,costs:{finalDecision}},7)).status,400);
        await q("INSERT INTO service_agreements(id,installed_device_id,status,customer_id,branch_id) VALUES(3,7,'active',4,1)");
      }
      if(!index) await q(`INSERT INTO service_request_problems(id,open_task_id,installed_device_id,problem_type_id,status,no_resolve_reason)
        VALUES(900,11,7,45,'deferred',null),(901,10,5,45,'unresolvable_field','needs_lab')`);
      // Neither task has a service request: the emergency's faults are kept on the task itself.
      const actions=index?draft.actions:{...draft.actions,
        newProblems:[{temporaryId:-1,installedDeviceId:5,problemTypeId:45,details:'Direct fault'},{temporaryId:-2,installedDeviceId:5,problemTypeId:45}],
        problemsStatusUpdates:[{problemId:-1,status:'resolved',repairedByEmployeeId:11},{problemId:-2,status:'deferred',reason:'awaiting_parts'},
          {problemId:901,status:'resolved',repairedByEmployeeId:11}]};
      if(!index){
        const wrongDevice={...actions,newProblems:[{installedDeviceId:7,problemTypeId:45}],problemsStatusUpdates:[]};
        assert.equal((await post({...draft,actions:wrongDevice,costs:{finalDecision,closingEmployeeId:80}},6)).status,400);
        // The deferred fault keeps the task from being done; nothing of the attempt is kept.
        const refused=await post({...draft,actions,costs:{finalDecision,closingEmployeeId:80}},6);
        assert.equal(refused.status,400);
        assert.match(refused.body.error,/الأعطال غير المحلولة/);
        assert.equal((await q('SELECT 1 FROM service_request_problems WHERE id<900')).rowCount,0);
        const covering=await post({...draft,actions:{...draft.actions,problemsStatusUpdates:[{problemId:901,status:'resolved',repairedByEmployeeId:11}]},
          costs:{finalDecision,closingEmployeeId:80,coveredPeriodicTaskId:11}},6);
        assert.equal(covering.status,400);
        assert.match(covering.body.error,/الدورية منجزة/);
      } else {
        const refused=await post({...draft,costs:{finalDecision,closingEmployeeId:81}},7);
        assert.equal(refused.status,400);
        assert.match(refused.body.error,/نُفذت جزئياً/);
        await q("UPDATE service_request_problems SET status='cancelled' WHERE id=900");
      }
      // Closing with a fault left needs the customer's final refusal.
      const costs=index?{finalDecision,closingEmployeeId:81}
        :{finalDecision:'needs_followup',refuseRemainder:true,closingNotes:'declined the rest',closingEmployeeId:80};
      const response=await post({...draft,actions,costs},index+6);
      if(!index){
        const faults=(await q("SELECT open_task_id,service_request_id,status,resolution_visit_task_id,no_resolve_reason FROM service_request_problems WHERE open_task_id=10 ORDER BY id")).rows;
        assert.deepEqual(faults.map(f=>[f.open_task_id,f.service_request_id,f.status,f.resolution_visit_task_id,f.no_resolve_reason]),
          [[10,null,'resolved',106,null],[10,null,'deferred',null,'awaiting_parts'],[10,null,'resolved',106,null]],JSON.stringify(response));
        assert.equal((await q("SELECT 1 FROM task_activity_log WHERE task_id=10 AND context='maintenance_fault' AND new_value LIKE '%العطل #%'")).rowCount,5);
      }
      assert.equal(response.status,200,JSON.stringify(response));
    }
  }
  assert.equal((await q("SELECT id FROM open_tasks WHERE id IN (10,11) AND status='completed'")).rowCount,2);
  const closers = await q(`SELECT c.closing_employee_id, c.recorded_by, r.closed_by
    FROM emergency_result_costs c JOIN visit_tasks vt ON vt.source_open_task_id=c.open_task_id
    JOIN visit_task_results r ON r.visit_task_id=vt.id
    WHERE c.open_task_id IN (10,11) ORDER BY c.open_task_id`);
  assert.deepEqual(closers.rows.map((row:any)=>[Number(row.closing_employee_id),Number(row.recorded_by),Number(row.closed_by)]),
    [[80,1,1],[process.env.DEF045_BROWSER==='1'?85:81,1,1]]);

  // S14. The generated next task and the original visit share one audit operation.
  const childTask=(await q("SELECT id FROM open_tasks WHERE source_context_type='periodic_result' AND source_context_id=11")).rows[0];
  assert.ok(childTask);
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=17");
  if(process.env.DEF045_BROWSER==='1'){
    // DEF-045 preserves the blocker for changed problem records. The
    // unlinked periodic fixture exercises the successful S14 reversal below.
    await assert.rejects(()=>tx((db:any)=>revertVisitTaskResult(db,17,107,'periodic correction',1,()=>true)),/تغيّر سجل الأعطال/);
  } else {
    await tx((db:any)=>revertVisitTaskResult(db,17,107,'periodic correction',1,()=>true));
  const affected=await q(`SELECT a.task_id,ot.status FROM task_activity_log a
    JOIN open_tasks ot ON ot.id=a.task_id
    JOIN visit_task_results r ON r.revert_operation_id=a.reference_id
    WHERE a.context='result_revert' AND r.visit_task_id=107 ORDER BY a.task_id`);
  assert.deepEqual(affected.rows.map(r=>Number(r.task_id)),[11,Number(childTask.id)]);
  assert.equal(affected.rows[1].status,'cancelled');
  }
  // Three attempts, different readings and fees. The last one closes by explicit refusal.
  await q(`
    INSERT INTO open_tasks(id,task_type,client_id,device_id,status,branch_id)
      VALUES(12,'emergency_maintenance',3,5,'in_execution',1);
    INSERT INTO system_lists(id,value,category,is_active) VALUES(99,'other','part_no_retrieval_reason',true),(98,'declined','part_customer_refusal_reason',true);
  `);
  for(let n=8;n<=10;n++){
    await q("INSERT INTO field_visits(id,client_id,branch_id,status) VALUES($1,3,1,'in_progress')",[10+n]);
    await q("INSERT INTO visit_tasks(id,source_open_task_id,field_visit_id,task_type,status) VALUES($1,12,$2,'emergency_maintenance','pending')",[100+n,10+n]);
    await q("UPDATE open_tasks SET status='in_execution' WHERE id=12");
    const fees=(n-7)*10000;
    const paid={...draft,preState:{...draft.preState,waterSourceTds:n},
      costs:{...draft.costs,transportFee:fees,paymentType:'cash',refuseRemainder:n===10,closingNotes:n===10?'declined rest':null},
      entries:n===10?[{amountValue:1,currency:'usd',method:'cash'},{amountValue:10000,currency:'syp',method:'cash'}]
        :[{amountValue:fees,currency:'syp',method:'cash'}]};
    if(n===8){
      const other={...delivery,executionStatus:'replaced',oldPart:'left',noRetrievalReasonId:99};
      assert.equal((await post({...paid,parts:[other]},n,12)).status,400);
      assert.equal((await post({...paid,parts:[delivery],entries:[{amountValue:99999,currency:'syp',method:'cash'}]},n,12)).status,400);
      assert.equal((await q('SELECT * FROM emergency_result_parts WHERE open_task_id=12')).rowCount,0);
    }
    const replacement={...delivery,executionStatus:'replaced',unitPrice:0};
    const parts=n===8?[
      {...replacement,oldPart:'taken',quantity:1},
      {...replacement,oldPart:'left',quantity:2,noRetrievalReasonId:99,noRetrievalReasonText:'customer kept two'},
      {...delivery,executionStatus:'not_replaced_customer_refused',customerDecision:'refused',customerRefusalReasonId:98},
    ]:[];
    const accepted=await post({...paid,parts},n,12);
    assert.equal(accepted.status,200,JSON.stringify(accepted));
    assert.equal((await q('SELECT status FROM open_tasks WHERE id=12')).rows[0].status,n===10?'completed':'needs_follow_up');
    await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=$1",[10+n]);
  }
  assert.equal(Number((await q('SELECT sum(quantity) n FROM device_installed_parts WHERE open_task_id=12')).rows[0].n),3);
  assert.deepEqual((await q("SELECT retrieved,quantity FROM emergency_result_parts WHERE open_task_id=12 AND execution_status='replaced' ORDER BY id")).rows,
    [{retrieved:true,quantity:1},{retrieved:false,quantity:2}]);
  const cumulative=await q('SELECT * FROM emergency_result_costs WHERE open_task_id=12');
  assert.equal(cumulative.rowCount,1);
  assert.equal(Number(cumulative.rows[0].total_cost),60000);
  assert.equal(Number(cumulative.rows[0].collected_amount),60000);
  const receipts=await q('SELECT * FROM emergency_payment_entries WHERE costs_id=$1 ORDER BY id',[cumulative.rows[0].id]);
  assert.equal(receipts.rowCount,4);
  assert.equal(Number(receipts.rows[2].exchange_rate),20000);
  assert.equal(receipts.rows[2].currency,'usd');
  assert.equal(receipts.rows[3].currency,'syp');
  const readings=await q('SELECT water_source_tds FROM device_technical_states WHERE open_task_id=12 AND water_source_tds IS NOT NULL ORDER BY id');
  assert.deepEqual(readings.rows.map(x=>Number(x.water_source_tds)),[8,9,10]);

  // Both attempts target the last unit from a single delivery.
  await q(`
    INSERT INTO open_tasks(id,task_type,client_id,device_id,status,branch_id)
      VALUES(13,'emergency_maintenance',1,2,'in_execution',1),(14,'emergency_maintenance',1,3,'in_execution',1);
    INSERT INTO field_visits(id,client_id,branch_id,status) VALUES(21,1,1,'in_progress'),(22,1,1,'in_progress');
    INSERT INTO visit_tasks(id,source_open_task_id,field_visit_id,task_type,status)
      VALUES(111,13,21,'emergency_maintenance','pending'),(112,14,22,'emergency_maintenance','pending');
  `);
  const competing=await Promise.all([post(use,11,13),post(use,12,14)]);
  assert.deepEqual(competing.map(r=>r.status).sort(),[200,409],JSON.stringify(competing));
  assert.equal((await deliveryBalances(pool,13,false)).length,0);
  assert.equal((await q('SELECT * FROM emergency_result_parts WHERE open_task_id IN (13,14)')).rowCount,1);
  // Contract accessories and parts handed over at installation (BR-7).
  scope='ADMIN';extraGrants=[];
  await q(`
   INSERT INTO clients(id,name) VALUES(30,'Stock owner');
   INSERT INTO contracts(id,customer_id,status,contract_number,contract_date) VALUES(300,30,'active','S-300','2026-01-01');
   INSERT INTO installed_devices(id,customer_id,device_model_id,status,contract_id) VALUES(30,30,9,'active',300);
   INSERT INTO spare_parts(id,compatible_device_ids,name,code,is_active,maintenance_type)
     VALUES(31,'[]','Stock accessory','S31',false,'Accessory'),(32,'[]','Other device part','S32',true,'Accessory');
   INSERT INTO contract_line_items(contract_id,item_type,spare_part_id,quantity) VALUES(300,'accessory',31,1);
   INSERT INTO contracts(id,customer_id,status,contract_number) VALUES(301,30,'active','S-301');
   INSERT INTO contract_line_items(contract_id,item_type,spare_part_id,quantity) VALUES(301,'accessory',32,1);
   INSERT INTO open_tasks(id,task_type,client_id,device_id,status,branch_id)
     VALUES(400,'emergency_maintenance',30,30,'in_execution',1),(401,'device_installation',30,30,'completed',1);
   INSERT INTO field_visits(id,client_id,branch_id,status,completed_at) VALUES(50,30,1,'in_progress',NULL),(49,30,1,'closed','2026-01-02');
   INSERT INTO visit_tasks(id,source_open_task_id,field_visit_id,task_type,status)
     VALUES(140,400,50,'emergency_maintenance','pending'),(141,401,49,'device_installation','completed');
  `);
  const {rows:[installation]}=await q("INSERT INTO visit_task_results(visit_task_id,final_decision,closed_at,created_at) VALUES(141,'done','2026-01-02','2026-01-02') RETURNING id");
  await q("INSERT INTO visit_task_device_installation_results VALUES($1,'installed_successfully',$2::jsonb)",[installation.id,JSON.stringify([
    {source:'company_stock',placement_state:'customer_stock',spare_part_id:31,part_name:'Stock accessory',quantity:2}])]);
  const {mountableCustomerParts,listCustomerPartsStock,customerStockShortage}=await import('../services/customerPartsStock.js');
  const offered=async()=>(await mountableCustomerParts(pool,400,false)).map(r=>[r.sparePartId,Number(r.remaining),r.fromCustomerStock===true]);
  const held=async()=>Number((await listCustomerPartsStock(pool,30)).find(r=>r.item_id===31)?.quantity_available??0);
  assert.deepEqual(await offered(),[[31,3,true]],'only the part that came with this device');
  const fromStock={sparePartId:31,partNameSnapshot:'typed name',quantity:1,unitPrice:0,oldPart:'none',executionStatus:'replaced',customerDecision:'approved',fromCustomerStock:true};
  const mount=(parts:any[])=>post({...draft,parts},40,400);
  assert.equal((await mount([{...fromStock,unitPrice:5}])).status,400,'never charged');
  assert.equal((await mount([fromStock,fromStock,fromStock,fromStock])).status,409,'more than the customer holds');
  assert.equal((await mount([{...fromStock,sparePartId:32}])).status,409,'a part of another device');
  assert.equal(await held(),3);
  const mounted=await mount([fromStock,fromStock]);
  assert.equal(mounted.status,200,JSON.stringify(mounted));
  assert.equal(await held(),1);
  assert.deepEqual(await offered(),[[31,1,true]]);
  const stockReceipt=(await q('SELECT snapshot FROM result_receipts WHERE visit_task_result_id=$1',[mounted.body.resultId])).rows[0].snapshot;
  assert.deepEqual(stockReceipt.parts.map((p:any)=>[p.name,p.action,p.amount]),Array(2).fill(['Stock accessory','تركيب من مخزون الزبون',0]));
  assert.equal(await customerStockShortage(pool,30),0);
  await q('UPDATE visit_task_results SET reverted_at=now() WHERE id=$1',[installation.id]);
  assert.equal(await customerStockShortage(pool,30),1,'undoing the installation would leave a mounted part without a source');
  await q('UPDATE visit_task_results SET reverted_at=NULL WHERE id=$1',[installation.id]);
  await q("UPDATE field_visits SET status='completed',completed_at=now() WHERE id=50");
  await tx((db:any)=>revertVisitTaskResult(db,50,140,'test',1,()=>true));
  assert.equal(await held(),3,'a revert puts them back');
});

// F17: no collection task and no balance flags. Only the linked office receipt proves payment.
async function verifyPaidInstallmentProtection(db:import('pg').PoolClient,due:any,resultId:number){
  const {correctTaskResult}=await import('../services/resultCorrection.js');
  const {revertVisitTaskResult}=await import('../services/visitResultRevert.js');
  const state=async()=> (await db.query(`SELECT
    (SELECT jsonb_agg(i ORDER BY id) FROM emergency_installments i) installments,
    (SELECT jsonb_agg(e ORDER BY id) FROM emergency_payment_entries e) payments,
    (SELECT jsonb_agg(m ORDER BY id) FROM financial_movements m) ledger,
    (SELECT jsonb_agg(r ORDER BY id) FROM visit_task_results r) results,
    (SELECT jsonb_agg(j ORDER BY id) FROM task_result_effects j) journal`)).rows[0];
  const amount=Number(due.amount_syp);
  assert.equal(amount,80000);
  assert.equal((await db.query('SELECT id FROM open_tasks WHERE maintenance_installment_id=$1',[due.id])).rowCount,0);
  for(const paid of [1000,amount]){
    await db.query('SAVEPOINT paid_installment');
    const entry=await db.query(`INSERT INTO emergency_payment_entries(costs_id,installment_id,method,amount_value,amount_syp)
      VALUES($1,$2,'cash',$3,$3) RETURNING id`,[due.costs_id,due.id,paid]);
    await db.query(`INSERT INTO financial_movements(client_id,kind,amount_syp,source_type,source_id,source_ref_id)
      VALUES(2,'payment',$1,'maintenance_installment_payment',7,$2)`,[paid,entry.rows[0].id]);
    const prior=await state();
    for(const key of ['installments.amount_syp','installments.due_date','costs.total_cost']){
      await assert.rejects(()=>correctTaskResult(db,{openTaskId:7,resultId,userId:1,reason:'paid installment',
        changes:{[key]:key.endsWith('date')?'2032-01-01':'500'},
        authorizer:{maintenance:async()=>true,visit:()=>true,office:()=>false}}),/محمي/);
    }
    await assert.rejects(()=>revertVisitTaskResult(db,13,103,'paid installment',1,()=>true),/قبض/);
    assert.deepEqual(await state(),prior);
    await db.query('ROLLBACK TO SAVEPOINT paid_installment');
    await db.query('RELEASE SAVEPOINT paid_installment');
  }
  console.log('PASS F17 linked office receipts, partial and full');
}
