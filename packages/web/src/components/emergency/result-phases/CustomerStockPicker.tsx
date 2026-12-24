// Parts the customer already owns and has not mounted: contract accessories and
// parts handed over by an installation or an earlier maintenance. Mounting one is
// free of charge. One unit at a time, because each has its own old part.

import { useState } from 'react';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import Select from '../../ui/Select';
import { Package, Plus } from '../../ui/icons';

export type OldPartOutcome = 'taken' | 'left' | 'none';

export interface CustomerStockItem {
  key: string;
  name: string;
  code: string | null;
  remaining: number;
  source: string;
}

export interface MountChoice {
  oldPart: OldPartOutcome;
  reasonId: number | null;
  reasonText: string;
}

const OUTCOMES: Array<{ value: OldPartOutcome; label: string }> = [
  { value: 'taken', label: 'استُرجعت' },
  { value: 'left', label: 'بقيت لدى الزبون' },
  { value: 'none', label: 'لا توجد قطعة قديمة' },
];

interface Props {
  items: CustomerStockItem[];
  reasons: Array<{ id: number; value: string }>;
  onMount: (key: string, choice: MountChoice) => Promise<void>;
}

export default function CustomerStockPicker({ items, reasons, onMount }: Props) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [oldPart, setOldPart] = useState<OldPartOutcome | null>(null);
  const [reasonId, setReasonId] = useState('');
  const [reasonText, setReasonText] = useState('');
  const [saving, setSaving] = useState(false);

  const open = (key: string | null) => {
    setOpenKey(key);
    setOldPart(null);
    setReasonId('');
    setReasonText('');
  };

  const mount = async (key: string) => {
    if (!oldPart) return;
    setSaving(true);
    try {
      const left = oldPart === 'left';
      await onMount(key, {
        oldPart,
        reasonId: left ? Number(reasonId) : null,
        reasonText: left ? reasonText.trim() : '',
      });
      open(null);
    } finally {
      setSaving(false);
    }
  };

  if (items.length === 0) return null;

  return (
    <section aria-label="قطع لدى الزبون" className="rounded-xl border border-sky-200">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-xl bg-sky-50 px-4 py-2.5">
        <h4 className="flex items-center gap-1.5 text-sm font-bold text-slate-800">
          <Package className="h-4 w-4 text-sky-600" /> قطع لدى الزبون
        </h4>
        <span className="text-xs text-slate-600">يملكها الزبون ولم تُركّب بعد، وتركيبها دون تكلفة</span>
      </div>

      <ul className="divide-y divide-slate-100">
        {items.map(item => (
          <li key={item.key} className="px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold text-slate-800">{item.name}</span>
                  {item.code && <span dir="ltr" className="text-xs text-slate-400">{item.code}</span>}
                  <Badge variant="info" size="sm">المتاح {item.remaining}</Badge>
                </div>
                <p className="mt-0.5 text-xs text-slate-500">المصدر: {item.source}</p>
              </div>
              {openKey !== item.key && (
                <Button type="button" variant="secondary" size="sm" icon={Plus} className="shrink-0" onClick={() => open(item.key)}>
                  تركيب
                </Button>
              )}
            </div>

            {openKey === item.key && (
              <div className="mt-3 space-y-3 rounded-xl bg-slate-50 p-3">
                <div role="radiogroup" aria-label="ماذا حدث للقطعة القديمة؟" className="space-y-1.5">
                  <p className="text-xs font-bold text-slate-700">ماذا حدث للقطعة القديمة؟</p>
                  <div className="flex flex-wrap gap-2">
                    {OUTCOMES.map(option => (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={oldPart === option.value}
                        onClick={() => setOldPart(option.value)}
                        className={`rounded-xl border-2 px-3 py-2 text-xs font-bold transition-colors ${
                          oldPart === option.value
                            ? 'border-sky-600 bg-sky-600 text-white'
                            : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                {oldPart === 'left' && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Select
                      value={reasonId}
                      onChange={setReasonId}
                      placeholder="— سبب عدم الاسترجاع —"
                      ariaLabel="سبب عدم الاسترجاع"
                      className="w-full"
                      options={reasons.map(reason => ({ value: String(reason.id), label: reason.value }))}
                    />
                    <input
                      value={reasonText}
                      onChange={event => setReasonText(event.target.value)}
                      aria-label="تفاصيل السبب"
                      placeholder="تفاصيل السبب"
                      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm focus:border-sky-400 focus:outline-none focus:ring-2 focus:ring-sky-400/20"
                    />
                  </div>
                )}

                <div className="flex items-center justify-end gap-2">
                  <Button type="button" variant="ghost" size="sm" onClick={() => open(null)}>إلغاء</Button>
                  <Button
                    type="button"
                    size="sm"
                    loading={saving}
                    disabled={!oldPart || (oldPart === 'left' && !reasonId)}
                    onClick={() => mount(item.key)}
                  >
                    إضافة قطعة واحدة
                  </Button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
