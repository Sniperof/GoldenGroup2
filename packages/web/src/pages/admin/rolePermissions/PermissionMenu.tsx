import { useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown, Lock, Search, X } from '../../../components/ui/icons';
import {
  SCOPE_LABELS, entriesOf, hasGate, isPageOpen, normalizeArabic, pageScope,
  type Catalog, type Grants, type Page,
} from '../../../lib/permissionPages';
import { SCOPE_ICONS, entryIcon, pageIcon, sectionIcon } from './icons';
import { countActions } from './wording';

interface Props {
  catalog: Catalog;
  grants: Grants;
  activePageId: string | null;
  onOpen: (pageId: string, focusKey?: string) => void;
}

type Filter = 'all' | 'open' | 'closed';
const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'الكل' },
  { id: 'open', label: 'مفتوحة' },
  { id: 'closed', label: 'مغلقة' },
];
const MAX_RESULTS = 20;

/** What the end of a page row says about this role: its scope, or that it is closed. */
function PageState({ catalog, page, grants, active }: { catalog: Catalog; page: Page; grants: Grants; active: boolean }) {
  const tone = active ? 'text-white/80' : 'text-slate-500';
  if (isPageOpen(page, grants)) {
    if (!hasGate(page)) return <span className={`text-xs ${tone}`}>{page.entries.filter(e => grants[e.key]).length} من {page.entries.length}</span>;
    const scope = pageScope(catalog, page, grants);
    const Icon = SCOPE_ICONS[scope];
    return (
      <span className={`inline-flex items-center gap-1 text-xs whitespace-nowrap ${tone}`}>
        {SCOPE_LABELS[scope]}
        <Icon className="w-3.5 h-3.5" aria-hidden />
      </span>
    );
  }
  const stray = entriesOf(page, 'daily', 'sensitive').filter(e => grants[e.key] && !e.shared).length;
  if (stray) {
    return (
      <span title={`الصفحة مغلقة، والدور يحمل ${countActions(stray)} منها`} className={active ? 'text-white' : 'text-amber-600'}>
        <AlertTriangle className="w-4 h-4" aria-hidden />
        <span className="sr-only">مغلقة، والدور يحمل {countActions(stray)} منها</span>
      </span>
    );
  }
  return (
    <span className={active ? 'text-white/80' : 'text-slate-300'}>
      <Lock className="w-3.5 h-3.5" aria-hidden />
      <span className="sr-only">مغلقة</span>
    </span>
  );
}

