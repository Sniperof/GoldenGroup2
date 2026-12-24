import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from 'pg';
import { activeDeviceDiscountPrice, sameStoredOfferPrice, validateNewOfferPrice, validateStoredOrNewOfferPrice, sameStoredAcceptedTerms } from './deviceOfferPricing.js';

test('standalone pre-offer HTTP rejects inconsistent discounts before storing rows', {skip:!process.env.DEF045_TEST_URL},async()=>{
  const url=process.env.DEF045_TEST_URL;
  assert.equal(url,'postgresql://def045@127.0.0.1:56445/postgres');
  const owner=new Client({connectionString:url});
  await owner.connect();
  const schema='offer_pricing_'+process.pid;
  let pool:import('pg').Pool|undefined;
  let server:import('node:http').Server|undefined;
  try {
    await owner.query('CREATE SCHEMA '+schema);
    await owner.query('SET search_path TO '+schema);
    await owner.query(`
      CREATE TABLE clients(id int PRIMARY KEY,branch_id int);
      CREATE TABLE client_assignments(client_id int,hr_user_id int);
      CREATE TABLE device_models(id int,base_price numeric,name text,name_ar text,is_active bool,deleted_at timestamptz);
      CREATE TABLE device_model_price_history(id int,device_model_id int,price numeric,effective_from timestamp,effective_to timestamp);
      CREATE TABLE device_discounts(id int,device_model_id int,percentage numeric,is_active bool,start_date date,end_date date);
      CREATE TABLE customer_device_pre_offers(id bigserial PRIMARY KEY,customer_id int,branch_id int,device_model_id int,offer_type text,quantity int,total_amount numeric,first_payment_amount numeric,installment_months int,currency text,discount_percentage numeric,applied_device_discount_id int,closed_by_employee_id int,no_closing_reason text,response_state text,created_by int);
      INSERT INTO clients VALUES(1,1);
      INSERT INTO device_models VALUES(45,1000000,'Fixture','Fixture',true,NULL);
      INSERT INTO device_discounts VALUES(91,45,20,true,current_date-1,current_date+1);
    `);
    process.env.DATABASE_URL=url;
    process.env.PGOPTIONS='-c search_path='+schema;
    pool=(await import('../db.js')).default;
    const {default:router}=await import('../routes/customerPreOffers.js');
    const {default:express}=await import('express');
    const app=express();
    app.use(express.json());
    app.use((req,res,next)=>{
      (req as any).authContext={userId:1,roleId:null,isSuperAdmin:true,grants:[],allowedBranchIds:[1],actingBranchId:1};
      next();
    });
    const route=router.stack.find((layer:any)=>layer.route?.path==='/:id/pre-offers' && layer.route.methods.post).route;
    app.post('/api/customers/:id/pre-offers',route.stack.at(-1).handle);
    server=app.listen(0,'127.0.0.1');
    await new Promise<void>(resolve=>server!.once('listening',resolve));
    const post=async(offers:any[])=>fetch('http://127.0.0.1:'+(server!.address() as any).port+'/api/customers/1/pre-offers',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({branchId:1,offers})});
    const cash={deviceModelId:45,offerType:'cash',quantity:1,totalAmount:800000,discountPercentage:20,appliedDeviceDiscountId:91,closedByEmployeeId:11};
    const installment={...cash,offerType:'installment',firstPaymentAmount:200000,installmentMonths:6};
    const rejected=await post([cash,{...installment,totalAmount:1000000}]);
    assert.equal(rejected.status,400,await rejected.text());
    assert.equal((await owner.query('SELECT * FROM customer_device_pre_offers')).rowCount,0);
    const saved=await post([cash,installment]);
    assert.equal(saved.status,200,await saved.text());
    const {rows}=await owner.query('SELECT offer_type,total_amount::int,discount_percentage::int,applied_device_discount_id,first_payment_amount::int,installment_months FROM customer_device_pre_offers ORDER BY id');
    assert.deepEqual(rows,[{offer_type:'cash',total_amount:800000,discount_percentage:20,applied_device_discount_id:91,first_payment_amount:null,installment_months:null},{offer_type:'installment',total_amount:800000,discount_percentage:20,applied_device_discount_id:91,first_payment_amount:200000,installment_months:6}]);
  } finally {
    if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
    if(pool)await pool.end();
    await owner.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await owner.end();
  }
});


