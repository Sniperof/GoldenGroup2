import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceDiscountPrice, discountPercentLabel } from './deviceDiscountPrice.js';

test('a long percentage is shown to the nearest quarter', () => {
  assert.equal(discountPercentLabel('6.6667'), '6.75%');
  assert.equal(discountPercentLabel(6.6666), '6.75%');
  assert.equal(discountPercentLabel(7.1429), '7.25%');
  assert.equal(discountPercentLabel(10.7143), '10.75%');
  assert.equal(discountPercentLabel(14.2857), '14.25%');
});

test('a short percentage is shown as entered, and a real discount never as 0% or 100%', () => {
  assert.equal(discountPercentLabel('5.00'), '5%');
  assert.equal(discountPercentLabel(12.3), '12.3%');
  assert.equal(discountPercentLabel(0.0714), '0.07%');
  assert.equal(discountPercentLabel(99.9286), '99.93%');
  assert.equal(discountPercentLabel(null), '0%');
  assert.equal(discountPercentLabel(undefined), '');
});

test('the price is computed from the exact percentage, not from the shown one', () => {
  assert.equal(deviceDiscountPrice(150_000, 6.6667).netPrice, 140_000);
  assert.equal(deviceDiscountPrice(140_000, 14.2857).netPrice, 120_000);
});
