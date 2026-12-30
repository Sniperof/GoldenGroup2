import test from 'node:test';
import assert from 'node:assert/strict';
import { farPriceMessage } from './priceCheck';

test('a price typed in the other pound is questioned, in both directions', () => {
  // C-2026-00007: 12,000,000 typed for a device listed at 140,000.
  assert.match(farPriceMessage(12_000_000, 140_000) ?? '', /12,000,000.*أعلى.*140,000/s);
  // A device whose list price is still in old pounds.
  assert.match(farPriceMessage(120_000, 12_000_000) ?? '', /أقل/);
});

test('ordinary prices and discounts pass', () => {
  for (const price of [133_000, 120_000, 140_000, 28_000, 700_000]) assert.equal(farPriceMessage(price, 140_000), null, String(price));
  assert.equal(farPriceMessage('120000', '140000'), null);
});

test('nothing to compare with means no question', () => {
  for (const [price, catalog] of [[5000, 1], [5000, 0], [5000, null], [0, 140_000], ['', 140_000], [undefined, undefined]]) {
    assert.equal(farPriceMessage(price, catalog), null);
  }
});
