import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtmlText, isBlankRichText, sanitizeRichText } from './richText.js';

test('keeps the editor formatting and plain text', () => {
  const html = '<p>موعد <strong>مهم</strong> <em>x</em></p><ol><li>أول</li></ol><p><br></p>';
  assert.equal(sanitizeRichText(html), html);
  const plain = 'شيم 24-10 \\ & 3 > 2\r\nسطر ثاني';
  assert.equal(sanitizeRichText(plain), plain);
  assert.equal(sanitizeRichText('العدد < 5'), 'العدد &lt; 5');
});

test('nothing but bare allowed tags survives', () => {
  const attacks = [
    '<script>alert(1)</script>', '<ScRiPt src=//x>', '<img src=x onerror=alert(1)>', '<svg/onload=alert(1)>',
    '<p onclick="alert(1)">x</p>', '<p/onmouseover=alert(1)>x', '<iframe srcdoc="<script>1</script>"></iframe>',
    '<a href="javascript:alert(1)">x</a>', '<a href="java&#115;cript:alert(1)">x</a>', '<a href=" javascript:alert(1)">x</a>',
    '<a href="https://x" onclick="alert(1)">x</a>', '<a href="https://x&quot; onclick=alert(1)">x</a>',
    '<scr<script>ipt>alert(1)</scr</script>ipt>', '<<p>img src=x onerror=alert(1)>', '<!--><img src=x onerror=alert(1)>-->',
    '<style>@import "//x"</style>', '<math><mi xlink:href="javascript:alert(1)">', '<p title="><img src=x onerror=alert(1)>">x</p>',
    '<img src=x onerror=alert(1)', '<span style="background:url(//x)">x</span>', '<form action=//x><input></form>', '<\u0000script>alert(1)</script>',
  ];
  const safe = /^(?:[^<]|<\/?(?:p|br|strong|b|em|i|u|s|ol|ul|li|h[1-3]|blockquote|span)>|<\/a>|<a href="(?:https?:\/\/|mailto:|tel:)[^"<>\s]*" target="_blank" rel="noopener noreferrer">)*$/;
  for (const attack of attacks) {
    const out = sanitizeRichText(attack);
    assert.match(out, safe, attack);
    assert.equal(sanitizeRichText(out).replace(/ target="_blank" rel="noopener noreferrer"/g, ''), out.replace(/ target="_blank" rel="noopener noreferrer"/g, ''), 'stable: ' + attack);
  }
  assert.equal(sanitizeRichText('<a href="https://x.com/a?b=1&c=2">x</a>'), '<a href="https://x.com/a?b=1&c=2" target="_blank" rel="noopener noreferrer">x</a>');
});

test('a long hostile text does not hang', () => {
  const started = Date.now();
  for (const unit of ['<', '<!--', '<script', '<script>', '<a "', '<a href="https://']) sanitizeRichText(unit.repeat(100_000));
  assert.ok(Date.now() - started < 3000);
});

test('an emptied editor is blank, a note is not', () => {
  for (const blank of [null, undefined, '', ' ', '<p><br></p>', '<p><br></p><p><br></p>', '<ol><li><br></li></ol>', '<p>&nbsp;</p>']) assert.equal(isBlankRichText(blank), true, String(blank));
  for (const note of ['x', '<p>x</p>', '<3']) assert.equal(isBlankRichText(note), false, note);
});

test('receipt text is escaped', () => {
  assert.equal(escapeHtmlText('<b onclick="x">\'&'), '&lt;b onclick=&quot;x&quot;&gt;&#39;&amp;');
  assert.equal(escapeHtmlText(null), '');
});
