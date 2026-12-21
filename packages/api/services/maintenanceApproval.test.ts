import {maintenanceNotesRequired} from '@golden-crm/shared';
import test from 'node:test';
import assert from 'node:assert/strict';
import {validateReading,readingKeys,validateAttempt} from './maintenanceApproval.js';
import {assertVisitEditable} from './visitResultRevert.js';

const complete=Object.fromEntries(readingKeys.map(k=>[k,k==='hasPressureRegulator'?false:0]));
for(const field of readingKeys){
  test('reading missing: '+field,()=>{
    const draft={...complete,[field]:null};
    assert.throws(()=>validateReading(draft),/الملاحظات/);
    validateReading({...draft,additionalNotes:'لم تتوفر القراءة'});
  });
}
test('zero and false are visible values, calculated efficiency is not required',()=>validateReading(complete));
test('whitespace is not an explanation',()=>assert.throws(()=>validateReading({additionalNotes:'  '})));
const attempt={costs:{finalDecision:'resolved'},preState:complete,postState:{additionalNotes:'جميع القراءات غير متاحة'}};
test('post requires its own explanation',()=>assert.throws(()=>validateAttempt({...attempt,postState:{}})));
test('pre requires its own explanation',()=>assert.throws(()=>validateAttempt({...attempt,preState:{}})));
const part={sparePartId:7,oldPart:'taken',customerDecision:'approved',executionStatus:'replaced',unitPrice:200,quantity:3,partNameSnapshot:'test'};
const withPart=(patch:Record<string,unknown>)=>validateAttempt({...attempt,parts:[{...part,...patch}]});
for(const [label,patch] of Object.entries({
  negative:{quantity:-1},fraction:{quantity:0.2},missing:{quantity:null},price:{unitPrice:-1},
  unproven:{executionStatus:'unknown'},refused:{customerDecision:'refused'},sourceCharged:{sourceDeliveryId:5},
  oldPartMissing:{oldPart:null},leftUnexplained:{oldPart:'left'},invalidSource:{sourceDeliveryId:-1}
})) test('reject part '+label,()=>assert.throws(()=>withPart(patch)));
for(const status of ['not_replaced_customer_refused','not_replaced_unavailable','not_replaced_technician_decision']){
 test('no charge for '+status,()=>assert.equal(withPart({executionStatus:status,customerDecision:'refused'}).pCost,0));
}
for(const oldPart of ['taken','none','left']){
 test('no extra charge for old part '+oldPart,()=>assert.equal(withPart({oldPart,noRetrievalReasonId:9}).pCost,600));
}
test('stock installation is free',()=>assert.equal(withPart({sourceDeliveryId:2,unitPrice:0}).pCost,0));
test('delivery charged once',()=>assert.equal(withPart({executionStatus:'delivered_to_customer_stock'}).pCost,600));
for(const finalDecision of ['cancelled','not_performed']){
 test(finalDecision+' discards draft work',()=>assert.deepEqual(validateAttempt({costs:{finalDecision},parts:[part]}).editableParts,[]));
 test(finalDecision+' refuses cash',()=>assert.throws(()=>validateAttempt({costs:{finalDecision},entries:[{method:'cash',amountValue:1,currency:'syp'}]})));
}
for(const costs of [{discountPercentage:101},{discountPercentage:1},{discountPercentage:-1},{transportFee:-1},{assemblyFee:-1},{paymentType:'installment'},{refuseRemainder:true},{pay1Amount:25}]){
 test('invalid finance or closure '+JSON.stringify(costs),()=>assert.throws(()=>validateAttempt({...attempt,costs:{...attempt.costs,...costs}})));
}
test('complete discount with reason',()=>void validateAttempt({...attempt,costs:{...attempt.costs,discountPercentage:100,discountReasonId:3}}));
test('partial completion with refusal must include explanation',()=>assert.throws(()=>validateAttempt({...attempt,costs:{finalDecision:'needs_followup',refuseRemainder:true}})));
test('completion stamp cannot bypass administrative close or expiry',()=>{
 const state={status:'completed',branchId:1,completedAt:'2026-01-01',windowEndsAt:'2026-01-03',windowOpen:true,editSessionId:null};
 assertVisitEditable(state);
 assert.throws(()=>assertVisitEditable({...state,status:'closed'}));
 assert.throws(()=>assertVisitEditable({...state,windowOpen:false}));
});

test('T05 only visible manual inputs count, and a request cannot hide a field',()=>{
  const visible=readingKeys.filter(key=>key!=='uvLamp');
  const reading={...complete,uvLamp:null,visible,hiddenFields:['uvLamp'],membraneEfficiency:null};
  assert.equal(maintenanceNotesRequired(reading,visible),false);
  assert.equal(maintenanceNotesRequired({...reading,tankTds:null},visible),true);
  assert.throws(()=>validateReading(reading),/الملاحظات/);
  validateReading({...reading,uvLamp:'working',internalDeviceNote:null});
});
