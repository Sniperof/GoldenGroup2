import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmailAddress, sanitizeText } from './sanitize.js';

test('sanitizeText strips scripts, styles, tags and URI schemes', () => {
  assert.equal(sanitizeText('أحمد <b>علي</b>'), 'أحمد علي');
  assert.equal(sanitizeText('a<script>alert(1)</script>b<SCRIPT src=x>1<2</SCRIPT>c'), 'abc');
  assert.equal(sanitizeText('x<style>p{}</style>y'), 'xy');
  assert.equal(sanitizeText('javascript : alert(1) data:text'), 'alert(1) text');
  assert.equal(sanitizeText('العمر < 30'), 'العمر < 30');
  assert.equal(sanitizeText('قيمة <> فارغة'), 'قيمة <> فارغة');
});

test('a long hostile text is handled at once', () => {
  const started = Date.now();
  for (const piece of ['<script', '<style', '<', '<script><', 'javascript ', 'data ']) sanitizeText(piece.repeat(200_000));
  isEmailAddress('a@' + '.'.repeat(1_000_000) + '@');
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started}ms`);
});

test('isEmailAddress keeps the old rule and refuses oversized values', () => {
  for (const ok of ['a@b.co', 'first.last+x@mail.example.com']) assert.equal(isEmailAddress(ok), true, ok);
  for (const bad of ['', 'a', 'a@b', 'a b@c.de', 'a@b@c.de', null, {}, ['a@b.co'], `${'a'.repeat(250)}@b.co`]) {
    assert.equal(isEmailAddress(bad), false);
  }
});
