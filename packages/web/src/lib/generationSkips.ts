// Why «اعتماد المتبقي» left tasks out of the call list, from the `skipped`
// rows of POST /telemarketing/task-lists/generate-from-plan.
const REASON_TEXT: Record<string, string> = {
  already_queued_today: 'في قائمة فريق آخر لليوم نفسه',
  no_contact_target: 'زبونها أُغلق أو أخذه فريق آخر في اليوم نفسه',
  contact_target_closed: 'جهة اتصالها مغلقة',
  state_changed: 'تغيّرت حالتها أو حالة زبونها قبل الاعتماد',
};

/** «5 متجاوزة: 3 في قائمة فريق آخر…، 2 جهة اتصالها مغلقة»; '' when none. */
export function describeGenerationSkips(skipped: { reason: string }[] | null | undefined): string {
  if (!skipped?.length) return '';
  const counts = new Map<string, number>();
  for (const { reason } of skipped) {
    const text = REASON_TEXT[reason] ?? 'سبب غير محدد';
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([text, count]) => `${count} ${text}`);
  return `${skipped.length} متجاوزة: ${parts.join('، ')}`;
}
