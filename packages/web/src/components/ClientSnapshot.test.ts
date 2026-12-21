import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
// tsx runs these files with the classic JSX transform (packages/web/tsconfig.json
// sets no jsx), so the components' JSX needs React in global scope.
(globalThis as { React?: typeof React }).React = React;
import { renderToStaticMarkup } from 'react-dom/server';
import ClientSnapshot from './ClientSnapshot';

test('renders registration context, phone numbers, referral sources and safe notes', () => {
  const html = renderToStaticMarkup(React.createElement(ClientSnapshot, {data:{
    fullName:'اختبار', gender:'female', primaryMobile:'100', contacts:[{number:'100'}, {number:'200',status:'inactive'}],
    ownership:{branchName:'دمشق'}, hasDebt:false, deviceCount:2, referralCount:0, notes:'<script>test</script>',
    referrers:[{name:'أ',source:'App'}, {name:'ب',source:'Campaign'}],
  }}));
  for (const label of ['مهنة الزوج<','لا توجد ذمم مالية','دمشق','تطبيق','حملة','غير فعّال','tel:100','200','&lt;script&gt;']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /tel:200|<script>|رقم العقد/);
  assert.equal(html.match(/tel:100/g)?.length, 1);
});

test('unknown is distinct from debt-free, and gender determines spouse label', () => {
  const render = (gender:'male'|null) => renderToStaticMarkup(React.createElement(ClientSnapshot,{data:{gender}}));
  assert.match(render('male'), /مهنة الزوجة/);
  assert.match(render(null), /مهنة الزوج\/الزوجة/);
  assert.doesNotMatch(render(null), /لا توجد ذمم مالية|عليه ذمم مالية/);
});
