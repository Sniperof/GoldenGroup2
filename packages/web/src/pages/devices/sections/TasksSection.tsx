// All open_tasks belonging to this physical device across its customer history.

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ClipboardList } from '../../../components/ui/icons';
import SmartTable, { type ColumnDef } from '../../../components/SmartTable';
import { ShowAllButton } from '../../../components/ui/ShowAllButton';
import { isOpenDeviceTask } from '../../../lib/deviceTaskCreation';
import { previewRows } from '../../../lib/previewRows';
import { getOpenTaskDetailPath } from '../../../lib/taskRoutes';
import { labelOf, taskFamilyLabel, taskTypeLabel } from '@golden-crm/shared';

interface Props {
  /** Why the tasks could not be loaded; shown instead of "no tasks". */
  loadError?: string | null;
  tasks: any[];
  deviceId: number;
  contractId?: number | null;
}

const STATUS_LABEL: Record<string, { cls: string; label: string }> = {
  open:              { cls: 'bg-amber-100 text-amber-700',     label: 'مفتوحة' },
  in_progress:       { cls: 'bg-sky-100 text-sky-700',         label: 'قيد التنفيذ' },
  completed:         { cls: 'bg-emerald-100 text-emerald-700', label: 'مكتملة' },
  cancelled:         { cls: 'bg-slate-100 text-slate-500',     label: 'ملغاة' },
  needs_follow_up:   { cls: 'bg-rose-100 text-rose-700',       label: 'تحتاج متابعة' },
};

function fmt(d?: string | null) {
  if (!d) return '—';
  try { return new Date(d).toLocaleDateString('ar-SY'); } catch { return d; }
}

function sameId(a: unknown, b: unknown) {
  if (a == null || b == null) return false;
  return Number(a) === Number(b);
}

export function TasksSection({ tasks, loadError, deviceId, contractId }: Props) {
  const [showAll, setShowAll] = useState(false);
  const myTasks = (tasks ?? []).filter(t =>
    sameId(t.deviceId, deviceId) || sameId(t.contractId, contractId)
  );
  const openCount = myTasks.filter(isOpenDeviceTask).length;

  // Columns mirror the original raw table 1:1 (design-only migration to <SmartTable>).
  const columns: ColumnDef<any>[] = [
    {
      key: 'id', label: '#',
      render: t => {
        const path = getOpenTaskDetailPath(t.taskType, t.id);
        return path
          ? <Link to={path} className="font-mono text-sm text-slate-500 hover:text-sky-600 hover:underline">#{t.id}</Link>
          : <span className="font-mono text-sm text-slate-500">#{t.id}</span>;
      },
    },
    { key: 'taskType', label: 'النوع', render: t => <span className="text-sm text-slate-700">{taskTypeLabel(t.taskType)}</span> },
    { key: 'taskFamily', label: 'العائلة', render: t => <span className="text-sm text-slate-500">{taskFamilyLabel(t.taskFamily)}</span> },
    { key: 'dueDate', label: 'تاريخ الاستحقاق', render: t => <span className="text-sm text-slate-700">{fmt(t.dueDate)}</span> },
    {
      key: 'status', label: 'الحالة',
      render: t => {
        const st = STATUS_LABEL[t.status] ?? { cls: 'bg-slate-100 text-slate-600', label: labelOf({}, t.status) };
        return <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${st.cls}`}>{st.label}</span>;
      },
    },
  ];

  return (
    <section id="tasks" className="scroll-mt-16">
      <SmartTable<any>
        title="المهام المرتبطة"
        subtitle={myTasks.length > 0 ? `المفتوحة ${openCount} من أصل ${myTasks.length}` : 'كل المهام الميدانية على هذا الجهاز'}
        icon={ClipboardList}
        headerActions={<ShowAllButton total={myTasks.length} showAll={showAll} onToggle={() => setShowAll(v => !v)} />}
        data={previewRows(myTasks, isOpenDeviceTask, showAll)}
        exportRows={async () => previewRows(myTasks, isOpenDeviceTask, true)}
        columns={columns}
        getId={t => t.id}
        hideFilterBar
        paginated={false}
        tableMinWidth={620}
        emptyIcon={ClipboardList}
        emptyMessage={loadError ?? 'لا مهام مرتبطة بهذا الجهاز.'}
      />
    </section>
  );
}

export default TasksSection;
