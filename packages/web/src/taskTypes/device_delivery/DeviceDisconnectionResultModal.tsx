import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, Unplug, XCircle } from '../../components/ui/icons';
import { api } from '../../lib/api';
import Modal from '../../components/ui/Modal';
import DateField from '../../components/ui/DateField';
import Checkbox from '../../components/ui/Checkbox';
import { CorrectionNotice, saveCorrection, type DetailCorrection, savedFollowUp } from '../../components/tasks/ResultCorrectionMode';

type DisconnectionDecision = 'disconnected_successfully' | 'rescheduled' | 'disconnection_failed';

const DECISION_CARDS: Array<{
  value: DisconnectionDecision;
  title: string;
  desc: string;
  Icon: typeof CheckCircle2;
  cls: string;
}> = [
  {
    value: 'disconnected_successfully',
    title: 'تم الفك',
    desc: 'تم تنفيذ فك الجهاز في الموقع',
    Icon: CheckCircle2,
    cls: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  },
  {
    value: 'rescheduled',
    title: 'إعادة الجدولة',
    desc: 'لم ينفذ الفك ويحتاج موعد متابعة',
    Icon: Clock,
    cls: 'border-amber-200 bg-amber-50 text-amber-700',
  },
  {
    value: 'disconnection_failed',
    title: 'فشل الفك',
    desc: 'تعذر تنفيذ الفك وسيتم إغلاق المهمة',
    Icon: XCircle,
    cls: 'border-rose-200 bg-rose-50 text-rose-700',
  },
];

const FALLBACK_RETRIEVAL_REASONS = [
  { value: 'workshop_repair', label: 'صيانة في الورشة' },
  { value: 'replacement', label: 'تبديل جهاز' },
  { value: 'final_retrieval', label: 'استرجاع نهائي' },
  { value: 'other', label: 'أخرى' },
];

function listLabel(item: any) {
  return item?.metadata?.label || item?.label || item?.value || `#${item?.id}`;
}

