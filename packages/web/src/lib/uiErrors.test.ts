import assert from 'node:assert/strict';
import test from 'node:test';
import { readErrorMessage, writeErrorMessage } from './uiErrors';
import { contactTargetStatusLabel, teamDisplayName } from './planningLabels';
import { paymentMethodLabel } from './paymentLabels';
import { historicalRoleLabel } from './historicalRoleLabels';

const failure = 'تعذّر تسجيل الدفعة.';
const uncertain = 'تعذّر التأكد من تسجيل الدفعة. راجع سجل الدفعات قبل إعادة المحاولة';

test('confirmed refusals retain the safe reason and distinguish permissions from a fetch failure', () => {
  assert.equal(writeErrorMessage({
    status: 409,
    payload: { error: 'result_conflict', message: 'لا يمكن تعديل القسط لوجود قبض مسجّل عليه' },
  }, failure, uncertain), 'لا يمكن تعديل القسط لوجود قبض مسجّل عليه');
  assert.match(readErrorMessage({ data: { httpStatus: 403 } }, 'تعذّر تحميل التقرير.'), /صلاحية/);
  assert.equal(readErrorMessage({ status: 500, payload: { message: 'فشل الاستعلام SQLSTATE 40001' } }, 'تعذّر تحميل التقرير.'), 'تعذّر تحميل التقرير.');
});

test('unknown write outcomes show the operation-specific recovery instruction and a real reference', () => {
  for (const error of [new TypeError('Failed to fetch'), { status: 408 }, { status: 200 }, { status: 0 }]) {
    assert.equal(writeErrorMessage(error, failure, uncertain), uncertain);
  }
  assert.equal(writeErrorMessage({
    status: 502,
    requestId: '01234abcde12',
    payload: { error: '<html>بوابة تعذّر الوصول إليها</html>' },
  }, failure, uncertain), uncertain + ' (رقم المرجع: 01234abcde12)');
  assert.equal(writeErrorMessage({ status: 500, requestId: '<html>' }, failure, uncertain), uncertain);
});

test('local validation and real display labels are preserved without technical fallbacks', () => {
  assert.equal(writeErrorMessage(new Error('اختر موظف التسكير لاعتماد النتيجة'), failure, uncertain), 'اختر موظف التسكير لاعتماد النتيجة');
  assert.equal(teamDisplayName('فريق التعاون'), 'فريق التعاون');
  assert.equal(teamDisplayName('فريق التعاون #2'), 'فريق التعاون #2');
  assert.equal(teamDisplayName('طوارئ: ريم'), 'طوارئ: ريم');
  assert.equal(teamDisplayName('team_2'), 'اسم الفريق غير متاح');
  assert.equal(teamDisplayName('فريق #3'), 'اسم الفريق غير متاح');
  assert.equal(contactTargetStatusLabel('in_call_list'), 'قيد المعالجة');
  assert.equal(contactTargetStatusLabel('pending_api'), 'حالة غير محددة');
  assert.equal(paymentMethodLabel('bank_transfer'), 'حوالة بنكية');
  assert.equal(historicalRoleLabel('branch_manager'), 'مدير الفرع');
  assert.equal(historicalRoleLabel('مسؤولة الفرع السابقة'), 'مسؤولة الفرع السابقة');
  assert.equal(historicalRoleLabel('custom_role_5'), 'اسم الدور غير متاح');
});
