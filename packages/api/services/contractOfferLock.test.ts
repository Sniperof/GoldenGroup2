import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertContractMatchesOffer,
  assertSigningTotal,
  bindDraftToOfferTerms,
  buildOfferSchedule,
  normalizeLineItems,
  offerSigningTotal,
  type OfferTerms,
} from './contractOfferLock.js';

const terms: OfferTerms = {
  deviceModelId: 7, offerType: 'installment', totalAmount: 1000, firstPaymentAmount: 100,
  installmentMonths: 4, appliedDeviceDiscountId: 3,
};
const contract = () => ({
  saleSubtype: 'definitive', deviceModelId: 7, appliedDeviceDiscountId: 3, discountId: 3,
  finalPrice: 1000, paymentType: 'installment', contractDate: '2026-01-15',
  lineItems: [{ itemType: 'device', description: 'RO', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
  installments: buildOfferSchedule(terms, '2026-01-15'),
});
const code = (expected: string) => (e: any) => e.code === expected;

test('the offer schedule splits the remainder monthly and the last instalment absorbs rounding', () => {
  const rows = buildOfferSchedule({ ...terms, totalAmount: 1002 }, '2026-01-15');
  assert.deepEqual(rows.map(r => r.amountSyp), [225, 225, 225, 227]);
  assert.deepEqual(rows.map(r => r.dueDate), ['2026-02-15', '2026-03-15', '2026-04-15', '2026-05-15']);
});

test('a contract carrying the offer terms is accepted; each changed term is refused', () => {
  assert.doesNotThrow(() => assertContractMatchesOffer(contract(), terms));
  const changes: Record<string, any>[] = [
    { deviceModelId: 8 },
    { appliedDeviceDiscountId: null, discountId: null },
    { finalPrice: 900 },
    { paymentType: 'cash' },
    { installments: contract().installments.slice(1) },
    { installments: contract().installments.map((r, i) => (i === 0 ? { ...r, amountSyp: 10 } : r)) },
    { installments: contract().installments.map((r, i) => (i === 0 ? { ...r, dueDate: '2026-06-01' } : r)) },
    { lineItems: [...contract().lineItems, { itemType: 'accessory', sparePartId: 5, quantity: 1, unitPrice: 50 }] },
  ];
  for (const change of changes) {
    assert.throws(() => assertContractMatchesOffer({ ...contract(), ...change }, terms), code('OFFER_TERMS_LOCKED'), JSON.stringify(change));
  }
});

test('a trial keeps the offer device without price or payments; a gift cannot be linked', () => {
  assert.doesNotThrow(() => assertContractMatchesOffer({
    ...contract(), saleSubtype: 'temporary', discountId: null, appliedDeviceDiscountId: null,
    finalPrice: 0, paymentType: 'cash', installments: [],
  }, terms));
  assert.throws(() => assertContractMatchesOffer({ ...contract(), saleSubtype: 'free' }, terms), code('OFFER_NOT_FOR_FREE_CONTRACT'));
});

test('the signing total follows the offer, however it is split', () => {
  assert.equal(offerSigningTotal(terms), 100);
  assert.equal(offerSigningTotal({ ...terms, offerType: 'cash' }), 1000);
  assert.doesNotThrow(() => assertSigningTotal([{ amountSyp: 60 }, { amountSyp: 40 }], 100));
  assert.throws(() => assertSigningTotal([{ amountSyp: 60 }], 100), code('OFFER_TERMS_LOCKED'));
});

test('a draft edit keeps the stored terms, and leaves unlinked contracts alone', () => {
  const items = normalizeLineItems(contract().lineItems);
  const stored = {
    sourceTaskOfferId: '15', deviceModelId: 7, deviceModelName: 'RO', discountId: 3, appliedDeviceDiscountId: 3,
    saleSubtype: 'definitive', paymentType: 'installment', basePrice: '1100', finalPrice: '1000',
    downPayment: '0', installmentsCount: 4,
  };
  const edit = { ...contract(), installmentsCount: 4, basePrice: 5, serialNumber: 'SN-2', buyerMotherName: 'x' };
  const bound = bindDraftToOfferTerms(edit, stored, items);
  assert.equal(bound.serialNumber, 'SN-2');
  assert.equal(bound.buyerMotherName, 'x');
  assert.equal(bound.basePrice, '1100');
  assert.equal(bound.lineItems, undefined);
  for (const change of [{ deviceModelId: 8 }, { discountId: null, appliedDeviceDiscountId: null }, { paymentType: 'cash' },
    { finalPrice: 1 }, { installmentsCount: 6 }, { saleSubtype: 'free' }, { lineItems: [] }]) {
    assert.throws(() => bindDraftToOfferTerms({ ...edit, ...change }, stored, items), code('OFFER_TERMS_LOCKED'), JSON.stringify(change));
  }
  const manual = { deviceModelId: 8, lineItems: [] };
  assert.equal(bindDraftToOfferTerms(manual, { ...stored, sourceTaskOfferId: null }, items), manual);
});
