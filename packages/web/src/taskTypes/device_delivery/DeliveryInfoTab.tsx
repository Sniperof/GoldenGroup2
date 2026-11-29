// «تفاصيل الخدمة» — the after-sale task's own section (task-detail-page.md
// §2.3): a device card with its icon, model, serial, contract and payment.
// Team, contact numbers and installation address live in their own sections
// (الموعد والفريق، الزبون، العقد والجهاز), so they are not repeated here.
import { Link } from 'react-router-dom';
import { PackageCheck, Power, RefreshCw, Truck, Wrench, type LucideIcon } from '../../components/ui/icons';
import { OPEN_TASK_TYPE_LABELS } from '@golden-crm/shared';
import { formatDate, formatMoney } from '../../components/tasks/shared';
import type { TaskDetailData } from '../../components/tasks/types';
import { Chip, Field, FieldGrid, SectionEmpty } from '../../components/tasks/page/primitives';

const SERVICE_ICONS: Record<string, LucideIcon> = {
  device_delivery: Truck,
  device_installation: Wrench,
  device_activation: Power,
};

const PAYMENT_TYPE_LABELS: Record<string, string> = { cash: 'كاش', installment: 'تقسيط' };

export default function DeliveryInfoTab({ data }: { data: TaskDetailData }) {
  const { task } = data;
  const snap = task.contractSnapshot;
  const deviceSnap = task.deviceSnapshot;
  const taskType = task.taskType ?? task.task_type;
  const Icon = SERVICE_ICONS[taskType] ?? RefreshCw;

  const modelName = deviceSnap?.identity?.modelName ?? snap?.device?.modelName ?? snap?.deviceModelName ?? null;
  const serial = deviceSnap?.identity?.serialNumber ?? snap?.device?.serialNumber ?? null;
  const deviceId = deviceSnap?.id ?? task.deviceId ?? null;

  if (!snap && !deviceSnap) {
    return <SectionEmpty icon={PackageCheck} title="لا يوجد جهاز أو عقد في لقطة المهمة" description="تظهر هنا بطاقة الجهاز عند ارتباط المهمة بعقد." />;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-sky-100 bg-sky-50/40 p-5">
        <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-sky-100 text-sky-600"><Icon className="h-7 w-7" /></span>
        <div className="min-w-0">
          <div className="text-[11px] font-bold text-sky-700">{OPEN_TASK_TYPE_LABELS[taskType as keyof typeof OPEN_TASK_TYPE_LABELS] ?? taskType}</div>
          <div className="text-xl font-black text-slate-800">{modelName ?? 'جهاز غير محدد'}</div>
          <div className="text-xs text-slate-500">التسلسلي: <span className="font-mono font-bold text-slate-700" dir="ltr">{serial ?? '—'}</span></div>
        </div>
        {deviceId && (
          <Link to={`/installed-devices/${deviceId}`} className="mr-auto rounded-lg border border-sky-200 bg-white px-3 py-1.5 text-xs font-bold text-sky-700 hover:bg-sky-50">
            فتح الجهاز #{deviceId}
          </Link>
        )}
      </div>
      <FieldGrid>
        <Field label="رقم العقد" value={snap?.contractNumber ? <span className="font-mono">{snap.contractNumber}</span> : null} />
        <Field label="تاريخ العقد" value={snap?.contractDate ? formatDate(snap.contractDate) : null} />
        <Field label="نوع الدفع" value={snap?.financials?.paymentType ? <Chip>{PAYMENT_TYPE_LABELS[snap.financials.paymentType] ?? snap.financials.paymentType}</Chip> : null} />
        <Field label="السعر النهائي" value={snap?.financials?.finalPrice != null ? formatMoney(snap.financials.finalPrice, snap.financials.currency) : null} />
      </FieldGrid>
    </div>
  );
}
