import assert from 'node:assert/strict';
import test from 'node:test';
const url=process.env.RECEIPTS_FULL_TEST_URL;
test('receipts against fully migrated disposable PostgreSQL',{skip:!url},async()=>{
 assert.equal(url,'postgresql://receipt_test@127.0.0.1:56446/receipts_test');
 process.env.DATABASE_URL=url;
 const {default:pool}=await import('../db.js');
 const {issueOfficeMovementReceipt,issueActivationPaymentReceipts,issueTaskResultReceipt}=await import('./resultReceipts.js');
 const {syncServiceAgreementMovements,recordServiceAgreementPaymentMovement,reverseServiceAgreementPaymentMovement}=await import('./financialMovements.js');
 const db=await pool.connect();
 try{
  assert.equal((await db.query('SELECT current_database() db')).rows[0].db,'receipts_test');
  await db.query('BEGIN');
  const q=(sql:string,p:any[]=[])=>db.query(sql,p);
  const one=async(sql:string,p:any[]=[])=>Number((await q(sql,p)).rows[0].id);
  const branch=await one("INSERT INTO branches(name) VALUES('Synthetic receipt branch') RETURNING id");
  const customer=await one("INSERT INTO clients(name,mobile,branch_id) VALUES('Synthetic customer','0900000000',$1) RETURNING id",[branch]);
  const agreement=await one("INSERT INTO service_agreements(customer_id,customer_name,branch_id,agreement_date,fee_syp,status,external_device_serial) VALUES($1,'Synthetic customer',$2,CURRENT_DATE,100000,'draft','SYN-123') RETURNING id",[customer,branch]);
  const payment=async(amount:number)=>one("INSERT INTO service_agreement_payments(agreement_id,method,currency,amount_value,amount_syp,entry_type) VALUES($1,'cash','SYP',$2,$2,'collection') RETURNING id",[agreement,amount]);
  const p1=await payment(20000),p2=await payment(30000);
  await syncServiceAgreementMovements(db,agreement,null);
  assert.deepEqual(await issueActivationPaymentReceipts(db,'service_agreement_payment',agreement),[]);
  await q("UPDATE service_agreements SET status='active',activated_at=clock_timestamp() WHERE id=$1",[agreement]);
  await syncServiceAgreementMovements(db,agreement,null);
  const n=await issueActivationPaymentReceipts(db,'service_agreement_payment',agreement);
  assert.equal(n.length,2);
  assert.deepEqual(await issueActivationPaymentReceipts(db,'service_agreement_payment',agreement),n);
  const docs=(await q('SELECT * FROM result_receipts WHERE id=ANY($1::bigint[]) ORDER BY id',[n])).rows;
  assert.equal(docs[0].snapshot.financial.due,100000);
  assert.equal(docs[0].snapshot.financial.remaining,80000);
  assert.equal(docs[1].snapshot.financial.remaining,50000);
  assert.deepEqual(docs[1].snapshot.deviceSerialNumbers,['SYN-123']);
  assert.equal((await q('SELECT count(*) n FROM financial_movements WHERE client_id=$1',[customer])).rows[0].n,'3');
  const p3=await payment(10000),m3=await recordServiceAgreementPaymentMovement(db,p3,null);
  const doc3=await issueOfficeMovementReceipt(db,m3,'cash');
  assert.ok(doc3);
  assert.equal(await issueOfficeMovementReceipt(db,m3,'cash'),doc3);
  const snap3=(await q('SELECT snapshot FROM result_receipts WHERE id=$1',[doc3])).rows[0].snapshot;
  assert.equal(snap3.financial.remaining,40000);
  await reverseServiceAgreementPaymentMovement(db,p3,null);
  assert.ok((await q('SELECT voided_at FROM result_receipts WHERE id=$1',[doc3])).rows[0].voided_at);
  assert.deepEqual((await q('SELECT snapshot FROM result_receipts WHERE id=$1',[doc3])).rows[0].snapshot,snap3);
  // A pre-activation office ledger row must not receive a document, even on a later read.
  const legacy=await one("INSERT INTO financial_movements(client_id,occurred_at,kind,amount_syp,source_type,source_id,source_ref_id,description,occurred_branch_id,created_at) VALUES($1,now()-interval '2 days','payment',1,'service_agreement_payment',$2,$3,'old',$4,result_receipts_since()-interval '1 day') RETURNING id",[customer,agreement,999999,branch]);
  assert.equal(await issueOfficeMovementReceipt(db,legacy,'cash'),null);
  // The actual DB protects the immutable snapshot.
  await q('SAVEPOINT before_mutation');
  await assert.rejects(()=>q("UPDATE result_receipts SET snapshot='{}' WHERE id=$1",[n[0]]),/immutable/);
  await q('ROLLBACK TO before_mutation');
  await q('SAVEPOINT before_delete');
  await assert.rejects(()=>q('DELETE FROM result_receipts WHERE id=$1',[n[0]]),/cannot be deleted/);
  await q('ROLLBACK TO before_delete');
  // New task receipt with a real result/effect record on the actual schema.
  const task=await one("INSERT INTO open_tasks(client_id,branch_id,task_type,task_family,reason,status) VALUES($1,$2,'device_delivery','service','new_lead','open') RETURNING id",[customer,branch]);
  const old=await one("INSERT INTO visit_task_results(open_task_id,execution_channel,submission_key,final_decision,created_at) VALUES($1,'office',gen_random_uuid(),'delivered_successfully',result_receipts_since()-interval '1 day') RETURNING id",[task]);
  assert.equal(await issueTaskResultReceipt(db,old),null);
  // A different office task allows an independent newly approved result.
  const task2=await one("INSERT INTO open_tasks(client_id,branch_id,task_type,task_family,reason,status) VALUES($1,$2,'device_delivery','service','new_lead','open') RETURNING id",[customer,branch]);
  const result=await one("INSERT INTO visit_task_results(open_task_id,execution_channel,submission_key,final_decision) VALUES($1,'office',gen_random_uuid(),'delivered_successfully') RETURNING id",[task2]);
  await q("INSERT INTO visit_task_device_delivery_results(visit_task_result_id,outcome,serial_number) VALUES($1,'delivered_successfully','SYN-789')",[result]);
  await q("INSERT INTO task_result_effects(visit_task_result_id,effect_type,payload) VALUES($1,'device_delivery','{}')",[result]);
  const resultDoc=await issueTaskResultReceipt(db,result);assert.ok(resultDoc);
  assert.equal(await issueTaskResultReceipt(db,result),resultDoc);
  const snapshot=(await q('SELECT snapshot FROM result_receipts WHERE id=$1',[resultDoc])).rows[0].snapshot;
  assert.deepEqual(snapshot.deviceSerialNumbers,['SYN-789']);assert.equal(snapshot.parts[0].quantity,1);
 }finally{await db.query('ROLLBACK');db.release();await pool.end()}
});
