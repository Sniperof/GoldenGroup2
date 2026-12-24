// Owner decision 2026-12-02 (migr 521): before a result is corrected or
// reverted, the reason is chosen in its own window from an admin-managed list
// («إدارة القوائم»): result_correction_reasons or result_revert_reasons.
// «أخرى» requires a note.
import { useEffect, useState, type ReactNode } from 'react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import { api, type ResultReasonInput, type ResultReasonOption } from '../../lib/api';

const inp = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:border-sky-400 focus:ring-2 focus:ring-sky-400/20 bg-white';

export default function ResultReasonModal({
  isOpen, kind, title, description, confirmLabel, tone = 'primary', busy = false, error = '', onCancel, onConfirm,
}: {
  isOpen: boolean;
  kind: 'revert' | 'correction';
  title: string;
  /** What will happen, shown above the list. */
  description?: ReactNode;
  confirmLabel: string;
  tone?: 'primary' | 'danger';
  busy?: boolean;
  /** An error from the operation that follows the choice. */
  error?: ReactNode;
  onCancel: () => void;
  /** The chosen reason, and its readable form («label — note»). */
  onConfirm: (reason: ResultReasonInput, label: string) => void;
}) {
  const [options, setOptions] = useState<ResultReasonOption[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [reasonId, setReasonId] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setReasonId(null); setNote(''); setLocalError(''); setLoadError('');
    let cancelled = false;
    api.openTasks.resultReasons(kind)
      .then(({ reasons }) => { if (!cancelled) setOptions(reasons); })
      .catch((e: any) => { if (!cancelled) setLoadError(e?.message ?? 'فشل تحميل قائمة الأسباب'); });
    return () => { cancelled = true; };
  }, [isOpen, kind]);

  const chosen = options?.find(option => option.id === reasonId) ?? null;

  const confirm = () => {
    if (!chosen) { setLocalError('اختر السبب من القائمة'); return; }
    if (chosen.requiresNote && !note.trim()) { setLocalError('اكتب ملاحظة توضح السبب عند اختيار «أخرى»'); return; }
    setLocalError('');
    onConfirm({ reasonId: chosen.id, reasonNote: note.trim() }, note.trim() ? chosen.label + ' — ' + note.trim() : chosen.label);
  };

  return (
    <Modal isOpen={isOpen} onClose={busy ? () => undefined : onCancel} size="md" title={title}
      footer={(
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onCancel} disabled={busy}>إلغاء</Button>
          <Button variant={tone} onClick={confirm} loading={busy} disabled={!options}>{confirmLabel}</Button>
        </div>
      )}>
      <div className="space-y-3">
        {description && <div className="text-sm leading-6 text-slate-600">{description}</div>}
        {loadError && <div className="text-xs font-bold text-rose-700">{loadError}</div>}
        {!options && !loadError && <div className="text-xs text-slate-400">جارٍ تحميل الأسباب…</div>}
        {options && options.length === 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">
            القائمة فارغة — يضيف الأدمن الأسباب من «إدارة القوائم».
          </div>
        )}
        {options && options.length > 0 && (
          <fieldset disabled={busy} className="space-y-1.5">
            <legend className="mb-1 text-xs font-bold text-slate-500">
              {kind === 'revert' ? 'سبب التراجع *' : 'سبب التصحيح *'}
            </legend>
            {options.map(option => (
              <label key={option.id}
                className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm ${reasonId === option.id ? 'border-sky-300 bg-sky-50 font-bold text-sky-900' : 'border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
                <input type="radio" name={`result-reason-${kind}`} checked={reasonId === option.id}
                  onChange={() => setReasonId(option.id)} />
                {option.label}
              </label>
            ))}
            <label className="block space-y-1.5 pt-1">
              <span className="text-xs font-bold text-slate-500">ملاحظة{chosen?.requiresNote ? ' *' : ' (اختيارية)'}</span>
              <textarea value={note} rows={2} className={inp} onChange={e => setNote(e.target.value)} />
            </label>
          </fieldset>
        )}
        {(localError || error) && <div className="text-xs font-bold text-rose-700">{localError || error}</div>}
      </div>
    </Modal>
  );
}
