// DEC-027: office results on the task page — the header button (D10) and,
// under an office result, its revert inside the edit window (§3.5).
// Serves «تسليم من المقر» (device delivery), gift delivery and VIP card delivery from the office.
import { useMemo, useState, type ComponentType } from 'react';
import { RotateCcw, Smartphone, Store } from '../ui/icons';
import { api } from '../../lib/api';
import { confirmDialog } from '../../lib/dialogs';
import { useAuthStore } from '../../hooks/useAuthStore';
import { formatDateTime } from './shared';
import { Avatar } from './page/primitives';
import DeviceDeliveryResultModal from '../../taskTypes/device_delivery/DeviceDeliveryResultModal';
import GiftDeliveryResultModal from '../../taskTypes/gift_delivery/GiftDeliveryResultModal';
import GoldenWarrantyCardDeliveryModal from '../../taskTypes/golden_warranty_card_delivery/GoldenWarrantyCardDeliveryModal';
import GoldenWarrantyOfferModal from '../../taskTypes/golden_warranty_offer/GoldenWarrantyOfferModal';
import DeviceDemoResultModal from '../../taskTypes/device_demo/DeviceDemoResultModal';
import CustomerSelfActivationModal from '../../taskTypes/device_activation/CustomerSelfActivationModal';

type OfficeModal = ComponentType<{
  visitId: null;
  taskId: number;
  task: any;
  confirmedVisitId: number | null;
  onClose: () => void;
  onSaved: () => void;
}>;

