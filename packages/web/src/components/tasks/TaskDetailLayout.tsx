import ReceiptDocumentsModal from './ReceiptDocumentsModal';
// The one task detail page for every task type
// (docs/constitution/components/task-detail-page.md §2): the same pattern as
// the device and client profile pages — breadcrumb bar, header card,
// operational strip, then six fixed tabs whose sections are SectionShells.
// The selected tab is kept in the URL (?tab=). A type adds content only
// through its extension: its own overview section, the fourth indicator,
// header actions and result actions.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { LucideIcon } from '../ui/icons';
import {
  AlertCircle, AlertTriangle, Ban, ChevronRight, ClipboardCheck, FileText, History, LayoutDashboard, Loader2,
  MessageSquare, UserRound,
} from '../ui/icons';
import { api } from '../../lib/api';
import { labelOf, canCancelOpenTaskBeforeScheduling, OPEN_TASK_TYPE_LABELS } from '@golden-crm/shared';
import { useAuthStore } from '../../hooks/useAuthStore';
import ClientCardPopup from '../ClientCardPopup';
import Button from '../ui/Button';
import ProfileBreadcrumbBar from '../ui/ProfileBreadcrumbBar';
import ProfileTabsBar from '../ui/ProfileTabsBar';
import CancelOpenTaskModal from './CancelOpenTaskModal';
import FollowUpDateModal from './FollowUpDateModal';
import TaskHeaderCard from './page/TaskHeaderCard';
import TaskOpsStrip from './page/TaskOpsStrip';
import { CreationSection, ScheduleTeamSection, TaskDetailsSection, type PriorityValue } from './page/OverviewSections';
import { SectionShell } from './page/primitives';
import TaskClientTab from './tabs/TaskClientTab';
import TaskContractTab from './tabs/TaskContractTab';
import TaskNotesTab from './tabs/TaskNotesTab';
import TaskLogTab from './tabs/TaskLogTab';
import TaskResultTab from './tabs/TaskResultTab';
import type { TaskTypeExtension, TaskDetailData } from './types';

type TabId = 'overview' | 'result' | 'client' | 'contract' | 'notes' | 'log';

const TABS: Array<{ id: TabId; label: string; icon: LucideIcon }> = [
  { id: 'overview', label: 'نظرة عامة', icon: LayoutDashboard },
  { id: 'result', label: 'التنفيذ والنتيجة', icon: ClipboardCheck },
  { id: 'client', label: 'الزبون', icon: UserRound },
  { id: 'contract', label: 'العقد والجهاز', icon: FileText },
  { id: 'notes', label: 'الملاحظات والتواصل', icon: MessageSquare },
  { id: 'log', label: 'السجل', icon: History },
];

// Old tab ids from links written before the redesign.
const LEGACY_TABS: Record<string, TabId> = { communication: 'notes', offer: 'overview', emergency: 'overview', 'delivery-info': 'overview' };

export interface TaskDetailLayoutProps {
  taskId: number;
  /** Icon shown in the header for this task type */
  typeIcon: LucideIcon;
  /** Color hint for the type icon */
  typeIconColor?: string;
  /** The task group this page belongs to (breadcrumb) */
  backLabel: string;
  backHref: string;
  /** Type-specific content: overview section, fourth indicator, header and result actions */
  extension?: TaskTypeExtension;
  /** Data gaps flagged under the operational strip */
  overviewIssuesFor?: (data: TaskDetailData) => string[];
  /** Whether the result is considered "filled in" */
  hasResultFor?: (data: TaskDetailData) => boolean;
}

