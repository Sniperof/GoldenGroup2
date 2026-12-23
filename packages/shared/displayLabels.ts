// Display labels: the one way to turn a stored code into text a user reads.
//
// A machine key (`device_demo`, `in_scheduling`, `cash`...) is never shown to a
// user. A lookup that misses shows «غير معروف» and logs the key once, so the
// missing label is found and added to its map instead of leaking to the UI.
// A value that is not a machine key (free Arabic text, a migrated label) is
// shown as it is.

import {
  OPEN_TASK_FAMILY_LABELS,
  OPEN_TASK_PHASE_LABELS,
  OPEN_TASK_REASON_LABELS,
  OPEN_TASK_STATUS_LABELS,
  OPEN_TASK_TYPE_LABELS,
} from './types.js';

export const UNKNOWN_LABEL = 'غير معروف';

export const CONTACT_TARGET_STATUS_LABELS: Readonly<Record<string, string>> = {
  new: 'جاهزة',
  ready: 'جاهزة',
  queued: 'ضمن القائمة',
  in_call_list: 'قيد المعالجة',
  contacted: 'تم التواصل',
  booked: 'محجوزة',
  closed: 'مغلقة',
  cancelled: 'ملغاة',
};

export function contactTargetStatusLabel(status: string | null | undefined): string {
  return status && Object.prototype.hasOwnProperty.call(CONTACT_TARGET_STATUS_LABELS, status)
    ? CONTACT_TARGET_STATUS_LABELS[status]! : 'حالة غير محددة';
}

/**
 * Field visit status wording, the visits-list terms (chosen by the user
 * 2026-12-09 as the one wording for the whole project).
 */
export const FIELD_VISIT_STATUS_LABELS: Readonly<Record<string, string>> = {
  scheduled: 'مجدولة',
  in_progress: 'قيد التنفيذ',
  ended: 'منتهية ميدانياً',
  completed: 'مكتملة',
  not_completed: 'لم تكتمل',
  cancelled: 'ملغاة',
  closed: 'مغلقة',
  // Legacy states (DEC-004 removed them); kept so old rows still read in Arabic.
  postponed_by_company: 'مؤجلة (الشركة)',
  postponed_by_customer: 'مؤجلة (الزبون)',
  needs_reschedule: 'تحتاج إعادة جدولة',
};

type LabelMap = { readonly [key: string]: string | undefined };

const MACHINE_KEY = /^[a-z][a-z0-9]*([_.-][a-z0-9]+)*$/;

/** True for a stored code such as `device_demo` or `cash`; false for display text. */
export function isMachineKey(value: string): boolean {
  return MACHINE_KEY.test(value);
}

const reported = new Set<string>();

function reportMissing(key: string): void {
  if (reported.has(key)) return;
  reported.add(key);
  globalThis.console?.warn?.(`[labels] no display label for code "${key}"`);
}

/**
 * The label of `key` in `map`. A missing label never returns a machine key:
 * it returns «غير معروف» (and logs the key). Null/undefined/'' pass through,
 * so `labelOf(map, x) ?? '—'` keeps working.
 */
export function labelOf(map: LabelMap, key: string): string;
export function labelOf(map: LabelMap, key: string | null | undefined): string | null | undefined;
export function labelOf(map: LabelMap, key: string | null | undefined): string | null | undefined {
  if (key == null || key === '') return key;
  const text = String(key);
  const label = Object.prototype.hasOwnProperty.call(map, text) ? map[text] : undefined;
  if (label) return label;
  if (!isMachineKey(text)) return text;
  reportMissing(text);
  return UNKNOWN_LABEL;
}

/**
 * Contract status wording, the contracts-list terms (chosen by the user
 * 2026-12-09 as the one wording for the whole project).
 */
export const CONTRACT_STATUS_LABELS: Readonly<Record<string, string>> = {
  draft: 'مسودة',
  active: 'فعال',
  completed: 'مكتمل',
  cancelled: 'ملغي',
  discarded: 'مرفوض',
  // Shown elsewhere only; kept with their existing terms.
  pending: 'قيد المراجعة',
  suspended: 'موقوف',
  closed: 'مُقفَل',
};

export function contractStatusLabel(key: string): string;
export function contractStatusLabel(key: string | null | undefined): string | null | undefined;
export function contractStatusLabel(key: string | null | undefined) {
  return labelOf(CONTRACT_STATUS_LABELS, key);
}

export function visitStatusLabel(key: string): string;
export function visitStatusLabel(key: string | null | undefined): string | null | undefined;
export function visitStatusLabel(key: string | null | undefined) {
  return labelOf(FIELD_VISIT_STATUS_LABELS, key);
}

export function taskTypeLabel(key: string): string;
export function taskTypeLabel(key: string | null | undefined): string | null | undefined;
export function taskTypeLabel(key: string | null | undefined) {
  return labelOf(OPEN_TASK_TYPE_LABELS, key);
}

export function taskStatusLabel(key: string): string;
export function taskStatusLabel(key: string | null | undefined): string | null | undefined;
export function taskStatusLabel(key: string | null | undefined) {
  return labelOf(OPEN_TASK_STATUS_LABELS, key);
}

export function taskFamilyLabel(key: string): string;
export function taskFamilyLabel(key: string | null | undefined): string | null | undefined;
export function taskFamilyLabel(key: string | null | undefined) {
  return labelOf(OPEN_TASK_FAMILY_LABELS, key);
}

export function taskReasonLabel(key: string): string;
export function taskReasonLabel(key: string | null | undefined): string | null | undefined;
export function taskReasonLabel(key: string | null | undefined) {
  return labelOf(OPEN_TASK_REASON_LABELS, key);
}

export function taskPhaseLabel(key: string): string;
export function taskPhaseLabel(key: string | null | undefined): string | null | undefined;
export function taskPhaseLabel(key: string | null | undefined) {
  return labelOf(OPEN_TASK_PHASE_LABELS, key);
}
