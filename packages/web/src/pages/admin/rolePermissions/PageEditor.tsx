import { useEffect, useRef, useState, type ReactNode } from 'react';
import Modal from '../../../components/ui/Modal';
import Button from '../../../components/ui/Button';
import { AlertTriangle, Check, CheckCheck, ChevronDown, Eye, Info, ListChecks, Lock, LockOpen, Plus, ShieldAlert, Zap, type LucideIcon } from '../../../components/ui/icons';
import {
  SCOPE_LABELS, activeGate, activePreset, applyPreset, changePageScope, chooseVariant, closePage, countLabel, dropKey, entriesOf,
  fitScope, grantKey, hasGate, isPageOpen, isWider, missingGates, openPage, pageScope, pageScopes, presetPlan, reachesFurther, scopeFor, scopeMismatch, scopeNote, usesLookups,
  type Catalog, type Entry, type EntryKind, type Grants, type Page, type Preset, type ScopeType,
} from '../../../lib/permissionPages';
import PagePermissionTable from './PagePermissionTable';
import { SCOPE_ICONS, entryIcon, pageIcon } from './icons';
import { countActions, seesText } from './wording';

interface Props {
  catalog: Catalog;
  page: Page;
  grants: Grants;
  readOnly: boolean;
  focusKey?: string;
  onChange: (next: Grants) => void;
}

const PRESETS: Array<{ id: Preset; label: string; icon: LucideIcon }> = [
  { id: 'view', label: 'عرض فقط', icon: Eye },
  { id: 'daily', label: 'عمل يومي', icon: Zap },
  { id: 'full', label: 'كامل', icon: CheckCheck },
];

const SCOPE_HINTS: Record<ScopeType, string> = {
  ASSIGNED: 'ما أُسند إليه شخصياً فقط',
  BRANCH: 'كل ما يتبع فرعه',
  GLOBAL: 'كل ما في الشركة',
};

