// All open_tasks belonging to this physical device across its customer history.

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ClipboardList } from '../../../components/ui/icons';
import SmartTable, { type ColumnDef } from '../../../components/SmartTable';
import { ShowAllButton } from '../../../components/ui/ShowAllButton';
import { isOpenDeviceTask } from '../../../lib/deviceTaskCreation';
import { previewRows } from '../../../lib/previewRows';
import { getOpenTaskDetailPath } from '../../../lib/taskRoutes';
import { TASK_STATUS_TONES } from '../../../components/tasks/page/TaskHeaderCard';
import { labelOf, OPEN_TASK_STATUS_LABELS, taskFamilyLabel, taskTypeLabel } from '@golden-crm/shared';

interface Props {
  /** Why the tasks could not be loaded; shown instead of "no tasks". */
  loadError?: string | null;
  tasks: any[];
  deviceId: number;
  contractId?: number | null;
}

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
      render: t => (
        <span className={`px-2 py-0.5 rounded-full border text-xs font-bold ${TASK_STATUS_TONES[t.status] ?? 'bg-slate-100 text-slate-600 border-slate-200'}`}>
          {labelOf(OPEN_TASK_STATUS_LABELS, t.status)}
        </span>
      ),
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