export default function DeviceDisconnectionResultModal({
  visitId,
  taskId,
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
  const [decision, setDecision] = useState<DisconnectionDecision>(
    () => (correction?.saved.decision ?? saved?.outcome ?? 'disconnected_successfully') as DisconnectionDecision);
  const [deviceLeftOnSite, setDeviceLeftOnSite] = useState(saved ? saved.device_left_on_site === true : true);
  const [waterDisconnected, setWaterDisconnected] = useState(saved ? saved.water_disconnected === true : true);
  const [electricityDisconnected, setElectricityDisconnected] = useState(saved ? saved.electricity_disconnected === true : false);
  const [accessoriesRemoved, setAccessoriesRemoved] = useState(saved ? saved.accessories_removed === true : false);
  const [customerAcknowledged, setCustomerAcknowledged] = useState(saved ? saved.customer_acknowledged === true : true);
  const [requiresRetrieval, setRequiresRetrieval] = useState(saved ? saved.requires_retrieval_task === true : false);
  const [retrievalReason, setRetrievalReason] = useState<string>(saved ? saved.retrieval_reason ?? '' : 'workshop_repair');
  const [rescheduleReasonId, setRescheduleReasonId] = useState('');
  const [failureReasonId, setFailureReasonId] = useState('');
  const [expectedDate, setExpectedDate] = useState<string>(() => (saved?.rescheduled_at ? String(saved.rescheduled_at).slice(0, 10) : ''));
  const [expectedTime, setExpectedTime] = useState(() => savedFollowUp(correction).time);
  const [technicalNotes, setTechnicalNotes] = useState(correction?.fields.technical_notes ?? '');
  // The window records one note (technical_notes) and no closing notes; a closing
  // note exists only when another path wrote one (the emergency workshop retrieval
  // writes the same text to both). Equal copies stay one field; a different one gets its own box.
  const savedNotes = (correction?.fields.notes ?? '').trim();
  const notesLinked = savedNotes !== '' && savedNotes === (correction?.fields.technical_notes ?? '').trim();
  const showClosingNotes = correcting && savedNotes !== '' && !notesLinked;
  const [closingNotes, setClosingNotes] = useState(correction?.fields.notes ?? '');
  const [retrievalReasonOptions, setRetrievalReasonOptions] = useState<any[]>([]);
  const [rescheduleReasons, setRescheduleReasons] = useState<any[]>([]);
  const [failureReasons, setFailureReasons] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.systemLists.getItemsByCode('device_disconnection_retrieval_reasons')
      .then((rows: any[]) => setRetrievalReasonOptions(Array.isArray(rows) ? rows.filter((r) => r.isActive !== false) : []))
      .catch(() => setRetrievalReasonOptions([]));
    api.systemLists.getItemsByCode('device_disconnection_reschedule_reasons')
      .then((rows: any[]) => setRescheduleReasons(Array.isArray(rows) ? rows.filter((r) => r.isActive !== false) : []))
      .catch(() => setRescheduleReasons([]));
    api.systemLists.getItemsByCode('device_disconnection_failure_reasons')
      .then((rows: any[]) => setFailureReasons(Array.isArray(rows) ? rows.filter((r) => r.isActive !== false) : []))
      .catch(() => setFailureReasons([]));
  }, []);

  const isSuccess = decision === 'disconnected_successfully';
  const isRescheduled = decision === 'rescheduled';
  const isFailed = decision === 'disconnection_failed';
  const retrievalReasons = retrievalReasonOptions.length ? retrievalReasonOptions : FALLBACK_RETRIEVAL_REASONS;

  const decisionCards = correcting ? DECISION_CARDS.filter(card => card.value === decision) : DECISION_CARDS;
  const retrievalReasonLabel = retrievalReasons.find((reason: any) => reason.value === retrievalReason);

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

    if (isSuccess && !waterDisconnected && !electricityDisconnected && !accessoriesRemoved) {
      setError('وثق إجراء فني واحد على الأقل عند نجاح الفك');
      return;
    }
    if (isSuccess && requiresRetrieval && !retrievalReason) {
      setError('سبب السحب اللاحق مطلوب');
      return;
    }
    if (isRescheduled && !rescheduleReasonId) {
      setError('سبب إعادة الجدولة مطلوب');
      return;
    }
    if (isRescheduled && !expectedDate) {
      setError('تاريخ إعادة الجدولة مطلوب');
      return;
    }
    if (isFailed && !failureReasonId) {
      setError('سبب فشل الفك مطلوب');
      return;
    }

    setSaving(true);
    try {
      await api.fieldVisits.recordTaskResult(visitId, taskId, {
        final_decision: decision,
        reason_code: null,
        expected_date: isRescheduled ? expectedDate : null,
        expected_time: isRescheduled && expectedTime ? expectedTime : null,
        reschedule_reason_id: isRescheduled ? Number(rescheduleReasonId) : null,
        failure_reason_id: isFailed ? Number(failureReasonId) : null,
        device_left_on_site: deviceLeftOnSite,
        water_disconnected: isSuccess ? waterDisconnected : false,
        electricity_disconnected: isSuccess ? electricityDisconnected : false,
        accessories_removed: isSuccess ? accessoriesRemoved : false,
        customer_acknowledged: isSuccess ? customerAcknowledged : null,
        requires_retrieval_task: isSuccess ? requiresRetrieval : false,
        retrieval_reason: isSuccess && requiresRetrieval ? retrievalReason : null,
        technical_notes: technicalNotes.trim() || null,
      });
      onSaved();
    } catch (err: any) {
      setError(err?.message ?? 'فشل حفظ نتيجة فك الجهاز');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="3xl"
      title={<span className="flex items-center gap-2"><Unplug className="h-5 w-5 text-slate-700" />{correcting ? 'تصحيح نتيجة فك الجهاز' : 'تسجيل نتيجة فك الجهاز'}</span>}
      footer={
        <>
          <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">
            إلغاء
          </button>
          <button onClick={submit} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-slate-800 px-4 py-2 text-sm font-bold text-white hover:bg-slate-700 disabled:opacity-60">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {correcting ? 'حفظ التصحيح' : 'حفظ النتيجة'}
          </button>
        </>
      }
    >
        <div className="space-y-4 px-5 py-4">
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

          {isSuccess && (
            <>
              <div className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50/60 p-4 md:grid-cols-2">
                <Checkbox checked={deviceLeftOnSite} onCheckedChange={setDeviceLeftOnSite} className="text-sm font-bold text-slate-700">
                  الجهاز بقي في الموقع
                </Checkbox>
                <Checkbox checked={waterDisconnected} onCheckedChange={setWaterDisconnected} className="text-sm font-bold text-slate-700">
                  تم فصل الماء
                </Checkbox>
                <Checkbox checked={electricityDisconnected} onCheckedChange={setElectricityDisconnected} className="text-sm font-bold text-slate-700">
                  تم فصل الكهرباء
                </Checkbox>
                <Checkbox checked={accessoriesRemoved} onCheckedChange={setAccessoriesRemoved} className="text-sm font-bold text-slate-700">
                  تم فك الملحقات
                </Checkbox>
                <Checkbox checked={customerAcknowledged} onCheckedChange={setCustomerAcknowledged} className="text-sm font-bold text-slate-700">
                  تم إبلاغ الزبون بنتيجة الفك
                </Checkbox>
                <Checkbox checked={requiresRetrieval} onCheckedChange={setRequiresRetrieval} className="text-sm font-bold text-slate-700">
                  يحتاج سحب لاحق
                </Checkbox>
              </div>

              {requiresRetrieval && (
                <label className="block space-y-1.5 rounded-lg border border-sky-200 bg-sky-50/60 p-4">
                  <span className="text-xs font-bold text-slate-500">سبب السحب اللاحق</span>
                  {correcting ? (
                    <input readOnly value={retrievalReasonLabel ? listLabel(retrievalReasonLabel) : retrievalReason || '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                  ) : (
                    <select value={retrievalReason} onChange={(e) => setRetrievalReason(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                      {retrievalReasons.map((reason) => <option key={reason.value ?? reason.id} value={reason.value}>{listLabel(reason)}</option>)}
                    </select>
                  )}
                </label>
              )}
            </>
          )}

          {isRescheduled && (
            <div className="grid gap-4 rounded-lg border border-amber-200 bg-amber-50/60 p-4 md:grid-cols-2">
              <label className="space-y-1.5 md:col-span-2">
                <span className="text-xs font-bold text-slate-500">سبب إعادة الجدولة</span>
                {correcting ? (
                  <input readOnly value={correction.saved.reasonLabels.reschedule_reason_id ?? correction.saved.reasonLabel ?? '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                ) : (
                  <select value={rescheduleReasonId} onChange={(e) => setRescheduleReasonId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    <option value="">اختر السبب</option>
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
                  <span className="text-xs font-bold text-slate-500">وقت الموعد الجديد</span>
                  <input type="time" value={expectedTime} onChange={(e) => setExpectedTime(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
                </label>
              )}
            </div>
          )}

          {isFailed && (
            <label className="block space-y-1.5 rounded-lg border border-rose-200 bg-rose-50/60 p-4">
              <span className="text-xs font-bold text-slate-500">سبب فشل الفك</span>
              {correcting ? (
                <input readOnly value={correction.saved.reasonLabels.failure_reason_id ?? correction.saved.reasonLabel ?? '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
              ) : (
                <select value={failureReasonId} onChange={(e) => setFailureReasonId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                  <option value="">اختر السبب</option>
                  {failureReasons.map((reason) => <option key={reason.id} value={reason.id}>{listLabel(reason)}</option>)}
                </select>
              )}
            </label>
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
    </Modal>
  );
}
