// ============================================================
// GoldenWarrantyCardDeliveryModal — RESULT modal (3-outcome chooser).
// Constitution: 02b §13.6 + DEC-CT-17.
//
// The task may combine several cards. Outcomes apply to ALL:
//  - delivered: recipient (customer/other) + auto date → stamps every linked
//    warranty's card_delivery_task_id. المحصلة = عدد الكروت المُسلَّمة.
//  - rescheduled: reason + expected date → needs_follow_up.
//  - cancelled: reason → close.
// Submits via the unified recordTaskResult.
// ============================================================
import { useEffect, useState } from 'react';
import { CreditCard, CalendarClock, CircleCheck, CircleX, Loader2, Store } from '../../components/ui/icons';
import { api } from '../../lib/api';
import { createUiId } from '../../lib/uiId';
import Select from '../../components/ui/Select';
import DateField from '../../components/ui/DateField';
import Modal from '../../components/ui/Modal';
import type { TaskResultModalProps } from '../../components/tasks/types';
import { CorrectionNotice, saveCorrection, type DetailCorrection } from '../../components/tasks/ResultCorrectionMode';

type Mode = 'delivered' | 'reschedule' | 'cancel';

const MODE_BY_DECISION: Record<string, Mode> = { delivered: 'delivered', rescheduled: 'reschedule', cancelled: 'cancel' };
// A delivery stores its recipient inside the result notes: «تم تسليم الكرت إلى: X — notes».
const RECIPIENT_PREFIX = 'تم تسليم الكرت إلى: ';
const CUSTOMER_RECIPIENT = 'الزبون';

function splitDeliveredNotes(stored: string): { recipient: string; notes: string } | null {
  if (!stored.startsWith(RECIPIENT_PREFIX)) return null;
  const rest = stored.slice(RECIPIENT_PREFIX.length);
  const cut = rest.indexOf(' — ');
  return cut < 0 ? { recipient: rest, notes: '' } : { recipient: rest.slice(0, cut), notes: rest.slice(cut + 3) };
}

