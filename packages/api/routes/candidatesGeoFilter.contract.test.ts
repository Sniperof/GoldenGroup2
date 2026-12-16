import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Support report item 4 (2026-12-08): «فلترة الأسماء المقترحة حسب المنطقة ما بتعطي نتائج».
// A name keeps the deepest geo level known when it was entered (any of 1–4,
// components/candidate-snapshot.md), so the records filter must offer every level
// and match the selection and everything under it.

const route = readFileSync(new URL('./candidates.ts', import.meta.url), 'utf8');
const page = readFileSync(
  new URL('../../web/src/pages/candidates/CandidatesEntry.tsx', import.meta.url),
  'utf8',
);

const pagedStart = route.indexOf("router.get('/paged', requirePermission('candidates.view_list')");
const pagedEnd = route.indexOf("router.get('/:id', requirePermission('candidates.view_list')");
const paged = route.slice(pagedStart, pagedEnd);

test('GET /candidates/paged matches a name inside the selected geo subtree', () => {
  assert.ok(pagedStart > 0 && pagedEnd > pagedStart);
  assert.match(paged, /req\.query\.geoIds/);
  assert.match(paged, /c\.geo_unit_id = ANY\(\$\$\{params\.length\}::int\[\]\)/);
});

test('the records page filters by the geo cascade, not by neighborhoods only', () => {
  assert.match(page, /useGeoCascade\(/);
  assert.match(page, /<GeoCascadeFields cascade=\{geo\} \/>/);
  assert.match(page, /geoIds: geo\.geoIdsCsv/);
  assert.doesNotMatch(page, /geoUnits\.filter\(g => g\.level === 4\)/);
  assert.doesNotMatch(page, /geoUnitId: candidateGeoFilter/);
});
