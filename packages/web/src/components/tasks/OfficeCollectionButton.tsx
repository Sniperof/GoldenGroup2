import { useState } from 'react';
import { useAuthStore } from '../../hooks/useAuthStore';
import { confirmDialog } from '../../lib/dialogs';
import InstallmentCollectionResultModal from '../../taskTypes/installment_collection/InstallmentCollectionResultModal';

interface CollectionTask {
  id: number | string;
  status: string;
  activeVisit?: { id?: number | string; visitId?: number | string; status: string } | null;
  officeCollection?: { canRecord: boolean };
}

export default function OfficeCollectionButton({ task, onRecorded }: {
  task: CollectionTask;
  onRecorded: () => void;
}) {
  const hasPermission = useAuthStore(state => state.hasPermission('collections.record_office') || state.user?.isSuperAdmin === true);
  const [confirmedVisit, setConfirmedVisit] = useState<{ id: number | null } | null>(null);
  const visit = task.activeVisit;
  const visitId = visit?.status === 'scheduled' ? Number(visit.id ?? visit.visitId) : null;
  const canRecord = hasPermission && task.officeCollection?.canRecord && (
    visit ? visitId != null && Number.isSafeInteger(visitId) && visitId > 0 && ['scheduled', 'waiting_execution'].includes(task.status)
      : ['open', 'needs_follow_up'].includes(task.status)
  );
  if (!canRecord && !confirmedVisit) return null;

  async function open() {
    if (visitId && !await confirmDialog({
      message: `عند تسجيل الدفعة ستُفصل مهمة التحصيل عن الزيارة #${visitId}. متابعة؟`,
    })) return;
    setConfirmedVisit({ id: visitId });
  }

  return <>
    {canRecord && <button type="button" onClick={() => void open()}
      className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-bold text-white">
      تسجيل تحصيل من المكتب
    </button>}
    {confirmedVisit && <InstallmentCollectionResultModal taskId={Number(task.id)} task={task}
      confirmedVisitId={confirmedVisit.id} onClose={() => setConfirmedVisit(null)}
      onSaved={() => {
        setConfirmedVisit(null);
        onRecorded();
      }} />}
  </>;
}
