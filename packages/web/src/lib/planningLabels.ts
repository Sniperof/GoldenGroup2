const NO_TEAM_NAME = 'اسم الفريق غير متاح';

export function teamDisplayName(label?: string | null): string {
  const name = label?.trim();
  if (!name || /^(?:(?:team|solo)_\d+|فريق(?: طوارئ)?(?: #\d+)?)$/.test(name)) {
    return NO_TEAM_NAME;
  }
  return name;
}

const CONTACT_STATUS = new Map([
  ['new', 'جاهزة'],
  ['ready', 'جاهزة'],
  ['queued', 'ضمن القائمة'],
  ['in_call_list', 'قيد المعالجة'],
  ['contacted', 'تم التواصل'],
  ['booked', 'محجوزة'],
  ['closed', 'مغلقة'],
  ['cancelled', 'ملغاة'],
]);

export function contactTargetStatusLabel(status: string): string {
  return CONTACT_STATUS.get(status) ?? 'حالة غير محددة';
}