export default function TaskDetailLayout({
  taskId,
  typeIcon,
  typeIconColor,
  backLabel,
  backHref,
  extension,
  overviewIssuesFor,
  hasResultFor,
}: TaskDetailLayoutProps) {
  const navigate = useNavigate();
  const [task, setTask] = useState<any>(null);
  const [activity, setActivity] = useState<any[]>([]);
  const [devices, setDevices] = useState<any[]>([]);
  const [calls, setCalls] = useState<any[]>([]);
  const [attempts, setAttempts] = useState<any[]>([]);
  const [preOffers, setPreOffers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clientPopupId, setClientPopupId] = useState<number | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const canEditOpenTasks = useAuthStore(state => state.hasPermission('open_tasks.edit'));

  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('tab') ?? '';
  const activeTab: TabId = TABS.some(t => t.id === requested) ? requested as TabId : LEGACY_TABS[requested] ?? 'overview';
  const selectTab = useCallback((tab: string) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      if (tab === 'overview') next.delete('tab'); else next.set('tab', tab);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const [priorityDraft, setPriorityDraft] = useState<PriorityValue>('');
  const [prioritySaving, setPrioritySaving] = useState(false);
  const [priorityError, setPriorityError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const [taskData, activityData, devicesData, callsData, attemptsData] = await Promise.all([
          api.openTasks.get(taskId),
          api.openTasks.getActivity(taskId).catch(() => [] as any[]),
          api.openTasks.getDevices(taskId).catch(() => [] as any[]),
          api.openTasks.getCalls(taskId).catch(() => [] as any[]),
          api.openTasks.getAttempts(taskId).catch(() => ({ taskStatus: '', attempts: [] })),
        ]);
        if (!active) return;
        setTask(taskData);
        setActivity(activityData);
        setDevices(devicesData);
        setCalls(callsData);
        setAttempts(attemptsData?.attempts ?? []);
        setPreOffers(taskData?.preOffers || taskData?.pre_offers || []);
        setPriorityDraft(taskData?.priority ?? '');
      } catch (err: any) {
        if (!active) return;
        setError(err.message || 'فشل في تحميل بيانات المهمة');
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => { active = false; };
  }, [taskId]);

  const handlePriorityChange = async (next: PriorityValue) => {
    if (!task?.id) return;
    const previous = priorityDraft;
    setPriorityDraft(next);
    setPrioritySaving(true);
    setPriorityError('');
    try {
      const updated = await api.openTasks.update(task.id, { priority: next || null });
      setTask((prev: any) => ({ ...prev, ...updated }));
      setPriorityDraft(updated?.priority ?? next);
    } catch (err: any) {
      setPriorityDraft(previous);
      setPriorityError(err.message || 'فشل في تحديث الأولوية');
    } finally {
      setPrioritySaving(false);
    }
  };

  const handleSubmitNote = async (text: string) => {
    const newEntry = await api.openTasks.addActivity(taskId, { eventType: 'note_added', newValue: text });
    setActivity(prev => [newEntry, ...prev]);
  };

  if (loading) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-slate-500" dir="rtl">
        <Loader2 className="w-8 h-8 animate-spin text-sky-500 mb-3" />
        <p className="text-sm font-medium">جارٍ تحميل بيانات المهمة...</p>
      </div>
    );
  }

  if (error || !task) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-slate-500" dir="rtl">
        <AlertCircle className="w-10 h-10 text-rose-400 mb-3" />
        <p className="text-sm font-medium">{error || 'المهمة غير موجودة'}</p>
        <Button variant="ghost" size="sm" icon={ChevronRight} onClick={() => navigate(backHref)} className="mt-4">
          العودة
        </Button>
      </div>
    );
  }

  const data: TaskDetailData = { task, activity, devices, calls, preOffers };
  const taskType = task.taskType ?? task.task_type;
  const typeLabel = labelOf(OPEN_TASK_TYPE_LABELS, taskType);
  const hasResult = hasResultFor ? hasResultFor(data) : Boolean(task.outcome || task.result);
  const issues = overviewIssuesFor ? overviewIssuesFor(data) : [];
  const canCancelTask = canEditOpenTasks && canCancelOpenTaskBeforeScheduling(task.status, Boolean(task.activeVisit));

  const headerActions: ReactNode[] = [];
  if (task.hasIssuedReceipts) headerActions.push(<Button key="receipts" variant="secondary" size="sm" icon={FileText} onClick={() => setReceiptsOpen(true)}>الوصولات</Button>);
  const typeActions = extension?.headerActions?.(data);
  if (typeActions) headerActions.push(<span key="type" className="contents">{typeActions}</span>);
  if (canCancelTask) {
    headerActions.push(
      <Button key="cancel" variant="danger" size="sm" icon={Ban} onClick={() => setCancelOpen(true)}>إلغاء المهمة</Button>,
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden bg-slate-50" dir="rtl">
      <ProfileBreadcrumbBar
        items={[
          { label: 'المهام' },
          { label: backLabel, onClick: () => navigate(backHref) },
          { label: `${typeLabel} #${task.id}` },
        ]}
      />

      <div className="flex-1 overflow-y-auto custom-scroll">
        <div className="mx-auto max-w-[1600px] space-y-4 px-4 py-6 sm:px-6 lg:px-8">
          <TaskHeaderCard
            task={task}
            typeIcon={typeIcon}
            typeIconColor={typeIconColor}
            actions={headerActions.length > 0 ? headerActions : undefined}
          />

          <TaskOpsStrip task={task} activity={activity} fourth={extension?.indicator?.(data)}
            onEditFollowUp={canEditOpenTasks ? () => setFollowUpOpen(true) : undefined} />

          {issues.length > 0 && (
            <div className="flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
              <div>
                <div className="text-sm font-black text-amber-800">بيانات المهمة تحتاج استكمال</div>
                <div className="mt-1 text-xs leading-relaxed text-amber-700">{issues.join('، ')}.</div>
              </div>
            </div>
          )}

          <div className="sticky top-0 z-30 -mx-4 border-b border-slate-200 bg-white px-4 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
            <ProfileTabsBar tabs={TABS} activeId={activeTab} onChange={selectTab} />
          </div>

          {activeTab === 'overview' && (
            <>
              <TaskDetailsSection
                task={task}
                priority={priorityDraft}
                onPriorityChange={handlePriorityChange}
                prioritySaving={prioritySaving}
                priorityError={priorityError}
                canEdit
              />
              <ScheduleTeamSection task={task} />
              {extension?.typeSections?.map(section => section.bare ? (
                <div key={section.id} id={section.id} className="space-y-4">{section.render(data)}</div>
              ) : (
                <SectionShell key={section.id} id={section.id} title={section.title} subtitle={section.subtitle}>
                  {section.render(data)}
                </SectionShell>
              ))}
              <CreationSection task={task} />
            </>
          )}

          {activeTab === 'result' && (
            <TaskResultTab
              task={task}
              hasResult={hasResult}
              ResultRenderer={extension?.ResultRenderer}
              attempts={attempts}
              rendererProps={{ preOffers }}
              resultActions={extension?.resultActions?.(data)}
              resultSections={extension?.resultSections?.(data)}
            />
          )}

          {activeTab === 'client' && <TaskClientTab task={task} onClientClick={setClientPopupId} />}

          {activeTab === 'contract' && <TaskContractTab task={task} />}

          {activeTab === 'notes' && (
            <TaskNotesTab task={task} calls={calls} activity={activity} onSubmitNote={handleSubmitNote} />
          )}

          {activeTab === 'log' && <TaskLogTab activity={activity} taskType={taskType} />}
        </div>
      </div>

      {receiptsOpen && <ReceiptDocumentsModal source="task" id={taskId} onClose={() => setReceiptsOpen(false)} />}
      {clientPopupId !== null && (
        <ClientCardPopup clientId={clientPopupId} onClose={() => setClientPopupId(null)} />
      )}
      <FollowUpDateModal
        open={followUpOpen}
        task={task}
        onClose={() => setFollowUpOpen(false)}
        onSaved={(updatedTask) => {
          setTask((prev: any) => ({ ...prev, ...updatedTask }));
          setFollowUpOpen(false);
          api.openTasks.getActivity(taskId).then(setActivity).catch(() => {});
        }}
      />
      <CancelOpenTaskModal
        open={cancelOpen}
        task={task}
        onClose={() => setCancelOpen(false)}
        onCancelled={(updatedTask) => {
          setTask(updatedTask);
          setCancelOpen(false);
          api.openTasks.getActivity(taskId).then(setActivity).catch(() => {});
        }}
      />
    </div>
  );
}