// DEC-027 D10: with no visit the same window records the card delivery from the
// office — «تسليم الكل» only, to the customer or a named person.
// DEC-023 D17 phase 2: with `correction` it shows the recorded result (from its
// effects journal) locked; only the notes stay open.
export default function GoldenWarrantyCardDeliveryModal({ visitId, taskId, task, onClose, onSaved, confirmedVisitId = null, correction }:
  Omit<TaskResultModalProps, 'visitId'> & { visitId: number | null; confirmedVisitId?: number | null; correction?: DetailCorrection }) {
  const correcting = correction != null;
  const journal = correction?.saved.journal ?? null;
  const office = correcting ? correction.channel !== 'field_visit' : visitId == null;
  const [submissionKey] = useState(() => (office ? createUiId() : null));
  const openTaskId = task?.sourceOpenTaskId ?? task?.source_open_task_id ?? task?.id;

  const savedMode: Mode | null = correction ? MODE_BY_DECISION[correction.saved.decision] ?? 'delivered' : null;
  // The journal names the recipient (deliveries since D19); older ones keep it only in the notes
  // the delivery wrote. Either way only the user's part of the notes stays editable.
  const [savedDelivery] = useState(() => (correction && savedMode === 'delivered'
    ? splitDeliveredNotes(correction.fields.notes ?? '') : null));
  const journalRecipient: { type: 'customer' | 'other'; name: string } | null = savedMode === 'delivered'
    && journal?.recipient && typeof journal.recipient.name === 'string' ? journal.recipient : null;
  const [mode, setMode] = useState<Mode>(savedMode ?? 'delivered');
  const [cards, setCards] = useState<any[]>(() => (Array.isArray(journal?.cards) ? journal.cards : []));
  const [recipientType, setRecipientType] = useState<'customer' | 'other'>(() => (journalRecipient
    ? journalRecipient.type
    : savedDelivery && savedDelivery.recipient !== CUSTOMER_RECIPIENT ? 'other' : 'customer'));
  const [recipientName, setRecipientName] = useState(() => (journalRecipient
    ? (journalRecipient.type === 'other' ? journalRecipient.name : '')
    : savedDelivery && savedDelivery.recipient !== CUSTOMER_RECIPIENT ? savedDelivery.recipient : ''));
  const [followReasons, setFollowReasons] = useState<any[]>([]);
  const [rejectReasons, setRejectReasons] = useState<any[]>([]);
  const [reason, setReason] = useState('');
  const [expectedDate, setExpectedDate] = useState(() => {
    const saved = journal?.openTask?.after?.expected_date;
    return saved ? String(saved).slice(0, 10) : '';
  });
  const [notes, setNotes] = useState(() => (savedDelivery ? savedDelivery.notes : correction?.fields.notes ?? ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (correcting) return;
    if (openTaskId) {
      api.openTasks.getInstalledDevices(Number(openTaskId))
        .then((rows: any[]) => setCards(Array.isArray(rows) ? rows.filter((r) => r.activeGoldenWarrantyId) : []))
        .catch(() => setCards([]));
    }
    api.systemLists.getItemsByCode('golden_card_followup_reasons').then((r: any) => setFollowReasons(Array.isArray(r) ? r : [])).catch(() => {});
    api.systemLists.getItemsByCode('golden_card_rejection_reasons').then((r: any) => setRejectReasons(Array.isArray(r) ? r : [])).catch(() => {});
  }, [openTaskId, correcting]);

  async function submit() {
    setError('');
    if (correction) {
      setSaving(true);
      try {
        // Keep the recipient part the delivery wrote; only the user's notes after it change.
        const value = savedDelivery
          ? `${RECIPIENT_PREFIX}${savedDelivery.recipient}${notes.trim() ? ` — ${notes.trim()}` : ''}`
          : notes;
        await saveCorrection(correction, { notes: value });
        onSaved();
      } catch (e: any) {
        setError(e?.message ?? 'فشل حفظ التصحيح');
      } finally {
        setSaving(false);
      }
      return;
    }
    let body: any;
    if (mode === 'delivered') {
      if (recipientType === 'other' && !recipientName.trim()) { setError('اسم المستلِم مطلوب عند التسليم لشخص آخر'); return; }
      body = { final_decision: 'delivered', recipient_type: recipientType, recipient_name: recipientType === 'other' ? recipientName.trim() : null, closing_notes: notes.trim() || null };
    } else if (mode === 'reschedule') {
      if (!reason) { setError('سبب إعادة الجدولة مطلوب'); return; }
      if (!expectedDate) { setError('التاريخ المتوقع مطلوب'); return; }
      body = { final_decision: 'rescheduled', reason_code: reason, expected_date: expectedDate, closing_notes: notes.trim() || null };
    } else {
      if (!reason) { setError('سبب الرفض مطلوب'); return; }
      body = { final_decision: 'cancelled', reason_code: reason, closing_notes: notes.trim() || null };
    }
    setSaving(true);
    try {
      if (visitId == null) await api.openTasks.recordOfficeCardDelivery(taskId, { ...body, submissionKey, confirmedVisitId });
      else await api.fieldVisits.recordTaskResult(visitId, taskId, body);
      onSaved();
    } catch (e: any) {
      setError(e?.message ?? 'فشل تسجيل النتيجة');
    } finally {
      setSaving(false);
    }
  }

  const allChoices: Array<{ key: Mode; label: string; Icon: any; cls: string }> = [
    { key: 'delivered', label: 'تسليم الكل', Icon: CircleCheck, cls: 'border-emerald-300 bg-emerald-50 text-emerald-800' },
    { key: 'reschedule', label: 'إعادة جدولة', Icon: CalendarClock, cls: 'border-amber-300 bg-amber-50 text-amber-800' },
    { key: 'cancel', label: 'إلغاء التسليم', Icon: CircleX, cls: 'border-rose-300 bg-rose-50 text-rose-800' },
  ];
  const chooser = correcting ? allChoices.filter(choice => choice.key === mode)
    : office ? allChoices.filter(choice => choice.key === 'delivered') : allChoices;
  // A delivery with neither (before the prefix) shows no recipient rather than a guessed one.
  const recipientUnknown = correcting && mode === 'delivered' && savedDelivery == null && journalRecipient == null;

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="2xl"
      title={<span className="flex items-center gap-2"><CreditCard className="h-5 w-5 text-amber-600" />{correcting ? 'تصحيح نتيجة تسليم كروت الكفالة' : office ? 'تسليم كروت الكفالة من المكتب' : 'نتيجة تسليم كروت الكفالة'}</span>}
      footer={
        <>
          <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">إلغاء</button>
          <button onClick={submit} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-sm font-bold text-white hover:bg-amber-500 disabled:opacity-60">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {correcting ? 'حفظ التصحيح' : mode === 'delivered' ? 'تأكيد تسليم الكل' : 'حفظ'}
          </button>
        </>
      }
    >
        <div className="space-y-4 px-5 py-4">
          {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>}

          {correction && <CorrectionNotice reasonLabel={correction.reasonLabel} open="الملاحظات" />}

          <div className="rounded-lg border border-amber-100 bg-amber-50/50 px-3 py-2 text-xs text-amber-800">
            كروت المهمة: {cards.length} — النتيجة تنطبق على الكل.
          </div>

          {office && !correcting && (
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
              <Store className="mt-0.5 h-4 w-4 shrink-0" />
              <span>يُستلَم الكرت في مكتب الفرع. يُسجَّل التسليم باسمك، ويمكن التراجع عنه خلال مهلة التصحيح.</span>
            </div>
          )}

          <fieldset disabled={correcting} className="space-y-4">
          <div className={`grid gap-2 ${office || correcting ? 'grid-cols-1' : 'grid-cols-3'}`}>
            {chooser.map(({ key, label, Icon, cls }) => (
              <button key={key} type="button" onClick={() => { setMode(key); setReason(''); }}
                className={`rounded-lg border-2 p-3 text-center transition ${mode === key ? cls : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>
                <Icon className="mx-auto mb-1 h-5 w-5" /><div className="text-sm font-bold">{label}</div>
              </button>
            ))}
          </div>

          {recipientUnknown && (
            <p className="text-xs text-slate-500">المستلِم غير مسجَّل بصيغة يمكن قراءتها؛ تجده ضمن الملاحظات أدناه.</p>
          )}

          {mode === 'delivered' && !recipientUnknown && (
            <div className="space-y-3">
              <div className="flex items-center gap-4 text-sm">
                <span className="font-bold text-slate-600">المستلِم:</span>
                <label className="flex items-center gap-1.5"><input type="radio" checked={recipientType === 'customer'} onChange={() => setRecipientType('customer')} /> الزبون</label>
                <label className="flex items-center gap-1.5"><input type="radio" checked={recipientType === 'other'} onChange={() => setRecipientType('other')} /> شخص آخر</label>
              </div>
              {recipientType === 'other' && (
                <input type="text" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="اسم المستلِم" className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
              )}
              {!correcting && <p className="text-xs text-slate-400">التاريخ تلقائي (لحظة التسجيل).</p>}
            </div>
          )}

          {(mode === 'reschedule' || mode === 'cancel') && (
            <div className="space-y-3">
              <label className="block space-y-1.5">
                <span className="text-xs font-bold text-slate-500">{mode === 'reschedule' ? 'سبب إعادة الجدولة *' : 'سبب الرفض *'}</span>
                {correcting ? (
                  <input readOnly value={correction.saved.reasonCode ?? correction.saved.reasonLabel ?? '—'}
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                ) : (
                  <Select
                    value={reason}
                    onChange={setReason}
                    className="w-full"
                    placeholder="— اختر —"
                    options={(mode === 'reschedule' ? followReasons : rejectReasons).map((r: any) => ({ value: r.value, label: r.value }))}
                  />
                )}
              </label>
              {mode === 'reschedule' && (
                <label className="block space-y-1.5">
                  <span className="text-xs font-bold text-slate-500">التاريخ المتوقع *</span>
                  <DateField value={expectedDate} onChange={setExpectedDate} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
                </label>
              )}
            </div>
          )}
          </fieldset>

          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-slate-500">ملاحظات{correcting && ' — قابلة للتصحيح'}</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm" />
          </label>
        </div>
    </Modal>
  );
}
