import { useEffect, useState } from 'react';
import { CalendarDays } from '../ui/icons';
import { api } from '../../lib/api';
import Button from '../ui/Button';
import DateField from '../ui/DateField';
import Modal from '../ui/Modal';

interface FollowUpDateModalProps {
  open: boolean;
  task: any;
  onClose: () => void;
  onSaved: (task: any) => void;
}

const damascusToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Damascus' }).format(new Date());

export default function FollowUpDateModal({ open, task, onClose, onSaved }: FollowUpDateModalProps) {
  const current = String(task?.expectedDate ?? '').slice(0, 10);
  const [date, setDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setDate(current);
    setError('');
  }, [open, current]);

  async function submit() {
    setSaving(true);
    setError('');
    try {
      onSaved(await api.openTasks.setFollowUpDate(Number(task.id), date));
    } catch (err: any) {
      setError(err?.message ?? 'تعذر حفظ موعد المتابعة');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      size="md"
      title={(
        <span className="inline-flex items-center gap-2">
          <CalendarDays className="h-4 w-4 text-indigo-600" />
          {current ? 'تغيير موعد المتابعة' : 'تحديد موعد المتابعة'}
        </span>
      )}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>إلغاء</Button>
          <Button onClick={submit} loading={saving} disabled={!date || date === current}>حفظ الموعد</Button>
        </>
      )}
    >
      <div className="space-y-3 p-5" dir="rtl">
        {error && (
          <div role="alert" className="border-y border-rose-200 bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-700">{error}</div>
        )}
        <div className="space-y-1.5">
          <span className="text-sm font-bold text-slate-700">موعد المتابعة</span>
          <DateField value={date} onChange={setDate} min={damascusToday()} disabled={saving} />
        </div>
        <p className="text-xs leading-5 text-slate-500">
          تدخل المهمة في التخطيط عند هذا التاريخ، لا قبله. التاريخ المطلوب الأصلي لا يتغير.
        </p>
      </div>
    </Modal>
  );
}
