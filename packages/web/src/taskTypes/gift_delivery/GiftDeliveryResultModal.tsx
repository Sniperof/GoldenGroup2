import { useEffect, useState } from 'react';
import { CalendarClock, CircleCheck, CircleX, Gift, Loader2, Store, X } from '../../components/ui/icons';
import { api } from '../../lib/api';
import { createUiId } from '../../lib/uiId';
import type { TaskResultModalProps } from '../../components/tasks/types';
import DateField from '../../components/ui/DateField';
import Checkbox from '../../components/ui/Checkbox';
import { CorrectionNotice, saveCorrection, type DetailCorrection } from '../../components/tasks/ResultCorrectionMode';

type Mode = 'delivered_successfully' | 'refused_gift' | 'rescheduled';

// DEC-027 D10: with no visit the same window records a gift delivery from the
// office — successful delivery only, the beneficiary's acknowledgement required.
// DEC-023 D17 phase 2: with `correction` it shows the recorded result locked; only the notes stay open.
export default function GiftDeliveryResultModal({ visitId, taskId, task, onClose, onSaved, confirmedVisitId = null, correction }:
  Omit<TaskResultModalProps, 'visitId'> & { visitId: number | null; confirmedVisitId?: number | null; correction?: DetailCorrection }) {
  const correcting = correction != null;
  // One detail row per gift; the decision, acknowledgement and date are the same on each.
  const savedRow = correction?.saved.details[0] ?? correction?.saved.detail ?? null;
  const office = correcting ? correction.channel !== 'field_visit' : visitId == null;
  const [submissionKey] = useState(() => (office ? createUiId() : null));
  const [mode, setMode] = useState<Mode>(() => (correction?.saved.decision as Mode | undefined) ?? 'delivered_successfully');
  const [acknowledged, setAcknowledged] = useState(() => savedRow?.customer_acknowledged === true);
  const [refusalReasons, setRefusalReasons] = useState<any[]>([]);
  const [rescheduleReasons, setRescheduleReasons] = useState<any[]>([]);
  const [reasonId, setReasonId] = useState('');
  const [rescheduledDate, setRescheduledDate] = useState(() => (savedRow?.rescheduled_date ? String(savedRow.rescheduled_date).slice(0, 10) : ''));
  const [notes, setNotes] = useState(correction?.fields.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (correcting) return;
    api.systemLists.getItemsByCode('gift_delivery_refusal_reasons')
      .then((r: any) => setRefusalReasons(Array.isArray(r) ? r : [])).catch(() => setRefusalReasons([]));
    api.systemLists.getItemsByCode('gift_delivery_reschedule_reasons')
      .then((r: any) => setRescheduleReasons(Array.isArray(r) ? r : [])).catch(() => setRescheduleReasons([]));
  }, [correcting]);

  useEffect(() => {
    setReasonId('');
    setError('');
  }, [mode]);

  const giftLabel = task?.giftName ?? task?.gift_name ?? task?.reason ?? 'الهدية المعتمدة';

  const allChoices: Array<{ key: Mode; label: string; Icon: any; cls: string }> = [
    { key: 'delivered_successfully', label: 'تم التسليم', Icon: CircleCheck, cls: 'border-emerald-300 bg-emerald-50 text-emerald-800' },
    { key: 'refused_gift', label: 'رفض الهدية', Icon: CircleX, cls: 'border-rose-300 bg-rose-50 text-rose-800' },
    { key: 'rescheduled', label: 'إعادة جدولة', Icon: CalendarClock, cls: 'border-amber-300 bg-amber-50 text-amber-800' },
  ];
  const chooser = correcting ? allChoices.filter(choice => choice.key === mode)
    : office ? allChoices.filter(choice => choice.key === 'delivered_successfully') : allChoices;
  const savedGifts = correction?.saved.details ?? [];

  async function submit() {
    setError('');
    if (correction) {
      setSaving(true);
      try {
        await saveCorrection(correction, { notes });
        onSaved();
      } catch (e: any) {
        setError(e?.message ?? 'فشل حفظ التصحيح');
      } finally {
        setSaving(false);
      }
      return;
    }
    const body: any = {
      final_decision: mode,
      closing_notes: notes.trim() || null,
      notes: notes.trim() || null,
    };

    if (mode === 'delivered_successfully') {
      if (!acknowledged) { setError('يجب إقرار الزبون باستلام كامل الكمية المعتمدة'); return; }
      body.customer_acknowledged = true;
    }

    if (mode === 'refused_gift') {
      if (!reasonId) { setError('سبب رفض الهدية مطلوب'); return; }
      body.refusal_reason_id = Number(reasonId);
    }

    if (mode === 'rescheduled') {
      if (!reasonId) { setError('سبب إعادة الجدولة مطلوب'); return; }
      if (!rescheduledDate) { setError('تاريخ المتابعة مطلوب'); return; }
      body.reschedule_reason_id = Number(reasonId);
      body.rescheduled_date = rescheduledDate;
    }

    setSaving(true);
    try {
      if (visitId == null) await api.openTasks.recordOfficeGiftDelivery(taskId, { ...body, submissionKey, confirmedVisitId });
      else await api.fieldVisits.recordTaskResult(visitId, taskId, body);
      onSaved();
    } catch (e: any) {
      setError(e?.message ?? 'فشل تسجيل نتيجة تسليم الهدية');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" dir="rtl">
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-rose-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-rose-200 bg-rose-50 px-5 py-4">
          <div className="flex items-center gap-2">
            <Gift className="h-5 w-5 text-rose-600" />
            <h2 className="text-base font-black text-rose-900">{correcting ? 'تصحيح نتيجة تسليم الهدية' : office ? 'تسليم الهدية من المكتب' : 'نتيجة تسليم الهدية'}</h2>
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-slate-400 hover:bg-white hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>}

          {correction && <CorrectionNotice reasonLabel={correction.reasonLabel} open="الملاحظات" />}

          <div className="rounded-lg border border-rose-100 bg-rose-50/50 px-3 py-2 text-xs text-rose-800">
            {giftLabel} — لا يوجد تسليم جزئي؛ النجاح يعني تسليم كامل الكمية المعتمدة.
            {savedGifts.length > 0 && (
              <div className="mt-1 font-semibold">
                {savedGifts.map((gift, index) => (
                  <span key={gift.gift_record_id ?? index}>
                    {index > 0 && '، '}
                    {gift.approved_quantity_snapshot ?? '—'} {gift.unit_label_snapshot ?? ''}
                  </span>
                ))}
              </div>
            )}
          </div>

          {office && !correcting && (
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
              <Store className="mt-0.5 h-4 w-4 shrink-0" />
              <span>المستفيد يستلم الهدية في مكتب الفرع. يُسجَّل التسليم باسمك، ويمكن التراجع عنه خلال مهلة التصحيح.</span>
            </div>
          )}

          <fieldset disabled={correcting} className="space-y-4">
          <div className={`grid gap-2 ${office || correcting ? 'grid-cols-1' : 'grid-cols-3'}`}>
            {chooser.map(({ key, label, Icon, cls }) => (
              <button key={key} type="button" onClick={() => setMode(key)}
                className={`rounded-lg border-2 p-3 text-center transition ${mode === key ? cls : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>
                <Icon className="mx-auto mb-1 h-5 w-5" />
                <div className="text-sm font-bold">{label}</div>
              </button>
            ))}
          </div>

          {mode === 'delivered_successfully' && (
            <Checkbox checked={acknowledged} onCheckedChange={setAcknowledged} className="items-start rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-3 text-sm text-emerald-900">
              <span>أقر بأن كامل الكمية المعتمدة من الهدية قد تم تسليمها للمستفيد.</span>
            </Checkbox>
          )}

          {(mode === 'refused_gift' || mode === 'rescheduled') && (
            <label className="block space-y-1.5">
              <span className="text-xs font-bold text-slate-500">
                {mode === 'refused_gift' ? 'سبب رفض الهدية *' : 'سبب إعادة الجدولة *'}
              </span>
              {correcting ? (
                <input readOnly value={(mode === 'refused_gift'
                  ? correction.saved.reasonLabels.refusal_reason_id
                  : correction.saved.reasonLabels.reschedule_reason_id) ?? correction.saved.reasonLabel ?? '—'}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
              ) : (
                <select value={reasonId} onChange={(e) => setReasonId(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                  <option value="">— اختر —</option>
                  {(mode === 'refused_gift' ? refusalReasons : rescheduleReasons).map((r: any) => (
                    <option key={r.id} value={r.id}>{r.label || r.value}</option>
                  ))}
                </select>
              )}
            </label>
          )}

          {mode === 'rescheduled' && (
            <label className="block space-y-1.5">
              <span className="text-xs font-bold text-slate-500">تاريخ المتابعة *</span>
              <DateField value={rescheduledDate} onChange={setRescheduledDate}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
            </label>
          )}
          </fieldset>

          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-slate-500">ملاحظات{correcting && ' — قابلة للتصحيح'}</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-100 px-5 py-4">
          <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">إلغاء</button>
          <button onClick={submit} disabled={saving}
            className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-bold text-white hover:bg-rose-700 disabled:opacity-60">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {correcting ? 'حفظ التصحيح' : 'تسجيل النتيجة'}
          </button>
        </div>
      </div>
    </div>
  );
}