function OfficeRecordButton({ task, office, label, Modal, customerSelf = false }: {
  task: any; office: any; label: string; Modal: OfficeModal; customerSelf?: boolean;
}) {
  const hasKey = useAuthStore(state => state.hasPermission('tasks.results.record_office') || state.user?.isSuperAdmin === true);
  const [open, setOpen] = useState<{ visitId: number | null } | null>(null);
  const visit = task.activeVisit;
  const visitId = visit?.status === 'scheduled' ? Number(visit.id) : null;
  // D5: a task booked on a not-started visit can be detached; any other visit state blocks.
  const canRecord = hasKey && office?.canRecord && (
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
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-bold text-white ${customerSelf ? 'bg-teal-700 hover:bg-teal-800' : 'bg-emerald-700 hover:bg-emerald-800'}`}>
          {customerSelf ? <Smartphone className="h-4 w-4" /> : <Store className="h-4 w-4" />} {label}
        </button>
      )}
      {open && (
        <Modal visitId={null} taskId={Number(task.id)} task={task} confirmedVisitId={open.visitId}
          onClose={() => setOpen(null)} onSaved={() => window.location.reload()} />
      )}
    </>
  );
}

function OfficeResultCard({ task, result, title, detail, confirmMessage, reverse, revertLabel = 'التراجع عن التسليم', channel = 'office' }: {
  task: any;
  /** The channel the result was recorded through (office, or the customer — DEC-027 D8). */
  channel?: 'office' | 'customer_self';
  result: any;
  title: string;
  revertLabel?: string;
  detail?: string | null;
  confirmMessage: string;
  reverse: (reason: string) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!result || task.lastAttempt?.channel !== channel) return null;

  const submit = async () => {
    if (!reason.trim()) { setError('سبب التراجع مطلوب'); return; }
    if (!await confirmDialog({ message: confirmMessage, tone: 'danger' })) return;
    setBusy(true); setError('');
    try {
      await reverse(reason.trim());
      window.location.reload();
    } catch (e: any) {
      setError(e?.message ?? 'فشل التراجع');
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-3 rounded-xl border border-emerald-100 bg-emerald-50/40 p-4">
      <div className="flex flex-wrap items-center gap-4">
        <Avatar name={result.recordedBy ?? '؟'} tone="bg-emerald-100 text-emerald-700" />
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700">{channel === 'customer_self' ? <Smartphone className="h-3.5 w-3.5" /> : <Store className="h-3.5 w-3.5" />} {title}</div>
          <div className="text-xs text-slate-500">{result.recordedBy ?? '—'} · {formatDateTime(result.recordedAt)}</div>
          {detail && <div className="text-xs text-slate-500">{detail}</div>}
        </div>
        {result.canReverse && !open && (
          <button type="button" onClick={() => setOpen(true)}
            className="mr-auto inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100">
            <RotateCcw className="h-3.5 w-3.5" /> {revertLabel}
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

// ── Device delivery («تسليم من المقر») ─────────────────────────────────────
export function OfficeDeliveryButton({ task }: { task: any }) {
  return <OfficeRecordButton task={task} office={task.officeDelivery} label="تسليم من المقر" Modal={DeviceDeliveryResultModal as OfficeModal} />;
}

export function OfficeDeliveryResult({ task }: { task: any }) {
  const result = task.officeDelivery?.result;
  const installation = result?.installationTaskId ? ` وتُلغى مهمة التركيب #${result.installationTaskId}` : '';
  return (
    <OfficeResultCard task={task} result={result} title="تسليم من المقر"
      detail={result?.installationTaskId ? `أنشأ مهمة التركيب #${result.installationTaskId}` : null}
      confirmMessage={`تأكيد التراجع عن التسليم؟ يعود الجهاز بانتظار التسليم وتُلغى حيازة الزبون${installation}، ثم يمكن تسجيل النتيجة الصحيحة.`}
      reverse={reason => api.openTasks.reverseOfficeDelivery(Number(task.id), result.id, reason)} />
  );
}

// ── Gift delivery from the office ──────────────────────────────────────────
export function OfficeGiftButton({ task }: { task: any }) {
  return <OfficeRecordButton task={task} office={task.officeGift} label="تسليم الهدية من المكتب" Modal={GiftDeliveryResultModal as OfficeModal} />;
}

export function OfficeGiftResult({ task }: { task: any }) {
  const result = task.officeGift?.result;
  return (
    <OfficeResultCard task={task} result={result} title="تسليم الهدية من المكتب"
      confirmMessage="تأكيد التراجع عن تسليم الهدية؟ تعود هدايا المهمة بانتظار التسليم، ثم يمكن تسجيل النتيجة الصحيحة."
      reverse={reason => api.openTasks.reverseOfficeGiftDelivery(Number(task.id), result.id, reason)} />
  );
}

// ── VIP card delivery from the office ──────────────────────────────────────
export function OfficeCardButton({ task }: { task: any }) {
  return <OfficeRecordButton task={task} office={task.officeCard} label="تسليم الكرت من المكتب" Modal={GoldenWarrantyCardDeliveryModal as OfficeModal} />;
}

export function OfficeCardResult({ task }: { task: any }) {
  const result = task.officeCard?.result;
  return (
    <OfficeResultCard task={task} result={result} title="تسليم الكرت من المكتب"
      confirmMessage="تأكيد التراجع عن تسليم الكرت؟ تعود كروت المهمة بانتظار التسليم، ثم يمكن تسجيل النتيجة الصحيحة."
      reverse={reason => api.openTasks.reverseOfficeCardDelivery(Number(task.id), result.id, reason)} />
  );
}

// ── Golden warranty offer activated in the office ──────────────────────────
export function OfficeOfferButton({ task }: { task: any }) {
  return <OfficeRecordButton task={task} office={task.officeOffer} label="تفعيل الكفالة من المكتب" Modal={GoldenWarrantyOfferModal as OfficeModal} />;
}

export function OfficeOfferResult({ task }: { task: any }) {
  const result = task.officeOffer?.result;
  const ids: number[] = result?.warrantyIds ?? [];
  return (
    <OfficeResultCard task={task} result={result} title="تفعيل الكفالة من المكتب" revertLabel="التراجع عن التفعيل"
      detail={ids.length ? `الكفالات المنشأة: ${ids.map(id => `#${id}`).join('، ')}` : null}
      confirmMessage="تأكيد التراجع عن تفعيل الكفالة؟ تُلغى الكفالة وأقساطها ومهام تحصيلها، وتُعكس دفعاتها بقيد مرتجع، وتُحسم استحقاقاتها من الدفتر. لا يُحذف شيء."
      reverse={reason => api.openTasks.reverseOfficeGoldenOffer(Number(task.id), result.id, reason)} />
  );
}

// ── Device demo in the office (showroom) ───────────────────────────────────
export function OfficeDemoButton({ task, preOffers }: { task: any; preOffers: any[] }) {
  // Stable across renders, or the wizard would remount and lose what was typed.
  const Modal = useMemo(
    () => ((props: any) => <DeviceDemoResultModal {...props} preOffers={preOffers} />) as OfficeModal,
    [preOffers],
  );
  return <OfficeRecordButton task={task} office={task.officeDemo} label="تسجيل العرض من المكتب" Modal={Modal} />;
}

export function OfficeDemoResult({ task }: { task: any }) {
  const result = task.officeDemo?.result;
  return (
    <OfficeResultCard task={task} result={result} title="العرض الفني من المكتب" revertLabel="التراجع عن النتيجة"
      confirmMessage="تأكيد التراجع عن نتيجة العرض؟ تعود عروض المهمة والزبون إلى ما كانت عليه، وتُحذف العروض التي أنشأتها النتيجة."
      reverse={reason => api.openTasks.reverseOfficeDemo(Number(task.id), result.id, reason)} />
  );
}

// ── Activation confirmed from the customer (DEC-027 D8) ────────────────────
export function OfficeActivationButton({ task }: { task: any }) {
  return <OfficeRecordButton task={task} office={task.officeActivation} label="تأكيد تشغيل الزبون" customerSelf
    Modal={CustomerSelfActivationModal as OfficeModal} />;
}

export function OfficeActivationResult({ task }: { task: any }) {
  const result = task.officeActivation?.result;
  return (
    <OfficeResultCard task={task} result={result} channel="customer_self" title="شغّله الزبون بنفسه" revertLabel="التراجع عن التشغيل"
      // LRI…PDI keeps the YYYY-MM-DD date left-to-right inside the Arabic line.
      detail={result?.activationDate ? `تاريخ التشغيل كما ذكره الزبون: ⁦${result.activationDate}⁩` : null}
      confirmMessage="تأكيد التراجع عن التشغيل؟ يعود الجهاز مركّباً غير مشغّل، وترجع كفالة العقد إلى ما قبل التشغيل، وتُلغى أول مهمة صيانة دورية."
      reverse={reason => api.openTasks.reverseCustomerSelfActivation(Number(task.id), result.id, reason)} />
  );
}
