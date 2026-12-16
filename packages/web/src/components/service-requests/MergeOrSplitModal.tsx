import { useState } from 'react';
import { api } from '../../lib/api';
import Modal from '../ui/Modal';

interface Props {
  serviceRequestId: number;
  existingOpenTaskId: number;
  installedDeviceId: number;
  onClose: () => void;
  onResolved: () => void;
}

export default function MergeOrSplitModal({ serviceRequestId, existingOpenTaskId, installedDeviceId, onClose, onResolved }: Props) {
  const [note, setNote] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function merge() {
    setBusy(true);
    try {
      await api.serviceRequests.merge(serviceRequestId, existingOpenTaskId, note.trim() || null, confirmed);
      onResolved();
    } catch (e: any) {
      setError(e.message || 'تعذر الدمج. يبقى الطلب قيد المراجعة.');
      setBusy(false);
    }
  }
  return <Modal isOpen title="بلاغ إضافي لجهاز له طارئة نشطة" onClose={() => !busy && onClose()}>
    <div className="space-y-4 p-5">
      <p>للجهاز رقم {installedDeviceId} مهمة رقم {existingOpenTaskId}. راجع الأعطال قبل الدمج. يبقى مرجع البلاغ وتُضاف الأعطال الجديدة فقط.</p>
      <textarea aria-label="ملاحظة الدمج" placeholder="ملاحظة اختيارية" className="w-full rounded border p-2"
        value={note} onChange={e => setNote(e.target.value)} />
      <label className="flex gap-2"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        أؤكد تنفيذ المهمة في موقع الجهاز المسجل</label>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <div className="flex gap-3"><button type="button" className="rounded bg-sky-700 px-4 py-2 text-white disabled:opacity-50"
        disabled={busy || !confirmed} onClick={merge}>دمج مع المهمة</button>
        <button type="button" disabled={busy} onClick={onClose}>إبقاء للمراجعة</button></div>
    </div>
  </Modal>;
}