function Segments<T extends string>({ label, options, value, disabled, onPick }: {
  label: string;
  options: Array<{ id: T; label: string; icon?: LucideIcon }>;
  value: T | null | undefined;
  disabled: boolean;
  onPick: (id: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-0.5 rounded-xl bg-slate-100 p-1">
      {options.map(o => {
        const active = o.id === value;
        const Icon = o.icon;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onPick(o.id)}
            className={`no-pill inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-sm font-medium transition-colors ${
              active ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-600 enabled:hover:text-slate-900'
            } disabled:cursor-not-allowed`}
          >
            {Icon && <Icon className="w-4 h-4" aria-hidden />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** The scope question as three visible choices, each saying what it covers. */
function ScopeCards({ scopes, value, disabled, onPick }: { scopes: ScopeType[]; value: ScopeType; disabled: boolean; onPick: (s: ScopeType) => void }) {
  return (
    <div role="radiogroup" aria-label="نطاق الصفحة" className="grid gap-2.5 sm:grid-cols-3">
      {scopes.map(s => {
        const active = s === value;
        const Icon = SCOPE_ICONS[s];
        return (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onPick(s)}
            className={`no-pill flex items-center gap-3 rounded-xl border p-3 text-right transition-colors disabled:cursor-not-allowed ${
              active ? 'border-sky-500 bg-sky-50 ring-1 ring-sky-500' : 'border-slate-200 bg-white enabled:hover:border-sky-300'
            }`}
          >
            <span className={`w-9 h-9 shrink-0 grid place-items-center rounded-lg ${active ? 'bg-sky-500 text-white' : 'bg-slate-100 text-slate-500'}`}>
              <Icon className="w-5 h-5" aria-hidden />
            </span>
            <span className="min-w-0">
              <span className={`block text-sm font-semibold ${active ? 'text-sky-700' : 'text-slate-800'}`}>{SCOPE_LABELS[s]}</span>
              <span className="block text-xs text-slate-500">{SCOPE_HINTS[s]}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Notice({ tone, children }: { tone: 'info' | 'warn'; children: ReactNode }) {
  const Icon = tone === 'info' ? Info : AlertTriangle;
  return (
    <div className={`mx-5 mt-4 flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm ${tone === 'info' ? 'bg-sky-50 text-sky-800' : 'bg-amber-50 text-amber-800'}`}>
      <Icon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden />
      <div className="min-w-0 flex flex-wrap gap-x-3">{children}</div>
    </div>
  );
}

function Block({ title, hint, aside, tone, children }: { title?: string; hint?: string; aside?: ReactNode; tone?: 'sensitive'; children: ReactNode }) {
  return (
    <section className={`border-t border-slate-100 px-5 py-4 ${tone ? 'bg-red-50/50' : ''}`}>
      {title && (
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap mb-3">
          {tone && <ShieldAlert className="w-4 h-4 text-red-600 -ml-1.5" aria-hidden />}
          <h3 className={`text-sm font-bold ${tone ? 'text-red-700' : 'text-slate-800'}`}>{title}</h3>
          {hint && <span className="text-xs text-slate-500">{hint}</span>}
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

const linkClass = 'no-pill text-xs font-medium text-sky-600 underline underline-offset-4 hover:text-sky-700';

/** Everything one role can do on one page. */
export default function PageEditor({ catalog, page, grants, readOnly, focusKey, onChange }: Props) {
  const [chosenScope, setChosenScope] = useState<ScopeType>();
  const [stash, setStash] = useState<Grants | null>(null);
  const [notice, setNotice] = useState('');
  const [confirmFull, setConfirmFull] = useState(false);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!focusKey) return;
    // Keys without a card of their own (what opens the page, or a closed page) are in the full list.
    const find = (attr: string) => rootRef.current?.querySelector<HTMLElement>(`[${attr}="${CSS.escape(focusKey)}"]`);
    const row = find('data-key') ?? find('data-row');
    row?.closest('details')?.setAttribute('open', '');
    row?.scrollIntoView({ block: 'center' });
    row?.querySelector<HTMLElement>('input, button')?.focus({ preventScroll: true });
  }, [focusKey]);

  const gated = hasGate(page);
  const open = isPageOpen(page, grants);
  const showBody = open || !gated;
  const scope = pageScope(catalog, page, grants, chosenScope);
  const scopes = pageScopes(catalog, page);
  const gate = activeGate(page, grants);
  const tabs = entriesOf(page, 'tab');
  const daily = entriesOf(page, 'daily');
  const sensitive = entriesOf(page, 'sensitive');
  const presetsUseful = tabs.length + daily.length + sensitive.length > 0 && page.id !== 'unmapped';
  const preset = presetsUseful ? activePreset(catalog, grants, page, scope) : null;
  const missing = missingGates(page, grants);
  const granted = page.entries.filter(e => grants[e.key]).length;
  const actionCount = [...daily, ...sensitive].filter(e => grants[e.key]).length;
  const PageIcon = pageIcon(page);

  function change(next: Grants, message = '') {
    if (readOnly) return;
    setNotice(message);
    onChange(next);
  }

  function toggleOpen(on: boolean) {
    if (!on) {
      setStash(Object.fromEntries(page.entries.filter(e => !e.shared && grants[e.key]).map(e => [e.key, grants[e.key]])));
      change(closePage(catalog, grants, page), 'أُغلقت الصفحة وأُزيلت صلاحياتها. إعادة فتحها الآن تسترجعها.');
    } else {
      change(stash ? { ...stash, ...grants } : openPage(catalog, grants, page, scope));
    }
  }

  function pickScope(next: ScopeType) {
    setChosenScope(next);
    change(changePageScope(catalog, grants, page, scope, next));
  }

  function runPreset(id: Preset) {
    const { skipped } = presetPlan(catalog, page, id, scope);
    setConfirmFull(false);
    change(
      applyPreset(catalog, grants, page, id, scope),
      skipped.length
        ? `تمّت التعبئة. ${countLabel(skipped.length, 'بقي خيار واحد', 'بقي خياران', 'خيارات بقيت', 'خياراً بقيت')} دون تحديد لأن المتاح منها أوسع من نطاق «${SCOPE_LABELS[scope]}».`
        : 'تمّت التعبئة. راجع الخيارات وعدّل ما تريد.',
    );
  }

  function pickPreset(id: Preset) {
    const plan = presetPlan(catalog, page, id, scope);
    if (id === 'full' && plan.grant.some(e => e.kind === 'sensitive')) setConfirmFull(true);
    else runPreset(id);
  }

  function row(e: Entry) {
    const on = !!grants[e.key];
    const target = scopeFor(catalog, e, scope);
    const blocked = !on && e.kind === 'tab' && !!page.file && e.requires === page.file[0] && !grants[page.file[0]];
    const mismatch = scopeMismatch(catalog, e, grants, scope);
    const match = fitScope(catalog, e.key, scope);
    const locked = readOnly || blocked;
    const danger = e.kind === 'sensitive';
    const Icon = entryIcon(e);
    let hint = '';
    if (e.shared) hint = e.shared;
    else if (!on && e.kind !== 'prop' && reachesFurther(catalog, e.key, scope)) hint = e.fresh ? `على نطاق «${SCOPE_LABELS[target]}»` : `لا تعمل إلا على نطاق «${SCOPE_LABELS[target]}»`;
    return (
      <div
        key={e.key}
        data-key={e.key}
        className={`relative rounded-xl border transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-sky-400 ${
          on
            ? danger ? 'border-red-300 bg-red-50' : 'border-sky-300 bg-sky-50'
            : `border-slate-200 bg-white ${locked ? '' : danger ? 'hover:border-red-300' : 'hover:border-sky-300'}`
        }`}
      >
        <label className={`group flex items-center gap-3 p-2.5 ${locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
          <input
            type="checkbox"
            className="sr-only"
            checked={on}
            disabled={locked}
            onChange={() => change(on ? dropKey(catalog, grants, e.key) : grantKey(catalog, grants, e, scope))}
          />
          <span className={`w-9 h-9 shrink-0 grid place-items-center rounded-lg transition-colors ${
            on ? (danger ? 'bg-red-600 text-white' : 'bg-sky-500 text-white') : blocked ? 'bg-slate-50 text-slate-300' : 'bg-slate-100 text-slate-500'
          }`}>
            <Icon className="w-[1.15rem] h-[1.15rem]" aria-hidden />
          </span>
          <span className="flex-1 min-w-0">
            <span className={`block text-sm leading-snug ${blocked ? 'text-slate-400' : on ? 'text-slate-900 font-semibold' : 'text-slate-700'}`}>{e.label}</span>
            {hint && <span className="block text-xs text-slate-500 mt-0.5">{hint}</span>}
          </span>
          <span aria-hidden className={`w-5 h-5 shrink-0 grid place-items-center rounded-full transition-colors ${
            on
              ? danger ? 'bg-red-600 text-white' : 'bg-sky-500 text-white'
              : locked ? 'text-slate-300' : `border border-slate-300 text-slate-400 ${danger ? 'group-hover:border-red-500 group-hover:text-red-600' : 'group-hover:border-sky-500 group-hover:text-sky-600'}`
          }`}>
            {on ? <Check className="w-3.5 h-3.5" strokeWidth={3} /> : locked ? <Lock className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
          </span>
        </label>
        {mismatch && (
          <p className="text-xs text-amber-700 px-2.5 pb-2.5 pr-[3.6rem] -mt-1 flex flex-wrap gap-x-2">
            <span>نطاقها «{SCOPE_LABELS[grants[e.key]]}»، {mismatch === 'wider' ? 'أوسع' : 'أضيق'} من الصفحة</span>
            {!readOnly && match !== grants[e.key] && (
              <button type="button" className={linkClass} onClick={() => change({ ...grants, [e.key]: match })}>
                اجعلها «{SCOPE_LABELS[match]}»
              </button>
            )}
          </p>
        )}
      </div>
    );
  }
  const grid = (entries: Entry[]) => <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">{entries.map(row)}</div>;

  const pickable = tabs.filter(e => !reachesFurther(catalog, e.key, scope));
  const allTabs = pickable.length > 0 && pickable.every(e => grants[e.key]);
  const ownLeft: EntryKind[] = ['gate', 'file', 'tab', 'daily', 'sensitive', 'prop'];
  const leftovers = page.entries.filter(e => ownLeft.includes(e.kind) && !e.shared && grants[e.key]);
  const sensitiveInFull = presetPlan(catalog, page, 'full', scope).grant.filter(e => e.kind === 'sensitive');

  return (
    <article ref={rootRef} className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <header className={`flex items-center gap-4 flex-wrap px-5 py-4 ${showBody ? 'bg-gradient-to-l from-sky-50 to-white' : 'bg-slate-50'}`}>
        <span className={`w-12 h-12 shrink-0 grid place-items-center rounded-2xl ${showBody ? 'bg-sky-500 text-white' : 'bg-slate-200 text-slate-500'}`}>
          <PageIcon className="w-6 h-6" aria-hidden />
        </span>
        <div className="flex-1 min-w-[10rem]">
          <h2 className="text-lg font-bold text-slate-800">{page.label}</h2>
          <p className="text-sm text-slate-600">
            {!gated ? page.note : open
              ? <>{seesText(page)} على نطاق «{SCOPE_LABELS[scope]}»، {actionCount ? `و${countActions(actionCount)}` : 'دون أي إجراء'}</>
              : 'لا تظهر لأصحاب هذا الدور'}
          </p>
          {gated && page.note && <p className="text-xs text-slate-500">{page.note}</p>}
        </div>
        {gated && (
          <div role="radiogroup" aria-label={`حالة صفحة ${page.label}`} className="grid grid-cols-2 gap-1 rounded-xl border border-slate-200 bg-white p-1">
            {[true, false].map(on => {
              const active = open === on;
              const Icon = on ? LockOpen : Lock;
              return (
                <button
                  key={String(on)}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={readOnly}
                  onClick={() => { if (!active) toggleOpen(on); }}
                  className={`no-pill inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-sm font-semibold transition-colors disabled:cursor-not-allowed ${
                    active ? (on ? 'bg-emerald-700 text-white' : 'bg-slate-600 text-white') : 'text-slate-500 enabled:hover:bg-slate-100'
                  }`}
                >
                  <Icon className="w-4 h-4" aria-hidden />
                  {on ? 'مفتوحة' : 'مغلقة'}
                </button>
              );
            })}
          </div>
        )}
      </header>

      <div role="status" aria-live="polite">{notice && <Notice tone="info">{notice}</Notice>}</div>
      {missing.length > 0 && (
        <Notice tone="warn">
          <span>تظهر الصفحة في قائمته، لكن بياناتها لا تُحمَّل لأن صلاحية عرضها غير ممنوحة.</span>
          {!readOnly && <button type="button" className={linkClass} onClick={() => change(openPage(catalog, grants, page, scope))}>أكمل فتح الصفحة</button>}
        </Notice>
      )}
      {open && page.menuKey && !grants[page.menuKey.key] && (
        <Notice tone="warn">لا تظهر هذه الصفحة في القائمة الجانبية إلا إذا فتحتَ له «{page.menuKey.pageLabel}» أيضاً.</Notice>
      )}
      {!showBody && leftovers.length > 0 && (
        <Notice tone="warn">الصفحة مغلقة، لكن الدور يحمل صلاحيات منها قد تعمل من شاشات أخرى. أزل ما لا يحتاجه، أو افتح الصفحة.</Notice>
      )}

      {!showBody && (leftovers.length ? <div className="px-5 py-4">{grid(leftovers)}</div> : (
        <div className="px-5 py-12 text-center">
          <span className="w-14 h-14 mx-auto grid place-items-center rounded-full bg-slate-100 text-slate-400"><Lock className="w-6 h-6" aria-hidden /></span>
          <p className="mt-3 text-sm text-slate-600">
            {readOnly ? 'هذه الصفحة مغلقة على هذا الدور.' : 'افتح الصفحة لتحدّد ماذا يرى هذا الدور وماذا يفعل فيها.'}
          </p>
          {!readOnly && <Button className="mt-4" icon={LockOpen} onClick={() => toggleOpen(true)}>افتح الصفحة لهذا الدور</Button>}
        </div>
      ))}

      {showBody && (
        <>
          {page.variants && (
            <Block title={page.variantQuestion}>
              <Segments
                label={page.variantQuestion ?? ''}
                options={entriesOf(page, 'gate').map(e => ({ id: e.key, label: e.label }))}
                value={gate}
                disabled={readOnly}
                onPick={key => change(chooseVariant(grants, page, key, scope))}
              />
            </Block>
          )}
          {page.id !== 'inactive' && (
            <Block title={page.noun ? `أي ${page.noun.replace(/(^|\s)(و?)ال/g, '$1$2')} يرى؟` : 'على أي نطاق؟'}>
              {gate && !scopes.includes(scope) && (
                <p className="mb-2.5 text-sm text-amber-700">المحفوظ «{SCOPE_LABELS[scope]}»، لكنه غير متاح لهذه الصفحة{scopeNote(gate, scope) ? `: ${scopeNote(gate, scope)}` : ''}.</p>
              )}
              {scopes.length > 1 ? (
                <ScopeCards scopes={scopes} value={scope} disabled={readOnly} onPick={pickScope} />
              ) : (
                <p className="text-sm text-slate-600">«{SCOPE_LABELS[scopes[0] ?? scope]}» هو النطاق الوحيد المتاح لهذه الصفحة.</p>
              )}
            </Block>
          )}
          {presetsUseful && !readOnly && (
            <Block title="تعبئة سريعة" hint={`${preset ? '' : 'الاختيار الحالي مخصّص. '}تحدّد الخيارات أدناه، وتستطيع تعديلها.`}>
              <Segments
                label="تعبئة سريعة"
                options={PRESETS.filter(p => (p.id !== 'full' || sensitive.length > 0) && (p.id !== 'daily' || daily.length > 0))}
                value={preset}
                disabled={readOnly}
                onPick={pickPreset}
              />
            </Block>
          )}
          {daily.length > 0 && <Block title="ماذا يفعل؟">{grid(daily)}</Block>}
          {sensitive.length > 0 && <Block title="إجراءات حسّاسة" hint="امنحها لمن يحتاجها فقط" tone="sensitive">{grid(sensitive)}</Block>}
          {(tabs.length > 0 || page.file) && (
            <Block
              title={page.insideTitle ?? 'ماذا يرى داخلها؟'}
              aside={!readOnly && pickable.length > 3 && (
                <button
                  type="button"
                  className={linkClass}
                  onClick={() => change(allTabs
                    ? tabs.reduce((g, e) => dropKey(catalog, g, e.key), grants)
                    : pickable.reduce((g, e) => grantKey(catalog, g, e, scope), grants))}
                >
                  {allTabs ? 'إلغاء الكل' : 'تحديد الكل'}
                </button>
              )}
            >
              {grid([...entriesOf(page, 'file'), ...tabs])}
            </Block>
          )}
          {entriesOf(page, 'prop').length > 0 && (
            <Block title="كيف يظهر لزملائه؟" hint="عن صاحب الدور نفسه، لا عمّا يفعله">{grid(entriesOf(page, 'prop'))}</Block>
          )}
        </>
      )}

      <details className="group border-t border-slate-100 px-5 py-4" open={page.id === 'inactive'}>
        <summary className="cursor-pointer list-none flex items-center gap-2 text-sm font-semibold text-slate-700 [&::-webkit-details-marker]:hidden">
          <ListChecks className="w-4 h-4 text-sky-600" aria-hidden />
          كل صلاحيات هذه الصفحة بأسمائها الأصلية
          <span className="text-xs font-normal text-slate-500">{granted} ممنوحة من {page.entries.length}</span>
          <ChevronDown className="w-4 h-4 text-slate-400 mr-auto transition-transform group-open:rotate-180" aria-hidden />
        </summary>
        <PagePermissionTable catalog={catalog} page={page} grants={grants} scope={scope} readOnly={readOnly} focusKey={focusKey} onChange={change} />
        {usesLookups(page) && (
          <p className="text-xs text-slate-500 mt-3">القوائم التي تحتاجها النماذج، كالمناطق والأجهزة، تُضاف تلقائياً مع صلاحيات الإضافة والتعديل، وتظهر في «القوائم داخل النماذج».</p>
        )}
      </details>

      <Modal
        isOpen={confirmFull}
        onClose={() => setConfirmFull(false)}
        title="«كامل» يشمل إجراءات حسّاسة"
        footer={(
          <>
            <Button variant="secondary" onClick={() => runPreset('daily')}>عمل يومي فقط</Button>
            <Button onClick={() => runPreset('full')}>منحها كلها</Button>
          </>
        )}
      >
        <p className="text-sm text-slate-700 mb-2">سيستطيع صاحب الدور أن:</p>
        <ul className="text-sm text-slate-800 divide-y divide-slate-100">
          {sensitiveInFull.map(e => <li key={e.key} className="py-1.5">{e.label}</li>)}
        </ul>
      </Modal>
    </article>
  );
}
