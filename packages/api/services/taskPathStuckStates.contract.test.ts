// Stuck states found in the task-path audit (2026-12-05): paths that left a
// task or a visit with no way out. Each test pins the fix in the code path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const reflection = read('./visitTaskResultReflection.ts');
const stageJournal = read('./deviceStageJournal.ts');
const stageReversal = read('./installationActivationReversal.ts');
const openTasksRoute = read('../routes/openTasks.ts');
const collectionPage = read('../../web/src/pages/tasks/CollectionTaskDetail.tsx');
const emergencyRoute = read('../routes/emergencyResult.ts');
const maintenanceReversal = read('./maintenanceReversal.ts');
const periodicTasks = read('./periodicMaintenanceTasks.ts');

const between = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return source.slice(from, to);
};

test('retrieval: the tasks it cancels leave their visits, so no visit is stuck on a dead line', () => {
  const retrieval = between(reflection, "if (shape.decision === 'retrieved_successfully' && shape.retrievalPurpose === 'replacement')", "taskType: 'device_retrieval'");
  // The device's other tasks are cancelled, then their open lines.
  assert.match(retrieval, /if \(cancelledOpenTaskIds\.length > 0\) \{[\s\S]*UPDATE visit_tasks vt[\s\S]*SET status = 'cancelled'[\s\S]*vt\.source_open_task_id = ANY\(\$1::int\[\]\)[\s\S]*vt\.status IN \('pending', 'in_progress'\)[\s\S]*fv\.status IN \('scheduled', 'in_progress', 'ended'\)/);
  // A not-started visit left with no task is cancelled.
  assert.match(retrieval, /UPDATE field_visits fv[\s\S]*SET status = 'cancelled'[\s\S]*fv\.status = 'scheduled'[\s\S]*NOT EXISTS \([\s\S]*rest\.status <> 'cancelled'/);
  // Before the journal and the completion check, so both see the lines gone.
  const linesAt = retrieval.indexOf('UPDATE visit_tasks vt');
  assert.ok(linesAt > retrieval.indexOf("cancellation_reason = COALESCE(cancellation_reason, 'trial_not_settled')"));
  const after = reflection.slice(reflection.indexOf("taskType: 'device_retrieval'"));
  assert.match(after, /^[\s\S]*?checkAndCompleteVisit\(vt\.field_visit_id/);
});

test('retrieval: the journal records the lines and emptied visits, and the revert puts them back', () => {
  assert.match(stageJournal, /deviceVisitTasks: Array<\{ id: number; status: string; visitId: number; visitStatus: string/);
  assert.match(stageJournal, /JOIN open_tasks ot ON ot\.id = vt\.source_open_task_id[\s\S]*vt\.status IN \('pending', 'in_progress'\)/);
  assert.match(stageJournal, /cancelledVisitTasks,\s*cancelledVisits,/);

  const revert = between(stageReversal, 'export function reverseVisitDeviceStage', 'const openTaskStatus = await finishStage');
  // D3: refused unless every line and visit is still as the result left it.
  assert.match(revert, /for \(const visit of effects\.cancelledVisits \?\? \[\]\)[\s\S]*FROM field_visits WHERE id = \$1 FOR UPDATE[\s\S]*now\.status !== visit\.after[\s\S]*fail\(/);
  assert.match(revert, /for \(const line of effects\.cancelledVisitTasks \?\? \[\]\)[\s\S]*FROM visit_tasks WHERE id = \$1 FOR UPDATE[\s\S]*now\.status !== line\.after[\s\S]*fail\(/);
  // Checks come before the operation; restores after it.
  assert.ok(revert.indexOf('now.status !== line.after') < revert.indexOf('await openOperation('));
  assert.match(revert.slice(revert.indexOf('await openOperation(')), /UPDATE field_visits SET status = \$2, cancellation_notes = \$3[\s\S]*UPDATE visit_tasks SET status = \$2/);
});

test('collection: the task page no longer reverses a visit result, so it cannot strand the task', () => {
  // The old route returned the money but left the visit result standing.
  const route = between(openTasksRoute, "router.post('/:id/reverse-collection'", '});');
  assert.match(route, /res\.status\(409\)/);
  assert.doesNotMatch(route, /reverseInstallmentCollection|BEGIN/);
  assert.doesNotMatch(openTasksRoute, /reverseInstallmentCollection/);
  // The office result keeps its own journaled reversal.
  assert.match(openTasksRoute, /router\.post\('\/:id\/office-collection\/:resultId\/reverse'/);
  // The page offers the button only for an office result; a visit result is read-only
  // (the result tab already links to its visit).
  assert.doesNotMatch(collectionPage, /api\.openTasks\.reverseCollection\(/);
  const actions = between(collectionPage, 'function collectionResultActions', 'const collectionExtension');
  assert.equal(actions.match(/<ReverseCollectionAction/g)?.length, 1);
  assert.match(actions.slice(actions.indexOf('task.collectionReversal')), /^task\.collectionReversal\?\.reversedAt\) \{\s*return <div[^>]*>تم عكس هذا التحصيل\.<\/div>;\s*\}\s*return null;/);
});

test('maintenance: a revert undoes what the previous decision created before the task turns active', () => {
  // The next periodic remembers the task whose «تمت» created it.
  const generate = between(periodicTasks, 'export async function generateNextPeriodicMaintenanceTask(', 'export async function createManualPeriodicMaintenanceTask(');
  assert.match(generate, /source_context_type, source_context_id[\s\S]*'periodic_result', \$8[\s\S]*completedPeriodicTaskId,\s*\],/);

  // DEF-045: a saved result is never overwritten. It is reverted first, then approved again.
  assert.doesNotMatch(emergencyRoute, /router\.put\('\/:taskId\/costs'/);
  const approve = between(emergencyRoute, "router.post('/:taskId/approve'", 'recordMaintenanceMovement(');
  assert.match(approve, /AND reverted_at IS NULL\) AS saved[\s\S]*FOR UPDATE OF vt,ot,fv/);
  assert.match(approve, /locked\.saved[\s\S]{0,200}throw new ResultValidationError\([^)]*409\)/);
  assert.match(approve, /if\(!prior\.rowCount\) throw new ResultValidationError\('يجب التراجع عن النتيجة أولاً',409\)/);
  // A legacy follow-up link stops the approval instead of being dropped or duplicated.
  assert.match(approve, /if\(prior\?\.follow_up_task_id[\s\S]{0,120}throw new ResultValidationError\([^)]*409\)/);
  // Another open periodic on the device is named, not a database error.
  const statusAt = approve.indexOf('UPDATE open_tasks SET status=$1');
  assert.ok(statusAt > 0);
  assert.match(approve.slice(0, statusAt), /على الجهاز صيانة دورية مفتوحة أخرى/);
  // The approval opens no second task for a follow-up.
  assert.doesNotMatch(approve, /INSERT INTO open_tasks/);

  // Reverting: the next periodic must be untouched, or the revert is refused.
  const inspect = between(maintenanceReversal, 'export async function inspectMaintenance(', 'async function restore(');
  assert.match(inspect, /if\(reverting&&created\.nextPeriodicTaskIds\.length\)[\s\S]*source_context_type='periodic_result' AND source_context_id=\$2 AND assigned_team_key IS NULL[\s\S]*NOT EXISTS\(SELECT 1 FROM visit_tasks[\s\S]*NOT EXISTS\(SELECT 1 FROM contact_target_open_tasks[\s\S]*blocked\('الصيانة الدورية التالية مرتبطة بإجراء'/);
  // It is cancelled before the task turns active again (unique active periodic per device).
  const reverse = maintenanceReversal.slice(maintenanceReversal.indexOf('export async function reverseMaintenance('));
  const cancelAt = reverse.indexOf("UPDATE open_tasks SET status='cancelled',cancellation_reason=$2");
  const restoreAt = reverse.indexOf("restore(db,'open_tasks'");
  assert.ok(cancelAt > 0 && restoreAt > cancelAt);
  assert.match(reverse.slice(cancelAt, restoreAt), /if\(!child\.rowCount\) throw new MaintenanceReversalError/);
});
