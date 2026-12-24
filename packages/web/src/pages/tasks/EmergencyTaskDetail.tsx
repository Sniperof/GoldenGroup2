import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { FileText, Zap, Wrench } from '../../components/ui/icons';
import TaskDetailLayout from '../../components/tasks/TaskDetailLayout';
import type { TaskTypeExtension, TaskDetailData } from '../../components/tasks/types';
import EmergencyDetailsTab, { MaintenanceIndicator } from '../../taskTypes/emergency_maintenance/EmergencyDetailsTab';
import TaskFaultsSection from '../../taskTypes/emergency_maintenance/TaskFaultsSection';
import MaintenanceReceiptModal from '../../components/emergency/MaintenanceReceiptModal';
import Button from '../../components/ui/Button';

function overviewIssuesFor(data: TaskDetailData): string[] {
  const { task } = data;
  const issues: string[] = [];
  if (!task.priority)     issues.push('الأولوية غير محددة');
  if (!task.contractId)   issues.push('المهمة غير مرتبطة بعقد');
  if (!task.createdByName) issues.push('منشئ المهمة غير موجود');
  return issues;
}

function hasResultFor(data: TaskDetailData): boolean {
  return Boolean(data.task.em_costs_id || data.task.periodicSupersession);
}

export default function EmergencyTaskDetail() {
  const { id } = useParams<{ id: string }>();
  const taskId = Number(id);
  const [showReceipt, setShowReceipt] = useState(false);

  const emergencyExtension: TaskTypeExtension = {
    typeSections: [
      {
        id: 'maintenance',
        title: 'طلب الصيانة',
        subtitle: 'ما اشتكى منه الزبون وأين وصلت الأعطال',
        render: (data: TaskDetailData) => <EmergencyDetailsTab data={data} />,
      },
    ],
    indicator: (data: TaskDetailData) => <MaintenanceIndicator task={data.task} />,
    resultSections: (data: TaskDetailData) => <TaskFaultsSection task={data.task} />,
    headerActions: (data: TaskDetailData) => hasResultFor(data) && !data.task.hasPostActivationResult && !data.task.hasIssuedReceipts && (
      <Button
        variant="secondary"
        size="sm"
        icon={FileText}
        onClick={() => setShowReceipt(true)}
        className="border-rose-200 text-rose-700 hover:bg-rose-100"
      >
        وصل الصيانة
      </Button>
    ),
  };

  return (
    <>
      <TaskDetailLayout
        taskId={taskId}
        typeIcon={Wrench}
        typeIconColor="text-amber-500"
        backLabel="مهام الصيانة"
        backHref="/tasks/group/maintenance"
        extension={emergencyExtension}
        overviewIssuesFor={overviewIssuesFor}
        hasResultFor={hasResultFor}
      />
      {showReceipt && (
        <MaintenanceReceiptModal
          taskId={taskId}
          isOpen={showReceipt}
          onClose={() => setShowReceipt(false)}
        />
      )}
    </>
  );
}
