import assert from 'node:assert/strict';
import test from 'node:test';
import {receiptHtml,type ReceiptDocument} from './receiptHtml';
const base:ReceiptDocument={id:1,receiptNumber:'GG-00000001',issuedAt:'2026-12-23T05:10:00Z',voidedAt:null,replacesReceiptId:null,snapshot:{
 title:'وصل نتيجة صيانة',customer:'<script>alert(1)</script>',contract:'1025',device:null,branch:'دمشق',taskLabel:'صيانة',taskId:10,visitId:2,resultId:21,
 executedTeam:'فريق الصيانة',recordedBy:'موظف',closingEmployee:'موظف التسكير',date:'2026-12-23T05:00:00Z',parts:[],payments:[],
 installments:[{number:1,dueDate:'2027-01-23',amount:300000}],financial:{parts:null,transport:null,assembly:300000,discount:0,due:300000,paid:0,remaining:300000}}};
test('print is deterministic, escaped and distinguishes zero paid from future installments',()=>{
 const first=receiptHtml(base);const second=receiptHtml(base);assert.equal(first,second);
 assert.ok(first.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));assert.ok(!first.includes('<script>'));
 assert.ok(first.includes('المقبوض بهذه العملية'));assert.ok(first.includes('300,000'));assert.ok(first.includes('الأقساط التزامات مستقبلية'));
 assert.ok(first.includes('موظف التسكير'));assert.ok(first.includes('فريق الصيانة'));
});
test('voided and replacement links are visible on the immutable snapshot',()=>{
 const doc={...base,voidedAt:'2026-12-24',replacesReceiptNumber:'GG-00000000',snapshot:{...base.snapshot,originReceiptNumber:'GG-00000002'}};
 const html=receiptHtml(doc);assert.ok(html.includes('ملغى'));assert.ok(html.includes('GG-00000000'));assert.ok(html.includes('GG-00000002'));
});

test('device serial numbers are shown from the immutable snapshot and absent for older receipts',()=>{
 const single=receiptHtml({...base,snapshot:{...base.snapshot,deviceSerialNumbers:['GG-2026-0123']}});
 assert.ok(single.includes('GG-2026-0123'));
 const multiple=receiptHtml({...base,snapshot:{...base.snapshot,deviceSerialNumbers:['GG-1','GG-2<&']}});
 assert.ok(multiple.includes('GG-1 / GG-2&lt;&amp;'));
 assert.ok(!receiptHtml(base).includes('GG-2026-0123'));
});

test('a USD-linked collection prints its balance in USD and never a SYP balance that does not subtract',()=>{
 const html=receiptHtml({...base,snapshot:{...base.snapshot,installments:[],
  payments:[{amount:32000,method:'usd_cash',currency:'USD',originalAmount:2,exchangeRate:16000}],
  financial:{parts:null,transport:null,assembly:null,discount:null,due:58896,paid:32000,remaining:30896,remainingBefore:58896,installmentRef:'القسط رقم 9',
   usd:{before:4.21,settled:2,remaining:2.21,dayRate:16000,dueTodaySyp:67000}}}});
 for(const text of ['4.21','2.21','16,000','67,000','32,000','القسط رقم 9','نقداً'])assert.ok(html.includes(text),text);
 assert.ok(!html.includes('30,896'));assert.ok(!html.includes('58,896'));assert.ok(!html.includes('طريقة دفع أخرى'));
});
