import assert from 'node:assert/strict';
import test from 'node:test';
import { validateNameNominationForm } from './nameNominationFormSchema.js';

const valid={requestType:'name_nomination',formVersion:'name_nomination.mobile.v2',requesterFirstName:'سارة',requesterPhone:'0999999999',names:[{
  firstName:'أحمد',lastName:'خالد',governorate:1,cityOrArea:2,subArea:3,occupation:'تاجر',primaryPhone:'0988888888',primaryPhoneHasWhatsapp:true,
}]};
test('accepts only the declared requester and per-name fields',()=>assert.equal(validateNameNominationForm(valid).ok,true));
test('rejects submissionMode because name nomination is always personal intake',()=>{
  const result=validateNameNominationForm({...valid,submissionMode:'for_another'});
  assert.equal(result.ok,false);assert.deepEqual(result.unknownFields,['submissionMode']);
});
test('rejects undeclared fields inside a nominated name',()=>{
  const result=validateNameNominationForm({...valid,names:[{...valid.names[0],notes:'editable'}]});
  assert.equal(result.ok,false);assert.deepEqual(result.unknownFields,['names.0.notes']);
});
test('secondary WhatsApp shape remains nullable at schema level',()=>{
  const result=validateNameNominationForm({...valid,names:[{...valid.names[0],secondaryPhone:null,secondaryPhoneHasWhatsapp:null}]});
  assert.equal(result.ok,true);
});
test('rejects the retired v1-only requester and geography keys',()=>{
  const result=validateNameNominationForm({
    ...valid,
    requesterPhone:undefined,
    requesterPrimaryPhone:'0999999999',
    requesterPrimaryPhoneHasWhatsapp:true,
    names:[{...valid.names[0],cityOrArea:undefined,subArea:undefined,region:2,subdistrict:3}],
  });
  assert.equal(result.ok,false);
  assert.deepEqual(result.unknownFields,[
    'requesterPrimaryPhone','requesterPrimaryPhoneHasWhatsapp',
    'names.0.region','names.0.subdistrict',
  ]);
});

// 2026-12-20: father names added to v2 in place (test team, QA).
test('v2 accepts the optional requester and nominee father names', () => {
  const result = validateNameNominationForm({
    ...valid, requesterFatherName: 'محمد', names: [{ ...valid.names[0], fatherName: 'علي' }],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.unknownFields, []);
});
test('a nominee father name follows the last-name rules', () => {
  const tooLong = validateNameNominationForm({ ...valid, names: [{ ...valid.names[0], fatherName: 'أ'.repeat(101) }] });
  assert.deepEqual(tooLong.issues, [{ field: 'names.0.fatherName', rule: 'too_long', limit: 100 }]);
  const wrongType = validateNameNominationForm({ ...valid, names: [{ ...valid.names[0], fatherName: 7 }] });
  assert.deepEqual(wrongType.issues, [{ field: 'names.0.fatherName', rule: 'wrong_type' }]);
  assert.equal(validateNameNominationForm({ ...valid, names: [{ ...valid.names[0], fatherName: null }] }).ok, true);
});
