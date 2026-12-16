import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRefusedTaskIds, refusalEffectForVisitType } from './telemarketingRefusal.js';
import {
  buildPlanningTaskAvailablePredicate,
  buildRefusalDeferralClearPredicate,
} from './planningContactTargetScope.js';

const service = readFileSync(new URL('./telemarketingRefusal.ts', import.meta.url), 'utf8');
const route = readFileSync(new URL('../routes/telemarketing.ts', import.meta.url), 'utf8');
const zoneStudy = readFileSync(new URL('./zoneMapStudy.ts', import.meta.url), 'utf8');
const workspace = readFileSync(
  new URL('../../web/src/pages/TelemarketerWorkspace.tsx', import.meta.url),
  'utf8',
);
const modal = readFileSync(
  new URL('../../web/src/components/telemarketing/OutcomeRecorderModal.tsx', import.meta.url),
  'utf8',
);

test('DEC-033 D2: only marketing work is cancelled; service, collection and unknown types are deferred', () => {
  assert.equal(refusalEffectForVisitType('marketing'), 'cancelled');
  assert.equal(refusalEffectForVisitType('service'), 'deferred');
  assert.equal(refusalEffectForVisitType('collection'), 'deferred');
  assert.equal(refusalEffectForVisitType(null), 'deferred');
  assert.equal(refusalEffectForVisitType(undefined), 'deferred');
});

test('DEC-033 D1: refused task ids must all be positive integers; duplicates collapse', () => {
  assert.deepEqual(parseRefusedTaskIds([3, '3', 7]), [3, 7]);
  assert.deepEqual(parseRefusedTaskIds([]), []);
  assert.deepEqual(parseRefusedTaskIds([1, 0]), []);
  assert.deepEqual(parseRefusedTaskIds([1, 'x']), []);
  assert.deepEqual(parseRefusedTaskIds('1,2'), []);
});

test('DEC-033 D3: the refusal deferral is part of every eligibility query through the shared predicate', () => {
  const clear = buildRefusalDeferralClearPredicate('ot', '$4');
  assert.equal(clear, '(ot.refusal_deferred_until IS NULL OR ot.refusal_deferred_until < $4::date)');
  assert.ok(buildPlanningTaskAvailablePredicate('ot', '$5', '$4').includes(clear));
  assert.throws(() => buildRefusalDeferralClearPredicate('ot; drop', '$4'));
  assert.match(zoneStudy, /buildRefusalDeferralClearPredicate\('ot', '\$2'\)/);
});

test('DEC-033 D3: a not-interested call no longer puts a cooldown on the client', () => {
  assert.doesNotMatch(route, /AUTO_COOLDOWN_OUTCOMES/);
  assert.doesNotMatch(service, /cooldown_until/);
});

test('DEC-033 D4: the call log route refuses not_interested so the refusal route is the only path', () => {
  const callLogs = route.slice(route.indexOf("router.post('/call-logs'"));
  assert.match(callLogs.slice(0, 1200), /=== 'not_interested'[\s\S]*USE_REFUSAL_ROUTE/);
  assert.match(route, /'\/task-lists\/:taskListId\/items\/:itemId\/refusal'/);
});

test('DEC-033 D4/D6: reason on customer_call_logs, effect on call_task_links, reason checked on the server', () => {
  assert.match(service, /refusal_reason_id, refusal_reason_label/);
  assert.match(service, /SET refusal_effect = \$3, refusal_deferred_until = \$4::date/);
  assert.match(service, /category = \$2 AND is_active = TRUE/);
  assert.match(service, /REFUSAL_NOTE_REQUIRED/);
});

test('DEC-033 D5: refusing every open task closes the target with all_tasks_refused', () => {
  assert.match(service, /closing_reason = 'all_tasks_refused'/);
  assert.match(service, /targetTasks\.every\(\(task\) => refusedSet\.has\(task\.id\)\)/);
});

test('DEC-033: the browser no longer cancels tasks or uses the retired rejection list for not_interested', () => {
  assert.doesNotMatch(workspace, /status: 'cancelled'/);
  assert.match(workspace, /api\.contactTargets\.recordRefusal\(/);
  assert.match(modal, /category: 'not_interested_reasons'/);
});
