// Device operational status + lifecycle dates.

import { useEffect, useState } from 'react';
import { AlertCircle, History, PauseCircle, RotateCcw } from '../../../components/ui/icons';
import { DeviceStatusBadge } from '../../../components/devices/DeviceStatusBadge';
import { SectionShell } from './SectionShell';
import { api } from '../../../lib/api';
import Button from '../../../components/ui/Button';
import Modal from '../../../components/ui/Modal';

interface Props {
  device: any;
  canManageDeliverySuspension?: boolean;
  onChanged?: () => void;
}

function fmt(d?: string | null) {
  if (!d) return null;
  try { return new Date(d).toLocaleDateString('ar-SY', { numberingSystem: 'latn' }); } catch { return d; }
}

function LifecycleValue({ value, reason }: { value?: string | null; reason: string }) {
  const formatted = fmt(value);
  if (formatted) return <div className="text-sm font-semibold text-slate-700">{formatted}</div>;
  return (
    <div className="inline-flex flex-col">
      <span className="text-sm font-bold text-amber-700">غير مثبت بعد</span>
      <span className="text-xs text-slate-400">{reason}</span>
    </div>
  );
}

export function OperationalStatusSection({ device, canManageDeliverySuspension = false, onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [showSuspensionModal, setShowSuspensionModal] = useState(false);
  const [suspensionNotes, setSuspensionNotes] = useState('');
  const [suspensionHistory, setSuspensionHistory] = useState<any[]>([]);

  useEffect(() => {
    if (!device?.id) return;
    api.installedDevices.deliverySuspensionHistory(Number(device.id))
      .then((rows) => setSuspensionHistory(Array.isArray(rows) ? rows : []))
      .catch(() => setSuspensionHistory([]));
  }, [device?.id, device?.status]);

  function openSuspensionChange() {
    setSuspensionNotes('');
    setModalError(null);
    setShowSuspensionModal(true);
  }

  async function submitSuspensionChange() {
    const notes = suspensionNotes.trim();
    if (!notes) {
      setModalError('الملاحظات الإدارية مطلوبة.');
      return;
    }
    setBusy(true);
    setModalError(null);
    try {
      if (device?.status === 'delivery_suspended') {
        await api.installedDevices.resumeDelivery(Number(device.id), notes);
      } else {
        await api.installedDevices.suspendDelivery(Number(device.id), notes);
      }
      setShowSuspensionModal(false);
      setSuspensionNotes('');
      onChanged?.();
    } catch (error: any) {
      setModalError(error?.message ?? 'تعذر تغيير حالة تعليق التسليم.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SectionShell
        id="operational"
        title="الحالة التشغيلية"
        subtitle="حالة الجهاز الحالية وتواريخ مراحل دورة حياته"
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            {canManageDeliverySuspension && device?.status === 'pending_delivery' && (
              <Button size="sm" variant="secondary" icon={PauseCircle} onClick={openSuspensionChange}>
                تعليق التسليم
              </Button>
            )}
            {canManageDeliverySuspension && device?.status === 'delivery_suspended' && (
              <Button size="sm" icon={RotateCcw} onClick={openSuspensionChange}>
                إعادة إلى بانتظار التسليم
              </Button>
            )}
          </div>
        )}
      >
        <div className="grid grid-cols-2 gap-5 md:grid-cols-4">
          <div>
            <div className="mb-1 text-xs font-bold text-slate-400">الحالة</div>
            <DeviceStatusBadge status={device?.status} />
          </div>
          <div>
            <div className="mb-1 text-xs font-bold text-slate-400">تاريخ التسليم</div>
            <LifecycleValue value={device?.deliveryDate} reason="يثبت عند إغلاق مهمة التسليم بنجاح." />
          </div>
          <div>
            <div className="mb-1 text-xs font-bold text-slate-400">تاريخ التركيب</div>
            <LifecycleValue value={device?.installationDate} reason="يثبت عند إغلاق مهمة التركيب بنجاح." />
          </div>
          <div>
            <div className="mb-1 text-xs font-bold text-slate-400">تاريخ التشغيل</div>
            <LifecycleValue value={device?.activatedAt} reason="يثبت عند انتقال الجهاز إلى حالة «نشط»." />
          </div>
        </div>
        {device?.status === 'delivery_suspended' && (
          <div className="mt-5 rounded-xl border border-fuchsia-200 bg-fuchsia-50 px-4 py-3 text-sm text-fuchsia-800">
            <div className="font-black">التسليم متوقف إدارياً</div>
            <div className="mt-1 text-xs leading-relaxed">الجهاز لم يُسلّم للزبون وما زال محجوزاً للعقد. لا يمكن جدولة التسليم قبل إعادته إلى «بانتظار التسليم».</div>
          </div>
        )}
        {suspensionHistory.length > 0 && (
          <div className="mt-5 border-t border-slate-100 pt-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-black text-slate-600">
              <History className="h-4 w-4" /> سجل تعليق التسليم
            </div>
            <div className="space-y-2">
              {suspensionHistory.map((entry: any) => {
                let details: any = {};
                try { details = entry.details ? JSON.parse(entry.details) : {}; } catch { details = {}; }
                return (
                  <div key={entry.id} className="rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-slate-800">{entry.actionType === 'delivery_suspended' ? 'تم تعليق التسليم' : 'تمت إعادة الجهاز إلى بانتظار التسليم'}</span>
                      <span>{entry.createdAt ? new Date(entry.createdAt).toLocaleString('ar-SY') : '—'}</span>
                    </div>
                    <div className="mt-1">المنفذ: {entry.performedByName || `#${entry.performedByUserId || '—'}`}</div>
                    {details.notes && <div className="mt-1 whitespace-pre-wrap text-slate-500">{details.notes}</div>}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </SectionShell>

      <Modal
        isOpen={showSuspensionModal}
        onClose={() => setShowSuspensionModal(false)}
        size="lg"
        title={device?.status === 'delivery_suspended' ? 'إعادة الجهاز إلى بانتظار التسليم' : 'تعليق تسليم الجهاز'}
        footer={(
          <>
            <Button variant="secondary" onClick={() => setShowSuspensionModal(false)}>إلغاء</Button>
            <Button onClick={submitSuspensionChange} loading={busy}>
              {device?.status === 'delivery_suspended' ? 'إعادة الحالة' : 'تعليق التسليم'}
            </Button>
          </>
        )}
      >
        <div className="space-y-4 px-5 py-4">
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-800">
            {device?.status === 'delivery_suspended'
              ? 'ستعود حالة الجهاز إلى «بانتظار التسليم» دون إنشاء مهمة جديدة. ستظهر بعدها إمكانية إضافة مهمة تسليم يدوياً.'
              : 'سيُلغى أي مسار تسليم لم يبدأ تنفيذه بسبب «تعليق التسليم لغياب الزبون». إذا بدأت زيارة ميدانية بالفعل فسيرفض الخادم العملية حتى تُحسم نتيجتها.'}
          </div>
          {modalError && (
            <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
              <AlertCircle className="h-4 w-4" />{modalError}
            </div>
          )}
          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-slate-600">الملاحظات الإدارية *</span>
            <textarea
              value={suspensionNotes}
              onChange={(event) => setSuspensionNotes(event.target.value)}
              rows={4}
              className="w-full resize-none rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
              placeholder="اشرح الواقع التشغيلي وسبب القرار..."
            />
          </label>
        </div>
      </Modal>

    </>
  );
}

export default OperationalStatusSection;
