import assert from 'node:assert/strict';
import test from 'node:test';
import { describeGenerationSkips } from './generationSkips';

test('no skipped task gives no text', () => {
  assert.equal(describeGenerationSkips([]), '');
  assert.equal(describeGenerationSkips(undefined), '');
});

test('skipped tasks are counted per reason, most frequent first', () => {
  assert.equal(
    describeGenerationSkips([
      { reason: 'contact_target_closed' },
      { reason: 'already_queued_today' },
      { reason: 'already_queued_today' },
    ]),
    '3 متجاوزة: 2 في قائمة فريق آخر لليوم نفسه، 1 جهة اتصالها مغلقة',
  );
});

test('an unknown reason is still counted', () => {
  assert.match(describeGenerationSkips([{ reason: 'later_code' }]), /^1 متجاوزة: 1 سبب غير محدد$/);
});
