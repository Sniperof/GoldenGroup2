// «الأعطال» inside «التنفيذ والنتيجة» of a maintenance task: every fault on the
// task, with or without a service request, and what was done about it.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Loader2, Wrench } from '../../components/ui/icons';
import { countOpenFaults, labelOf, summarizeMaintenanceProblems } from '@golden-crm/shared';
import { api } from '../../lib/api';
import { formatDateTime } from '../../components/tasks/shared';
import { Chip, SectionEmpty, SectionShell } from '../../components/tasks/page/primitives';
import { NO_RESOLVE_REASON_LABEL } from '../../components/emergency/EmergencyProblemsSection';

const FAULT_STATUS: Record<string, { label: string; cls: string; dot: string }> = {
  reported: { label: 'مُبلَّغ', cls: 'bg-slate-100 text-slate-700 border-slate-200', dot: 'bg-slate-400' },
  confirmed: { label: 'مُؤكَّد', cls: 'bg-blue-50 text-blue-700 border-blue-200', dot: 'bg-blue-500' },
  resolved_at_intake: { label: 'حُلَّ في الاستلام', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  resolved: { label: 'حُلَّ', cls: 'bg-green-50 text-green-700 border-green-200', dot: 'bg-green-500' },
  deferred: { label: 'مؤجَّل', cls: 'bg-amber-50 text-amber-700 border-amber-200', dot: 'bg-amber-500' },
  unresolvable_field: { label: 'غير قابل ميدانياً', cls: 'bg-red-50 text-red-700 border-red-200', dot: 'bg-red-500' },
  cancelled: { label: 'مُلغى', cls: 'bg-slate-200 text-slate-500 border-slate-300', dot: 'bg-slate-300' },
};

export function FaultItem({ fault }: { fault: any }) {
  const meta = FAULT_STATUS[fault.status] ?? FAULT_STATUS.reported;
  return (
    <li className={`flex items-start gap-3 rounded-xl border border-slate-100 p-3 ${fault.status === 'cancelled' ? 'opacity-60' : ''}`}>
      <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${meta.dot}`} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 text-sm font-bold text-slate-800"><Wrench className="h-3.5 w-3.5 text-slate-400" /> {fault.problemTypeLabel ?? `نوع #${fault.problemTypeId}`}</span>
          <Chip tone={meta.cls}>{meta.label}</Chip>
          {fault.addedDuringPhase === 'field_discovery' && <Chip tone="bg-violet-50 text-violet-700 border-violet-200">مُكتشَف ميدانياً</Chip>}
          <span className="mr-auto text-[11px] text-slate-400">#{fault.id}</span>
        </div>
        {fault.details && <p className="mt-1 whitespace-pre-wrap text-sm text-slate-600">{fault.details}</p>}
        {fault.repairedByEmployeeName && (
          <p className="mt-1 text-xs text-slate-600">
            أصلحه: <span className="font-bold">{fault.repairedByEmployeeName}</span>
            {fault.resolvedAt && <> · {formatDateTime(fault.resolvedAt)}</>}
            {fault.resolutionVisitId && <> · <Link to={`/field-visits/${fault.resolutionVisitId}`} className="font-bold text-sky-700 hover:underline">زيارة #{fault.resolutionVisitId}</Link></>}
          </p>
        )}
        {fault.resolutionNotes && <p className="mt-1 text-xs text-emerald-700">الحل: {fault.resolutionNotes}</p>}
        {fault.noResolveReason && <p className="mt-1 text-xs text-rose-700">سبب عدم الحل: {labelOf(NO_RESOLVE_REASON_LABEL, fault.noResolveReason)}</p>}
      </div>
    </li>
  );
}

export default function TaskFaultsSection({ task }: { task: any }) {
  const [faults, setFaults] = useState<any[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setFaults(null);
    setFailed(false);
    api.openTaskProblems.list(Number(task.id))
      .then(res => { if (alive) setFaults(res.items); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [task.id]);

  const open = countOpenFaults(summarizeMaintenanceProblems(faults ?? []).counts);
  const closed = task.status === 'completed' || task.status === 'closed';

  return (
    <SectionShell id="faults" title="الأعطال" subtitle={faults?.length ? `العدد ${faults.length}، غير المحلول ${open}` : 'أعطال هذه المهمة وما تم بشأنها'}>
      {failed ? (
        <p className="text-sm font-bold text-rose-600">تعذّر تحميل الأعطال. حدّث الصفحة للمحاولة مجدداً.</p>
      ) : !faults ? (
        <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>
      ) : faults.length === 0 ? (
        <SectionEmpty icon={Wrench} title="لا أعطال مسجلة" description="تُضاف الأعطال عند تسجيل نتيجة الصيانة من الزيارة." />
      ) : (
        <div className="space-y-3">
          {closed && open > 0 && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-100 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">
              <AlertTriangle className="h-4 w-4 shrink-0" /> أُغلقت المهمة وعليها أعطال غير محلولة: {open}
            </div>
          )}
          <ul className="space-y-2">{faults.map(fault => <FaultItem key={fault.id} fault={fault} />)}</ul>
        </div>
      )}
    </SectionShell>
  );
}
