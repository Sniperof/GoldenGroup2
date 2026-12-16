import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Gauge, Loader2, MonitorCheck, XCircle } from '../../components/ui/icons';
import Modal from '../../components/ui/Modal';
import DateField from '../../components/ui/DateField';
import Checkbox from '../../components/ui/Checkbox';
import { api } from '../../lib/api';
import {
  TechnicalStateFields,
  buildTechnicalStatePayload,
  hasAnyTechnicalReading,
  type TechStateForm,
} from '../../components/devices/TechnicalStateFields';
import {
  CorrectionNotice, readingForm, saveCorrection, type DetailCorrection, savedFollowUp,
} from '../../components/tasks/ResultCorrectionMode';

type ActivationDecision = 'activated_successfully' | 'activation_failed' | 'device_issue';

function listLabel(item: any) {
  return item?.metadata?.label || item?.label || item?.value || `#${item?.id}`;
}

const DECISION_CARDS: Array<{ value: ActivationDecision; title: string; desc: string; Icon: any; cls: string }> = [
  { value: 'activated_successfully', title: 'تم التشغيل', desc: 'الجهاز أصبح فعالاً وجاهزاً للخدمة', Icon: CheckCircle2, cls: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  { value: 'activation_failed', title: 'فشل التشغيل', desc: 'تبقى المهمة للمتابعة الفنية', Icon: Clock, cls: 'border-amber-200 bg-amber-50 text-amber-700' },
  { value: 'device_issue', title: 'مشكلة بالجهاز', desc: 'يحتاج الجهاز معالجة قبل التشغيل', Icon: XCircle, cls: 'border-rose-200 bg-rose-50 text-rose-700' },
];

export default function DeviceActivationResultModal({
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
  /** DEC-023 D17: open the recorded result with only the notes (and the reading) editable. */
  correction?: DetailCorrection;
}) {
  const correcting = correction != null;
  const saved = correction?.saved.detail ?? null;
  // A customer-self activation has no training and no reading: only the notes are open.
  const customerSelf = correction?.channel === 'customer_self';
  const readingOpen = correcting && !customerSelf && correction?.reading != null;
  const [decision, setDecision] = useState<ActivationDecision>(
    () => ((correction?.saved.decision ?? saved?.outcome) as ActivationDecision | undefined) ?? 'activated_successfully');
  const [techState, setTechState] = useState<TechStateForm>(() => (correction ? readingForm(correction.reading) : {}));
  const [hasSterilization, setHasSterilization] = useState(true);
  const [customerTrained, setCustomerTrained] = useState(saved ? saved.customer_trained === true : true);
  const [trainingNotes, setTrainingNotes] = useState(correction?.fields.training_notes ?? '');
  const [expectedDate, setExpectedDate] = useState(() => savedFollowUp(correction).date);
  const [expectedTime, setExpectedTime] = useState(() => savedFollowUp(correction).time);
  const [reasonCode, setReasonCode] = useState('');
  const [failureReasons, setFailureReasons] = useState<any[]>([]);
  const [rescheduleReasons, setRescheduleReasons] = useState<any[]>([]);
  const [notes, setNotes] = useState(correction?.fields.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Resolve the device's sterilization capability to gate that block.
  const deviceId = Number(task?.device_id ?? task?.deviceId);
  useEffect(() => {
    if (!Number.isInteger(deviceId) || deviceId <= 0) return;
    api.installedDevices.get(deviceId)
      .then((d: any) => setHasSterilization(d?.hasSterilization !== false))
      .catch(() => { /* default: show the block */ });
  }, [deviceId]);

  useEffect(() => {
    Promise.allSettled([
      api.systemLists.getItemsByCode('device_activation_failure_reasons'),
      api.systemLists.getItemsByCode('device_activation_reschedule_reasons'),
    ]).then(([failure, reschedule]) => {
      const failureRows = failure.status === 'fulfilled' ? failure.value.filter((r: any) => r.isActive !== false) : [];
      const rescheduleRows = reschedule.status === 'fulfilled' ? reschedule.value.filter((r: any) => r.isActive !== false) : [];
      setFailureReasons(failureRows);
      setRescheduleReasons(rescheduleRows);
    });
  }, []);

  const isActivated = decision === 'activated_successfully';
  const isFailed = decision === 'activation_failed';
  const hasDeviceIssue = decision === 'device_issue';
  const activeReasons = isFailed ? failureReasons : hasDeviceIssue ? rescheduleReasons : [];
  // The activation reason is stored as the list value in visit_task_results.reason_code.
  const savedReasonCode = correction?.saved.reasonCode ?? null;
  const savedReasonLabel = savedReasonCode
    ? (() => { const item = activeReasons.find((r) => r.value === savedReasonCode); return item ? listLabel(item) : savedReasonCode; })()
    : (correction?.saved.reasonLabel ?? '—');
  const trainingOpen = correcting && !customerSelf && isActivated;

  useEffect(() => {
    setReasonCode('');
    if (decision !== 'device_issue') {
      setExpectedDate('');
      setExpectedTime('');
    }
  }, [decision]);

  async function submit() {
    setError(null);
    if (correction) {
      setSaving(true);
      try {
        await saveCorrection(
          correction,
          { notes, ...(trainingOpen ? { training_notes: trainingNotes } : {}) },
          readingOpen ? buildTechnicalStatePayload(techState) : null,
        );
        onSaved();
      } catch (err: any) {
        setError(err?.message ?? 'فشل حفظ التصحيح');
      } finally {
        setSaving(false);
      }
      return;
    }
    if (visitId == null) return;
    if (isActivated && !customerTrained) {
      setError('تأكيد تدريب الزبون مطلوب عند نجاح التشغيل');
      return;
    }
    if (isFailed && !reasonCode.trim()) {
      setError('سبب فشل التشغيل مطلوب');
      return;
    }
    if (hasDeviceIssue && !reasonCode.trim()) {
      setError('سبب إعادة جدولة التشغيل مطلوب');
      return;
    }
    if (hasDeviceIssue && !expectedDate) {
      setError('تاريخ المتابعة مطلوب عند وجود مشكلة بالجهاز');
      return;
    }

    setSaving(true);
    try {
      await api.fieldVisits.recordTaskResult(visitId, taskId, {
        final_decision: decision,
        closing_notes: notes.trim() || null,
        notes: notes.trim() || null,
        reason_code: isFailed || hasDeviceIssue ? reasonCode.trim() || null : null,
        expected_date: hasDeviceIssue ? expectedDate : null,
        expected_time: hasDeviceIssue && expectedTime ? expectedTime : null,
        technical_state: isActivated && hasAnyTechnicalReading(techState) ? buildTechnicalStatePayload(techState) : null,
        customer_trained: isActivated ? customerTrained : false,
        training_notes: isActivated ? trainingNotes.trim() || null : null,
        activation_photos: [],
      });
      onSaved();
    } catch (err: any) {
      setError(err?.message ?? 'فشل حفظ نتيجة التشغيل');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="3xl"
      title={<span className="flex items-center gap-2"><MonitorCheck className="h-5 w-5 text-sky-600" />{correcting ? 'تصحيح نتيجة تشغيل الجهاز' : 'تسجيل نتيجة تشغيل الجهاز'}</span>}
      footer={
        <>
          <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">
            إلغاء
          </button>
          <button onClick={submit} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white hover:bg-sky-500 disabled:opacity-60">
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
              open={[trainingOpen ? 'ملاحظات التدريب' : null, readingOpen && isActivated ? 'القراءة الفنية' : null, 'الملاحظات']
                .filter(Boolean).join(' و')} />
          )}

          <fieldset disabled={correcting}>
          <div className={`grid gap-3 ${correcting ? '' : 'md:grid-cols-3'}`}>
            {DECISION_CARDS.filter(card => !correcting || card.value === decision).map(({ value, title, desc, Icon, cls }) => {
              const selected = decision === value;
              return (
                <button
                  key={value}
                  type="button"
                  onClick={() => setDecision(value)}
                  className={`min-h-[108px] rounded-lg border p-3 text-right transition ${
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
          </fieldset>

          {isActivated && (!correcting || readingOpen) && (
            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-black text-slate-800">
                <Gauge className="h-4 w-4 text-sky-600" />
                الحالة الفنية للجهاز
                <span className="text-xs font-bold rounded-full border border-slate-200 bg-slate-50 text-slate-500 px-2 py-0.5">قراءة مرجعية</span>
                {correcting && <span className="text-xs font-bold text-sky-700">— قابلة للتصحيح</span>}
              </div>
              <TechnicalStateFields value={techState} onChange={setTechState} hasSterilization={hasSterilization} />
            </div>
          )}

          {isActivated && (!correcting || trainingOpen) && (
            <div className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50/50 p-4">
              <fieldset disabled={correcting}>
                <Checkbox checked={customerTrained} onCheckedChange={setCustomerTrained} className="text-sm font-bold text-emerald-800">
                  تم تدريب الزبون على استخدام الجهاز
                </Checkbox>
              </fieldset>
              <label className="block space-y-1.5">
                <span className="text-xs font-bold text-slate-500">ملاحظات التدريب{correcting && <span className="text-sky-700"> — قابلة للتصحيح</span>}</span>
                <textarea value={trainingNotes} onChange={(e) => setTrainingNotes(e.target.value)} rows={2} className="w-full resize-none rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
              </label>
            </div>
          )}

          {(isFailed || hasDeviceIssue) && (
            <fieldset disabled={correcting}>
            <div className={`grid gap-4 rounded-lg border border-amber-200 bg-amber-50/60 p-4 ${hasDeviceIssue && !correcting ? 'md:grid-cols-3' : 'md:grid-cols-1'}`}>
              <label className="space-y-1.5">
                <span className="text-xs font-bold text-slate-500">{isFailed ? 'سبب فشل التشغيل' : 'سبب إعادة جدولة التشغيل'}</span>
                {correcting ? (
                  <input readOnly value={savedReasonLabel} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                ) : (
                  <select value={reasonCode} onChange={(e) => setReasonCode(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    <option value="">- اختر سببا -</option>
                    {activeReasons.map((reason) => <option key={reason.id} value={reason.value}>{listLabel(reason)}</option>)}
                  </select>
                )}
              </label>
              {hasDeviceIssue && !correcting && (
                <>
                  <label className="space-y-1.5">
                    <span className="text-xs font-bold text-slate-500">تاريخ المتابعة</span>
                    <DateField value={expectedDate} onChange={setExpectedDate} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-xs font-bold text-slate-500">وقت المتابعة</span>
                    <input type="time" value={expectedTime} onChange={(e) => setExpectedTime(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
                  </label>
                </>
              )}
            </div>
            </fieldset>
          )}

          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-slate-500">ملاحظات{correcting && <span className="text-sky-700"> — قابلة للتصحيح</span>}</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm" />
          </label>
        </div>
    </Modal>
  );
}
