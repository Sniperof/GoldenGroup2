import { useParams } from 'react-router-dom';
import { ShieldCheck } from '../../components/ui/icons';
import TaskDetailLayout from '../../components/tasks/TaskDetailLayout';
import type { TaskTypeExtension, TaskDetailData } from '../../components/tasks/types';
import { OfficeCardButton, OfficeCardResult, OfficeOfferButton, OfficeOfferResult } from '../../components/tasks/OfficeDeliveryActions';

// Detail page for warranty-services tasks (golden warranty offer / VIP-card
// delivery / reactivation / cancellation). Mirrors PostSaleTaskDetail so the
// group table behaves like every other group: row click → this detail page,
// Results are recorded on the linked field-visit page; the VIP card delivery
// can also be recorded from the office (DEC-027), here only.
const warrantyExtension: TaskTypeExtension = {
  headerActions: ({ task }) => task.officeCard ? <OfficeCardButton task={task} />
    : task.officeOffer ? <OfficeOfferButton task={task} /> : null,
  resultActions: ({ task }) => task.officeCard ? <OfficeCardResult task={task} />
    : task.officeOffer ? <OfficeOfferResult task={task} /> : null,
};

function hasResultFor(data: TaskDetailData): boolean {
  const s = data.task.status;
  return s === 'completed' || s === 'closed' || s === 'cancelled';
}

export default function WarrantyServicesTaskDetail() {
  const { id } = useParams<{ id: string }>();
  const taskId = Number(id);

  return (
    <TaskDetailLayout
      taskId={taskId}
      typeIcon={ShieldCheck}
      typeIconColor="text-violet-500"
      backLabel="مهام خدمات الكفالة"
      backHref="/tasks/group/warranty-services"
      extension={warrantyExtension}
      hasResultFor={hasResultFor}
    />
  );
}
