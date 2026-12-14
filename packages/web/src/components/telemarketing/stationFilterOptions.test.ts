import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildStationFilterOptions } from './stationFilterOptions';

// DEC-035 D3 — «محطات النطاق» filter.
const cards = [
    { stationId: 3, label: 'البطحانية' },
    { stationId: 1, label: 'الوردية' },
    { stationId: 3, label: 'البطحانية' },
    { stationId: 7, label: 'أبو رمانة' }, // outside the scope
    { stationId: null, label: 'بلا محطة' },
];

test('options follow the route order, not the alphabet', () => {
    const options = buildStationFilterOptions(cards, [1, 2, 3]);
    assert.deepEqual(options.map(o => o.value), ['1', '3', '7']);
});

test('the number counts only stations that have cards in the list', () => {
    // Station 2 of the route has no cards, so البطحانية is «محطة 2».
    const options = buildStationFilterOptions(cards, [1, 2, 3]);
    assert.equal(options[0].label, 'محطة 1 — الوردية');
    assert.equal(options[1].label, 'محطة 2 — البطحانية');
});

test('a station outside the scope comes last without a number', () => {
    const options = buildStationFilterOptions(cards, [1, 2, 3]);
    assert.equal(options[2].label, 'خارج النطاق — أبو رمانة');
});

test('a day without a route lists every station as outside, alphabetically', () => {
    const options = buildStationFilterOptions(cards, []);
    assert.deepEqual(options.map(o => o.label), [
        'خارج النطاق — أبو رمانة', 'خارج النطاق — البطحانية', 'خارج النطاق — الوردية',
    ]);
});

// ── Contracts: every reader orders by the planner's saved order ─────────────

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('the workspace filter uses the D3 rule and no longer sorts stations by name', () => {
    const workspace = read('../../pages/TelemarketerWorkspace.tsx');
    const start = workspace.indexOf('const stationOptions = useMemo');
    const block = workspace.slice(start, workspace.indexOf('const outcomeOptions', start));
    assert.match(block, /buildStationFilterOptions\(/);
    assert.match(block, /activeTaskList\?\.stationOrder/);
    assert.doesNotMatch(block, /localeCompare/);
});

test('the list snapshot and contact preparation read the saved station order', () => {
    const route = read('../../../../api/routes/telemarketing.ts');
    const snapshot = route.slice(route.indexOf('const withStationOrder'), route.indexOf('async function withCurrentLocation'));
    assert.match(snapshot, /stationOrder: await resolveTeamStationOrder\(/);

    const curation = read('../../../../api/services/planningTaskCuration.ts');
    assert.match(curation, /sortRows\(filteredRows, sortBy, sortDir, scope\.stationOrder\)/);

    const targets = read('../../../../api/services/planningMarketingTargets.ts');
    assert.match(targets, /station_order AS "stationOrder" FROM route_assignments/);
    assert.match(targets, /normalizeStationOrder\(normalizeSavedStationOrder\(/);
});
