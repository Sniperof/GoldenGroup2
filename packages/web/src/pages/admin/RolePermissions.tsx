import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { scopeSupport } from '@golden-crm/shared';
import { useRoleStore } from '../../hooks/useRoleStore';
import type { Role, RolePermissionGrant } from '../../hooks/useRoleStore';
import { usePermissions } from '../../hooks/usePermissions';
import { trpc } from '../../lib/trpc';
import { confirmDialog } from '../../lib/dialogs';
import {
  SCOPE_LABELS, buildCatalog, diffGrants, diffSize, dropKey, fitGrants, fitScope, ineffectiveGrants, invalidGrants, scopeNote, type Grants,
} from '../../lib/permissionPages';
import Button from '../../components/ui/Button';
import { ChevronRight, Loader2, Undo2 } from '../../components/ui/icons';
import PermissionMenu from './rolePermissions/PermissionMenu';
import PageEditor from './rolePermissions/PageEditor';
import RoleSummary from './rolePermissions/RoleSummary';
import RoleCompare from './rolePermissions/RoleCompare';
import ReviewDialog from './rolePermissions/ReviewDialog';
import { countChanges, countPermissions, countUsers, fullLabelOf, pageLabelOf } from './rolePermissions/wording';

type Mode = 'summary' | 'edit' | 'compare';
const MODES: Array<{ id: Mode; label: string }> = [
  { id: 'summary', label: 'الملخّص' },
  { id: 'edit', label: 'التعديل' },
  { id: 'compare', label: 'المقارنة' },
];
const DEFAULT_PAGE = 'clients';

async function loadGrants(roleId: number): Promise<Grants> {
  const rows = await trpc.roles.getPermissions.query({ id: roleId });
  return Object.fromEntries(rows.map((p: RolePermissionGrant) => [p.key, p.scopeType]));
}

/** Permissions of one role, organised by the pages of the system. */
export default function RolePermissions() {
  const { id } = useParams<{ id: string }>();
  // Remounting per role drops every draft that belonged to the previous one.
  return <RolePermissionsScreen key={id} roleId={Number(id)} />;
}

