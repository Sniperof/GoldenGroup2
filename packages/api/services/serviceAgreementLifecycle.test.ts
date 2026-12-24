import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agreementRefusal, assertAgreementPaymentAllowed, assertAgreementTransition, parseAgreementTerms, parseSigningPayments,
} from './serviceAgreementLifecycle.js';
import { normalizeServiceAgreementPayment } from './serviceAgreementPayments.js';

const code = (fn: () => unknown) => { try { fn(); return null; } catch (e: any) { return e.code; } };

test('a booked agreement never returns to a state where its fee can change', () => {
  for (const [from, to] of [['draft', 'active'], ['draft', 'discarded'], ['active', 'completed'], ['active', 'cancelled'], ['completed', 'active'], ['completed', 'cancelled']]) {
    assert.equal(code(() => assertAgreementTransition(from, to)), null, from + ' → ' + to);
  }
  assert.equal(code(() => assertAgreementTransition('active', 'draft')), 'agreement_booked');
  assert.equal(code(() => assertAgreementTransition('active', 'discarded')), 'agreement_booked');
  assert.equal(code(() => assertAgreementTransition('cancelled', 'active')), 'agreement_final');
  assert.equal(code(() => assertAgreementTransition('discarded', 'active')), 'agreement_final');
});

test('payments stop at the fee and refunds at what was paid', () => {
  const a = { status: 'active', feeSyp: 100000, paidSyp: 40000 };
  const pay = (amountSyp: number, entryType = 'collection') => ({ amountSyp, entryType });
  assert.equal(code(() => assertAgreementPaymentAllowed(a, pay(60000))), null);
  assert.equal(code(() => assertAgreementPaymentAllowed(a, pay(60000.01))), 'payment_above_remaining');
  assert.equal(code(() => assertAgreementPaymentAllowed(a, pay(40000, 'refund'))), null);
  assert.equal(code(() => assertAgreementPaymentAllowed(a, pay(40001, 'refund'))), 'refund_above_paid');
  assert.equal(code(() => assertAgreementPaymentAllowed({ ...a, status: 'cancelled' }, pay(1))), 'agreement_final');
  assert.equal(code(() => assertAgreementPaymentAllowed({ ...a, status: 'cancelled' }, pay(40000, 'refund'))), null);
  assert.equal(code(() => assertAgreementPaymentAllowed({ ...a, status: 'draft' }, pay(1, 'refund'))), 'refund_not_allowed');
});

test('signing payments together never exceed the fee and hold no refund', () => {
  const cash = (amountValue: number, extra = {}) => ({ method: 'cash', amountValue, ...extra });
  assert.equal(parseSigningPayments([cash(40000), cash(60000)], 100000).length, 2);
  assert.equal(code(() => parseSigningPayments([cash(40000), cash(60001)], 100000)), 'payment_above_fee');
  assert.equal(code(() => parseSigningPayments([cash(10, { entryType: 'refund' })], 100000)), 'invalid_payment');
});

test('a payment value is derived on the server and dollars need a rate', () => {
  const values = (p: any) => { const n = normalizeServiceAgreementPayment(p); return 'error' in n ? null : n.values; };
  assert.equal(values({ method: 'usd_cash', amountValue: 2 }), null);
  assert.equal(values({ method: 'usd_cash', amountValue: 2, exchangeRate: 16000 })?.amountSyp, 32000);
  assert.equal(values({ method: 'cash', amountValue: 5, amountSyp: 50000 })?.amountSyp, 5);
  assert.equal(values({ method: 'cash', amountValue: 0 }), null);
  assert.equal(values({ method: 'cash', amountValue: 5, currency: 'EUR' }), null);
});

test('terms are checked before anything is written', () => {
  assert.equal(code(() => parseAgreementTerms({ feeSyp: -1 })), 'invalid_fee');
  assert.equal(code(() => parseAgreementTerms({ visitsCount: 2.5 })), 'invalid_visits_count');
  assert.equal(code(() => parseAgreementTerms({ startDate: '2026-02-31' })), 'invalid_date');
  assert.equal(code(() => parseAgreementTerms({ startDate: '2027-01-02', endDate: '2027-01-01' })), 'invalid_period');
  assert.deepEqual(parseAgreementTerms({ agreement_number: ' A1 ', fee_syp: '1000', visits_count: '4' }), {
    agreementNumber: 'A1', agreementDate: null, maintenancePlan: null, visitsCount: 4, feeSyp: 1000, startDate: null, endDate: null, notes: null,
  });
});

test('unique-index refusals answer 409 and unknown errors are not hidden', () => {
  assert.equal(agreementRefusal({ constraint: 'service_agreements_agreement_number_key' })?.status, 409);
  assert.equal(agreementRefusal({ constraint: 'uidx_service_agreements_active_device' })?.status, 409);
  assert.equal(agreementRefusal(new Error('x')), null);
});
