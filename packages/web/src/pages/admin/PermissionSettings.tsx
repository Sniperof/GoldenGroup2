import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { isScopeSupported } from '@golden-crm/shared';
import { trpc } from '../../lib/trpc';
import type { PermissionScopeUsage } from '../../lib/trpc-contract';
import { authFetch } from '../../lib/authFetch';
import { useAuthStore } from '../../hooks/useAuthStore';
import type { Permission } from '../../hooks/useRoleStore';
import {
  SCOPES, SCOPE_LABELS, buildCatalog, normalizeArabic, scopeNote, type Entry, type ScopeType,
} from '../../lib/permissionPages';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import PageHeader from '../../components/ui/PageHeader';
import { AlertTriangle, Check, Loader2, Lock, Search, Shield } from '../../components/ui/icons';
import { SCOPE_ICONS, pageIcon, sectionIcon } from './rolePermissions/icons';
import { countChanges, countPermissions, countRoles } from './rolePermissions/wording';

type Filter = 'all' | 'assigned' | 'idle' | 'changed';
type Allowed = Record<string, ScopeType[]>;

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'الكل' },
  { id: 'assigned', label: 'تدعم «المسند إليه»' },
  { id: 'idle', label: 'أدوار بنطاق لا يعمل' },
  { id: 'changed', label: 'ما غيّرته' },
];

const SCOPE_MEANING: Record<ScopeType, string> = {
  ASSIGNED: 'السجلات المسندة إلى المستخدم نفسه فقط.',
  BRANCH: 'كل سجلات الفروع المعيَّن عليها المستخدم.',
  GLOBAL: 'سجلات الشركة كلها. متاح دائماً ولا يمكن إيقافه.',
};

const sameScopes = (a: ScopeType[], b: ScopeType[]) => SCOPES.every(s => a.includes(s) === b.includes(s));
const readAllowed = (permissions: Permission[]): Allowed =>
  Object.fromEntries(permissions.map(p => [p.key, SCOPES.filter(s => s === 'GLOBAL' || p.allowedScopes?.includes(s))]));

/** Which scopes may be picked for each permission. What the code does not apply cannot be switched on. */
export default function PermissionSettings() {
  const isSuperAdmin = useAuthStore(s => s.user)?.isSuperAdmin === true;
  if (!isSuperAdmin) return <Navigate to="/admin/roles" replace />;
  return <PermissionScopesScreen />;
}

