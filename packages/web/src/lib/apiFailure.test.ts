import assert from 'node:assert/strict';
import test from 'node:test';
import { isWriteRequest, missingResponseFailure, responseFailure, uncertainWriteMessage } from './apiFailure';

test('a missing write response is uncertain and preserves a real reference', () => {
  const err = responseFailure(502, true, 'ref-test', { error: '<html>SQL error</html>' });
  assert.equal(err.uncertain, true);
  assert.match(err.message, /رقم المرجع: ref-test/);
  assert.doesNotMatch(err.message, /SQL|html/);
  assert.match(uncertainWriteMessage(err, 'راجع حالة المهمة')!, /راجع حالة المهمة/);
});
test('a known rejection keeps its Arabic explanation without marking a write uncertain', () => {
  const err = responseFailure(409, true, null, { error: 'المهمة لم تعد قيد الانتظار' });
  assert.equal(err.message, 'المهمة لم تعد قيد الانتظار');
  assert.equal(err.uncertain, false);
  assert.equal(uncertainWriteMessage(err, 'راجع حالة المهمة'), undefined);
});
test('unknown and non-JSON refusals never display raw response bodies', () => {
  assert.equal(responseFailure(403, false, null, { error: 'Forbidden' }).message, 'ليس لديك صلاحية لتنفيذ هذا الإجراء.');
  assert.doesNotMatch(responseFailure(400, true, null, '<html>error</html>').message, /html|error/);
  assert.equal(responseFailure(400, false, null, { error: 'Branch context required' }).message, 'يجب تحديد الفرع.');
});
test('read failures do not imply a write and no reference is invented', () => {
  assert.equal(isWriteRequest('GET'), false);
  assert.equal(isWriteRequest('POST'), true);
  const err = missingResponseFailure(false);
  assert.equal(err.uncertain, false);
  assert.doesNotMatch(err.message, /رقم المرجع/);
});
