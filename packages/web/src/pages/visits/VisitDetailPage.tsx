import { FIELD_VISIT_STATUS_LABELS, labelOf, OPEN_TASK_TYPE_LABELS } from '@golden-crm/shared';
import { alertDialog, confirmDialog, promptDialog } from '../../lib/dialogs';
import { useEffect, useState, useCallback, type ReactNode } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import BlockingRecordLinks from '../../components/tasks/BlockingRecordLinks';
import {
    ArrowRight, AlertTriangle, CalendarClock, ClipboardCheck, ClipboardList, Droplets, FileText, Flag,
    ListPlus, Loader2, Lock, MapPin, MessageSquare, PencilLine, Phone, Play, RotateCcw, Square,
    Unlock, User, Users, Wrench, X,
} from '../../components/ui/icons';
import Button from '../../components/ui/Button';
import { api } from '../../lib/api';
import { readErrorMessage, writeErrorMessage } from '../../lib/uiErrors';
import type { VisitContractCreationContext } from '../../lib/api';
import VisitSurveyModal from '../../components/fieldVisits/VisitSurveyModal';
import ReferralSheetModal from '../../components/fieldVisits/ReferralSheetModal';
import PullTaskModal from '../../components/fieldVisits/PullTaskModal';
import VisitReasonModal from '../../components/fieldVisits/VisitReasonModal';
import ReassignTeamModal from '../../components/fieldVisits/ReassignTeamModal';
import VisitTaskResultModalHost, {
    hasVisitTaskResultModal,
} from '../../components/fieldVisits/VisitTaskResultModalHost';
import ContextClientCard from '../../components/ContextClientCard';
import type { ClientSnapshotData } from '../../components/ClientSnapshot';
import MaintenanceFinanceBlock from '../../components/fieldVisits/MaintenanceFinanceBlock';
import ReceiptDocumentsModal from '../../components/tasks/ReceiptDocumentsModal';
import CorrectResultButton from '../../components/tasks/CorrectResultButton';
import ResultReasonModal from '../../components/tasks/ResultReasonModal';
import type { ResultReasonInput } from '../../lib/api';
import { useAuthStore } from '../../hooks/useAuthStore';
import { taskDecisionLabel } from '../../lib/taskDecisionLabels';
import {
    ExecutionPanel, Facts, Fold, LinkButton, NextStep, NoteRow, OfferRows, Panel, ResultBadge, StageTrack, Tag,
    TaskCard, TeamPanel, cleanAddress, counted, dayDiff, longDate, moment, money, slotTime, taskIcon, teamLeadName,
    type NextStepView, type Stage, type Tone,
} from './visitDetailParts';

// ── helpers ───────────────────────────────────────────────────────────────────

// DEC-004 D18: 7 canonical states + `closed`.
const STATUS_TONES: Record<string, Tone> = {
    scheduled: 'blue', in_progress: 'blue', ended: 'amber', completed: 'green', closed: 'gray',
    cancelled: 'red', not_completed: 'red',
    postponed_by_company: 'amber', postponed_by_customer: 'amber', needs_reschedule: 'amber',
};
/** The normal path; any other status stops the visit outside it. */
const STAGES = ['scheduled', 'in_progress', 'ended', 'completed', 'closed'];

// VDP §1: who answered the booking call
const ANSWERED_BY_LABELS: Record<string, string> = {
    customer: 'الزبون شخصياً',
    spouse:   'الزوج / الزوجة',
    child:    'الابن / الابنة',
    other:    'شخص آخر',
};

const ORIGIN_LABELS: Record<string, string> = {
    telemarketing:      'تسويق هاتفي',
    expected_followup:  'متابعة متوقعة',
    manual:             'إنشاء يدوي',
    emergency_request:  'طلب طارئ',
    system:             'النظام',
};

// VDP §6: a visit task without a result, by its own status.
const TASK_STATUS_LABELS: Record<string, string> = {
    pending: 'بانتظار التنفيذ', in_progress: 'قيد التنفيذ', completed: 'مكتملة',
    not_completed: 'لم تكتمل', cancelled: 'ملغاة', closed: 'مغلقة',
};

// Reasons stored as fixed codes; the list-driven ones arrive as text (reason_label).
const REASON_LABELS: Record<string, string> = {
    customer_cash_shortage: 'لا يملك المبلغ كاملاً',
    salary_or_income_delay: 'تأخّر الراتب أو الدخل',
    financial_dispute: 'خلاف مالي',
    missing_part_or_accessory: 'قطعة أو ملحق ناقص',
    device_return_after_maintenance: 'إرجاع بعد الصيانة',
    maintenance: 'للصيانة',
    replacement: 'للاستبدال',
    another_customer: 'إلى زبون آخر',
    same_customer_new_address: 'عنوان جديد للزبون نفسه',
};

function decisionTone(decision: string): Tone {
    if (/^(rescheduled?|needs_follow_?up|paid_partial|partially_performed|installation_incomplete|customer_not_available|wrong_address|requires_retrieval)$/.test(decision)) return 'amber';
    if (/refused|failed|cancelled|rejected|unresolved|^not_|device_issue|unsafe/.test(decision)) return 'red';
    if (/_successfully$/.test(decision) || ['device_sold', 'accepted', 'paid_full', 'activated', 'delivered', 'resolved', 'performed'].includes(decision)) return 'green';
    return 'blue';
}

const taskOffers = (task: any): any[] => Array.isArray(task.offers) && task.offers.length > 0
    ? task.offers
    : (Array.isArray(task.preOffers) ? task.preOffers : task.pre_offers ?? []);

type ResultLine = { label: string; tone: Tone };

/** The recorded decision («النتيجة»). */
function resultView(task: any): ResultLine {
    const decision: string | null = task.final_decision ?? null;
    if (!decision) return { label: 'نتيجة بلا قرار نهائي', tone: 'amber' };
    return { label: taskDecisionLabel(decision, task.task_type), tone: decisionTone(decision) };
}

/** What the decision came to («المحصلة»); null when it says the same as the decision. */
function outcomeView(task: any): ResultLine | null {
    const outcome = derivedOutcome(task);
    return outcome && outcome.label !== resultView(task).label ? outcome : null;
}

