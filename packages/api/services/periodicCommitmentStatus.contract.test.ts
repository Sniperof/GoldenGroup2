// DEC-031 — contract checks on the periodic commitment state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { trackingRowsSql } from '../routes/periodicTracking.js';
import { isEditableKey, normalizeSettingValue } from '../routes/systemSettingsValidation.js';

const service = readFileSync(new URL('./periodicMaintenanceTasks.ts', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../../../migrations/527_periodic_commitment_status.sql', import.meta.url), 'utf8');

function body(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  const next = source.indexOf('\nexport async function ', start + signature.length);
  return source.slice(start, next < 0 ? undefined : next);
}

test('the state is frozen before the auto-generate switch can return early', () => {
  const next = body(service, 'export async function generateNextPeriodicMaintenanceTask(');
  const freeze = next.indexOf('freezePeriodicCommitmentStatus(');
  const disabled = next.indexOf('!settings.autoGenerateEnabled');
  assert.ok(freeze > 0 && disabled > 0 && freeze < disabled);
  assert.match(next, /freezePeriodicCommitmentStatus\(db, completedPeriodicTaskId, executedByTaskId, settings\.commitmentGraceDays\)/);
});

test('a frozen state is never overwritten, and only live states are cleared', () => {
  const freeze = body(service, 'export async function freezePeriodicCommitmentStatus(');
  assert.match(freeze, /p\.commitment_status IS NULL/);
  assert.match(freeze, /WHEN v\.visit_date < p\.original_due_date - \$3::int THEN 'neutral'/);
  assert.match(freeze, /WHEN v\.visit_date <= p\.original_due_date \+ \$3::int THEN 'within'/);
  const clear = body(service, 'export async function clearPeriodicCommitmentStatus(');
  assert.match(clear, /commitment_source = 'execution'/);
});

test('the original due date is frozen by the database on every creation path', () => {
  assert.match(migration, /BEFORE INSERT OR UPDATE ON public\.open_task_periodic_payload/);
  assert.match(migration, /IF TG_OP = 'UPDATE' AND OLD\.original_due_date IS NOT NULL THEN\s+NEW\.original_due_date := OLD\.original_due_date;/);
});

test('the open periodic state starts on the due day and ends after the grace days', () => {
  const sql = trackingRowsSql('');
  assert.match(sql, /WHEN CURRENT_DATE < cur\.original_due - \$1::int THEN 'neutral'/);
  assert.match(sql, /WHEN CURRENT_DATE <= cur\.original_due \+ \$1::int THEN 'within'/);
  assert.match(sql, /ELSE 'outside'/);
  assert.match(sql, /THEN 'no_periodic'/);
});

test('grace days is an editable non-negative integer setting', () => {
  assert.ok(isEditableKey('periodic_commitment_grace_days'));
  assert.equal(normalizeSettingValue('periodic_commitment_grace_days', 0), '0');
  assert.equal(normalizeSettingValue('periodic_commitment_grace_days', '45'), '45');
  assert.throws(() => normalizeSettingValue('periodic_commitment_grace_days', -1));
});

test('D11: a successful disconnection cancels the open periodic without blocking', () => {
  const reflection = readFileSync(new URL('./visitTaskResultReflection.ts', import.meta.url), 'utf8');
  assert.match(
    reflection,
    /SET status = 'out_of_service'[\s\S]{0,200}?cancelOpenPeriodicMaintenanceForDisconnection\(db,/,
  );
  const fn = service.slice(service.indexOf('export async function cancelOpenPeriodicMaintenanceForDisconnection'));
  assert.match(fn, /cancellation_reason = 'فك الجهاز'/);
  assert.match(fn, /'device_disconnected'/);
  // A periodic already being executed is skipped, never thrown on.
  assert.match(fn, /AND NOT EXISTS \(/);
  assert.doesNotMatch(fn.slice(0, fn.indexOf('function parseMaintenancePlanDays')), /throw new/);
});

test('D11: the label carries the faulty flag', () => {
  const labels = readFileSync(new URL('./periodicCommitmentLabels.ts', import.meta.url), 'utf8');
  assert.match(labels, /deviceFaulty: r\.deviceStatus === 'faulty'/);
});

test('D12: the device lifecycle derives the commitment window steps', () => {
  const lifecycle = readFileSync(new URL('./deviceLifecycleTimeline.ts', import.meta.url), 'utf8');
  assert.match(lifecycle, /commitment: \[PERIODIC_TRACKING_PERMISSION\]/);
  assert.match(lifecycle, /const windowStart = addDays\(due, -grace\);/);
  assert.match(lifecycle, /const outsideStart = addDays\(due, grace \+ 1\);/);
  // The frozen grace governs an executed periodic; the setting only the open ones.
  assert.match(lifecycle, /executed \? Number\(p\.commitment_grace_days\) : Number\(settings\?\.commitmentGraceDays/);
});
