// DEC-027 D8: an employee confirms that the customer switched the device on
// himself. Success only; the date is the one the customer gave — not in the
// future, not before the installation. No technical reading, no training.
import { useMemo, useState } from 'react';
import Modal, { ModalFooter } from '../../components/ui/Modal';
import DateField from '../../components/ui/DateField';
import { api } from '../../lib/api';
import { createUiId } from '../../lib/uiId';

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function CustomerSelfActivationModal({ taskId, task, confirmedVisitId, onClose, onSaved }: {
  visitId: null;
  taskId: number;
  task: any;
  confirmedVisitId: number | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const submissionKey = useMemo(() => createUiId(), []);
  const maxDate = today();
  const minDate: string | undefined = task.officeActivation?.installationDate ?? undefined;
  const [activationDate, setActivationDate] = useState(maxDate);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    if (!activationDate) { setError('تاريخ التشغيل الذي ذكره الزبون مطلوب'); return; }
    setBusy(true); setError('');
    try {
      await api.openTasks.recordCustomerSelfActivation(taskId, {
        submissionKey, confirmedVisitId, activation_date: activationDate, closing_notes: notes.trim() || null,
      });
      onSaved();
    } catch (e: any) {
      setError(e?.message ?? 'فشل تأكيد التشغيل');
    } finally { setBusy(false); }
  }

  return (
    <Modal isOpen onClose={onClose} title="تأكيد تشغيل الزبون للجهاز" subtitle="بعد التواصل مع الزبون باتصال أو رسالة"
      footer={(
        <ModalFooter>
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600">إلغاء</button>
          <button type="button" onClick={() => void save()} disabled={busy}
            className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-bold text-white hover:bg-teal-800 disabled:opacity-60">
            {busy ? 'جارٍ الحفظ…' : 'تأكيد التشغيل'}
          </button>
        </ModalFooter>
      )}>
      <div className="space-y-4 px-5 py-4">
        <p className="rounded-lg bg-teal-50 px-3 py-2 text-xs text-teal-800">
          يصبح الجهاز مشغّلاً من التاريخ الذي ذكره الزبون، ومنه تبدأ كفالة العقد وتُحسب أول صيانة دورية. أنت مسؤول عن صحة هذا التاريخ.
        </p>
        <div>
          <label className="mb-1 block text-xs font-bold text-slate-700">تاريخ التشغيل كما ذكره الزبون *</label>
          <DateField value={activationDate} onChange={setActivationDate} min={minDate} max={maxDate} />
          {minDate && <p className="mt-1 text-[11px] text-slate-400">لا يسبق تاريخ التركيب <bdi dir="ltr">{minDate}</bdi></p>}
        </div>
        <div>
          <label className="mb-1 block text-xs font-bold text-slate-700">ملاحظات (اختياري)</label>
          <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
            placeholder="مثل: أكّد الزبون باتصال هاتفي"
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </div>
        {error && <div className="text-xs font-bold text-rose-700">{error}</div>}
      </div>
    </Modal>
  );
}