function PermissionScopesScreen() {
  const [permissions, setPermissions] = useState<Permission[] | null>(null);
  const [usage, setUsage] = useState<PermissionScopeUsage[]>([]);
  const [draft, setDraft] = useState<Allowed>({});
  const [loadFailed, setLoadFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [sectionId, setSectionId] = useState<string | null>(null);
  const [details, setDetails] = useState<{ key: string; scope: ScopeType } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [justSaved, setJustSaved] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const [rows, holders] = await Promise.all([trpc.roles.allPermissions.query(), trpc.roles.permissionScopeUsage.query()]);
      setPermissions(rows);
      setUsage(holders);
      setDraft(readAllowed(rows));
    } catch {
      setLoadFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const catalog = useMemo(() => buildCatalog(permissions ?? []), [permissions]);
  const saved = useMemo(() => readAllowed(permissions ?? []), [permissions]);
  const holdersOf = useMemo(() => {
    const map = new Map<string, PermissionScopeUsage[]>();
    for (const u of usage) {
      const id = `${u.key}|${u.scope}`;
      map.set(id, [...(map.get(id) ?? []), u]);
    }
    return (key: string, scope: ScopeType) => map.get(`${key}|${scope}`) ?? [];
  }, [usage]);
  const changed = useMemo(() => Object.keys(draft).filter(k => saved[k] && !sameScopes(draft[k], saved[k])), [draft, saved]);

  useEffect(() => {
    if (!changed.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed.length]);

  if (loadFailed) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4">
        <p className="text-slate-700">تعذّر تحميل نطاقات الصلاحيات.</p>
        <Button onClick={() => void load()}>إعادة المحاولة</Button>
      </div>
    );
  }
  if (!permissions) {
    return <div className="h-full flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-sky-400" /></div>;
  }

  const isIdle = (key: string) => SCOPES.some(s => !isScopeSupported(key, s) && holdersOf(key, s).length > 0);
  const matchesFilter: Record<Filter, (key: string) => boolean> = {
    all: () => true,
    assigned: key => isScopeSupported(key, 'ASSIGNED'),
    idle: isIdle,
    changed: key => changed.includes(key),
  };
  // A key shared by several pages is set once, on the first of them.
  const allEntries = [...catalog.entries.values()];
  const counts = Object.fromEntries(FILTERS.map(f => [f.id, allEntries.filter(e => matchesFilter[f.id](e.key)).length])) as Record<Filter, number>;
  const q = normalizeArabic(query);
  const matches = (e: Entry, pageLabel: string) => matchesFilter[filter](e.key) && (!q
    || [e.officialName, e.label, pageLabel].some(text => normalizeArabic(text).includes(q))
    || e.key.includes(query.trim().toLowerCase()));

  // Searching or filtering looks through every section; otherwise one section at a time.
  const wholeSystem = !!q || filter !== 'all';
  const currentSection = catalog.sections.find(s => s.id === sectionId) ?? catalog.sections[0];
  const pages = (wholeSystem ? catalog.pages : currentSection?.pages ?? [])
    .map(page => ({ page, entries: page.entries.filter(e => catalog.entries.get(e.key)?.pageId === page.id && matches(e, page.label)) }))
    .filter(p => p.entries.length > 0);

  function press(key: string, scope: ScopeType) {
    const on = draft[key].includes(scope);
    // Withdrawing a scope a role holds would take the permission away from its users.
    if (on && saved[key].includes(scope) && holdersOf(key, scope).length > 0) {
      setDetails(d => (d?.key === key && d.scope === scope ? null : { key, scope }));
      return;
    }
    setDetails(null);
    setJustSaved(false);
    setDraft({ ...draft, [key]: SCOPES.filter(s => (s === scope ? !on : draft[key].includes(s))) });
  }

  async function save() {
    setSaving(true);
    setError('');
    try {
      const ids = new Map((permissions ?? []).map(p => [p.key, p.id]));
      const res = await authFetch('/api/admin/permissions/scopes', {
        method: 'PUT',
        body: JSON.stringify({ updates: changed.map(key => ({ id: ids.get(key), allowedScopes: draft[key] })) }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || 'تعذّر الحفظ. أعد المحاولة.');
      await load();
      setReviewing(false);
      setJustSaved(true);
    } catch (e: unknown) {
      setError((e as Error)?.message || 'تعذّر الحفظ. أعد المحاولة.');
    } finally {
      setSaving(false);
    }
  }

  function scopeButton(entry: Entry, scope: ScopeType) {
    const { key } = entry;
    const holders = holdersOf(key, scope).length;
    const supported = isScopeSupported(key, scope);
    const note = scopeNote(key, scope);
    const Icon = SCOPE_ICONS[scope];
    const label = `${SCOPE_LABELS[scope]}: ${entry.officialName}`;
    const used = holders > 0 ? countRoles(holders) : '';
    const isOpen = details?.key === key && details.scope === scope;

    if (!supported || scope === 'GLOBAL') {
      const canList = holders > 0;
      const tone = supported ? 'border-sky-200 bg-sky-50 text-sky-700' : canList ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-dashed border-slate-200 bg-slate-50 text-slate-400';
      return (
        <button
          key={scope}
          type="button"
          disabled={!canList}
          aria-expanded={canList ? isOpen : undefined}
          onClick={() => setDetails(isOpen ? null : { key, scope })}
          title={supported ? SCOPE_MEANING.GLOBAL : note ?? undefined}
          aria-label={`${label}، ${supported ? 'متاح دائماً' : `غير مدعوم، ${note}`}${used ? `، ${used}` : ''}`}
          className={`no-pill w-full rounded-xl border px-2.5 py-2 text-right disabled:cursor-default ${tone}`}
        >
          <span className="flex items-center gap-1.5 text-sm font-medium">
            <Icon className="w-4 h-4 shrink-0" aria-hidden />
            <span className="flex-1 whitespace-nowrap">{SCOPE_LABELS[scope]}</span>
            {supported ? <Check className="w-4 h-4" aria-hidden /> : <Lock className="w-3.5 h-3.5" aria-hidden />}
          </span>
          <span className="block text-xs mt-0.5">{used || (supported ? 'متاح دائماً' : 'غير مدعوم')}</span>
        </button>
      );
    }

    const on = draft[key].includes(scope);
    return (
      <button
        key={scope}
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        onClick={() => press(key, scope)}
        className={`no-pill w-full rounded-xl border px-2.5 py-2 text-right transition-colors ${
          on ? 'border-sky-400 bg-sky-50 text-sky-700 hover:border-sky-600' : 'border-slate-200 bg-white text-slate-500 hover:border-sky-300'
        }`}
      >
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <Icon className="w-4 h-4 shrink-0" aria-hidden />
          <span className="flex-1 whitespace-nowrap">{SCOPE_LABELS[scope]}</span>
          {on && <Check className="w-4 h-4" aria-hidden />}
        </span>
        <span className="block text-xs mt-0.5">{on ? used || 'متاح، غير مستخدم' : 'موقوف'}</span>
      </button>
    );
  }

  function row(entry: Entry) {
    const { key } = entry;
    const isChanged = changed.includes(key);
    const notes = [...new Set(SCOPES.filter(s => (isScopeSupported(key, s) ? draft[key].includes(s) : s !== 'ASSIGNED' || holdersOf(key, s).length > 0))
      .flatMap(s => { const note = scopeNote(key, s); return note ? [`«${SCOPE_LABELS[s]}»: ${note}`] : []; }))];
    const open = details?.key === key ? details : null;
    return (
      <li key={key} data-key={key} className={`px-5 py-3.5 ${isChanged ? 'bg-sky-50/60' : ''}`}>
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_27rem] lg:items-center">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-800">
              {entry.officialName}
              {isChanged && <span className="mr-2 text-xs font-medium text-sky-700">تغيّرت</span>}
            </p>
            {(entry.kind !== 'gate' || catalog.pages.find(p => p.id === entry.pageId)?.variants) && normalizeArabic(entry.label) !== normalizeArabic(entry.officialName) && <p className="text-xs text-slate-500">في صفحة الدور: {entry.label}</p>}
            {notes.map(note => <p key={note} className="text-xs text-slate-500 mt-0.5">{note}</p>)}
          </div>
          <div className="grid grid-cols-3 gap-2">{SCOPES.map(scope => scopeButton(entry, scope))}</div>
        </div>
        {open && (
          <div className="mt-3 rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 text-sm text-slate-700">
            <p>
              {open.scope === 'GLOBAL' && isScopeSupported(key, 'GLOBAL')
                ? 'أدوار تحمل هذه الصلاحية على «كل الفروع»:'
                : isScopeSupported(key, open.scope)
                  ? `لا يمكن إيقاف «${SCOPE_LABELS[open.scope]}» الآن، لأن مستخدمي هذه الأدوار سيفقدون الصلاحية. غيّر نطاقها في الدور أولاً:`
                  : `هذه الأدوار تحمل «${SCOPE_LABELS[open.scope]}» دون أن يطبّقه النظام. افتح الدور واضغط «صحّح النطاقات»:`}
            </p>
            <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
              {holdersOf(key, open.scope).map(h => (
                <Link key={h.roleId} to={`/admin/roles/${h.roleId}/permissions`} className="font-medium text-sky-600 underline underline-offset-4 hover:text-sky-700">{h.roleName}</Link>
              ))}
            </p>
          </div>
        )}
      </li>
    );
  }

  return (
    <div className="h-full flex flex-col bg-slate-50">
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-6xl mx-auto px-4 lg:px-6 py-6 space-y-4">
          <PageHeader
            title="نطاقات الصلاحيات"
            subtitle="ما تتيحه هنا هو ما يظهر عند منح الصلاحية لدور. النطاق الذي لا يطبّقه النظام مقفل ولا يظهر في صفحة الدور."
            icon={(
              <div className="w-10 h-10 rounded-xl bg-sky-500 flex items-center justify-center shrink-0">
                <Shield className="w-5 h-5 text-white" />
              </div>
            )}
          />

          <dl className="grid gap-3 sm:grid-cols-3">
            {SCOPES.map(scope => {
              const Icon = SCOPE_ICONS[scope];
              return (
                <div key={scope} className="flex items-start gap-3 rounded-2xl border border-slate-200 bg-white p-4">
                  <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-sky-50 text-sky-600"><Icon className="w-5 h-5" aria-hidden /></span>
                  <div>
                    <dt className="text-sm font-bold text-slate-800">{SCOPE_LABELS[scope]}</dt>
                    <dd className="text-xs text-slate-600 mt-0.5">{SCOPE_MEANING[scope]}</dd>
                  </div>
                </div>
              );
            })}
          </dl>

          {justSaved && <p role="status" className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800">حُفظت النطاقات.</p>}
          {counts.idle > 0 && filter !== 'idle' && (
            <div className="flex items-center gap-x-3 gap-y-2 flex-wrap rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden />
              <p className="flex-1 min-w-[14rem]">{countPermissions(counts.idle)} تحملها أدوار بنطاق لا يطبّقه النظام.</p>
              <Button size="sm" variant="secondary" onClick={() => { setQuery(''); setFilter('idle'); }}>عرضها</Button>
            </div>
          )}

          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 right-3 pointer-events-none" aria-hidden />
              <input
                type="search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="ابحث باسم الصلاحية أو الصفحة"
                aria-label="ابحث عن صلاحية"
                className="w-full border border-slate-200 bg-slate-50 focus:bg-white pr-9 pl-3 py-2 text-sm"
              />
            </div>
            <div role="radiogroup" aria-label="تصفية الصلاحيات" className="flex flex-wrap gap-0.5 rounded-xl bg-slate-100 p-1 w-fit max-w-full">
              {FILTERS.map(f => (
                <button
                  key={f.id}
                  type="button"
                  role="radio"
                  aria-checked={filter === f.id}
                  onClick={() => setFilter(f.id)}
                  className={`no-pill rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${filter === f.id ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  {f.label} <span className="text-xs tabular-nums opacity-80">{counts[f.id]}</span>
                </button>
              ))}
            </div>
            {!wholeSystem && (
              <div role="tablist" aria-label="أقسام النظام" className="flex flex-wrap gap-2">
                {catalog.sections.map(section => {
                  const Icon = sectionIcon(section.id);
                  const active = section.id === currentSection?.id;
                  return (
                    <button
                      key={section.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setSectionId(section.id)}
                      className={`no-pill inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-sm transition-colors ${active ? 'border-sky-500 bg-sky-500 text-white font-semibold' : 'border-slate-200 text-slate-700 hover:border-sky-300'}`}
                    >
                      <Icon className="w-4 h-4" aria-hidden />
                      {section.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {pages.map(({ page, entries }) => {
            const Icon = pageIcon(page);
            return (
              <section key={page.id} className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
                <header className="flex items-center gap-3 px-5 py-3 border-b border-slate-100 bg-slate-50">
                  <Icon className="w-5 h-5 text-sky-600" aria-hidden />
                  <h2 className="flex-1 text-base font-bold text-slate-800">{page.label}</h2>
                  <span className="text-xs text-slate-500">{countPermissions(entries.length)}</span>
                </header>
                <ul className="divide-y divide-slate-100">{entries.map(row)}</ul>
              </section>
            );
          })}
          {pages.length === 0 && (
            <p className="py-12 text-center text-sm text-slate-500">
              {filter === 'changed' && !q ? 'لم تغيّر شيئاً بعد.' : 'لا صلاحيات مطابقة. جرّب كلمة أخرى أو اختر «الكل».'}
            </p>
          )}
        </div>
      </div>

      {changed.length > 0 && (
        <div className="shrink-0 bg-white border-t border-slate-200 px-4 lg:px-6 py-3 flex items-center gap-2 flex-wrap">
          <p className="flex-1 min-w-[10rem] text-sm font-semibold text-slate-800">تغييرات لم تُحفظ: {changed.length}</p>
          <Button variant="secondary" onClick={() => { setDraft(saved); setDetails(null); }}>إلغاء التغييرات</Button>
          <Button onClick={() => { setError(''); setReviewing(true); }}>مراجعة وحفظ</Button>
        </div>
      )}

      <Modal
        isOpen={reviewing}
        onClose={() => setReviewing(false)}
        closeOnBackdrop={!saving}
        size="lg"
        bodyClassName="px-5 py-4"
        title={`مراجعة ${countChanges(changed.length)}`}
        footer={(
          <>
            <Button variant="secondary" onClick={() => setReviewing(false)} disabled={saving}>متابعة التعديل</Button>
            <Button onClick={() => void save()} loading={saving}>حفظ التغييرات</Button>
          </>
        )}
      >
        <p className="text-sm text-slate-600">يتغيّر ما يُعرض عند منح الصلاحيات للأدوار. صلاحيات المستخدمين الحاليين لا تتأثر.</p>
        <ul className="mt-3 divide-y divide-slate-100">
          {changed.map(key => {
            const added = draft[key].filter(s => !saved[key].includes(s));
            const removed = saved[key].filter(s => !draft[key].includes(s));
            const names = (scopes: ScopeType[]) => scopes.map(s => `«${SCOPE_LABELS[s]}»`).join(' و');
            return (
              <li key={key} className="py-2 text-sm text-slate-800">
                {catalog.entries.get(key)?.officialName}
                {added.length > 0 && <span className="block text-xs text-emerald-700">أُتيح {names(added)}</span>}
                {removed.length > 0 && <span className="block text-xs text-amber-700">أُوقف {names(removed)}</span>}
              </li>
            );
          })}
        </ul>
        {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      </Modal>
    </div>
  );
}
