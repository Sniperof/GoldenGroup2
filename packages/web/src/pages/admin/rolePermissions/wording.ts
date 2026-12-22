import { countLabel, type Catalog, type Page } from '../../../lib/permissionPages';

export const countActions = (n: number) => countLabel(n, 'إجراء واحد', 'إجراءان', 'إجراءات', 'إجراءً');
export const countChanges = (n: number) => countLabel(n, 'تغيير واحد', 'تغييران', 'تغييرات', 'تغييراً');
export const countPermissions = (n: number) => countLabel(n, 'صلاحية واحدة', 'صلاحيتان', 'صلاحيات', 'صلاحيةً');
export const countRoles = (n: number) => countLabel(n, 'دور واحد', 'دوران', 'أدوار', 'دوراً');
export const countUsers = (n: number) => countLabel(n, 'مستخدم واحد', 'مستخدمان', 'مستخدمين', 'مستخدماً');

/** Where a key acts, for lists that mix pages. */
export function pageLabelOf(catalog: Catalog, key: string): string {
  const entry = catalog.entries.get(key);
  if (!entry) return '';
  if (entry.shared) return 'كل صفحات المهام';
  return catalog.pages.find(p => p.id === entry.pageId)?.label ?? '';
}

/** Label that still makes sense outside its page. */
export function fullLabelOf(catalog: Catalog, key: string): string {
  const entry = catalog.entries.get(key);
  if (!entry) return key;
  const page = catalog.pages.find(p => p.id === entry.pageId);
  if (entry.kind === 'gate' && page?.variants) return `قوائم الاتصال: ${entry.label}`;
  if (entry.kind === 'tab') return `يرى: ${entry.label}`;
  return entry.label;
}

export const seesText = (page: Page) => (page.noun ? `يرى ${page.noun}` : 'يفتح الصفحة');
