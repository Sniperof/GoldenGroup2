import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const route = readFileSync(new URL('./emergencyResult.ts', import.meta.url), 'utf8');
const form = readFileSync(new URL('../../web/src/components/emergency/result-phases/MaintenanceActionsForm.tsx', import.meta.url), 'utf8');

test('saving a maintenance result refuses a new inactive catalog part (DEC-012 §5, 2026-12-21)', () => {
  assert.match(route, /findUnavailableSparePartsForNewCommercialUse\(db,catalogIds\)/);
  // Customer-stock parts and parts this task already recorded stay accepted.
  assert.match(route, /!p\.sourceDeliveryId&&p\.sparePartId/);
  assert.match(route, /FROM emergency_result_parts WHERE open_task_id=\$1 AND spare_part_id = ANY/);
  assert.match(route, /غير نشطة في الكتالوج؛ اختر قطعة نشطة/);
});

test('the part picker offers active parts, and an inactive one only while it is being edited', () => {
  assert.match(form, /p\.isActive !== false \|\| p\.id === Number\(draft\.sparePartId\)/);
});
