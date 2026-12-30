import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const route = read('./clients.ts');
const modal = read('../../web/src/components/ClientModal.tsx');
const profile = read('../../web/src/pages/ClientProfile.tsx');
const receipt = read('../../web/src/components/emergency/MaintenanceReceiptModal.tsx');

test('client notes are cleaned on every write', () => {
  assert.doesNotMatch(route, /c\.notes \|\| null/);
  assert.equal(route.match(/notesForWrite\(c\.notes\)/g)?.length, 2);
});

test('emptying an existing note needs an explicit confirmation', () => {
  assert.match(route, /c\.notes === undefined \? stored\?\.notes \?\? null/);
  assert.match(route, /req\.body\?\.clearNotes !== true/);
  assert.match(route, /CLIENT_NOTES_CLEAR_NOT_CONFIRMED/);
  assert.match(modal, /clearsNotes \? \{ clearNotes: true \}/);
});

test('stored text is never rendered raw', () => {
  assert.match(profile, /__html: sanitizeRichText\(client\.notes\)/);
  for (const raw of ['p.partNameSnapshot', "clientName || '—'", "clientPhone || '—'", "closingEmployeeName || '—'", 'value', 'label']) {
    assert.ok(!receipt.includes('>$' + '{' + raw + '}<'), raw);
  }
  assert.match(receipt, /sandbox=""\s+srcDoc=\{html\}/);
});