function RolePermissionsScreen({ roleId }: { roleId: number }) {
  const navigate = useNavigate();
  const { hasPermission } = usePermissions();
  const { roles, allPermissions, fetchRoles, fetchPermissions, updateRolePermissions } = useRoleStore();
  const role = roles.find(r => r.id === roleId);
  const isProtectedRole = !!(role?.isSystem || role?.isProtected);
  const readOnly = !hasPermission('admin.roles.manage') || isProtectedRole;

  const [saved, setSaved] = useState<Grants | null>(null);
  const [grants, setGrants] = useState<Grants>({});
  const [history, setHistory] = useState<Grants[]>([]);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [mode, setMode] = useState<Mode>('summary');
  const [target, setTarget] = useState<{ pageId: string; focusKey?: string }>({ pageId: DEFAULT_PAGE });
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [justSaved, setJustSaved] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const [current] = await Promise.all([loadGrants(roleId), fetchRoles(), fetchPermissions()]);
      setSaved(current);
      setGrants(current);
      setHistory([]);
    } catch {
      setLoadError(true);
    } finally {
      setReady(true);
    }
  }, [roleId, fetchRoles, fetchPermissions]);
  useEffect(() => { void load(); }, [load]);

  const catalog = useMemo(() => buildCatalog(allPermissions), [allPermissions]);
  const changes = useMemo(() => (saved ? diffSize(diffGrants(saved, grants)) : 0), [saved, grants]);
  const invalid = useMemo(() => invalidGrants(catalog, grants), [catalog, grants]);
  const ineffective = useMemo(() => ineffectiveGrants(catalog, grants), [catalog, grants]);

  useEffect(() => {
    if (!changes) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changes]);

  // A new view starts at its top; a search hit scrolls itself into view instead.
  useLayoutEffect(() => {
    if (mode !== 'edit' || !target.focusKey) scrollRef.current?.scrollTo({ top: 0 });
  }, [mode, target]);

  function change(next: Grants) {
    if (readOnly || diffSize(diffGrants(grants, next)) === 0) return;
    setHistory(h => [...h, grants]);
    setGrants(next);
    setJustSaved(false);
  }

  function undo() {
    if (!history.length) return;
    setGrants(history[history.length - 1]);
    setHistory(history.slice(0, -1));
  }

  function openPage(pageId: string, focusKey?: string) {
    setTarget({ pageId, focusKey });
    setMode('edit');
  }

  async function goBack() {
    if (changes && !(await confirmDialog({
      title: 'لديك تغييرات غير محفوظة',
      message: `الخروج يلغي ${countChanges(changes)} على دور «${role?.displayName}».`,
      confirmText: 'إلغاء التغييرات والخروج',
      cancelText: 'البقاء هنا',
      tone: 'danger',
    }))) return;
    navigate('/admin/roles');
  }

  async function copyFrom(source: Grants, from: Role) {
    if (!(await confirmDialog({
      title: 'نسخ صلاحيات دور آخر',
      message: `ستحلّ صلاحيات «${from.displayName}» محلّ صلاحيات هذا الدور على الشاشة. لا يُحفظ شيء قبل المراجعة.`,
      confirmText: 'نسخ الصلاحيات',
    }))) return;
    // Scopes that do nothing are not copied along; the server refuses to give them anew.
    change(fitGrants(catalog, source));
    setMode('summary');
  }

  async function save() {
    setSaving(true);
    setSaveError('');
    try {
      const ids = new Map(allPermissions.map(p => [p.key, p.id]));
      await updateRolePermissions(roleId, Object.entries(grants).map(([key, scopeType]) => {
        const permissionId = ids.get(key);
        if (permissionId == null) throw new Error('قائمة الصلاحيات غير مكتملة. حدّث الصفحة ثم أعد المحاولة.');
        return { permissionId, scopeType };
      }));
      setSaved(grants);
      setHistory([]);
      setReviewing(false);
      setMode('summary');
      setJustSaved(true);
    } catch (e: unknown) {
      setSaveError((e as Error)?.message || 'تعذّر الحفظ. أعد المحاولة.');
    } finally {
      setSaving(false);
    }
  }

  if (!hasPermission('admin.roles.view')) return <Navigate to="/" replace />;
  if (!ready) {
    return <div className="h-full flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-sky-400" /></div>;
  }
  if (loadError || !saved || allPermissions.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4">
        <p className="text-slate-700">تعذّر تحميل صلاحيات الدور.</p>
        <Button onClick={() => { setReady(false); void load(); }}>إعادة المحاولة</Button>
      </div>
    );
  }
  if (!role) return <Navigate to="/admin/roles" replace />;

  const page = catalog.pages.find(p => p.id === target.pageId) ?? catalog.pages[0];

  return (
    <div className="h-full flex flex-col bg-slate-50">
      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        <div className="px-4 lg:px-6 py-5 space-y-4">
          <header className="flex items-center gap-3 flex-wrap">
            <button type="button" onClick={() => void goBack()} aria-label="رجوع إلى الأدوار" className="p-2 rounded-xl text-slate-500 hover:bg-slate-200">
              <ChevronRight className="w-5 h-5" />
            </button>
            <div className="flex-1 min-w-[12rem]">
              <h1 className="text-xl font-bold text-slate-800">صلاحيات «{role.displayName}»</h1>
              <p className="text-sm text-slate-500">{role.userCount ? `${countUsers(role.userCount)} على هذا الدور` : 'لا مستخدمين على هذا الدور حالياً'}</p>
            </div>
            <div role="tablist" aria-label="طريقة العرض" className="inline-flex rounded-xl bg-slate-200/70 p-1">
              {MODES.map(m => (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === m.id}
                  onClick={() => setMode(m.id)}
                  className={`no-pill rounded-lg px-4 py-1.5 text-sm font-medium ${mode === m.id ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  {m.id === 'edit' && readOnly ? 'التفاصيل' : m.label}
                </button>
              ))}
            </div>
          </header>

          {isProtectedRole && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800">هذا الدور محمي، ولا يمكن تعديل صلاحياته من هنا.</p>}
          {justSaved && <p role="status" className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800">حُفظت الصلاحيات.</p>}

          {invalid.length > 0 && !readOnly && (
            <section className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4">
              <h2 className="text-sm font-bold text-amber-900">صلاحيات تمنع حفظ هذا الدور</h2>
              <p className="text-sm text-amber-800">نطاقها المحفوظ لم يعد مقبولاً، فالنظام يتجاهلها الآن. اختر لكل واحدة نطاقاً متاحاً أو أزلها، ثم احفظ.</p>
              <ul className="mt-2 space-y-1.5">
                {invalid.map(key => {
                  const next = fitScope(catalog, key, grants[key]);
                  return (
                    <li key={key} className="flex items-center gap-x-3 gap-y-1 flex-wrap text-sm text-slate-800">
                      <span className="flex-1 min-w-[14rem]">{fullLabelOf(catalog, key)} ({pageLabelOf(catalog, key)})، نطاقها الآن «{SCOPE_LABELS[grants[key]]}»</span>
                      <Button size="sm" variant="secondary" onClick={() => change({ ...grants, [key]: next })}>اجعلها «{SCOPE_LABELS[next]}»</Button>
                      <Button size="sm" variant="ghost" onClick={() => change(dropKey(catalog, grants, key))}>أزلها</Button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {ineffective.length > 0 && (
            <section className="rounded-2xl border border-sky-200 bg-sky-50 px-5 py-4">
              <div className="flex items-start gap-x-4 gap-y-3 flex-wrap">
                <div className="flex-1 min-w-[16rem]">
                  <h2 className="text-sm font-bold text-sky-900">نطاق مكتوب لا يطبّقه النظام: {countPermissions(ineffective.length)}</h2>
                  <p className="text-sm text-sky-800">هذه الصلاحيات محفوظة بنطاق لا يقيّدها. التصحيح يجعل النطاق المكتوب مطابقاً لما يحدث فعلاً.{ineffective.some(k => /^tasks\..+\.view$/.test(k)) && ' الفرق الوحيد أن جداول المهام ستُظهر أسماء المسؤولين عن الزبائن.'}{ineffective.some(k => scopeSupport(k, grants[k]) === 'refused') && ' وما يرفضه النظام اليوم سيبدأ بالعمل، فراجع القائمة.'}</p>
                </div>
                {!readOnly && <Button size="sm" onClick={() => change(fitGrants(catalog, grants, ineffective))}>صحّح النطاقات</Button>}
              </div>
              <details className="mt-2">
                <summary className="cursor-pointer text-sm font-medium text-sky-700">عرض القائمة</summary>
                <ul className="mt-2 divide-y divide-sky-100">
                  {ineffective.map(key => (
                    <li key={key} className="py-1.5 text-sm text-slate-800">
                      {fullLabelOf(catalog, key)} ({pageLabelOf(catalog, key)})
                      <span className="block text-xs text-slate-600">
                        «{SCOPE_LABELS[grants[key]]}» الآن، {scopeNote(key, grants[key])}. بعد التصحيح: «{SCOPE_LABELS[fitScope(catalog, key, grants[key])]}»
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            </section>
          )}

          {mode === 'compare' ? (
            <RoleCompare
              catalog={catalog}
              role={role}
              grants={grants}
              others={roles.filter(r => r.id !== roleId)}
              readOnly={readOnly}
              loadGrants={loadGrants}
              onCopy={(source, from) => void copyFrom(source, from)}
            />
          ) : (
            <div className="grid gap-5 items-start lg:grid-cols-[20rem_minmax(0,1fr)]">
              <PermissionMenu catalog={catalog} grants={grants} activePageId={mode === 'edit' ? page.id : null} onOpen={openPage} />
              {mode === 'edit' ? (
                <PageEditor key={page.id} catalog={catalog} page={page} grants={grants} readOnly={readOnly} focusKey={target.focusKey} onChange={change} />
              ) : (
                <RoleSummary catalog={catalog} grants={grants} readOnly={readOnly} onOpen={openPage} />
              )}
            </div>
          )}
        </div>
      </div>

      {changes > 0 && !readOnly && (
        <div className="shrink-0 bg-white border-t border-slate-200 px-4 lg:px-6 py-3 flex items-center gap-2 flex-wrap">
          <p className="flex-1 min-w-[10rem] text-sm font-semibold text-slate-800">
            تغييرات لم تُحفظ: {changes}
            {invalid.length > 0 && <span className="block text-xs font-normal text-amber-700">عالج الصلاحيات التي تمنع الحفظ أولاً.</span>}
          </p>
          <Button variant="ghost" icon={Undo2} onClick={undo} disabled={!history.length}>تراجع خطوة</Button>
          <Button variant="secondary" onClick={() => change(saved)}>إلغاء التغييرات</Button>
          <Button onClick={() => { setSaveError(''); setReviewing(true); }} disabled={invalid.length > 0}>مراجعة وحفظ</Button>
        </div>
      )}

      <ReviewDialog
        isOpen={reviewing}
        catalog={catalog}
        role={role}
        before={saved}
        after={grants}
        saving={saving}
        error={saveError}
        onClose={() => setReviewing(false)}
        onSave={() => void save()}
      />
    </div>
  );
}
