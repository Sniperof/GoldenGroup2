// Wording and date rules shared by the service agreement screens.

/** Today in the user's own timezone (the UTC day is still yesterday after midnight here). */
export function todayYmd(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** Form value for "no fixed plan"; stored as an empty maintenance plan. */
export const BY_VISITS_PLAN = 'by_visits';

export const MAINTENANCE_PLAN_OPTIONS = [
  { value: 'monthly', label: 'شهري' },
  { value: 'quarterly', label: 'كل 3 أشهر' },
  { value: 'semi_annual', label: 'كل 6 أشهر' },
  { value: 'annual', label: 'سنوي' },
  { value: BY_VISITS_PLAN, label: 'حسب عدد الزيارات' },
];

export function maintenancePlanLabel(agreement: { maintenancePlan?: string | null; visitsCount?: number | null }): string {
  if (!agreement.maintenancePlan) return agreement.visitsCount ? 'حسب عدد الزيارات' : '—';
  return MAINTENANCE_PLAN_OPTIONS.find((o) => o.value === agreement.maintenancePlan)?.label ?? agreement.maintenancePlan;
}

/** Still stored as active, but past its end date: it covers nothing and can be renewed. */
export function agreementHasEnded(agreement: { status: string; endDate?: string | null }, today = todayYmd()): boolean {
  return agreement.status === 'active' && !!agreement.endDate && String(agreement.endDate).slice(0, 10) < today;
}

const NOT_SCHEDULED: Record<string, string> = {
  device_not_active: 'الجهاز غير فعّال؛ تُنشأ الدورية بعد تشغيله.',
  missing_active_service_agreement: 'الاتفاقية لا تسري اليوم.',
  auto_generation_disabled: 'التوليد التلقائي للدوريات موقوف.',
  device_fields_incomplete: 'بيانات الجهاز ناقصة.',
  missing_activation_timestamp: 'لا يوجد تاريخ بداية للاتفاقية.',
  has_periodic_history: 'للجهاز دوريات سابقة؛ أنشئ الدورية من صفحته بالموعد المناسب.',
  due_before_agreement: 'تاريخ تشغيل الجهاز أقدم من الاتفاقية؛ أنشئ الدورية من صفحته بالموعد المناسب.',
};

/** Message when the agreement was saved without its first periodic visit; '' when none is needed. */
export function firstPeriodicNotice(first?: { createdTaskId: number | null; skippedReason: string | null } | null): string {
  if (!first || first.createdTaskId || first.skippedReason === 'active_periodic_exists') return '';
  return 'حُفظت الاتفاقية، ولم تُنشأ صيانة دورية تلقائياً. ' + (NOT_SCHEDULED[first.skippedReason ?? ''] ?? 'أنشئ الدورية من صفحة الجهاز.');
}
