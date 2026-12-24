import assert from 'node:assert/strict';
import test from 'node:test';
import { withRequestReference } from './requestReference';

test('a server failure shows its reference', () => {
  assert.equal(
    withRequestReference('حدث خطأ داخلي في الخادم', 500, 'cc1222798370'),
    'حدث خطأ داخلي في الخادم (رقم المرجع: cc1222798370)',
  );
});

test('a refusal, or a response with no id, is left as it is', () => {
  assert.equal(withRequestReference('غير مسموح', 403, 'cc1222798370'), 'غير مسموح');
  assert.equal(withRequestReference('حدث خطأ', 502, null), 'حدث خطأ');
});

test('a message that already carries the reference is not doubled', () => {
  const msg = 'خطأ (رقم المرجع: cc1222798370)';
  assert.equal(withRequestReference(msg, 500, 'cc1222798370'), msg);
});
