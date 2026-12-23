const LEGACY_ROLES = new Map([
  ['system', 'النظام'],
  ['app', 'تطبيق الزبون'],
  ['backfill', 'سجل سابق'],
  ['system_admin', 'مدير النظام'],
  ['branch_manager', 'مدير الفرع'],
  ['company_manager', 'مدير الشركة'],
  ['customer_service_supervisor', 'مشرفة خدمة زبائن'],
  ['supervisor', 'مشرف'],
  ['technician', 'فني'],
  ['trainee', 'متدرب'],
  ['telemarketer', 'مسوق هاتفي'],
]);

export function historicalRoleLabel(value?: string | null): string | null {
  const role = value?.trim();
  if (!role) return null;
  if (/[\u0621-\u064A]/.test(role)) return role;
  return LEGACY_ROLES.get(role.toLowerCase()) ?? 'اسم الدور غير متاح';
}