test('isolated DB validates catalog discounts, accepted history and linked invoice totals', {skip:!process.env.DEF045_TEST_URL},async()=>{
  const url=process.env.DEF045_TEST_URL;
  assert.equal(url,'postgresql://def045@127.0.0.1:56445/postgres');
  const db=new Client({connectionString:url});
  await db.connect();
  try {
    const {rows:[target]}=await db.query("SELECT inet_server_addr()::text addr,inet_server_port() port");
    assert.equal(target.addr,'127.0.0.1/32');
    assert.equal(target.port,56445);
    await db.query('BEGIN');
    await db.query(`
      CREATE TEMP TABLE device_models(id int,base_price numeric);
      CREATE TEMP TABLE device_model_price_history(id int,device_model_id int,price numeric,effective_from timestamp,effective_to timestamp);
      CREATE TEMP TABLE device_discounts(id int,device_model_id int,percentage numeric,is_active bool,start_date date,end_date date);
      CREATE TEMP TABLE customer_device_pre_offers(id int,customer_id int,response_state text);
      CREATE TEMP TABLE open_tasks(id int,client_id int);
      CREATE TEMP TABLE open_task_pre_offers(id int,open_task_id int,device_model_id int,applied_device_discount_id int,discount_percentage numeric,total_amount numeric,source_customer_pre_offer_id int,offer_type text,first_payment_amount numeric,installment_months int);
      INSERT INTO device_models VALUES(45,1200000),(46,1000000);
      INSERT INTO device_model_price_history VALUES(1,45,1000000,now()-interval '10 days',NULL);
      INSERT INTO device_discounts VALUES(91,45,20,true,current_date-1,current_date+1),(92,45,10,true,current_date-1,current_date+1),(93,46,20,true,current_date-1,current_date+1),(94,45,20,false,current_date-1,current_date+1);
      INSERT INTO customer_device_pre_offers VALUES(601,1,'accepted');
      INSERT INTO open_tasks VALUES(300,1);
      INSERT INTO open_task_pre_offers VALUES(501,300,45,91,20,800000,601,'installment',200000,6);
    `);
    const quote={deviceModelId:45,discountId:91,discountPercentage:20,netPrice:800000};
    assert.equal(await validateNewOfferPrice(db,quote),null);
    assert.ok(await validateNewOfferPrice(db,{...quote,offerType:'installment',firstPaymentAmount:900000}));
    assert.ok(await validateNewOfferPrice(db,{...quote,netPrice:1000000}));
    assert.ok(await validateNewOfferPrice(db,{...quote,netPrice:640000}));
    assert.ok(await validateNewOfferPrice(db,{...quote,discountId:93}));
    assert.ok(await validateNewOfferPrice(db,{...quote,discountId:94}));
    assert.ok(await validateNewOfferPrice(db,{...quote,discountId:null}));
    assert.equal(await validateNewOfferPrice(db,{...quote,discountId:92,discountPercentage:10,netPrice:900000}),null);
    assert.equal(await validateNewOfferPrice(db,{...quote,discountId:null,discountPercentage:null,netPrice:1000000}),null);
    const {rows:[stored]}=await db.query('SELECT * FROM open_task_pre_offers WHERE id=501');
    assert.ok(sameStoredOfferPrice(quote,stored));
    const historical={...stored,created_at:new Date(Date.now()-86400000),updated_at:new Date(Date.now()-86400000),
      offer_type:'installment',quantity:1,first_payment_amount:200000,installment_months:6,currency:'SYP'};
    const terms={...quote,offerType:'installment',quantity:1,firstPaymentAmount:200000,installmentMonths:6,currency:'SYP'};
    assert.ok(sameStoredAcceptedTerms(terms,historical));
    assert.equal(sameStoredAcceptedTerms({...terms,firstPaymentAmount:300000},historical),false);
    await db.query("UPDATE device_model_price_history SET effective_to=now()-interval '1 hour'; INSERT INTO device_model_price_history VALUES(2,45,2000000,now()-interval '1 hour',NULL); UPDATE device_discounts SET is_active=false WHERE id=91");
    assert.equal(await validateStoredOrNewOfferPrice(db,terms,historical),null);
    assert.ok(await validateStoredOrNewOfferPrice(db,{...terms,netPrice:1000000},{...historical,total_amount:1000000}));
    assert.equal(await activeDeviceDiscountPrice(db,45,91),null);
    assert.ok(await validateNewOfferPrice(db,quote));
    assert.equal((await db.query('SELECT total_amount FROM open_task_pre_offers')).rows[0].total_amount,'800000');
    const {loadOfferTerms, assertContractMatchesOffer, buildOfferSchedule, assertSigningTotal, bindDraftToOfferTerms, normalizeLineItems} = await import('./contractOfferLock.js');
    const lockedTerms=await loadOfferTerms(db as any,501,1,300);
    assert.equal(lockedTerms.totalAmount,800000);assert.equal(lockedTerms.appliedDeviceDiscountId,91);
    const contractDate='2026-12-23';
    const installments=buildOfferSchedule(lockedTerms,contractDate);
    assert.deepEqual(installments.map(r=>r.amountSyp),Array(6).fill(100000));
    const input={sourceTaskOfferId:501,deviceModelId:45,discountId:91,appliedDeviceDiscountId:91,
      basePrice:1000000,finalPrice:800000,saleSubtype:'definitive',paymentType:'installment',contractDate,installments,
      lineItems:[{itemType:'device',quantity:1,unitPrice:800000,totalPrice:800000}],installmentsCount:6};
    assert.doesNotThrow(()=>assertContractMatchesOffer(input,lockedTerms));
    assert.doesNotThrow(()=>assertSigningTotal([{amountSyp:200000}],lockedTerms.firstPaymentAmount));
    assert.throws(()=>assertContractMatchesOffer({...input,finalPrice:1000000},lockedTerms));
    assert.throws(()=>assertContractMatchesOffer({...input,finalPrice:640000},lockedTerms));
    const bound=bindDraftToOfferTerms({...input,serialNumber:'SYNTH-2'}, {...input,deviceModelName:'Fixture',downPayment:200000}, normalizeLineItems(input.lineItems));
    assert.equal(bound.serialNumber,'SYNTH-2');assert.equal(bound.finalPrice,800000);assert.equal(bound.lineItems,undefined);
    await db.query("UPDATE open_task_pre_offers SET offer_type='cash',first_payment_amount=NULL,installment_months=NULL WHERE id=501");
    const cash=await loadOfferTerms(db as any,501,1,300);
    assert.doesNotThrow(()=>assertContractMatchesOffer({...input,paymentType:'cash',installments:[]},cash));
    assert.doesNotThrow(()=>assertSigningTotal([{amountSyp:800000}],cash.totalAmount));
  } finally { await db.query('ROLLBACK');await db.end(); }
});
