// DEC-027: «تسليم من المقر» on the delivery task page — the header button
// (D10) and, under an office result, its revert inside the edit window (§3.5).
import { useState } from 'react';
import { RotateCcw, Store } from '../ui/icons';
import { api } from '../../lib/api';
import { confirmDialog } from '../../lib/dialogs';
import { useAuthStore } from '../../hooks/useAuthStore';
import { formatDateTime } from './shared';
import { Avatar } from './page/primitives';
import DeviceDeliveryResultModal from '../../taskTypes/device_delivery/DeviceDeliveryResultModal';

export function OfficeDeliveryButton({ task }: { task: any }) {
  const hasKey = useAuthStore(state => state.hasPermission('tasks.results.record_office') || state.user?.isSuperAdmin === true);
  const [open, setOpen] = useState<{ visitId: number | null } | null>(null);
  const visit = task.activeVisit;
  const visitId = visit?.status === 'scheduled' ? Number(visit.id) : null;
  // D5: a task booked on a not-started visit can be detached; any other visit state blocks.
  const canRecord = hasKey && task.officeDelivery?.canRecord && (
    visit ? visitId != null && ['scheduled', 'waiting_execution'].includes(task.status)
      : ['open', 'needs_follow_up'].includes(task.status)
  );
  if (!canRecord && !open) return null;

  async function start() {
    if (visitId && !await confirmDialog({ message: `ستُلغى المهمة من الزيارة #${visitId}. متابعة؟` })) return;
    setOpen({ visitId });
  }

  return (
    <>
      {canRecord && (
        <button type="button" onClick={() => void start()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-bold text-white hover:bg-emerald-800">
          <Store className="h-4 w-4" /> تسليم من المقر
        </button>
      )}
      {open && (
        <DeviceDeliveryResultModal
          visitId={null}
          taskId={Number(task.id)}
          task={task}
          confirmedVisitId={open.visitId}
          onClose={() => setOpen(null)}
          onSaved={() => window.location.reload()}
        />
      )}
    </>
  );
}

export function OfficeDeliveryResult({ task }: { task: any }) {
  const result = task.officeDelivery?.result;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!result || task.lastAttempt?.channel !== 'office') return null;

  const submit = async () => {
    if (!reason.trim()) { setError('سبب التراجع مطلوب'); return; }
    const installation = result.installationTaskId ? ` وتُلغى مهمة التركيب #${result.installationTaskId}` : '';
    if (!await confirmDialog({
      message: `تأكيد التراجع عن التسليم؟ يعود الجهاز بانتظار التسليم وتُلغى حيازة الزبون${installation}، ثم يمكن تسجيل النتيجة الصحيحة.`,
      tone: 'danger',
    })) return;
    setBusy(true); setError('');
    try {
      await api.openTasks.reverseOfficeDelivery(Number(task.id), result.id, reason.trim());
      window.location.reload();
    } catch (e: any) {
      setError(e?.message ?? 'فشل التراجع عن التسليم');
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-3 rounded-xl border border-emerald-100 bg-emerald-50/40 p-4">
      <div className="flex flex-wrap items-center gap-4">
        <Avatar name={result.recordedBy ?? '؟'} tone="bg-emerald-100 text-emerald-700" />
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700"><Store className="h-3.5 w-3.5" /> تسليم من المقر</div>
          <div className="text-xs text-slate-500">{result.recordedBy ?? '—'} · {formatDateTime(result.recordedAt)}</div>
          {result.installationTaskId && <div className="text-xs text-slate-500">أنشأ مهمة التركيب #{result.installationTaskId}</div>}
        </div>
        {result.canReverse && !open && (
          <button type="button" onClick={() => setOpen(true)}
            className="mr-auto inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100">
            <RotateCcw className="h-3.5 w-3.5" /> التراجع عن التسليم
          </button>
        )}
        {!result.canReverse && !result.reversedAt && (
          <span className="mr-auto text-[11px] text-slate-400">التراجع غير متاح (خارج المهلة أو بلا صلاحية)</span>
        )}
      </div>
      {open && (
        <div className="space-y-2 rounded-lg border border-rose-200 bg-white p-3">
          <label className="block text-xs font-bold text-rose-800">سبب التراجع *</label>
          <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2}
            className="w-full rounded-lg border border-rose-200 px-3 py-2 text-sm" />
          {error && <div className="text-xs font-bold text-rose-700">{error}</div>}
          <div className="flex gap-2">
            <button type="button" onClick={submit} disabled={busy}
              className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60">
              {busy ? 'جارٍ التراجع…' : 'تأكيد التراجع'}
            </button>
            <button type="button" onClick={() => setOpen(false)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600">إلغاء</button>
          </div>
        </div>
      )}
    </div>
  );
}