function derivedOutcome(task: any): ResultLine | null {
    const offers = taskOffers(task);
    const count = (response: string) => offers.filter((offer: any) => offer?.customerResponse === response).length;
    switch (task.final_decision) {
        case 'offer_presented': {
            const accepted = count('accepted');
            const extension = count('extension_requested');
            if (accepted > 0) return { label: accepted === 1 ? 'بيع من عرض مقبول' : `بيع من ${counted(accepted, '', 'عرضين مقبولين', 'عروض مقبولة', 'عرضاً مقبولاً')}`, tone: 'green' };
            if (extension > 0) return { label: extension === 1 ? 'مهلة على عرض' : `مهلة على ${counted(extension, '', 'عرضين', 'عروض', 'عرضاً')}`, tone: 'amber' };
            if (offers.length > 0 && count('rejected') === offers.length) return { label: 'لم يتم البيع', tone: 'red' };
            return { label: offers.length > 0 ? 'عرض بانتظار رد مكتمل' : 'تقديم عرض دون عروض مرتبطة', tone: 'blue' };
        }
        case 'rescheduled':
        case 'reschedule':
        case 'needs_followup':
        case 'needs_follow_up': return { label: 'تحتاج متابعة', tone: 'amber' };
        // Every other decision is its own outcome (sold, cancelled, paid, delivered…).
        default: return null;
    }
}

/** The device-demo tasks of this visit that can become a contract. */
function readContractDemoTasks(context: VisitContractCreationContext): number[] {
    const ids = Array.isArray(context.contractDemoTaskIds) && context.contractDemoTaskIds.length > 0
        ? context.contractDemoTaskIds
        : [context.deviceDemoTask.visitTaskId];
    return ids.map(Number);
}

/** A visit holding several eligible demos lists them; any other refusal means no contract button. */
function readContractContextRefusal(err: any): number[] {
    const payload = err?.payload ?? {};
    return payload.code === 'DEVICE_DEMO_TASK_SELECTION_REQUIRED' && Array.isArray(payload.visitTaskIds)
        ? payload.visitTaskIds.map(Number)
        : [];
}

// ── component ─────────────────────────────────────────────────────────────────

