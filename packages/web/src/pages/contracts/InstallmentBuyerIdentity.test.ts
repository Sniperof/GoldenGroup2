import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
// tsx runs these files with the classic JSX transform (packages/web/tsconfig.json
// sets no jsx), so the components' JSX needs React in global scope.
(globalThis as { React?: typeof React }).React = React;
import { renderToStaticMarkup } from 'react-dom/server';
import InstallmentBuyerIdentity, { SETTLE_LEGAL_FIELDS } from './InstallmentBuyerIdentity';

const client = { nationalId: '00000000001', fatherName: 'أب تجريبي', motherName: 'اسم حالي', gender: 'male', nationalIdBox: '004' };
const render = (paymentType?: string) => renderToStaticMarkup(React.createElement(InstallmentBuyerIdentity, {
  contract: { paymentType, client, buyerMotherName: 'اسم العقد', buyerGender: 'female', buyerBirthDate: '1990-02-01T00:00:00Z' },
}));

test('cash, unknown and missing payment types render no legal identity', () => {
  for (const type of ['cash', 'other', undefined]) assert.equal(render(type), '');
});

test('installment buyer uses the nine settlement fields, contract first and client fallback', () => {
  const html = render('installment');
  assert.equal(SETTLE_LEGAL_FIELDS.length, 9);
  for (const field of SETTLE_LEGAL_FIELDS) assert.ok(html.includes(field.label));
  for (const value of ['00000000001', 'أب تجريبي', 'اسم العقد', 'أنثى', '1990-02-01', '004', 'غير مسجّل']) assert.ok(html.includes(value));
  assert.doesNotMatch(html, /اسم حالي|T00:00:00Z/);
});
