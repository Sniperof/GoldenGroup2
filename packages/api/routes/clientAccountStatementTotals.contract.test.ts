import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('./clients.ts', import.meta.url), 'utf8');

test('statement «إجمالي المدفوع» counts payments only, never discounts or reversed payments', () => {
  const totalPaid = source.match(/COALESCE\(SUM\(amount_syp\) FILTER \(WHERE ((?:(?!FILTER)[\s\S])*?)\), 0\) AS total_paid/);
  assert.ok(totalPaid, 'total_paid expression not found');
  assert.match(totalPaid[1], /^kind = 'payment' AND reverses_id IS NULL\s+AND NOT EXISTS \(SELECT 1 FROM financial_movements undone WHERE undone\.reverses_id = financial_movements\.id\)$/);
});

test('a discount still lowers the running balance', () => {
  assert.match(source, /CASE WHEN kind IN \('payment','discount'\) THEN amount_syp ELSE 0 END AS credit_amount/);
});
