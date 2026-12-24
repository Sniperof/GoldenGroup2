import Button from '../../../components/ui/Button';
import {
  SCOPE_LABELS, activeGate, entriesOf, hasGate, isPageOpen, pageScope, scopeMismatch,
  type Catalog, type EntryKind, type Grants, type Page,
} from '../../../lib/permissionPages';
import { pageIcon } from './icons';
import { seesText } from './wording';

interface Props {
  catalog: Catalog;
  grants: Grants;
  readOnly: boolean;
  onOpen: (pageId: string) => void;
}

const MAX_MISSING = 6;
const andJoin = (items: string[]) => items.map(i => `و${i}`).join('، ');

function PageSummary({ catalog, page, grants, readOnly, onOpen }: Props & { page: Page }) {
  const scope = pageScope(catalog, page, grants);
  const Icon = pageIcon(page);
  const labels = (kind: EntryKind, on: boolean) => entriesOf(page, kind).filter(e => !!grants[e.key] === on).map(e => e.label);
  const daily = labels('daily', true);
  const sensitive = labels('sensitive', true);
  const inside = labels('tab', true);
  const missing = [...labels('sensitive', false), ...labels('tab', false)];
  const wider = page.entries.filter(e => scopeMismatch(catalog, e, grants, scope) === 'wider').map(e => e.label);
  const gate = page.variants && page.entries.find(e => e.key === activeGate(page, grants));

  return (
    <article className="bg-white rounded-2xl border border-slate-200 px-5 py-4 grid gap-x-5 gap-y-2 md:grid-cols-[13rem_minmax(0,1fr)_auto] items-start">
      <h3 className="flex items-center gap-2.5 text-base font-bold text-slate-800">
        <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-sky-50 text-sky-600"><Icon className="w-5 h-5" aria-hidden /></span>
        {page.label}
      </h3>
      <div className="text-sm leading-7 text-slate-700">
        {hasGate(page) ? (
          <p>
            {seesText(page)} على نطاق <b className="text-slate-900">{SCOPE_LABELS[scope]}</b>
            {gate && ` (${gate.label})`}
            {daily.length ? `، ${andJoin(daily)}.` : '، دون إجراءات يومية.'}
          </p>
        ) : daily.length > 0 && <p>{daily.join('، ')}.</p>}
        {sensitive.length > 0 && <p className="text-red-700">حسّاس: {sensitive.join('، ')}.</p>}
        {inside.length > 0 && <p>يطّلع على: {inside.join('، ')}.</p>}
        {missing.length > 0 && (
          <p className="text-slate-500">
            غير متاح له: {missing.slice(0, MAX_MISSING).join('، ')}{missing.length > MAX_MISSING && `، و${missing.length - MAX_MISSING} غيرها`}.
          </p>
        )}
        {wider.length > 0 && <p className="text-amber-700">نطاق أوسع من الصفحة: {wider.join('، ')}.</p>}
      </div>
      <Button size="sm" variant="secondary" onClick={() => onOpen(page.id)} aria-label={`${readOnly ? 'تفاصيل' : 'تعديل'} ${page.label}`}>
        {readOnly ? 'التفاصيل' : 'تعديل'}
      </Button>
    </article>
  );
}

/** The role in plain sentences, page by page. */
export default function RoleSummary(props: Props) {
  const { catalog, grants, onOpen } = props;
  const sections = catalog.sections
    .map(s => ({ ...s, pages: s.pages.filter(p => p.id !== 'inactive') }))
    .map(s => ({ ...s, open: s.pages.filter(p => isPageOpen(p, grants)), closed: s.pages.filter(p => !isPageOpen(p, grants)) }));
  const reached = sections.filter(s => s.open.length > 0);
  const unreached = sections.filter(s => s.open.length === 0 && s.id !== 'other');

  return (
    <div className="space-y-6">
      {reached.length === 0 && (
        <p className="bg-white rounded-2xl border border-slate-200 px-5 py-8 text-center text-sm text-slate-600">
          لا يفتح هذا الدور أي صفحة بعد. اختر صفحة من القائمة لتبدأ.
        </p>
      )}
      {reached.map(section => (
        <section key={section.id} className="space-y-3">
          <h2 className="text-sm font-bold text-slate-600">{section.label}</h2>
          {section.open.map(page => <PageSummary key={page.id} {...props} page={page} />)}
          {section.closed.length > 0 && (
            <p className="text-sm text-slate-600 px-1 leading-7">
              مغلقة:{' '}
              {section.closed.map((p, i) => (
                <span key={p.id}>
                  {i > 0 && '، '}
                  <button type="button" onClick={() => onOpen(p.id)} className="no-pill text-sky-600 hover:underline underline-offset-4">{p.label}</button>
                </span>
              ))}
            </p>
          )}
        </section>
      ))}
      {reached.length > 0 && unreached.length > 0 && (
        <p className="text-sm text-slate-600 px-1">أقسام مغلقة بالكامل: {unreached.map(s => s.label).join('، ')}.</p>
      )}
    </div>
  );
}
