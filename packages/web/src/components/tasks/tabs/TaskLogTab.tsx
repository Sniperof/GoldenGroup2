// «السجل» (task-detail-page.md §5): the automatic task log written by the
// database (task_activity_log) — never typed by hand and kept apart from the
// notes. A table with filters: all, status, results, notes.
import { useMemo, useState } from 'react';
import {
  Activity, CalendarClock, CheckCircle2, ClipboardCheck, MessageSquare, PencilLine, PhoneCall,
  PlusCircle, RotateCcw, ShoppingCart, Users, type LucideIcon,
} from '../../ui/icons';
import { labelOf, OPEN_TASK_STATUS_LABELS, type OpenTaskStatus } from '@golden-crm/shared';
import { formatDateTime } from '../shared';
import { historicalRoleLabel } from '../../../lib/historicalRoleLabels';
import { teamDisplayName } from '../../../lib/planningLabels';
import { SectionEmpty, SectionShell } from '../page/primitives';

const EVENT_TYPE_LABELS: Record<string, string> = {
  status_change: 'تغيير الحالة',
  note_added: 'إضافة ملاحظة',
  needs_follow_up: 'تحتاج متابعة',
  assigned: 'إسناد',
  reassigned: 'نقل المهمة',
  call_made: 'مكالمة',
  priority_changed: 'تغيير الأولوية',
  team_assigned: 'تعيين الفريق',
  team_changed: 'تغيير الفريق',
  offer_presented: 'تقديم عرض',
  customer_response: 'رد الزبون',
  created: 'إنشاء المهمة',
  rescheduled: 'تغيير الموعد',
  lifecycle_skip: 'تخطّي مرحلة',
  result_recorded: 'تسجيل النتيجة',
  result_edited: 'تعديل النتيجة',
  result_reverted: 'تراجع عن النتيجة',
  result_corrected: 'تصحيح النتيجة',
};

const EVENT_ICONS: Record<string, { icon: LucideIcon; tone: string }> = {
  created: { icon: PlusCircle, tone: 'bg-emerald-100 text-emerald-700' },
  status_change: { icon: RotateCcw, tone: 'bg-blue-100 text-blue-700' },
  note_added: { icon: MessageSquare, tone: 'bg-slate-100 text-slate-600' },
  needs_follow_up: { icon: CalendarClock, tone: 'bg-amber-100 text-amber-700' },
  assigned: { icon: CheckCircle2, tone: 'bg-emerald-100 text-emerald-700' },
  reassigned: { icon: Users, tone: 'bg-indigo-100 text-indigo-700' },
  call_made: { icon: PhoneCall, tone: 'bg-sky-100 text-sky-700' },
  priority_changed: { icon: PencilLine, tone: 'bg-rose-100 text-rose-700' },
  team_assigned: { icon: Users, tone: 'bg-purple-100 text-purple-700' },
  team_changed: { icon: Users, tone: 'bg-purple-100 text-purple-700' },
  offer_presented: { icon: ShoppingCart, tone: 'bg-violet-100 text-violet-700' },
  customer_response: { icon: MessageSquare, tone: 'bg-teal-100 text-teal-700' },
  rescheduled: { icon: CalendarClock, tone: 'bg-amber-100 text-amber-700' },
  lifecycle_skip: { icon: Activity, tone: 'bg-slate-100 text-slate-600' },
  result_recorded: { icon: ClipboardCheck, tone: 'bg-teal-100 text-teal-700' },
  result_edited: { icon: PencilLine, tone: 'bg-orange-100 text-orange-700' },
  result_reverted: { icon: RotateCcw, tone: 'bg-rose-100 text-rose-700' },
  result_corrected: { icon: PencilLine, tone: 'bg-sky-100 text-sky-700' },
};

/** Who did it, when no user is attached to the row. */
const ACTOR_ROLE_FALLBACK: Record<string, string> = { system: 'النظام', app: 'تطبيق الزبون', backfill: 'ترميم بيانات قديمة' };

