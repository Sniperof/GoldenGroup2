import { useEffect, useState } from 'react';
import Button from '../../../components/ui/Button';
import Select from '../../../components/ui/Select';
import { Loader2 } from '../../../components/ui/icons';
import type { Role } from '../../../hooks/useRoleStore';
import { SCOPE_LABELS, countLabel, diffGrants, diffSize, type Catalog, type Grants } from '../../../lib/permissionPages';
import { countUsers, fullLabelOf, pageLabelOf } from './wording';

interface Props {
  catalog: Catalog;
  role: Role;
  grants: Grants;
  others: Role[];
  readOnly: boolean;
  loadGrants: (roleId: number) => Promise<Grants>;
  onCopy: (grants: Grants, from: Role) => void;
}

/** Differences between this role (as edited on screen) and another one. */
export default function RoleCompare({ catalog, role, grants, others, readOnly, loadGrants, onCopy }: Props) {
  const [otherId, setOtherId] = useState<number>(0);
  const [loaded, setLoaded] = useState<{ id: number; grants: Grants } | null>(null);
  const [error, setError] = useState('');
  const other = others.find(r => r.id === otherId);

  useEffect(() => {
    if (!otherId) return;
    let current = true;
    setError('');
    loadGrants(otherId)
      .then(g => { if (current) setLoaded({ id: otherId, grants: g }); })
      .catch(() => { if (current) setError('تعذّر تحميل صلاحيات الدور. اختره مرة أخرى.'); });
    return () => { current = false; };
  }, [otherId, loadGrants]);

  const otherGrants = loaded && loaded.id === otherId ? loaded.grants : null;
  const diff = otherGrants ? diffGrants(grants, otherGrants) : null;
  const total = diff ? diffSize(diff) : 0;
  const changed = new Set(diff ? [...diff.added, ...diff.removed, ...diff.rescoped] : []);
  const groups = new Map<string, string[]>();
  for (const key of catalog.entries.keys()) {
    if (!changed.has(key)) continue;
    const label = pageLabelOf(catalog, key);
    groups.set(label, [...(groups.get(label) ?? []), key]);
  }
  const cell = (g: Grants, key: string) => (g[key] ? SCOPE_LABELS[g[key]] : <span className="text-slate-400">لا</span>);
  // Role names can repeat, so the list carries the user count.
  const optionLabel = (r: Role) => `${r.displayName} (${r.userCount ? countUsers(r.userCount) : 'بلا مستخدمين'})`;

  return (
    <div className="bg-white rounded-2xl border border-slate-200">
      <div className="flex items-center gap-3 flex-wrap px-5 py-4">
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-bold text-slate-800">مقارنة مع دور آخر</h2>
          <p className="text-sm text-slate-500">
            {!diff ? 'تظهر الفروق فقط.' : total ? `${countLabel(total, 'فرق واحد', 'فرقان', 'فروق', 'فرقاً')} بين الدورين` : 'الدوران متطابقان.'}
          </p>
        </div>
        <div className="w-72 max-w-full">
          <Select<number>
            value={otherId}
            onChange={setOtherId}
            ariaLabel="الدور الآخر"
            options={[{ value: 0, label: 'اختر دوراً…' }, ...others.map(r => ({ value: r.id, label: optionLabel(r) }))]}
          />
        </div>
        {!readOnly && other && otherGrants && total > 0 && (
          <Button variant="secondary" onClick={() => onCopy(otherGrants, other)}>انسخ صلاحياته إلى هذا الدور</Button>
        )}
      </div>
      {error && <p className="px-5 pb-4 text-sm text-red-600">{error}</p>}
      {otherId !== 0 && !otherGrants && !error && <Loader2 className="w-6 h-6 animate-spin text-sky-400 mx-auto my-8" />}
      {other && otherGrants && total > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-right text-slate-500 border-t border-slate-100">
                <th className="px-5 py-2.5 font-semibold">الصلاحية</th>
                <th className="px-5 py-2.5 font-semibold">{role.displayName}</th>
                <th className="px-5 py-2.5 font-semibold">{optionLabel(other)}</th>
              </tr>
            </thead>
            {[...groups].map(([label, keys]) => (
              <tbody key={label}>
                <tr className="bg-slate-50 border-t border-slate-100"><th colSpan={3} className="px-5 py-2 text-right font-semibold text-slate-700">{label}</th></tr>
                {keys.map(key => (
                  <tr key={key} className="border-t border-slate-100">
                    <td className="px-5 py-2 text-slate-800">{fullLabelOf(catalog, key)}</td>
                    <td className="px-5 py-2 text-slate-600">{cell(grants, key)}</td>
                    <td className="px-5 py-2 text-slate-600">{cell(otherGrants, key)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </div>
  );
}
