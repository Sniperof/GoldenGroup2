import { useParams } from 'react-router-dom';
import { Hourglass, Monitor } from '../../components/ui/icons';
import TaskDetailLayout from '../../components/tasks/TaskDetailLayout';
import { Indicator, shortDate } from '../../components/tasks/page/TaskOpsStrip';
import DeviceDemoOfferTab from '../../taskTypes/device_demo/DeviceDemoOfferTab';
import DeviceDemoResultRenderer from '../../taskTypes/device_demo/DeviceDemoResultRenderer';
import { OfficeDemoButton, OfficeDemoResult } from '../../components/tasks/OfficeDeliveryActions';
import { useAuthStore } from '../../hooks/useAuthStore';
import type { TaskTypeExtension, TaskDetailData } from '../../components/tasks/types';

// Fourth indicator (§2.1): the expected follow-up (the client reply window) and the highest offer.
function demoIndicator({ task, preOffers }: TaskDetailData) {
  const top = preOffers.reduce((max: number, o: any) => Math.max(max, Number(o?.totalAmount) || 0), 0);
  const currency = preOffers.find((o: any) => o?.currency)?.currency ?? '';
  // The strip already leads with the follow-up date for these tasks, so show the offer alone.
  if (task.status === 'needs_follow_up') {
    return (
      <Indicator icon={Hourglass} label="أعلى عرض" tone="bg-violet-100 text-violet-700"
        main={top > 0 ? `${top.toLocaleString('en-US')} ${currency}`.trim() : 'لا عروض بعد'}
        mainTone={top > 0 ? 'text-slate-800' : 'text-slate-400'} />
    );
  }
  return (
    <Indicator icon={Hourglass} label="المتابعة المتوقعة" tone="bg-violet-100 text-violet-700"
      main={shortDate(task.expectedDate) ?? 'غير محددة'}
      mainTone={task.expectedDate ? 'text-slate-800' : 'text-slate-400'}
      sub={top > 0 ? `أعلى عرض: ${top.toLocaleString('en-US')} ${currency}`.trim() : 'لا عروض بعد'} />
  );
}

const deviceDemoExtension: TaskTypeExtension = {
  typeSections: [{
    id: 'offers',
    title: 'العروض المقدَّمة',
    subtitle: 'العروض المحددة للزبون وردّه على كل عرض',
    render: (data) => <DeviceDemoOfferTab data={data} />,
  }],
  indicator: demoIndicator,
  ResultRenderer: DeviceDemoResultRenderer,
  // DEC-027 D9: the demo can also be recorded from the office (showroom).
  headerActions: ({ task, preOffers }) => task.officeDemo ? <OfficeDemoButton task={task} preOffers={preOffers} /> : null,
  resultActions: ({ task }) => task.officeDemo ? <OfficeDemoResult task={task} /> : null,
};

function overviewIssuesFor(data: TaskDetailData): string[] {
  const { task } = data;
  const issues: string[] = [];
  if (!task.createdByName) issues.push('منشئ المهمة غير موجود أو ناقص');
  if (!task.source) issues.push('مصدر الإنشاء غير محدد');
  if (!task.dueDate) issues.push('التاريخ المطلوب غير محدد');
  // A task in 'scheduled' state must carry a live booking — otherwise the
  // status and the data have drifted apart (e.g., visit cancelled but the
  // open_task was not rolled back to its last_waiting_status).
  if (task.status === 'scheduled' && !task.activeVisit) {
    issues.push('المهمة بحالة "مجدولة" بلا زيارة نشطة مرتبطة');
  }
  if (!task.priority) issues.push('الأولوية غير محددة');
  return issues;
}

// The open_task itself has a "final result" only in terminal states. While
// the story is alive (open / needs_follow_up / scheduled / in_progress), past
// attempt results do not count as "the task's result" — the alert must
// remain visible so the user knows further action is expected.
function hasResultFor(data: TaskDetailData): boolean {
  const status = data.task.status;
  return status === 'completed' || status === 'closed' || status === 'cancelled';
}

export default function DeviceDemoDetail() {
  const { id } = useParams<{ id: string }>();
  const hasPermission = useAuthStore(s => s.hasPermission);
  const taskId = Number(id);
  const canReturnToDeviceDemoTable = hasPermission('tasks.demo.view');
  const backHref = canReturnToDeviceDemoTable ? '/tasks/group/device-demo' : '/tasks/group/my-customers';

  return (
    <TaskDetailLayout
      taskId={taskId}
      typeIcon={Monitor}
      typeIconColor="text-indigo-500"
      backLabel="عروض الأجهزة"
      backHref={backHref}
      extension={deviceDemoExtension}
      overviewIssuesFor={overviewIssuesFor}
      hasResultFor={hasResultFor}
    />
  );
}
