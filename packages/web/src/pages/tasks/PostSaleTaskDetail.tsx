import { useLocation, useParams } from 'react-router-dom';
import { RefreshCw } from '../../components/ui/icons';
import TaskDetailLayout from '../../components/tasks/TaskDetailLayout';
import type { TaskTypeExtension, TaskDetailData } from '../../components/tasks/types';
import DeliveryInfoTab from '../../taskTypes/device_delivery/DeliveryInfoTab';
import {
  OfficeActivationButton, OfficeActivationResult, OfficeDeliveryButton, OfficeDeliveryResult,
} from '../../components/tasks/OfficeDeliveryActions';

// The component is mounted from four group routes; the back link must point to
// the group the user actually came from (group segment in /tasks/group/<g>/:id),
// not a hard-coded one.
const BACK_BY_GROUP: Record<string, { href: string; label: string }> = {
  'device-delivery':     { href: '/tasks/group/device-delivery',     label: 'مهام تسليم الجهاز' },
  'device-installation': { href: '/tasks/group/device-installation', label: 'مهام تركيب الجهاز' },
  'device-activation':   { href: '/tasks/group/device-activation',   label: 'مهام تشغيل الجهاز' },
  'device-disconnection': { href: '/tasks/group/device-disconnection', label: 'مهام فك الجهاز' },
  'device-retrieval':    { href: '/tasks/group/device-retrieval',    label: 'مهام سحب الجهاز' },
  'device-return':       { href: '/tasks/group/device-return',       label: 'مهام إرجاع الجهاز' },
  'device-transfer':     { href: '/tasks/group/device-transfer',     label: 'مهام نقل الجهاز' },
  'after-sale-services': { href: '/tasks/group/after-sale-services', label: 'مهام خدمات ما بعد البيع' },
};

const postSaleExtension: TaskTypeExtension = {
  typeSections: [{
    id: 'service',
    title: 'تفاصيل الخدمة',
    subtitle: 'الجهاز الذي تخدمه المهمة',
    render: (data) => <DeliveryInfoTab data={data} />,
  }],
  // DEC-027: HQ delivery — only the delivery type has an office channel here.
  headerActions: ({ task }) => task.officeDelivery ? <OfficeDeliveryButton task={task} />
    : task.officeActivation ? <OfficeActivationButton task={task} /> : null,
  resultActions: ({ task }) => task.officeDelivery ? <OfficeDeliveryResult task={task} />
    : task.officeActivation ? <OfficeActivationResult task={task} /> : null,
};

function overviewIssuesFor(data: TaskDetailData): string[] {
  const { task } = data;
  const issues: string[] = [];
  if (!task.createdByName) issues.push('منشئ المهمة غير موجود أو ناقص');
  if (!task.dueDate) issues.push('التاريخ المطلوب غير محدد');
  if (task.status === 'scheduled' && !task.activeVisit) {
    issues.push('المهمة بحالة "مجدولة" بلا زيارة نشطة مرتبطة');
  }
  return issues;
}

function hasResultFor(data: TaskDetailData): boolean {
  const status = data.task.status;
  return status === 'completed' || status === 'closed' || status === 'cancelled';
}

export default function PostSaleTaskDetail() {
  const { id } = useParams<{ id: string }>();
  const taskId = Number(id);

  // Group is the segment immediately before the id, e.g.
  // /tasks/group/device-installation/32 → "device-installation".
  const segments = useLocation().pathname.split('/').filter(Boolean);
  const groupSegment = segments[segments.length - 2] ?? '';
  const back = BACK_BY_GROUP[groupSegment] ?? BACK_BY_GROUP['after-sale-services'];

  return (
    <TaskDetailLayout
      taskId={taskId}
      typeIcon={RefreshCw}
      typeIconColor="text-sky-500"
      backLabel={back.label}
      backHref={back.href}
      extension={postSaleExtension}
      overviewIssuesFor={overviewIssuesFor}
      hasResultFor={hasResultFor}
    />
  );
}
