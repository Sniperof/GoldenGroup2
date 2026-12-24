import assert from 'node:assert/strict';
import test from 'node:test';
import { PREVIEW_ROWS, previewRows } from './previewRows';

const rows = [1, 2, 3, 4, 5, 6, 7].map(id => ({ id, open: id === 2 }));

test('open rows come first, then the newest, cut to the preview size', () => {
  const shown = previewRows(rows, row => row.open, false);
  assert.deepEqual(shown.map(row => row.id), [2, 7, 6, 5, 4]);
  assert.equal(shown.length, PREVIEW_ROWS);
});

test('show all keeps every row and leaves the source order alone', () => {
  assert.equal(previewRows(rows, row => row.open, true).length, rows.length);
  assert.deepEqual(rows.map(row => row.id), [1, 2, 3, 4, 5, 6, 7]);
});
