import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, PackageCheck, X, XCircle } from '../../components/ui/icons';
import { api } from '../../lib/api';
import Select from '../../components/ui/Select';
import DateField from '../../components/ui/DateField';
import Checkbox from '../../components/ui/Checkbox';
import { CorrectionNotice, saveCorrection, type DetailCorrection, savedFollowUp } from '../../components/tasks/ResultCorrectionMode';

type RetrievalDecision =
  | 'retrieved_successfully'
  | 'reschedule'
  | 'customer_refused_retrieval';

type SelectablePurpose = 'maintenance' | 'replacement';

const DECISION_CARDS: Array<{ value: RetrievalDecision; title: string; desc: string; Icon: any; cls: string }> = [
  { value: 'retrieved_successfully', title: 'تم السحب', desc: 'تم سحب الجهاز إلى فرع الخدمة', Icon: CheckCircle2, cls: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  { value: 'reschedule', title: 'إعادة جدولة', desc: 'لم يتم السحب وتحتاج المهمة لموعد جديد', Icon: Clock, cls: 'border-amber-200 bg-amber-50 text-amber-700' },
  { value: 'customer_refused_retrieval', title: 'رفض السحب', desc: 'رفض الزبون تسليم الجهاز أو السماح بسحبه', Icon: XCircle, cls: 'border-rose-200 bg-rose-50 text-rose-700' },
];

function listLabel(item: any) {
  return item?.metadata?.label || item?.label || item?.value || `#${item?.id}`;
}

export default function DeviceRetrievalResultModal({
  visitId,
  taskId,
  task,
  onClose,
  onSaved,
  correction,
}: {
  visitId: number | null;
  taskId: number;
  task: any;
  onClose: () => void;
  onSaved: () => void;
  /** DEC-023 D17 phase 2: show the recorded result locked; the notes stay open. */
  correction?: DetailCorrection;
}) {
  const correcting = correction != null;
  const saved = correction?.saved.detail ?? null;
  const taskPurpose = saved?.retrieval_purpose ?? task?.retrievalPurpose ?? task?.retrieval_purpose;
  // A trial return is fixed by the task (the server enforces it too) — it ends
  // the trial contract, so it's shown read-only, never swapped for maintenance.
  const isTrialReturn = taskPurpose === 'trial_return';
  // A cancelled contract's return is fixed the same way (the cancel opened it).
  const isContractCancelReturn = taskPurpose === 'contract_cancel_return';
  const initialPurpose: SelectablePurpose = taskPurpose === 'replacement' ? 'replacement' : 'maintenance';
  const [decision, setDecision] = useState<RetrievalDecision>(
    () => (correction?.saved.decision as RetrievalDecision | undefined) ?? 'retrieved_successfully');
  const [purpose, setPurpose] = useState<SelectablePurpose>(initialPurpose);
  const [customerAcknowledged, setCustomerAcknowledged] = useState(saved ? saved.customer_acknowledged === true : true);
  const [technicalNotes, setTechnicalNotes] = useState(correction?.fields.technical_notes ?? '');
  // The window records one note (technical_notes) and no closing notes; a closing
  // note exists only when another path wrote one (the emergency workshop retrieval
  // writes the same text to both). Equal copies stay one field; a different one gets its own box.
  const savedNotes = (correction?.fields.notes ?? '').trim();
  const notesLinked = savedNotes !== '' && savedNotes === (correction?.fields.technical_notes ?? '').trim();
  const showClosingNotes = correcting && savedNotes !== '' && !notesLinked;
  const [closingNotes, setClosingNotes] = useState(correction?.fields.notes ?? '');
  const [expectedDate, setExpectedDate] = useState<string>(() => (saved?.rescheduled_at ? String(saved.rescheduled_at).slice(0, 10) : ''));
  const [expectedTime, setExpectedTime] = useState(() => savedFollowUp(correction).time);
  const [refusalReasonId, setRefusalReasonId] = useState('');
  const [rescheduleReasonId, setRescheduleReasonId] = useState('');
  const [refusalReasons, setRefusalReasons] = useState<any[]>([]);
  const [rescheduleReasons, setRescheduleReasons] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.allSettled([
      api.systemLists.getItemsByCode('device_retrieval_refusal_reasons'),
      api.systemLists.getItemsByCode('device_retrieval_reschedule_reasons'),
    ]).then(([refusal, reschedule]) => {
      const refusalRows = refusal.status === 'fulfilled' ? refusal.value.filter((r: any) => r.isActive !== false) : [];
      const rescheduleRows = reschedule.status === 'fulfilled' ? reschedule.value.filter((r: any) => r.isActive !== false) : [];
      setRefusalReasons(refusalRows);
      setRescheduleReasons(rescheduleRows);
      setRefusalReasonId(refusalRows[0]?.id ? String(refusalRows[0].id) : '');
      setRescheduleReasonId(rescheduleRows[0]?.id ? String(rescheduleRows[0].id) : '');
    });
  }, []);

  const branchLabel = useMemo(
    () => task?.branchName || task?.serviceBranchName
      || `فرع #${saved?.service_branch_id ?? task?.serviceBranchId ?? task?.service_branch_id ?? '-'}`,
    [task, saved],
  );
  const decisionCards = correcting ? DECISION_CARDS.filter(card => card.value === decision) : DECISION_CARDS;

  async function submit() {
    setError(null);
    if (correction) {
      setSaving(true);
      try {
        await saveCorrection(correction, {
          technical_notes: technicalNotes,
          ...(notesLinked ? { notes: technicalNotes } : showClosingNotes ? { notes: closingNotes } : {}),
        });
        onSaved();
      } catch (err: any) {
        setError(err?.message ?? 'فشل حفظ التصحيح');
      } finally {
        setSaving(false);
      }
      return;
    }
    if (visitId == null) return;
    if (decision === 'retrieved_successfully' && !customerAcknowledged) {
      setError('تأكيد الزبون مطلوب عند نجاح السحب');
      return;
    }
    if (decision === 'reschedule') {
      if (!rescheduleReasonId) {
        setError('سبب إعادة الجدولة مطلوب');
        return;
      }
      if (!expectedDate) {
        setError('تاريخ إعادة الجدولة مطلوب');
        return;
      }
    }
    if (decision === 'customer_refused_retrieval' && !refusalReasonId) {
      setError('سبب رفض السحب مطلوب');
      return;
    }

    setSaving(true);
    try {
      await api.fieldVisits.recordTaskResult(visitId, taskId, {
        final_decision: decision,
        retrieval_purpose: isTrialReturn ? 'trial_return' : isContractCancelReturn ? 'contract_cancel_return' : purpose,
        service_branch_id: task?.serviceBranchId ?? task?.service_branch_id ?? null,
        refusal_reason_id: decision === 'customer_refused_retrieval' ? Number(refusalReasonId) : null,
        reschedule_reason_id: decision === 'reschedule' ? Number(rescheduleReasonId) : null,
        expected_date: decision === 'reschedule' ? expectedDate : null,
        expected_time: decision === 'reschedule' && expectedTime ? expectedTime : null,
        customer_acknowledged: decision === 'retrieved_successfully' ? customerAcknowledged : null,
        technical_notes: technicalNotes.trim() || null,
      });
      onSaved();
    } catch (err: any) {
      setError(err?.message ?? 'فشل حفظ نتيجة سحب الجهاز');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" dir="rtl">
      <div className="w-full max-w-3xl rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-2">
            <PackageCheck className="h-5 w-5 text-slate-700" />
            <h2 className="text-base font-black text-slate-900">{correcting ? 'تصحيح نتيجة سحب الجهاز' : 'تسجيل نتيجة سحب الجهاز'}</h2>
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="max-h-[75vh] space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
              <AlertCircle className="h-4 w-4" />
              {error}
            </div>
          )}

          {correction && (
            <CorrectionNotice reasonLabel={correction.reasonLabel}
              open={showClosingNotes ? 'الملاحظات والملاحظات الفنية' : 'الملاحظات الفنية'} />
          )}

          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-3">
            <div className="text-xs font-bold text-slate-400">فرع الخدمة</div>
            <div className="mt-1 text-sm font-black text-slate-800">{branchLabel}</div>
          </div>

          <fieldset disabled={correcting} className="space-y-4">
          <div className={`grid gap-3 ${correcting ? '' : 'md:grid-cols-3'}`}>
            {decisionCards.map(({ value, title, desc, Icon, cls }) => {
              const selected = decision === value;
              return (
                <button
                  key={value}
                  type="button"
                  onClick={() => setDecision(value)}
                  className={`min-h-[112px] rounded-lg border p-3 text-right transition ${
                    selected ? `${cls} shadow-sm ring-2 ring-offset-1 ring-current/20` : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <Icon className="mb-2 h-5 w-5" />
                  <div className="text-sm font-black">{title}</div>
                  <div className="mt-1 text-xs opacity-80">{desc}</div>
                </button>
              );
            })}
          </div>

          {isTrialReturn ? (
            <div className="rounded-lg border border-violet-200 bg-violet-50 px-3 py-3">
              <div className="text-xs font-bold text-violet-500">مسار السحب</div>
              <div className="mt-1 text-sm font-black text-violet-900">إرجاع جهاز تجربة لم تُثبَّت بيعته</div>
              <p className="mt-1 text-xs text-violet-700">
                عند تسجيل «تم السحب» يُلغى عقد التجربة ويعود الجهاز إلى فرع الخدمة.
              </p>
            </div>
          ) : isContractCancelReturn ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-3">
              <div className="text-xs font-bold text-rose-500">مسار السحب</div>
              <div className="mt-1 text-sm font-black text-rose-900">إرجاع جهاز عقد ملغى إلى الشركة</div>
              <p className="mt-1 text-xs text-rose-700">
                العقد ملغى أصلًا. عند تسجيل «تم السحب» يعود الجهاز إلى عهدة فرع الخدمة ويُثبَّت مسحوبًا.
              </p>
            </div>
          ) : (
            <label className="block space-y-1.5">
              <span className="text-xs font-bold text-slate-500">مسار السحب</span>
              <Select<SelectablePurpose>
                value={purpose}
                onChange={setPurpose}
                ariaLabel="مسار السحب"
                className="w-full"
                options={[
                  { value: 'maintenance', label: 'للصيانة داخل فرع الشركة' },
                  { value: 'replacement', label: 'للتبديل بجهاز آخر' },
                ]}
              />
            </label>
          )}

          {decision === 'reschedule' && (
            <div className="grid gap-3 rounded-lg border border-amber-200 bg-amber-50/60 p-4 md:grid-cols-3">
              <label className="space-y-1.5 md:col-span-3">
                <span className="text-xs font-bold text-slate-500">سبب إعادة الجدولة</span>
                {correcting ? (
                  <input readOnly value={correction.saved.reasonLabels.reschedule_reason_id ?? correction.saved.reasonLabel ?? '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                ) : (
                  <select value={rescheduleReasonId} onChange={(e) => setRescheduleReasonId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    {rescheduleReasons.map((reason) => <option key={reason.id} value={reason.id}>{listLabel(reason)}</option>)}
                  </select>
                )}
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-bold text-slate-500">تاريخ الموعد الجديد</span>
                <DateField value={expectedDate} onChange={setExpectedDate} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
              </label>
              {!correcting && (
                <label className="space-y-1.5">
                  <span className="text-xs font-bold text-slate-500">وقت الموعد</span>
                  <input type="time" value={expectedTime} onChange={(e) => setExpectedTime(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
                </label>
              )}
            </div>
          )}

          {decision === 'customer_refused_retrieval' && (
            <label className="block space-y-1.5 rounded-lg border border-rose-200 bg-rose-50/60 p-4">
              <span className="text-xs font-bold text-slate-500">سبب رفض السحب</span>
              {correcting ? (
                <input readOnly value={correction.saved.reasonLabels.refusal_reason_id ?? correction.saved.reasonLabel ?? '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
              ) : (
                <select value={refusalReasonId} onChange={(e) => setRefusalReasonId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                  {refusalReasons.map((reason) => <option key={reason.id} value={reason.id}>{listLabel(reason)}</option>)}
                </select>
              )}
            </label>
          )}

          {decision === 'retrieved_successfully' && (
            <Checkbox checked={customerAcknowledged} onCheckedChange={setCustomerAcknowledged} className="rounded-lg border border-slate-200 bg-slate-50/60 p-4 text-sm font-bold text-slate-700">
              تم تأكيد الزبون على سحب الجهاز
            </Checkbox>
          )}
          </fieldset>

          {showClosingNotes && (
            <label className="block space-y-1.5">
              <span className="text-xs font-bold text-slate-500">ملاحظات<span className="text-sky-700"> — قابلة للتصحيح</span></span>
              <textarea value={closingNotes} onChange={(e) => setClosingNotes(e.target.value)} rows={2} className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm" />
            </label>
          )}

          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-slate-500">ملاحظات فنية{correcting && <span className="text-sky-700"> — قابلة للتصحيح</span>}</span>
            <textarea value={technicalNotes} onChange={(e) => setTechnicalNotes(e.target.value)} rows={2} className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm" />
          </label>
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-4">
          <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">
            إلغاء
          </button>
          <button onClick={submit} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-slate-800 px-4 py-2 text-sm font-bold text-white hover:bg-slate-700 disabled:opacity-60">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {correcting ? 'حفظ التصحيح' : 'حفظ النتيجة'}
          </button>
        </div>
      </div>
    </div>
  );
}
