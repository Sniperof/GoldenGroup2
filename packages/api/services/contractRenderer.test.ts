import assert from 'node:assert/strict';
import test from 'node:test';
import { renderContract, SETTLEMENT_AMENDMENT_TEMPLATE_KEY } from './contractRenderer.js';

const contract = {
  contractNumber: 'C-1', contractDate: '2026-08-01', settlementDate: '2026-09-13',
  saleSubtype: 'definitive', saleType: 'direct', status: 'active', branchName: 'دمشق',
  customerName: 'زبون', deviceModelName: 'RO', paymentType: 'installment',
  basePrice: 150000, finalPrice: 150000, warrantyMonths: 12,
};
// The trial's device line keeps its old price after settlement.
const lineItems = [{ itemType: 'device', totalPrice: 117000, quantity: 1 }];
const installments = [{ installmentNumber: 1, dueDate: '2026-10-13', amountSyp: 150000 }];
// Visible text only (the stylesheet carries Arabic comments).
const body = (html: string) => html.slice(html.indexOf('<body>'));

for (const saleSubtype of ['definitive', 'temporary', 'free']) {
  test(`${saleSubtype} v4 has no preamble, acceptance or courts clause`, () => {
    const r = renderContract({ contract: { ...contract, saleSubtype }, lineItems, installments });
    assert.equal(r.templateVersion, 'v4');
    assert.doesNotMatch(body(r.html), /المقدمة|مقدمة هذا العقد|>القبول<|الاختصاص القضائي|{{/);
  });
}

test('settlement amendment states the agreed price without a phantom discount', () => {
  const r = renderContract({ contract, lineItems, installments, templateKey: SETTLEMENT_AMENDMENT_TEMPLATE_KEY });
  const html = body(r.html);
  assert.equal(r.templateVersion, 'v2');
  assert.match(html, /ملحق تثبيت البيعة/);
  assert.match(html, /150,000 ل\.س<div class="words">فقط مئة وخمسون ألف/);
  assert.match(html, /2026-09-13/);
  assert.match(html, /1,000 ل\.س/);
  assert.doesNotMatch(html, /حسم|117,000|33,000|المقدمة|الاختصاص القضائي|المادة|{{/);
});

test('settlement amendment numbers the schedule second when nothing was paid at signing', () => {
  const base = { contract, lineItems, installments, templateKey: SETTLEMENT_AMENDMENT_TEMPLATE_KEY };
  assert.match(renderContract(base).html, /ثانياً — جدول الأقساط/);
  const paid = renderContract({ ...base, paymentEntries: [{ method: 'cash', currency: 'SYP', amountSyp: 1000, installmentId: null }] });
  assert.match(paid.html, /ثالثاً — جدول الأقساط/);
});
