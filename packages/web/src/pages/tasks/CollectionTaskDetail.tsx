import { confirmDialog } from '../../lib/dialogs';
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { useAuthStore } from '../../hooks/useAuthStore';
import { DollarSign, RotateCcw, Store, Wallet } from '../../components/ui/icons';
import TaskDetailLayout from '../../components/tasks/TaskDetailLayout';
import { formatDateTime } from '../../components/tasks/shared';
import type { TaskDetailData, TaskTypeExtension } from '../../components/tasks/types';
import OfficeCollectionButton from '../../components/tasks/OfficeCollectionButton';
import { Indicator } from '../../components/tasks/page/TaskOpsStrip';
import { Avatar, Field, FieldGrid } from '../../components/tasks/page/primitives';

const RECEIVABLE_SOURCE_TYPE_LABELS: Record<string, string> = {
  contract: 'عقد',
  maintenance_task: 'مهمة صيانة',
  golden_warranty: 'ضمان ذهبي',
};

function syp(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? `${Math.round(n).toLocaleString('en-US')} ل.س` : '—';
}

function usd(value: unknown): string {
  return `$${Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

// D3: «عكس التحصيل» — appends opposite entries (nothing is edited or deleted)
// and makes the task collectable again. Behind collections.reverse.
function ReverseCollectionAction({ taskId, reversal, officeResultId }: { taskId: number; reversal: any; officeResultId?: number }) {
  const { user, hasPermission } = useAuthStore();
  const canReverse = user?.isSuperAdmin === true || hasPermission('collections.reverse');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!reversal) return null;
  if (reversal.reversedAt) {
    return <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">تم عكس هذا التحصيل.</div>;
  }
  if (!reversal.reversible || !canReverse) return null;
  const submit = async () => {
    if (!reason.trim()) { setError('سبب عكس التحصيل مطلوب'); return; }
    if (!await confirmDialog({ message: 'تأكيد عكس التحصيل؟ تُسجَّل قيود معاكسة ويعود القسط غير مسدَّد، ثم تُسجَّل النتيجة الصحيحة من جديد.', tone: 'danger' })) return;
    setBusy(true); setError('');
    try {
      if (officeResultId) await api.openTasks.reverseOfficeCollection(taskId, officeResultId, reason.trim());
      else await api.openTasks.reverseCollection(taskId, reason.trim());
      window.location.reload();
    } catch (e: any) {
      setError(e?.message ?? 'فشل عكس التحصيل');
    } finally { setBusy(false); }
  };
  return !open ? (
    <button type="button" onClick={() => setOpen(true)}
      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100">
      <RotateCcw className="h-3.5 w-3.5" /> عكس التحصيل
    </button>
  ) : (
    <div className="space-y-2 rounded-lg border border-rose-200 bg-rose-50/50 p-3">
      <label className="block text-xs font-bold text-rose-800">سبب عكس التحصيل *</label>
      <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
        className="w-full rounded-lg border border-rose-200 px-3 py-2 text-sm" />
      {error && <div className="text-xs font-bold text-rose-700">{error}</div>}
      <div className="flex gap-2">
        <button type="button" onClick={submit} disabled={busy}
          className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60">
          {busy ? 'جارٍ العكس…' : 'تأكيد العكس'}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600">إلغاء</button>
      </div>
    </div>
  );
}

// «تفاصيل الذمة» (§2.3): what is due today in large type with its equation,
// the installment number, and the contract rate against today's rate.
function ReceivableSection({ task }: Pick<TaskDetailData, 'task'>) {
  const usdDue = task.usdDue ?? null;
  const sourceType = String(task.receivableSourceType ?? task.receivable_source_type ?? '');
  const installment = task.installmentNumber ?? task.installment_number ?? task.installmentId ?? task.installment_id ?? null;
  const rateDiff = usdDue?.dayRate && usdDue?.contractRate ? Number(usdDue.dayRate) - Number(usdDue.contractRate) : null;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-5 rounded-xl border border-emerald-100 bg-emerald-50/50 p-5">
        <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700"><Wallet className="h-6 w-6" /></span>
        <div className="min-w-0">
          <div className="text-[11px] font-bold text-emerald-700">{usdDue ? 'المستحق اليوم' : 'المبلغ المتوقع'}</div>
          <div className="text-3xl font-black text-slate-800">
            {usdDue ? (usdDue.dueTodaySyp != null ? syp(usdDue.dueTodaySyp) : 'لا يوجد سعر صرف اليوم') : syp(task.expectedAmountSyp ?? task.expected_amount_syp)}
          </div>
          {usdDue?.dueTodaySyp != null && usdDue?.dayRate && (
            <div className="mt-0.5 text-xs text-slate-500" dir="ltr">{usd(usdDue.remainingUsd)} × {Number(usdDue.dayRate).toLocaleString('en-US')}</div>
          )}
        </div>
        <div className="mr-auto rounded-xl border border-emerald-100 bg-white px-4 py-2 text-center">
          <div className="text-[11px] font-bold text-slate-400">رقم القسط</div>
          <div className="text-xl font-black text-slate-800">{installment ?? '—'}</div>
        </div>
      </div>
      {usdDue && (
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded-xl border border-slate-100 p-3">
            <div className="text-[11px] font-bold text-slate-400">سعر العقد</div>
            <div className="text-sm font-black text-slate-800">{syp(usdDue.contractRate)}</div>
          </div>
          <div className="rounded-xl border border-slate-100 p-3">
            <div className="text-[11px] font-bold text-slate-400">سعر اليوم</div>
            <div className="text-sm font-black text-slate-800">{usdDue.dayRate ? syp(usdDue.dayRate) : '—'}</div>
          </div>
          <div className={`rounded-xl border p-3 ${rateDiff != null && rateDiff > 0 ? 'border-amber-200 bg-amber-50' : 'border-slate-100'}`}>
            <div className="text-[11px] font-bold text-slate-400">الفرق</div>
            <div className="text-sm font-black text-slate-800" dir="ltr">{rateDiff == null ? '—' : `${rateDiff > 0 ? '+' : ''}${Math.round(rateDiff).toLocaleString('en-US')}`}</div>
          </div>
        </div>
      )}
      <FieldGrid>
        <Field label="مصدر الذمة" value={task.receivableSourceLabel ?? task.receivable_source_label} />
        <Field label="نوع المصدر" value={RECEIVABLE_SOURCE_TYPE_LABELS[sourceType] ?? (sourceType || null)} />
        {usdDue && <Field label="المتبقي بالدولار" value={usd(usdDue.remainingUsd)} />}
        {usdDue && <Field label="المتبقي بالليرة الأصلية" value={syp(usdDue.remainingBalanceSyp)} />}
      </FieldGrid>
    </div>
  );
}

function collectionIndicator({ task }: TaskDetailData) {
  const office = task.officeCollection?.result;
  const collected = office && !office.reversedAt ? office.paidAmountSyp : task.collectionReversal && !task.collectionReversal.reversedAt ? task.collectionReversal.paidAmountSyp : null;
  if (collected != null && ['completed', 'closed'].includes(task.status)) {
    return <Indicator icon={Wallet} label="المحصَّل" tone="bg-emerald-100 text-emerald-700" main={syp(collected)} mainTone="text-emerald-700" />;
  }
  const usdDue = task.usdDue;
  const due = usdDue ? usdDue.dueTodaySyp : (task.expectedAmountSyp ?? task.expected_amount_syp);
  return (
    <Indicator icon={Wallet} label={usdDue ? 'المستحق اليوم' : 'المبلغ المتوقع'} tone="bg-emerald-100 text-emerald-700"
      main={due != null ? syp(due) : 'لا يوجد سعر صرف اليوم'}
      sub={usdDue ? `${usd(usdDue.remainingUsd)} بسعر اليوم` : undefined} />
  );
}

// Revert sits under the result only for an office result (task-detail-page.md §3.5).
// The visit collection keeps its existing D3 reversal.
function collectionResultActions({ task }: TaskDetailData) {
  const office = task.officeCollection?.result;
  if (office && task.lastAttempt?.channel === 'office') {
    return (
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-emerald-100 bg-emerald-50/40 p-4">
        <Avatar name={office.recordedBy ?? '؟'} tone="bg-emerald-100 text-emerald-700" />
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700"><Store className="h-3.5 w-3.5" /> تحصيل من المكتب</div>
          <div className="text-lg font-black text-slate-800">{syp(office.paidAmountSyp)}</div>
          <div className="text-xs text-slate-500">{office.recordedBy ?? '—'} · {formatDateTime(office.recordedAt)}</div>
        </div>
        <div className="mr-auto">
          <ReverseCollectionAction taskId={Number(task.id)} officeResultId={office.id}
            reversal={{ reversedAt: office.reversedAt, reversible: office.canReverse }} />
        </div>
      </div>
    );
  }
  if (task.collectionReversal) {
    return <ReverseCollectionAction taskId={Number(task.id)} reversal={task.collectionReversal} />;
  }
  return null;
}

const collectionExtension: TaskTypeExtension = {
  typeSections: [{
    id: 'receivable',
    title: 'تفاصيل الذمة',
    subtitle: 'ما المستحق على الزبون في هذه المهمة',
    render: (data) => <ReceivableSection task={data.task} />,
  }],
  indicator: collectionIndicator,
  headerActions: ({ task }) => task.officeCollection ? <OfficeCollectionButton task={task} onRecorded={() => window.location.reload()} /> : null,
  resultActions: collectionResultActions,
};

function hasResultFor(data: TaskDetailData): boolean {
  const status = data.task.status;
  return status === 'completed' || status === 'closed' || status === 'cancelled';
}

export default function CollectionTaskDetail() {
  const { id } = useParams<{ id: string }>();
  const taskId = Number(id);

  return (
    <TaskDetailLayout
      taskId={taskId}
      typeIcon={DollarSign}
      typeIconColor="text-emerald-500"
      backLabel="مهام تسديد الذمم"
      backHref="/tasks/group/collection"
      extension={collectionExtension}
      hasResultFor={hasResultFor}
    />
  );
}
