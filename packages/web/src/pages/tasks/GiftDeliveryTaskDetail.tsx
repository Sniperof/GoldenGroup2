import { useParams } from 'react-router-dom';
import { Gift } from '../../components/ui/icons';
import TaskDetailLayout from '../../components/tasks/TaskDetailLayout';
import { Indicator } from '../../components/tasks/page/TaskOpsStrip';
import { OfficeGiftButton, OfficeGiftResult } from '../../components/tasks/OfficeDeliveryActions';
import type { TaskDetailData, TaskTypeExtension } from '../../components/tasks/types';

type DisplayValue = string | number;

function toDisplayValue(value: unknown): DisplayValue | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  return String(value);
}

function firstPresent(...values: unknown[]): DisplayValue | null {
  for (const value of values) {
    const displayValue = toDisplayValue(value);
    if (displayValue !== null) return displayValue;
  }
  return null;
}

function formatApprovedQuantity(task: any) {
  const quantity = firstPresent(task.approvedQuantity, task.approved_quantity);
  if (quantity === null) return '—';
  const unitLabel = firstPresent(task.unitLabel, task.unit_label);
  return unitLabel ? `${quantity} ${unitLabel}` : quantity;
}

function formatGiftRecordId(task: any) {
  return firstPresent(
    task.giftRecordId,
    task.gift_record_id,
    task.sourceContextType === 'gift_records' ? task.sourceContextId : undefined,
    task.source_context_type === 'gift_records' ? task.source_context_id : undefined,
  ) ?? '—';
}

function GiftSection({ task }: { task: any }) {
  const giftName = firstPresent(task.giftName, task.gift_name) ?? '—';
  const beneficiaryName = firstPresent(task.giftBeneficiaryName, task.gift_beneficiary_name, task.clientName, task.client_name) ?? '—';
  return (
    <div className="flex flex-wrap items-center gap-5 rounded-xl border border-rose-100 bg-rose-50/40 p-5">
      <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-100 text-rose-600"><Gift className="h-7 w-7" /></span>
      <div className="min-w-0 space-y-1">
        <div className="text-xl font-black text-slate-800">{giftName}</div>
        <div className="text-sm text-slate-600">المستفيد: <span className="font-bold">{beneficiaryName}</span></div>
        <div className="text-xs text-slate-500">
          سجلات الهدية: {firstPresent(task.giftRecordsCount, task.gift_records_count) ?? 1} · أول سجل في المجموعة: {formatGiftRecordId(task)}
        </div>
      </div>
      <div className="mr-auto rounded-xl border border-rose-100 bg-white px-5 py-3 text-center">
        <div className="text-[11px] font-bold text-slate-400">الكمية المعتمدة</div>
        <div className="text-2xl font-black text-slate-800">{formatApprovedQuantity(task)}</div>
      </div>
    </div>
  );
}

const giftExtension: TaskTypeExtension = {
  typeSections: [{ id: 'gift', title: 'تفاصيل الهدية', subtitle: 'ما يُسلَّم ولمن', render: (data) => <GiftSection task={data.task} /> }],
  // DEC-027: gift delivery from the office.
  headerActions: ({ task }: TaskDetailData) => task.officeGift ? <OfficeGiftButton task={task} /> : null,
  resultActions: ({ task }: TaskDetailData) => task.officeGift ? <OfficeGiftResult task={task} /> : null,
  indicator: ({ task }: TaskDetailData) => (
    <Indicator icon={Gift} label="الهدية" tone="bg-rose-100 text-rose-700"
      main={String(firstPresent(task.giftName, task.gift_name) ?? '—')} sub={`الكمية: ${formatApprovedQuantity(task)}`} />
  ),
};

function hasResultFor(data: TaskDetailData): boolean {
  const status = data.task.status;
  return status === 'completed' || status === 'closed' || status === 'cancelled';
}

export default function GiftDeliveryTaskDetail() {
  const { id } = useParams<{ id: string }>();
  const taskId = Number(id);

  return (
    <TaskDetailLayout
      taskId={taskId}
      typeIcon={Gift}
      typeIconColor="text-rose-500"
      backLabel="مهام تسليم الهدايا"
      backHref="/tasks/group/gift-delivery"
      extension={giftExtension}
      hasResultFor={hasResultFor}
    />
  );
}
