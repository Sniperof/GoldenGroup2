import Select from '../../../components/ui/Select';
import { SCOPE_LABELS, scopeMismatch, scopeNote, setKeyScope, type Catalog, type Grants, type Page, type ScopeType } from '../../../lib/permissionPages';

interface Props {
  catalog: Catalog;
  page: Page;
  grants: Grants;
  scope: ScopeType;
  readOnly: boolean;
  focusKey?: string;
  onChange: (next: Grants) => void;
}

/**
 * Every key of the page, open or closed, under the name it has in «نطاقات الصلاحيات»,
 * each with a scope of its own. The cards above stay the usual way to work.
 */
export default function PagePermissionTable({ catalog, page, grants, scope, readOnly, focusKey, onChange }: Props) {
  return (
    <div className="overflow-x-auto mt-3">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-right text-xs text-slate-500">
            <th className="py-2 pl-4 font-semibold">الصلاحية كما في «نطاقات الصلاحيات»</th>
            <th className="py-2 pl-4 font-semibold">اسمها في هذه الصفحة</th>
            <th className="py-2 font-semibold w-44">النطاق</th>
          </tr>
        </thead>
        <tbody>
          {page.entries.map(e => {
            const granted = grants[e.key];
            const allowed = catalog.scopesOf(e.key);
            // A stored scope that is no longer offered still has to show as it is.
            const scopes = granted && !allowed.includes(granted) ? [...allowed, granted] : allowed;
            const wider = scopeMismatch(catalog, e, grants, scope) === 'wider';
            return (
              <tr key={e.key} data-row={e.key} className={`border-t border-slate-100 align-top ${e.key === focusKey ? 'bg-sky-50' : ''}`}>
                <td className="py-2 pl-4">
                  <span className={granted ? 'text-slate-900 font-medium' : 'text-slate-600'}>{e.officialName}</span>
                  <code dir="ltr" className="block text-right text-xs text-slate-400">{e.key}</code>
                </td>
                <td className="py-2 pl-4 text-slate-600">
                  {e.label}
                  {e.shared && <span className="block text-xs text-slate-500">{e.shared}</span>}
                </td>
                <td className="py-1.5">
                  {readOnly ? (
                    <span className={granted ? 'text-slate-800' : 'text-slate-400'}>{granted ? SCOPE_LABELS[granted] : 'غير ممنوحة'}</span>
                  ) : (
                    <Select<string>
                      size="sm"
                      value={granted ?? ''}
                      onChange={v => onChange(setKeyScope(catalog, grants, page, e, v ? v as ScopeType : null))}
                      ariaLabel={`نطاق: ${e.officialName}`}
                      options={[{ value: '', label: 'غير ممنوحة' }, ...scopes.map(s => ({ value: s, label: SCOPE_LABELS[s] }))]}
                    />
                  )}
                  {granted && scopeNote(e.key, granted) && <span className="block text-xs text-slate-500 mt-0.5">{scopeNote(e.key, granted)}</span>}
                  {wider && <span className="block text-xs text-amber-700 mt-0.5">أوسع من الصفحة</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