const CONTEXT_LABELS: Record<string, { label: string; tone: string }> = {
  visit_result: { label: 'زيارة', tone: 'bg-sky-50 text-sky-700 border-sky-200' },
  result_edit: { label: 'تعديل نتيجة الزيارة', tone: 'bg-orange-50 text-orange-700 border-orange-200' },
  visit_team_change: { label: 'تغيير فريق الزيارة', tone: 'bg-purple-50 text-purple-700 border-purple-200' },
  office_result: { label: 'مكتب', tone: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  customer_self_result: { label: 'الزبون نفسه', tone: 'bg-teal-50 text-teal-700 border-teal-200' },
  result_revert: { label: 'تراجع', tone: 'bg-rose-50 text-rose-700 border-rose-200' },
  booking: { label: 'حجز', tone: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
};

const FINAL_DECISION_LABELS: Record<string, string> = {
  delivered: 'تم التسليم', delivered_successfully: 'تم التسليم', installed_successfully: 'تم التركيب',
  activated: 'تم التفعيل', activated_successfully: 'تم التفعيل', disconnected_successfully: 'تم الفصل',
  retrieved_successfully: 'تم السحب', returned_successfully: 'تم الإرجاع', transferred_successfully: 'تم النقل',
  offer_presented: 'تم تقديم العرض', performed: 'تم التنفيذ', partially_performed: 'تنفيذ جزئي',
  paid_full: 'دفع كامل', paid_partial: 'دفع جزئي', refused_to_pay: 'رفض الدفع', device_issue: 'مشكلة بالجهاز',
  rescheduled: 'تحتاج متابعة', cancelled: 'إلغاء',
};

const decisionLabel = (code: string | null | undefined) => (code ? labelOf(FINAL_DECISION_LABELS, code): null);
const statusLabel = (code: string | null | undefined) => (code ? labelOf(OPEN_TASK_STATUS_LABELS, code): null);

type FilterKey = 'all' | 'status' | 'results' | 'notes';
const FILTERS: Array<{ key: FilterKey; label: string; match: (e: any) => boolean }> = [
  { key: 'all', label: 'الكل', match: () => true },
  { key: 'status', label: 'الحالة', match: e => ['status_change', 'created', 'needs_follow_up', 'lifecycle_skip', 'rescheduled'].includes(e.eventType) },
  { key: 'results', label: 'النتائج', match: e => ['result_recorded', 'result_edited', 'result_reverted', 'offer_presented', 'customer_response'].includes(e.eventType) },
  { key: 'notes', label: 'الملاحظات', match: e => e.eventType === 'note_added' },
];

function Change({ entry }: { entry: any }) {
  const arrow = (before: string | null, after: string | null) => (
    <span>
      {before && <><span className="text-slate-400 line-through">{before}</span><span className="mx-1 text-slate-300">←</span></>}
      <span className="font-bold text-slate-800">{after ?? '—'}</span>
    </span>
  );
  switch (entry.eventType) {
    case 'status_change': return arrow(statusLabel(entry.oldValue), statusLabel(entry.newValue));
    case 'created': return <span>الحالة الأولى: <span className="font-bold">{statusLabel(entry.newValue) ?? '—'}</span></span>;
    case 'team_changed': return arrow(entry.oldValue ? teamDisplayName(entry.oldValue) : null, entry.newValue ? teamDisplayName(entry.newValue) : 'بدون فريق');
    case 'rescheduled':
    case 'priority_changed': return arrow(entry.oldValue || '—', entry.newValue || '—');
    case 'result_recorded': return <span>النتيجة: <span className="font-bold">{decisionLabel(entry.newValue) ?? '—'}</span></span>;
    case 'result_edited': return arrow(decisionLabel(entry.oldValue) ?? '—', decisionLabel(entry.newValue) ?? '—');
    case 'result_reverted': return (
      <span className="space-y-0.5">
        <span className="block">الملغاة: <span className="font-bold text-slate-500 line-through">{decisionLabel(entry.oldValue) ?? '—'}</span></span>
        {entry.newValue && <span className="block text-slate-600">{entry.newValue}</span>}
      </span>
    );
    case 'note_added': return <span className="line-clamp-2 whitespace-pre-wrap text-slate-600">{entry.newValue}</span>;
    case 'call_made': return <span>{entry.newValue || 'مكالمة مسجلة'}</span>;
    default: return entry.newValue ? <span>{entry.newValue}</span> : <span className="text-slate-300">—</span>;
  }
}

export default function TaskLogTab({ activity }: { activity: any[] }) {
  const [filter, setFilter] = useState<FilterKey>('all');
  const counts = useMemo(() => Object.fromEntries(FILTERS.map(f => [f.key, activity.filter(f.match).length])), [activity]);
  const rows = activity.filter(FILTERS.find(f => f.key === filter)!.match);

  return (
    <SectionShell
      id="log"
      title="سجل المهمة"
      subtitle="سجل آلي تكتبه قاعدة البيانات عند كل تغيير — لا يُكتب يدوياً"
      actions={(
        <div className="flex flex-wrap gap-1 rounded-xl bg-slate-100 p-1">
          {FILTERS.map(f => (
            <button key={f.key} type="button" onClick={() => setFilter(f.key)}
              className={`rounded-lg px-3 py-1 text-xs font-bold transition-colors ${filter === f.key ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
              {f.label} <span className="tabular-nums text-slate-400">{counts[f.key]}</span>
            </button>
          ))}
        </div>
      )}
    >
      {rows.length > 0 ? (
        <div className="-mx-6 -mb-6 overflow-x-auto">
          <table className="w-full min-w-[720px] text-right text-sm">
            <thead className="border-y border-slate-100 bg-slate-50/70 text-[11px] font-bold text-slate-500">
              <tr>
                <th className="px-6 py-2.5">الوقت</th>
                <th className="px-3 py-2.5">الحدث</th>
                <th className="px-3 py-2.5">التغيير</th>
                <th className="px-3 py-2.5">بواسطة</th>
                <th className="px-6 py-2.5">السياق</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {rows.map((entry: any) => {
                const meta = EVENT_ICONS[entry.eventType] ?? { icon: Activity, tone: 'bg-slate-100 text-slate-600' };
                const Icon = meta.icon;
                const ctx = entry.context ? CONTEXT_LABELS[entry.context] : null;
                const actor = entry.performedByName ?? ACTOR_ROLE_FALLBACK[entry.role] ?? null;
                return (
                  <tr key={entry.id} className="align-top hover:bg-slate-50/50">
                    <td className="whitespace-nowrap px-6 py-3 text-xs text-slate-500" dir="ltr">{formatDateTime(entry.createdAt)}</td>
                    <td className="px-3 py-3">
                      <span className="inline-flex items-center gap-2 whitespace-nowrap">
                        <span className={`flex h-7 w-7 items-center justify-center rounded-lg ${meta.tone}`}><Icon className="h-3.5 w-3.5" /></span>
                        <span className="text-xs font-bold text-slate-700">{labelOf(EVENT_TYPE_LABELS, entry.eventType)}</span>
                      </span>
                    </td>
                    <td className="max-w-sm px-3 py-3 text-xs text-slate-700">
                      <Change entry={entry} />
                      {entry.reason && <div className="mt-1 text-slate-500">السبب: {entry.reason}</div>}
                    </td>
                    <td className="px-3 py-3 text-xs">
                      <div className="font-bold text-slate-700">{actor ?? '—'}</div>
                      {entry.performedByName && entry.role && <div className="text-slate-400">{historicalRoleLabel(entry.roleDisplayName || entry.role)}</div>}
                    </td>
                    <td className="px-6 py-3 text-xs">
                      {ctx ? (
                        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 font-bold ${ctx.tone}`}>{ctx.label}</span>
                      ) : entry.context ? <span className="text-slate-500">سياق غير محدد</span> : <span className="text-slate-300">—</span>}
                      {entry.referenceId && <div className="mt-1 font-mono text-[10px] text-slate-400">#{entry.referenceId}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <SectionEmpty icon={Activity} title={filter === 'all' ? 'لا توجد أحداث مسجلة بعد' : 'لا أحداث من هذا النوع'} description="تظهر هنا تغييرات الحالة والإسناد والنتائج والملاحظات تلقائياً." />
      )}
    </SectionShell>
  );
}
