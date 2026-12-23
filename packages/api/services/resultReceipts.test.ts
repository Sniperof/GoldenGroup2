import assert from 'node:assert/strict';
import test from 'node:test';
import {projectMaintenance,projectInstallation,projectCollection,shouldIssue,issueTaskResultReceipt} from './resultReceipts.js';

test('a later maintenance attempt never repeats delivery, actual collection or prior installment',()=>{
 const p={detail:{total:150000,paid:50000,parts:50000,transport:20000,assembly:80000,discount:0,links:[{id:2,source:1}],installmentIds:[12]},after:{
 parts:[{id:1,visit_task_id:100,part_name_snapshot:'filter',quantity:1,execution_status:'delivered_to_customer_stock',line_total:50000},
 {id:2,visit_task_id:101,part_name_snapshot:'filter',quantity:1,execution_status:'replaced',line_total:50000},
 {id:3,visit_task_id:101,part_name_snapshot:'recommendation',quantity:1,execution_status:'not_replaced_unavailable',line_total:50000},
 {id:4,visit_task_id:101,part_name_snapshot:'new filter',quantity:2,execution_status:'delivered_to_customer_stock',line_total:50000}],
 paymentEntries:[{id:9,visit_task_result_id:1000,amount_syp:50000},{id:10,visit_task_result_id:1001,amount_syp:50000,method:'hand'},
 {id:11,visit_task_result_id:1001,amount_syp:50000,reverses_entry_id:9}],
 installments:[{id:11,confirmed:true,amount_syp:50000},{id:12,confirmed:true,amount_syp:100000,installment_number:2},{id:13,confirmed:false,amount_syp:65000}] }};
 const r=projectMaintenance(p,101,1001);
 assert.deepEqual(r.parts.map(x=>[x.name,x.action,x.amount]),[['filter','تركيب من مخزون الزبون',0],['new filter','تسليم',50000]]);
 assert.equal(r.payments.length,1);assert.equal(r.payments[0].amount,50000);
 assert.equal(r.installments.length,1);assert.equal(r.installments[0].sourceId,12);
 assert.deepEqual(r.financial,{parts:50000,transport:20000,assembly:80000,discount:0,due:150000,paid:50000,remaining:100000});
});
test('unpaid new charges issue a result receipt; no effects do not',()=>{
 const r=projectMaintenance({detail:{total:300000,paid:0,assembly:300000,installmentIds:[9]},after:{installments:[{id:9,confirmed:true,amount_syp:300000}]}},1,2);
 assert.equal(shouldIssue(r),true);assert.equal(r.financial?.paid,0);assert.equal(r.financial?.remaining,300000);
 assert.equal(shouldIssue(projectMaintenance({detail:{total:0,paid:0},after:{}},1,2)),false);
});
test('installation only prints successful execution and does not bill customer-stock parts',()=>{
 const parts=[{part_name:'stock',source:'customer_stock',placement_state:'installed',unit_price:999,quantity:1},
 {part_name:'untouched',source:'customer_stock',placement_state:'customer_stock',unit_price:999,quantity:1},
 {part_name:'new',source:'company_stock',placement_state:'customer_stock',unit_price:500,quantity:2}];
 const side={outcome:'installed_successfully',installation_parts:parts,installation_payment:{total_parts_amount:1000,total_paid_syp:0}};
 const r=projectInstallation(side);
 assert.equal(r.parts.length,2);
 assert.equal(r.parts[0].amount,0);assert.equal(r.parts[0].action,'تركيب من مخزون الزبون');
 assert.equal(r.parts[1].amount,1000);assert.equal(r.financial?.paid,0);
 assert.equal(shouldIssue(projectInstallation({...side,outcome:'installation_incomplete'})),false);
});
test('office collection uses actual cash not credited SYP and authoritative installment remaining',()=>{
 const r=projectCollection({amount_before_syp:100000,remaining_after_syp:60000,installment_id:5},[{amount_syp:40000,collected_syp:45000,amount_value:3,currency:'USD',exchange_rate:15000}]);
 assert.equal(r.financial?.paid,45000);assert.equal(r.financial?.remaining,60000);
 assert.equal(r.payments[0].amount,45000);assert.equal(r.payments[0].originalAmount,3);
 assert.equal(shouldIssue(projectCollection({amount_before_syp:100000,remaining_after_syp:100000},[])),false);
});
test('prospective gate and reprint do not perform a second write',async()=>{
 const calls:string[]=[];
 const old={query:async(sql:string)=>{calls.push(sql);return {rows:[]}}} as any;
 assert.equal(await issueTaskResultReceipt(old,1),null);
 assert.equal(calls.length,1);assert.match(calls[0],/r.created_at>=result_receipts_since/);
 const active={query:async(sql:string)=>{calls.push(sql);return {rows:sql.includes('FOR UPDATE OF r')?[{id:2}]:[{id:123}]}}} as any;
 assert.equal(await issueTaskResultReceipt(active,2),123);
 assert.equal(calls.some(s=>s.includes('INSERT INTO result_receipts')),false);
});