function RevertBlockerMessage({ error, message }: { error: unknown; message: string }) {
    const reply = error as { status?: number; payload?: { references?: unknown } };
    return (
        <div className="space-y-1">
            <p>{message}</p>
            {reply?.status === 409 && <BlockingRecordLinks references={reply.payload?.references} />}
        </div>
    );
}
export default function VisitDetailPage() {
    const { id } = useParams<{ id: string }>();
    const navigate = useNavigate();

    const [visit, setVisit] = useState<any>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [actionLoading, setActionLoading] = useState<string | null>(null);
    // DEF-050: the device-demo tasks that can become a contract (a visit may hold several).
    const [contractDemoTaskIds, setContractDemoTaskIds] = useState<number[]>([]);

    const [surveyOpen, setSurveyOpen] = useState(false);
    const [referralOpen, setReferralOpen] = useState(false);
    const [pullOpen, setPullOpen] = useState(false);
    const [removingTaskId, setRemovingTaskId] = useState<number | null>(null);
    const [resultTask, setResultTask] = useState<any | null>(null);
    const [receiptsTaskId, setReceiptsTaskId] = useState<number | null>(null);
    const [reopening, setReopening] = useState(false);
    const [gpsReasonAction, setGpsReasonAction] = useState<'start' | 'end' | null>(null);
    const [cancelOpen, setCancelOpen] = useState(false);
    const [reassignOpen, setReassignOpen] = useState(false);
    // The phone in the header comes from the client card, so it follows the card's own access rule.
    const [clientCard, setClientCard] = useState<ClientSnapshotData | null>(null);
    const hasPermission = useAuthStore((s) => s.hasPermission);
    const canCreateComplaint = hasPermission('complaints.create_internal')
        && hasPermission('clients.view_list')
        && (hasPermission('clients.visits.view') || hasPermission('field_visits.view'));
    const canReopen = hasPermission('field_visits.reopen_closed');
    const canRecordResults = hasPermission('tasks.results.record');
    // The receipts endpoint needs this key.
    const canViewReceipts = hasPermission('open_tasks.view');

    const visitId = Number(id);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const [data, demoTaskIds] = await Promise.all([
                api.fieldVisits.get(visitId),
                hasPermission('contracts.create')
                    ? api.contracts.getCreationContextForVisit(visitId)
                        .then(readContractDemoTasks, readContractContextRefusal)
                    : Promise.resolve([] as number[]),
            ]);
            setVisit(data);
            setContractDemoTaskIds(demoTaskIds);
        } catch (err: any) {
            setError(err?.message ?? 'تعذّر تحميل الزيارة');
            setContractDemoTaskIds([]);
        } finally {
            setLoading(false);
        }
    }, [visitId, hasPermission]);

    useEffect(() => { load(); }, [load]);

    // GPS capture helper
    const captureGps = (): Promise<{ lat: number; lng: number; accuracy: number } | null> =>
        new Promise(resolve => {
            if (!navigator.geolocation) { resolve(null); return; }
            navigator.geolocation.getCurrentPosition(
                pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
                () => resolve(null),
                { timeout: 30000, maximumAge: 30000, enableHighAccuracy: true },
            );
        });

    const handleStart = async () => {
        setActionLoading('start');
        try {
            const gps = await captureGps();
            if (!gps) {
                setGpsReasonAction('start');
                return;
            }
            await api.fieldVisits.start(visitId, gps);
            await load();
        } catch (err: any) {
            void alertDialog(err?.message ?? 'فشل في تسجيل بداية الزيارة');
        } finally { setActionLoading(null); }
    };

    const handleEnd = async () => {
        setActionLoading('end');
        try {
            const gps = await captureGps();
            if (!gps) {
                setGpsReasonAction('end');
                return;
            }
            await api.fieldVisits.end(visitId, gps);
            await load();
        } catch (err: any) {
            void alertDialog(err?.message ?? 'فشل في تسجيل نهاية الزيارة');
        } finally { setActionLoading(null); }
    };

    const handleClose = async () => {
        if (!await confirmDialog('تأكيد إقفال الزيارة وكل مهامها؟ بعد الإقفال ستحتاج صلاحية فتح الزيارة للتعديل.')) return;
        setActionLoading('close');
        try {
            await api.fieldVisits.close(visitId);
            await load();
        } catch (err: any) {
            void alertDialog(err?.message ?? 'فشل في إقفال الزيارة');
        } finally { setActionLoading(null); }
    };

    // DEC-023: undo this task's result (and what it did), then enter it again.
    const [revertTarget, setRevertTarget] = useState<{ task: any; message: string } | null>(null);
    const [revertError, setRevertError] = useState<ReactNode>('');
    const [revertPreviewError, setRevertPreviewError] = useState<{ visitId: number; taskId: number; message: ReactNode } | null>(null);
    // Owner decision 2026-12-03: until the maintenance revert exists, its result is
    // saved again after completion by the results editor, with a reason chosen first.
    const [editReasonTask, setEditReasonTask] = useState<any | null>(null);
    const [resultEditReason, setResultEditReason] = useState<ResultReasonInput | null>(null);

    const handleRevert = async (task: any) => {
        // D1/D2: show the chain the system will revert, newest first.
        setRevertPreviewError(null);
        let chain: Array<{ label: string | null; taskType: string; reversedPaidSyp?: number }> = [];
        try { chain = (await api.fieldVisits.revertChain(visitId, Number(task.id))).chain; }
        catch (error) {
            setRevertPreviewError({
                visitId,
                taskId: Number(task.id),
                message: <RevertBlockerMessage error={error} message={readErrorMessage(error, 'تعذّر التحقق من إمكانية التراجع.')} />,
            });
            return;
        }
        const chainText = chain.length > 1
            ? `سيتراجع النظام بالترتيب: ${chain.map(link => link.label?.trim() || 'نوع مهمة غير محدد').join(' ← ')}. `
            : '';
        const reversedPaid = chain.reduce((sum, link) => sum + Number(link.reversedPaidSyp ?? 0), 0);
        const paidText = reversedPaid > 0
            ? ` في هذه النتيجة دفعة صيانة بقيمة ${reversedPaid.toLocaleString('en-US')} ل.س: سيعكسها النظام بقيد معاكس في كشف حساب الزبون ويلغي إيصالها. هذا تصحيح للسجل فقط، ولا يعني إعادة المبلغ للزبون. سجّل الدفعة الصحيحة عند إعادة إدخال النتيجة.`
            : '';
        // The reason is chosen from its list (migr 521) in a window that shows the chain.
        setRevertError('');
        setRevertTarget({
            task,
            message: `${chainText}سيعكس النظام كل ما فعلته ${chain.length > 1 ? 'هذه النتائج' : 'هذه النتيجة'}، وتبقى المهام الموجودة قبل الزيارة فيها بانتظار نتيجة جديدة، والمهام التي أنشأتها النتائج تُلغى. النتائج القديمة تبقى في السجل.${paidText}`,
        });
    };

    const confirmRevert = async (reason: ResultReasonInput) => {
        if (!revertTarget) return;
        const task = revertTarget.task;
        setActionLoading(`revert-${task.id}`);
        setRevertError('');
        try {
            await api.fieldVisits.revertTaskResult(visitId, Number(task.id), reason);
            setRevertTarget(null);
            await load();
        } catch (err: any) {
            setRevertError(<RevertBlockerMessage error={err} message={writeErrorMessage(err, 'تعذّر التراجع عن النتيجة.', 'تعذّر التأكد من التراجع عن النتيجة. تحقق من سجل المهمة قبل إعادة المحاولة.')} />);
        } finally { setActionLoading(null); }
    };

    const handleFinishEdit = async () => {
        setActionLoading('finish-edit');
        try {
            await api.fieldVisits.finishEditSession(visitId);
            await load();
        } catch (err: any) {
            void alertDialog(err?.message ?? 'فشل إنهاء التعديل');
        } finally { setActionLoading(null); }
    };

    // DEC-010 D-PB8: undo a pulled task (pulled + still pending only).
    const handleRemovePulled = async (visitTaskId: number) => {
        if (!await confirmDialog({ message: 'إلغاء سحب هذه المهمة؟ ستعود لقائمة انتظار الزبون.', tone: 'danger' })) return;
        setRemovingTaskId(visitTaskId);
        try {
            await api.fieldVisits.removePulledTask(visitId, visitTaskId);
            await load();
        } catch (err: any) {
            void alertDialog(err?.message ?? 'فشل إلغاء سحب المهمة');
        } finally { setRemovingTaskId(null); }
    };

    const handleReopen = async () => {
        const reason = await promptDialog({ message: 'سبب فتح الزيارة المُقفلة:' });
        if (!reason || !reason.trim()) return;
        setReopening(true);
        try { await api.fieldVisits.reopen(visitId, reason.trim()); await load(); }
        catch (e: any) { void alertDialog(e?.message ?? 'فشل الفتح'); }
        finally { setReopening(false); }
    };

    if (loading) {
        return (
            <div className="h-full flex items-center justify-center">
                <Loader2 className="w-8 h-8 animate-spin text-sky-600" />
            </div>
        );
    }

    if (error || !visit) {
        return (
            <div className="h-full flex flex-col items-center justify-center gap-3 text-slate-500">
                <AlertTriangle className="w-10 h-10 text-amber-500" />
                <p>{error ?? 'الزيارة غير موجودة'}</p>
                <button onClick={() => navigate(-1)} className="text-sm text-sky-600 hover:underline">عودة</button>
            </div>
        );
    }

    const statusLabel = labelOf(FIELD_VISIT_STATUS_LABELS, visit.status);
    const geo = visit.geo;
    const tasks: any[] = visit.tasks ?? [];
    const station: any[] = visit.station ?? [];
    const team = visit.team ?? {};
    const sheet = visit.referralSheet;
    const survey = visit.survey;
    const surveyDone = Boolean(survey && (survey.is_skipped || survey.filled_at));
    const gps = visit.client_gps;

    // The server says it for this visit: the scope may be the user's own team only.
    const canExecute = hasPermission('field_visits.edit') && visit.canExecute !== false;
    const canStart = canExecute && visit.status === 'scheduled';
    const canCancel = canExecute && visit.status === 'scheduled';
    const canEnd = canExecute && visit.status === 'in_progress';
    const canManageReferral = canExecute && (visit.status === 'in_progress' || visit.status === 'ended');
    // Mirrors the POST /field-visits/:id/close guard: at least one task, and
    // every task has a result with a final decision (a bare result isn't enough).
    // A task released by a revert (cancelled, no result) left the visit (DEC-023 D4).
    const documentedTasks = tasks.filter((t: any) => !(t.status === 'cancelled' && t.result_id == null));
    const allTasksHaveFinalDecision = documentedTasks.length > 0
        && documentedTasks.every((t: any) => t.result_id != null && t.final_decision != null);
    // DEC-023: result edit (revert + re-entry) on a completed visit, within its window.
    const resultEdit = visit.resultEdit ?? null;
    const canEditVisitResults = Boolean(resultEdit?.allowed && resultEdit?.open);
    // Past the window an open session can still be completed, never extended (D8).
    const canCompleteSession = Boolean(resultEdit?.allowed && (resultEdit?.open || resultEdit?.sessionOpen));
    const windowOver = Boolean(resultEdit?.sessionOpen && !resultEdit?.open);
    const inEditSession = resultEdit?.editSessionId != null;
    const revertibleTypes: string[] = resultEdit?.revertibleTaskTypes ?? [];
    const canCloseVisit = canExecute && visit.status === 'completed' && allTasksHaveFinalDecision && !inEditSession;

    // VDP §4 (term fixed 2026-10-11): after a change, the replacement crew —
    // «الفريق الرديف» — is the one responsible; the original is kept for reference.
    const reassigned = team.reassigned;
    const currentTeam = reassigned ?? team.original;
    const replacedTeam = reassigned ? team.original : null;
    const teamChanges: any[] = Array.isArray(team.changes) ? team.changes : [];
    const canReassignTeam = hasPermission('field_visits.reassign_team') && visit.status === 'scheduled';

    const recordable = visit.status === 'in_progress' || visit.status === 'ended';
    const canRecord = recordable && canRecordResults;
    const canRedoResults = canCompleteSession && inEditSession;
    const canPull = (canExecute && visit.status === 'in_progress') || canRedoResults;
    const gpsHref = gps?.lat && gps?.lng ? `https://www.google.com/maps?q=${gps.lat},${gps.lng}` : null;
    const address = cleanAddress(visit.visit_address_text ?? visit.client_detailed_address);
    const leadName = teamLeadName(currentTeam);
    const phone = clientCard?.primaryMobile || clientCard?.contacts?.find(contact => contact.isPrimary)?.number || null;

    const isDocumented = (t: any) => t.result_id != null && t.final_decision != null;
    const pendingTasks = documentedTasks.filter((t: any) => !isDocumented(t));
    const taskTitle = (task: any) => `${task.arabic_label?.trim() || labelOf(OPEN_TASK_TYPE_LABELS, task.task_type) || 'نوع مهمة غير محدد'}${task.sequence_no > 1 && tasks.filter((t: any) => t.task_type === task.task_type).length > 1 ? ` #${task.sequence_no}` : ''}`;
    /** This user can enter the task's result now. */
    const awaitsEntry = (t: any) => t.result_id == null && t.status !== 'cancelled'
        && hasVisitTaskResultModal(t.task_type) && (canRecord || canRedoResults);
    // The page's main button opens the first of them.
    const nextTask = pendingTasks.find(awaitsEntry) ?? null;

    const stageHints: Record<string, string | null> = {
        scheduled: visit.appointment_booked_at ? `حُجزت ${moment(visit.appointment_booked_at)}` : null,
        in_progress: moment(geo?.actual_start_time),
        ended: moment(geo?.actual_end_time),
        completed: moment(visit.completed_at),
        closed: moment(visit.closed_at),
    };
    const stageIndex = STAGES.indexOf(visit.status);
    const stages: Stage[] = stageIndex >= 0
        ? STAGES.map((key, index) => ({
            key, label: labelOf(FIELD_VISIT_STATUS_LABELS, key), hint: index <= stageIndex ? stageHints[key] : null,
            state: index < stageIndex || visit.status === 'closed' ? 'done' : index === stageIndex ? 'current' : 'next',
        }))
        : [
            { key: 'scheduled', label: labelOf(FIELD_VISIT_STATUS_LABELS, 'scheduled'), hint: stageHints.scheduled, state: 'done' },
            { key: visit.status, label: statusLabel, state: 'stopped' },
        ];

    const resultCount = (n: number) => counted(n, 'نتيجة مهمة واحدة', 'نتيجتا مهمتين', 'نتائج مهام', 'نتيجة مهمة');
    const recordButton = nextTask && (
        <Button icon={PencilLine} onClick={() => setResultTask(nextTask)}>سجّل نتيجة: {taskTitle(nextTask)}</Button>
    );
    const surveyButton = (primary: boolean) => (
        <Button variant={primary ? 'primary' : 'secondary'} icon={ClipboardCheck} onClick={() => setSurveyOpen(true)}>الاستبيان</Button>
    );

    function nextStep(): NextStepView | null {
        const checks = [
            ...(documentedTasks.length > 0 ? [{
                label: `نتائج المهام ${documentedTasks.length - pendingTasks.length} من ${documentedTasks.length}`,
                done: pendingTasks.length === 0,
            }] : []),
            { label: survey?.is_skipped ? 'الاستبيان (تم تخطّيه)' : 'الاستبيان', done: surveyDone },
        ];

        // DEC-023 D6: edit mode comes before the visit's own status.
        if (inEditSession) {
            return {
                tone: 'amber', kicker: 'الزيارة في وضع التعديل',
                title: pendingTasks.length > 0 ? `بقي إعادة إدخال ${counted(pendingTasks.length, 'نتيجة مهمة واحدة', 'نتيجتي مهمتين', 'نتائج مهام', 'نتيجة مهمة')}` : 'كل النتائج مسجّلة، أنهِ التعديل',
                text: windowOver
                    ? 'انتهت المهلة: أكمل هذه الجلسة فقط، ولا يمكن تراجع جديد.'
                    : resultEdit?.windowEndsAt ? `تنتهي المهلة ${moment(resultEdit.windowEndsAt)}.` : undefined,
                checks: checks.slice(0, documentedTasks.length > 0 ? 1 : 0),
                actions: <>
                    {recordButton}
                    {canCompleteSession && (
                        <Button variant={pendingTasks.length > 0 ? 'secondary' : 'primary'} onClick={handleFinishEdit}
                            loading={actionLoading === 'finish-edit'}>إنهاء التعديل</Button>
                    )}
                </>,
            };
        }

        switch (visit.status) {
            case 'scheduled': {
                const late = visit.scheduled_date ? dayDiff(new Date(), visit.scheduled_date) : null;
                const distance = late == null ? '' : counted(Math.abs(late), 'يوم واحد', 'يومين', 'أيام', 'يوماً');
                return {
                    tone: late != null && late > 0 ? 'amber' : 'blue', kicker: 'الخطوة التالية',
                    title: late == null ? 'لم تبدأ الزيارة بعد'
                        : late > 0 ? `مضى موعدها قبل ${distance} ولم تبدأ`
                            : late === 0 ? 'موعدها اليوم' : `موعدها بعد ${distance}`,
                    text: late != null && late > 0
                        ? 'ابدأها إن كان الفريق عند الزبون، أو ألغِها لتعود مهامها إلى قائمة الانتظار.'
                        : 'يبدؤها الفريق عند وصوله إلى الزبون.',
                    actions: <>
                        {canStart && <Button icon={Play} onClick={handleStart} loading={actionLoading === 'start'}>بدء الزيارة</Button>}
                        {canCancel && <Button variant="secondary" icon={X} className="!text-rose-700" onClick={() => setCancelOpen(true)}
                            loading={actionLoading === 'cancel'}>إلغاء الزيارة</Button>}
                    </>,
                };
            }
            case 'in_progress':
                return {
                    tone: 'blue', kicker: 'الخطوة التالية',
                    title: pendingTasks.length > 0 ? `بقيت ${resultCount(pendingTasks.length)}` : documentedTasks.length > 0 ? 'كل النتائج مسجّلة، أنهِ الزيارة' : 'أنهِ الزيارة عند المغادرة',
                    text: pendingTasks.length > 0 ? 'سجّل النتائج أثناء الزيارة، ثم أنهِها عند المغادرة.'
                        : surveyDone ? 'تكتمل الزيارة تلقائياً بعد إنهائها.' : 'وبعدها يبقى الاستبيان لتكتمل.',
                    checks: [...checks, { label: 'إنهاء الزيارة', done: false }],
                    actions: <>
                        {recordButton}
                        {canEnd && <Button variant={recordButton ? 'secondary' : 'primary'} icon={Square} onClick={handleEnd}
                            loading={actionLoading === 'end'}>إنهاء الزيارة</Button>}
                    </>,
                };
            case 'ended': {
                const missing = [
                    pendingTasks.length > 0 ? resultCount(pendingTasks.length) : null,
                    surveyDone ? null : 'الاستبيان',
                ].filter(Boolean);
                return {
                    tone: 'amber', kicker: 'بقي لتكتمل الزيارة',
                    title: missing.join(' و') || 'كل المطلوب مسجّل',
                    text: missing.length > 0 ? 'تكتمل الزيارة تلقائياً عند تسجيل ما بقي.' : undefined,
                    checks,
                    actions: <>{recordButton}{!surveyDone && canManageReferral && surveyButton(!recordButton)}</>,
                };
            }
            case 'completed':
                return {
                    tone: canCloseVisit ? 'blue' : 'quiet', kicker: canCloseVisit ? 'الخطوة التالية' : 'لا شيء مطلوب منك',
                    title: canCloseVisit ? 'الزيارة مكتملة وجاهزة للإقفال' : 'الزيارة مكتملة',
                    text: !allTasksHaveFinalDecision ? 'لا يمكن إقفالها قبل أن يكون لكل مهمة نتيجة نهائية.'
                        : canEditVisitResults && resultEdit?.windowEndsAt ? `يمكن تعديل النتائج حتى ${moment(resultEdit.windowEndsAt)}.`
                            : canCloseVisit ? 'بعد الإقفال لا تُعدَّل إلا بصلاحية فتح الزيارة.' : undefined,
                    checks,
                    actions: canCloseVisit
                        ? <Button icon={Lock} onClick={handleClose} loading={actionLoading === 'close'}>إقفال الزيارة</Button> : undefined,
                };
            case 'closed':
                return {
                    tone: 'quiet', kicker: 'لا شيء مطلوب', title: 'الزيارة مغلقة',
                    text: visit.closed_at ? `أُقفلت ${moment(visit.closed_at)}.` : undefined,
                    checks,
                    actions: canReopen
                        ? <Button variant="secondary" icon={Unlock} onClick={handleReopen} loading={reopening}>فتح الزيارة</Button> : undefined,
                };
            case 'cancelled':
                return {
                    tone: 'red', kicker: 'سبب الإلغاء', title: visit.cancellation_reason_label || 'غير مسجّل',
                    text: visit.cancellation_notes || undefined,
                };
            default:
                return null;
        }
    }

    function renderTask(task: any) {
        const hasResult = task.result_id != null;
        const cancelled = task.status === 'cancelled' && !hasResult;
        // DEC-004 D15: results may be recorded while the visit is `in_progress` and stay
        // editable after it is `ended`; the visit completes once the last one + survey are in.
        // The server records a result only with tasks.results.record (2026-11-04).
        const canOpenResultModal = hasVisitTaskResultModal(task.task_type);
        const awaitsResult = recordable && !hasResult && !cancelled;
        const canRecordTask = canRecord && awaitsResult && canOpenResultModal;
        const revertible = revertibleTypes.includes(task.task_type);
        // A revertible result is corrected only by reverting it (DEC-023 §3).
        // Not revertible yet: the editor saves it again, inside the window.
        const canEditResult = canEditVisitResults && visit.status === 'completed' && hasResult && canOpenResultModal && !revertible;
        const canRevert = canEditVisitResults && hasResult && revertible;
        // DEC-023 D4: a reverted task waits for its new result in the same visit.
        const canRedo = canRedoResults && !hasResult && !cancelled && canOpenResultModal;
        const canUnpull = canPull && task.added_via === 'pull' && !hasResult && !cancelled;
        const actionable = canRecordTask || canRedo;
        const result = hasResult ? resultView(task) : null;
        const outcome = hasResult ? outcomeView(task) : null;
        const reason = hasResult ? labelOf(REASON_LABELS, REASON_LABELS[task.reason_label] ?? task.reason_label ?? task.reason_code) : null;
        const finance = task.maintenanceFinance;
        const unpaid = finance ? Math.max(finance.attempt.charge - finance.attempt.paid, 0) : 0;
        const offers = taskOffers(task);
        const due = task.usdDue ? task.usdDue.dueTodaySyp : task.expectedAmountSyp;
        const meta = [
            task.contract_number && `عقد ${task.contract_number}`,
            task.device_model_name,
            task.device_serial_number && `جهاز ${task.device_serial_number}`,
            due != null && !hasResult && `المطلوب ${money(Number(due))}`,
        ].filter(Boolean).join('، ') || (task.task_family === 'marketing' ? 'تسويق' : 'خدمة');

        const side = result ? (
            <ResultBadge tone={result.tone} label={result.label} outcome={outcome}
                detail={[reason && `السبب: ${reason}`, moment(task.closed_at)].filter(Boolean).join('، ')} />
        ) : canRecordTask ? (
            <Button size="sm" variant="secondary" icon={PencilLine} onClick={() => setResultTask(task)}>تسجيل النتيجة</Button>
        ) : canRedo ? (
            <Button size="sm" variant="secondary" icon={PencilLine} onClick={() => setResultTask(task)}>إعادة إدخال النتيجة</Button>
        ) : cancelled ? (
            <Tag tone="red">{visit.status === 'cancelled' ? 'أُلغيت مع الزيارة' : 'ملغاة'}</Tag>
        ) : awaitsResult ? (
            <span className="text-xs text-slate-500">{canRecordResults ? 'تسجيل نتيجة هذا النوع غير متاح بعد' : 'لا تملك صلاحية تسجيل النتيجة'}</span>
        ) : visit.status === 'scheduled' ? <Tag>تنتظر بدء الزيارة</Tag>
            : visit.status === 'completed' ? <Tag tone="amber">بانتظار إعادة إدخال النتيجة</Tag>
                : <Tag>{TASK_STATUS_LABELS[task.status] ?? 'حالة غير محددة'}</Tag>;

        const canCreateContract = contractDemoTaskIds.includes(Number(task.id));
        const hasReceipts = canViewReceipts && task.hasIssuedReceipts && task.source_open_task_id != null;
        const hasActions = hasReceipts || canCreateContract || canEditResult || canRevert || canUnpull;

        return (
            <TaskCard key={task.id} icon={taskIcon(task.task_type)} title={taskTitle(task)} meta={meta} side={side}
                tone={outcome?.tone ?? result?.tone ?? (cancelled ? 'red' : actionable ? 'blue' : 'gray')} highlighted={actionable}
                badge={task.added_via === 'pull' ? <Tag>أُضيفت أثناء الزيارة</Tag> : undefined}>
                {task.closing_notes && (
                    <p className="whitespace-pre-wrap rounded-xl bg-slate-50 px-3.5 py-2 text-sm text-slate-600 [overflow-wrap:anywhere]">{task.closing_notes}</p>
                )}
                {offers.length > 0 && <OfferRows offers={offers} />}
                {finance && (
                    <Fold icon={Wrench} defaultOpen
                        title={`القطع والمبالغ، مدفوع ${money(finance.attempt.paid)}${unpaid > 0 ? ` و${finance.paymentType === 'installment' ? 'مقسّط' : 'باقٍ'} ${money(unpaid)}` : ''}`}>
                        <MaintenanceFinanceBlock finance={finance} />
                    </Fold>
                )}
                {/* DEC-023 D5: reverted results stay visible, never deleted. */}
                {task.revertedResults?.length > 0 && (
                    <Fold icon={RotateCcw} title={`نتائج متراجَع عنها (${task.revertedResults.length})`}>
                        <ul className="space-y-1.5 text-xs text-slate-500">
                            {task.revertedResults.map((old: any) => (
                                <li key={old.id}>
                                    <span className="font-semibold line-through">{taskDecisionLabel(old.finalDecision, task.task_type)}</span>
                                    {'، '}تراجع {old.revertedBy ?? 'مستخدم غير معروف'} {moment(old.revertedAt)}
                                    {old.operationId != null && `، عملية #${old.operationId}`}
                                    {old.reason && `، السبب: ${old.reason}`}
                                </li>
                            ))}
                        </ul>
                    </Fold>
                )}
                {hasActions && (
                    <div className="flex flex-wrap items-center gap-2">
                        {canCreateContract && (
                            <Button size="sm" icon={FileText}
                                onClick={() => navigate(`/contracts/new?visitId=${visit.id}&visitTaskId=${task.id}`)}>إنشاء عقد للزبون</Button>
                        )}
                        {hasReceipts && (
                            <Button size="sm" variant="secondary" icon={FileText}
                                onClick={() => setReceiptsTaskId(Number(task.source_open_task_id))}>الوصولات</Button>
                        )}
                        {canEditResult && (
                            <Button size="sm" variant="secondary" icon={PencilLine} onClick={() => setEditReasonTask(task)}>تعديل النتيجة</Button>
                        )}
                        {/* D17: same permission and window as the revert, no edit mode. */}
                        {canRevert && task.source_open_task_id != null && (
                            <CorrectResultButton openTaskId={Number(task.source_open_task_id)} className="!rounded-full"
                                resultId={Number(task.result_id)} onDone={() => void load()} />
                        )}
                        {canRevert && (
                            <Button size="sm" variant="secondary" icon={RotateCcw} className="!text-amber-800" onClick={() => handleRevert(task)}
                                loading={actionLoading === `revert-${task.id}`}>تراجع من هنا</Button>
                        )}
                        {canRevert && revertPreviewError?.visitId === visitId && revertPreviewError.taskId === Number(task.id) && (
                            <div role="alert" className="w-full text-xs text-rose-700">{revertPreviewError.message}</div>
                        )}
                        {/* DEC-010 D-PB8: undo a pulled, still-pending task */}
                        {canUnpull && (
                            <Button size="sm" variant="secondary" icon={X} className="!text-rose-700" onClick={() => handleRemovePulled(task.id)}
                                loading={removingTaskId === task.id}>إلغاء السحب</Button>
                        )}
                    </div>
                )}
            </TaskCard>
        );
    }

    const step = nextStep();
    const executed = Boolean(geo?.actual_start_time);
    const executionPanel = executed && (
        <Panel icon={Flag} title="التنفيذ الفعلي"><ExecutionPanel geo={geo} scheduledDate={visit.scheduled_date} /></Panel>
    );
    const showDocuments = canManageReferral || Boolean(survey) || Boolean(sheet);

    return (
        <div className="custom-scroll h-full overflow-y-auto bg-slate-50/40">
            <div className="mx-auto max-w-7xl space-y-4 p-4 sm:p-6">

                {/* ── Who, when, where, and how far the visit got ── */}
                <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
                    <div className="flex flex-wrap items-center gap-4 bg-gradient-to-l from-sky-50 to-white px-5 py-4">
                        <button type="button" onClick={() => navigate(-1)} aria-label="رجوع"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 hover:bg-slate-50">
                            <ArrowRight className="h-4 w-4" />
                        </button>
                        <span className="hidden h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-sky-500 text-white sm:flex"><User className="h-6 w-6" /></span>
                        <div className="min-w-[13rem] flex-1">
                            <h1 className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xl font-bold text-slate-800">
                                {visit.client_name ?? 'زيارة ميدانية'}
                                <Tag tone={STATUS_TONES[visit.status] ?? 'gray'}>{statusLabel}</Tag>
                                <span className="text-xs font-normal text-slate-500">زيارة <span dir="ltr">#{visit.id}</span></span>
                            </h1>
                            <ul className="mt-1 flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-600">
                                {visit.scheduled_date && (
                                    <li className="inline-flex items-center gap-1.5"><CalendarClock className="h-4 w-4 text-sky-500" />
                                        {[longDate(visit.scheduled_date), slotTime(visit.scheduled_time)].filter(Boolean).join('، ')}</li>
                                )}
                                {station.length > 0 && (
                                    <li className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4 text-sky-500" />{station[station.length - 1].name}</li>
                                )}
                                {leadName && <li className="inline-flex items-center gap-1.5"><Users className="h-4 w-4 text-sky-500" />فريق {leadName}</li>}
                            </ul>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            {phone && (
                                <a href={`tel:${phone}`} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-slate-200 bg-white px-4 text-sm font-bold text-slate-700 hover:bg-slate-50">
                                    <Phone className="h-3.5 w-3.5" />اتصال
                                </a>
                            )}
                            {visit.clientSnapshot && (
                                <Button size="sm" variant="secondary" icon={User}
                                    onClick={() => document.getElementById('visit-client')?.scrollIntoView({
                                        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
                                    })}>بيانات الزبون</Button>
                            )}
                            {canCreateComplaint && (
                                <Button size="sm" variant="secondary" icon={AlertTriangle}
                                    onClick={() => navigate(`/complaints/new?visitId=${visit.id}`)}>تسجيل شكوى</Button>
                            )}
                        </div>
                    </div>
                    <StageTrack stages={stages} />
                </section>

                {step && <NextStep {...step} />}

                <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
                    <div className="min-w-0 space-y-4">
                        {/* The team reads these before it starts, so they come before the tasks. */}
                        <Panel icon={MessageSquare} title="الملاحظات" action={(
                            <span className="inline-flex items-center gap-1.5 text-xs text-slate-600">
                                <Droplets className="h-4 w-4 text-sky-500" />مصدر المياه: <b className="text-slate-800">{visit.client_water_source || 'غير محدد'}</b>
                            </span>
                        )}>
                            <div className="-my-2">
                                <NoteRow label={<>ملاحظات التيليماركتر{visit.telemarketer_name && <b className="text-slate-800"> {visit.telemarketer_name}</b>}</>}
                                    value={visit.telemarketer_notes} empty="لا توجد ملاحظات" />
                                <NoteRow label="تعليمات للفريق الميداني" value={visit.field_instructions} empty="لا توجد تعليمات" />
                                {/* Display only (decision 2026-12-22): shown when there is text. */}
                                <NoteRow label="ملاحظات الفريق الميداني" value={visit.field_notes} />
                            </div>
                        </Panel>

                        {visit.status !== 'in_progress' && executionPanel}

                        <Panel icon={ClipboardList} title="مهام الزيارة" hint={tasks.length} flush
                            // DEC-023 D4/D6: in edit mode the editor pulls the task a re-entered result created.
                            action={canPull ? <LinkButton onClick={() => setPullOpen(true)}>سحب مهمة إلى الزيارة</LinkButton> : undefined}>
                            {tasks.length === 0
                                ? <p className="py-6 text-center text-sm text-slate-500">لا توجد مهام مرتبطة بهذه الزيارة</p>
                                : [...tasks].sort((a, b) => Number(awaitsEntry(b)) - Number(awaitsEntry(a))).map(renderTask)}
                        </Panel>

                        {showDocuments && (
                            <Panel icon={ClipboardCheck} title="الاستبيان ولائحة الأسماء" flush>
                                <div className="flex flex-wrap items-center gap-3 px-5 py-3">
                                    <div className="min-w-[9rem] flex-1">
                                        <p className="text-sm font-bold text-slate-800">الاستبيان</p>
                                        <p className="text-xs text-slate-500">
                                            {survey?.is_skipped ? `تم تخطّيه${survey.skip_reason ? `: ${survey.skip_reason}` : ''}`
                                                : surveyDone ? `مُعبّأ${survey.filled_by_name ? ` بواسطة ${survey.filled_by_name}` : ''}`
                                                    : 'لم يُعبّأ بعد، وهو لازم لاكتمال الزيارة'}
                                        </p>
                                    </div>
                                    {canManageReferral && (
                                        <Button size="sm" variant="secondary" onClick={() => setSurveyOpen(true)}>{surveyDone ? 'تعديل' : 'تعبئة'}</Button>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 px-5 py-3">
                                    <div className="min-w-[9rem] flex-1">
                                        <p className="text-sm font-bold text-slate-800">لائحة الأسماء المقترحة</p>
                                        <p className="text-xs text-slate-500">
                                            {sheet ? `أُدخل ${Number(sheet.total_candidates ?? 0)} من ${Number(sheet.target_candidates ?? 0)}، لائحة رقم ${sheet.id}`
                                                : canManageReferral ? 'اختيارية، لم يُضف شيء بعد' : 'لم تُنشأ لائحة لهذه الزيارة'}
                                        </p>
                                    </div>
                                    {/* The count is fixed from the first name entered (the server refuses too). */}
                                    {canManageReferral && !(Number(sheet?.total_candidates ?? 0) > 0) && (
                                        <Button size="sm" variant="secondary" icon={ListPlus} onClick={() => setReferralOpen(true)}>{sheet ? 'تعديل' : 'إضافة'}</Button>
                                    )}
                                </div>
                            </Panel>
                        )}

                        {visit.status === 'in_progress' && executionPanel}

                        {/* The full client card, not a shortened one (decision 2026-12-22). */}
                        <Panel id="visit-client" icon={User} title="بيانات الزبون" flush
                            action={visit.client_id && hasPermission('clients.view')
                                ? <LinkButton onClick={() => navigate(`/clients/${visit.client_id}`)}>فتح الملف</LinkButton> : undefined}>
                            <div className="[&>section]:rounded-none [&>section]:border-0 [&>section]:shadow-none">
                                {visit.clientSnapshot
                                    ? <ContextClientCard path={`/field-visits/${visit.id}`} onLoaded={setClientCard} />
                                    : <p className="py-6 text-center text-sm text-slate-500">لا تتوفر بيانات الزبون</p>}
                            </div>
                        </Panel>
                    </div>

                    <aside aria-label="معلومات الزيارة" className="min-w-0 space-y-4">
                        <Panel icon={MapPin} title="مكان الزيارة">
                            <p className="text-xs leading-6 text-slate-500">{station.map((s: any) => s.name).join(' ‹ ') || 'لم تُحدَّد المحطة بعد'}</p>
                            <p className="mt-1 text-sm font-semibold leading-6 text-slate-800 [overflow-wrap:anywhere]">{address ?? 'لا يوجد عنوان تفصيلي'}</p>
                            {/* Client-address decision 5: a finished visit shows the address saved at booking. */}
                            {visit.visit_address_saved && <p className="text-xs text-slate-500">العنوان كما كان وقت الحجز</p>}
                            <p className="mt-3 border-t border-dashed border-slate-200 pt-2.5 text-xs text-slate-500">
                                {gpsHref
                                    ? <a href={gpsHref} target="_blank" rel="noreferrer" className="font-bold text-sky-600 hover:underline">فتح موقع الزبون على الخريطة</a>
                                    : 'موقع الزبون على الخريطة غير محدّد في ملفه'}
                            </p>
                        </Panel>

                        {/* VDP §4 */}
                        <Panel icon={Users} title="الفريق" hint={replacedTeam ? <Tag tone="amber">فريق رديف</Tag> : currentTeam?.typeName}
                            action={canReassignTeam ? <LinkButton onClick={() => setReassignOpen(true)}>تغيير الفريق</LinkButton> : undefined}>
                            <TeamPanel team={currentTeam} replaced={replacedTeam} reassignedAt={team.reassigned_at} changes={teamChanges} />
                        </Panel>

                        <Panel icon={CalendarClock} title="الحجز">
                            <Facts rows={[
                                ['التيليماركتر', visit.telemarketer_name],
                                ['وقت الحجز', moment(visit.appointment_booked_at)],
                                ['ردّ على الاتصال', visit.answered_by ? labelOf(ANSWERED_BY_LABELS, visit.answered_by) : null],
                                ['مصدر الزيارة', visit.origin_type ? labelOf(ORIGIN_LABELS, visit.origin_type) : null],
                            ]} />
                        </Panel>
                    </aside>
                </div>
            </div>

            {/* Modals */}
            {visit && (
                <>
                    <VisitSurveyModal visitId={visit.id} open={surveyOpen}
                        onClose={() => setSurveyOpen(false)} onSaved={() => { setSurveyOpen(false); load(); }} />
                    <ReferralSheetModal visitId={visit.id} open={referralOpen}
                        onClose={() => setReferralOpen(false)} onSaved={() => { setReferralOpen(false); load(); }} />
                    <PullTaskModal visitId={visit.id} open={pullOpen}
                        onClose={() => setPullOpen(false)} onPulled={() => { setPullOpen(false); load(); }} />
                </>
            )}
            <ResultReasonModal isOpen={revertTarget != null} kind="revert"
                title={`التراجع عن نتيجة «${revertTarget?.task.arabic_label?.trim() || labelOf(OPEN_TASK_TYPE_LABELS, revertTarget?.task.task_type) || 'نوع مهمة غير محدد'}»`}
                description={revertTarget?.message} confirmLabel="تراجع" tone="danger"
                busy={revertTarget != null && actionLoading === `revert-${revertTarget.task.id}`} error={revertError}
                onCancel={() => setRevertTarget(null)} onConfirm={reason => void confirmRevert(reason)} />
            <ResultReasonModal isOpen={editReasonTask != null} kind="revert"
                title={`تعديل نتيجة «${editReasonTask?.arabic_label?.trim() || labelOf(OPEN_TASK_TYPE_LABELS, editReasonTask?.task_type) || 'نوع مهمة غير محدد'}»`}
                description="الزيارة مكتملة: كل حفظ في نافذة النتيجة يُسجَّل في سجل المهمة كتعديل مع هذا السبب."
                confirmLabel="متابعة إلى النتيجة"
                onCancel={() => setEditReasonTask(null)}
                onConfirm={reason => { setResultEditReason(reason); setResultTask(editReasonTask); setEditReasonTask(null); }} />
            {receiptsTaskId != null && (
                <ReceiptDocumentsModal source="task" id={receiptsTaskId} onClose={() => setReceiptsTaskId(null)} />
            )}
            {resultTask && (
                <VisitTaskResultModalHost
                    visit={visit}
                    task={resultTask}
                    primaryTeam={currentTeam}
                    backupTeam={replacedTeam}
                    editReason={resultEditReason}
                    onClose={() => { setResultTask(null); setResultEditReason(null); }}
                    onSaved={() => { setResultTask(null); setResultEditReason(null); load(); }}
                />
            )}
            <VisitReasonModal
                open={gpsReasonAction != null}
                category="location_missing_reasons"
                title={gpsReasonAction === 'end' ? 'تعذر تسجيل موقع إنهاء الزيارة' : 'تعذر تسجيل موقع بدء الزيارة'}
                description="اختر سبب غياب GPS للمتابعة. تُستخدم القائمة نفسها عند البدء والإنهاء."
                confirmLabel={gpsReasonAction === 'end' ? 'إنهاء بدون GPS' : 'بدء بدون GPS'}
                saving={actionLoading === 'gps-reason'}
                onClose={() => setGpsReasonAction(null)}
                onConfirm={async (reasonId) => {
                    const action = gpsReasonAction;
                    if (!action) return;
                    setActionLoading('gps-reason');
                    try {
                        if (action === 'start') await api.fieldVisits.start(visitId, { locationMissingReasonId: reasonId });
                        else await api.fieldVisits.end(visitId, { locationMissingReasonId: reasonId });
                        setGpsReasonAction(null);
                        await load();
                    } catch (err: any) {
                        void alertDialog(err?.message ?? 'فشل حفظ سبب غياب GPS');
                    } finally { setActionLoading(null); }
                }}
            />
            <VisitReasonModal
                open={cancelOpen}
                category="visit_cancellation_reasons"
                title="إلغاء الزيارة"
                description="الإلغاء متاح قبل بدء الزيارة فقط، وستعود المهام المرتبطة إلى قائمة الانتظار."
                confirmLabel="تأكيد الإلغاء"
                includeNotes
                saving={actionLoading === 'cancel'}
                onClose={() => setCancelOpen(false)}
                onConfirm={async (reasonId, notes) => {
                    setActionLoading('cancel');
                    try {
                        await api.fieldVisits.cancel(visitId, { cancellationReasonId: reasonId, notes });
                        setCancelOpen(false);
                        await load();
                    } catch (err: any) {
                        void alertDialog(err?.message ?? 'فشل إلغاء الزيارة');
                    } finally { setActionLoading(null); }
                }}
            />
            <ReassignTeamModal
                open={reassignOpen}
                visitId={visitId}
                onClose={() => setReassignOpen(false)}
                onDone={async () => {
                    setReassignOpen(false);
                    await load();
                }}
            />
        </div>
    );
}
