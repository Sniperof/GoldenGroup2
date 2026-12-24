import { useEffect, useState } from 'react';
import Button from '../../../components/ui/Button';
import Checkbox from '../../../components/ui/Checkbox';
import Modal from '../../../components/ui/Modal';
import type { Role } from '../../../hooks/useRoleStore';
import { LOOKUP_KEYS, SCOPE_LABELS, countLabel, diffGrants, riskyChanges, type Catalog, type Grants } from '../../../lib/permissionPages';
import { countUsers, fullLabelOf, pageLabelOf } from './wording';

interface Props {
  isOpen: boolean;
  catalog: Catalog;
  role: Role;
  before: Grants;
  after: Grants;
  saving: boolean;
  error: string;
  onClose: () => void;
  onSave: () => void;
}

/** What is about to change and whom it affects, before anything is saved. */
export default function ReviewDialog({ isOpen, catalog, role, before, after, saving, error, onClose, onSave }: Props) {
  const [confirmed, setConfirmed] = useState(false);
  useEffect(() => { if (isOpen) setConfirmed(false); }, [isOpen]);

  const diff = diffGrants(before, after);
  const risky = riskyChanges(catalog, before, after);
  const isSensitive = (k: string) => catalog.entries.get(k)?.kind === 'sensitive';
  const groups: Array<{ title: string; tone: string; keys: string[]; detail: (k: string) => string }> = [
    { title: 'أُضيف: حسّاس', tone: 'text-red-700', keys: diff.added.filter(isSensitive), detail: k => ` (${SCOPE_LABELS[after[k]]})` },
    { title: 'أُضيف', tone: 'text-emerald-700', keys: diff.added.filter(k => !isSensitive(k) && !LOOKUP_KEYS.has(k)), detail: k => ` (${SCOPE_LABELS[after[k]]})` },
    { title: 'أُضيف من القوائم داخل النماذج', tone: 'text-slate-700', keys: diff.added.filter(k => LOOKUP_KEYS.has(k)), detail: k => ` (${SCOPE_LABELS[after[k]]})` },
    { title: 'أُزيل', tone: 'text-slate-800', keys: diff.removed, detail: () => '' },
    { title: 'تغيّر نطاقه', tone: 'text-amber-700', keys: diff.rescoped, detail: k => `: من «${SCOPE_LABELS[before[k]]}» إلى «${SCOPE_LABELS[after[k]]}»` },
  ];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      closeOnBackdrop={!saving}
      size="2xl"
      bodyClassName="px-5 pb-5 pt-4"
      title="مراجعة قبل الحفظ"
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>متابعة التعديل</Button>
          <Button onClick={onSave} loading={saving} disabled={risky.length > 0 && !confirmed}>حفظ التغييرات</Button>
        </>
      )}
    >
      <p className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-800">
        {role.userCount
          ? `يؤثر على ${countUsers(role.userCount)} بدور «${role.displayName}».`
          : `لا مستخدمين على «${role.displayName}» حالياً، فلن يتأثر أحد الآن.`}
      </p>
      {groups.filter(g => g.keys.length > 0).map(g => (
        <section key={g.title} className="mt-4">
          <h4 className={`text-sm font-bold mb-1 ${g.tone}`}>{g.title}</h4>
          <ul className="divide-y divide-slate-100">
            {g.keys.map(k => (
              <li key={k} className="flex items-baseline justify-between gap-4 py-1.5 text-sm">
                <span className="text-slate-800">{fullLabelOf(catalog, k)}{g.detail(k)}</span>
                <span className="text-xs text-slate-500 shrink-0">{pageLabelOf(catalog, k)}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {risky.length > 0 && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800">
          <Checkbox size="md" checked={confirmed} onCheckedChange={setConfirmed}>
            أؤكد منح {countLabel(risky.length, 'إجراء حسّاس واحد', 'إجراءين حسّاسين', 'إجراءات حسّاسة', 'إجراءً حسّاساً')} لهذا الدور أو توسيعها.
          </Checkbox>
        </div>
      )}
      {error && <p role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
    </Modal>
  );
}