/** The sections and pages as the sidebar names them, with each page's state for this role. */
export default function PermissionMenu({ catalog, grants, activePageId, onOpen }: Props) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  // Small screens only: the list would otherwise push the page itself out of sight.
  const [expanded, setExpanded] = useState(false);
  const activePage = catalog.pages.find(p => p.id === activePageId);
  const activeSection = activePage?.sectionId;
  const [openSections, setOpenSections] = useState<Set<string>>(() => new Set([activeSection ?? 'sales']));

  useEffect(() => {
    if (activeSection) setOpenSections(prev => (prev.has(activeSection) ? prev : new Set(prev).add(activeSection)));
  }, [activeSection]);

  function toggleSection(id: string) {
    setOpenSections(prev => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function pick(pageId: string, focusKey?: string) {
    setQuery('');
    setExpanded(false);
    onOpen(pageId, focusKey);
  }

  const q = normalizeArabic(query);
  const has = (text?: string) => !!text && normalizeArabic(text).includes(q);
  // A page's note names the other screens it opens, so those are found too.
  const pageHits = q ? catalog.pages.filter(p => has(p.label) || has(p.note)) : [];
  const seen = new Set<string>();
  const results = q
    ? catalog.pages.flatMap(page => page.entries.map(entry => ({ page, entry }))).filter(({ entry: e }) => {
        if (seen.has(e.key) || !(has(e.label) || has(e.officialName) || e.key.includes(query.trim().toLowerCase()))) return false;
        seen.add(e.key);
        return true;
      })
    : [];

  // «خارج القائمة» holds keys, not screens, so it stays out of the page count.
  const screens = catalog.pages.filter(p => p.sectionId !== 'other');
  const openCount = screens.filter(p => isPageOpen(p, grants)).length;
  const sections = catalog.sections
    .map(s => ({ ...s, shown: s.pages.filter(p => filter === 'all' || isPageOpen(p, grants) === (filter === 'open')) }))
    .filter(s => s.shown.length > 0);

  return (
    <nav aria-label="صفحات النظام" className="bg-white rounded-2xl border border-slate-200 shadow-sm lg:sticky lg:top-4 lg:max-h-[calc(100vh-7rem)] flex flex-col overflow-hidden">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
        className="no-pill lg:hidden w-full flex items-center gap-2 px-4 py-3 text-right"
      >
        <span className="flex-1 text-sm font-bold text-slate-800">{activePage?.label ?? 'صفحات النظام'}</span>
        <span className="text-xs text-sky-700">{expanded ? 'إخفاء القائمة' : 'اختر صفحة'}</span>
        <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>

      <div className={`min-h-0 flex-col ${expanded ? 'flex' : 'hidden lg:flex'}`}>
        <div className="shrink-0 p-4 space-y-3 border-b border-slate-100">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-800">صفحات النظام</h2>
              <span className="text-xs text-slate-500"><b className="text-sky-700">{openCount}</b> مفتوحة من {screens.length}</span>
            </div>
            <div className="mt-2 h-1.5 rounded-full bg-slate-100 overflow-hidden" aria-hidden>
              <div className="h-full rounded-full bg-sky-500 transition-[width] duration-300" style={{ width: `${(openCount / Math.max(screens.length, 1)) * 100}%` }} />
            </div>
          </div>
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 right-3 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="ابحث باسم الصلاحية أو الصفحة"
              aria-label="ابحث عن صلاحية"
              className="w-full border border-slate-200 bg-slate-50 focus:bg-white pr-9 pl-9 py-2 text-sm"
            />
            {query && (
              <button type="button" aria-label="مسح البحث" onClick={() => setQuery('')} className="absolute top-1/2 -translate-y-1/2 left-2 p-1 text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          {!q && (
            <div role="radiogroup" aria-label="عرض الصفحات" className="grid grid-cols-3 gap-0.5 rounded-xl bg-slate-100 p-1">
              {FILTERS.map(f => (
                <button
                  key={f.id}
                  type="button"
                  role="radio"
                  aria-checked={filter === f.id}
                  onClick={() => setFilter(f.id)}
                  className={`no-pill rounded-lg py-1 text-xs font-medium transition-colors ${filter === f.id ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="min-h-0 lg:overflow-y-auto p-2">
          {q ? (
            <>
              {pageHits.map(page => {
                const Icon = pageIcon(page);
                const on = isPageOpen(page, grants);
                return (
                  <button
                    key={page.id}
                    type="button"
                    onClick={() => pick(page.id)}
                    className="no-pill w-full flex items-center gap-2.5 text-right rounded-xl px-2.5 py-2 hover:bg-slate-50"
                  >
                    <Icon className={`w-4 h-4 shrink-0 ${on ? 'text-sky-500' : 'text-slate-400'}`} aria-hidden />
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-slate-800">صفحة «{page.label}»</span>
                      <span className="block text-xs text-slate-500">{has(page.label) ? (on ? 'مفتوحة' : 'مغلقة') : page.note}</span>
                    </span>
                  </button>
                );
              })}
              {results.slice(0, MAX_RESULTS).map(({ page, entry }) => {
                const Icon = entryIcon(entry);
                const on = grants[entry.key];
                return (
                  <button
                    key={`${page.id}/${entry.key}`}
                    type="button"
                    onClick={() => pick(page.id, entry.key)}
                    className="no-pill w-full flex items-center gap-2.5 text-right rounded-xl px-2.5 py-2 hover:bg-slate-50"
                  >
                    <Icon className={`w-4 h-4 shrink-0 ${on ? 'text-sky-500' : 'text-slate-400'}`} aria-hidden />
                    <span className="min-w-0">
                      <span className="block text-sm text-slate-800">{has(entry.label) ? entry.label : entry.officialName}</span>
                      <span className={`block text-xs ${on ? 'text-sky-700' : 'text-slate-500'}`}>{page.label}، {on ? `ممنوحة: ${SCOPE_LABELS[on]}` : 'غير ممنوحة'}</span>
                    </span>
                  </button>
                );
              })}
              {results.length === 0 && pageHits.length === 0 && <p className="text-sm text-slate-500 px-2.5 py-3">لا نتائج. جرّب كلمة أخرى.</p>}
              {results.length > MAX_RESULTS && <p className="text-xs text-slate-500 px-2.5 py-2">يظهر أول {MAX_RESULTS} من {results.length}. اكتب كلمة أدق.</p>}
            </>
          ) : sections.map(section => {
            const open = filter !== 'all' || openSections.has(section.id);
            const openPages = section.pages.filter(p => isPageOpen(p, grants)).length;
            const SectionIcon = sectionIcon(section.id);
            const heading = (
              <>
                <span className={`w-8 h-8 shrink-0 grid place-items-center rounded-lg ${openPages ? 'bg-sky-50 text-sky-600' : 'bg-slate-100 text-slate-400'}`}>
                  <SectionIcon className="w-4 h-4" aria-hidden />
                </span>
                <span className={`flex-1 text-sm font-semibold ${openPages ? 'text-slate-800' : 'text-slate-500'}`}>{section.label}</span>
                <span className="text-xs text-slate-500 tabular-nums">{openPages} من {section.pages.length}</span>
              </>
            );
            return (
              <div key={section.id}>
                {filter === 'all' ? (
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => toggleSection(section.id)}
                    className="no-pill w-full flex items-center gap-2.5 rounded-xl px-2 py-1.5 text-right hover:bg-slate-50"
                  >
                    {heading}
                    <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
                  </button>
                ) : <div className="flex items-center gap-2.5 px-2 py-1.5">{heading}</div>}
                {open && (
                  <div className="mr-6 pr-2.5 my-1 border-r border-slate-200 space-y-0.5">
                    {section.shown.map(page => {
                      const active = page.id === activePageId;
                      const on = isPageOpen(page, grants);
                      const Icon = pageIcon(page);
                      return (
                        <button
                          key={page.id}
                          type="button"
                          aria-current={active ? 'page' : undefined}
                          onClick={() => pick(page.id)}
                          className={`no-pill w-full flex items-center gap-2 text-right rounded-lg px-2.5 py-2 transition-colors ${active ? 'bg-sky-500' : 'hover:bg-slate-100'}`}
                        >
                          <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-white' : on ? 'text-sky-500' : 'text-slate-300'}`} aria-hidden />
                          <span className={`flex-1 min-w-0 text-sm leading-snug ${active ? 'text-white font-semibold' : on ? 'text-slate-800' : 'text-slate-500'}`}>{page.label}</span>
                          <PageState catalog={catalog} page={page} grants={grants} active={active} />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          {!q && sections.length === 0 && <p className="text-sm text-slate-500 px-2.5 py-3">لا صفحات {filter === 'open' ? 'مفتوحة' : 'مغلقة'} على هذا الدور.</p>}
        </div>
      </div>
    </nav>
  );
}
