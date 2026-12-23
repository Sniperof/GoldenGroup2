import { FIELD_VISIT_STATUS_LABELS, labelOf, OPEN_TASK_TYPE_LABELS } from '@golden-crm/shared';
import { alertDialog, confirmDialog, promptDialog } from '../../lib/dialogs';
import { useEffect, useState, useCallback, type ReactNode } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import BlockingRecordLinks from '../../components/tasks/BlockingRecordLinks';
import {
    ArrowRight, MapPin, Clock, AlertTriangle, CheckCircle2, AlertCircle,
    User, Users, Play, Square, Flag, Loader2,
    ClipboardList, Navigation, Ruler, Calendar, CalendarClock,
    Headphones, MessageSquare, Droplets, UserCheck,
    ShoppingCart, Smartphone, Wrench, Zap, Puzzle, Map as MapIcon,
    ClipboardCheck, ListPlus, Lock, Unlock, RefreshCw, FileText,
    Repeat, XCircle, ChevronLeft, RotateCcw, PencilLine,
} from '../../components/ui/icons';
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
import MaintenanceFinanceBlock from '../../components/fieldVisits/MaintenanceFinanceBlock';
import CorrectResultButton from '../../components/tasks/CorrectResultButton';
import ResultReasonModal from '../../components/tasks/ResultReasonModal';
import type { ResultReasonInput } from '../../lib/api';
import { useAuthStore } from '../../hooks/useAuthStore';
import { taskDecisionLabel } from '../../lib/taskDecisionLabels';
import { TeamSlotsCard, teamSlotsLabel, typedTeam } from '../../components/teams/TeamView';

// ── helpers ───────────────────────────────────────────────────────────────────

// DEC-004 D18: 7 canonical states + `closed`.
const STATUS_LABELS: Record<string, { label: string; color: string; bg: string }> = {
    scheduled:             { label: FIELD_VISIT_STATUS_LABELS.scheduled,         color: 'text-slate-700',   bg: 'bg-slate-100'  },
    in_progress:           { label: FIELD_VISIT_STATUS_LABELS.in_progress,          color: 'text-blue-700',    bg: 'bg-blue-50'    },
    ended:                 { label: FIELD_VISIT_STATUS_LABELS.ended, color: 'text-amber-700',   bg: 'bg-amber-50'   },
    completed:             { label: FIELD_VISIT_STATUS_LABELS.completed,         color: 'text-emerald-700', bg: 'bg-emerald-50' },
    not_completed:         { label: FIELD_VISIT_STATUS_LABELS.not_completed,         color: 'text-rose-700',    bg: 'bg-rose-50'    },
    cancelled:             { label: FIELD_VISIT_STATUS_LABELS.cancelled,          color: 'text-slate-500',   bg: 'bg-slate-100'  },
    closed:                { label: FIELD_VISIT_STATUS_LABELS.closed, color: 'text-slate-700',   bg: 'bg-slate-200'  },
    postponed_by_company:  { label: FIELD_VISIT_STATUS_LABELS.postponed_by_company, color: 'text-amber-700',   bg: 'bg-amber-50'   },
    postponed_by_customer: { label: FIELD_VISIT_STATUS_LABELS.postponed_by_customer, color: 'text-orange-700',  bg: 'bg-orange-50'  },
    needs_reschedule:      { label: FIELD_VISIT_STATUS_LABELS.needs_reschedule, color: 'text-yellow-700', bg: 'bg-yellow-50' },
};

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

// VDP §6: visit task status
const TASK_STATUS_LABELS: Record<string, { label: string; color: string; bg: string }> = {
    pending:       { label: 'بانتظار التنفيذ', color: 'text-slate-500',   bg: 'bg-slate-100'  },
    in_progress:   { label: 'قيد التنفيذ',     color: 'text-blue-700',    bg: 'bg-blue-50'    },
    completed:     { label: 'مكتملة',          color: 'text-emerald-700', bg: 'bg-emerald-50' },
    not_completed: { label: 'لم تكتمل',        color: 'text-rose-700',    bg: 'bg-rose-50'    },
    cancelled:     { label: 'ملغاة',           color: 'text-slate-400',   bg: 'bg-slate-100'  },
    closed:        { label: 'مغلقة',           color: 'text-slate-700',   bg: 'bg-slate-200'  },
};

const FINAL_DECISION_STYLES: Record<string, string> = {
    offer_presented: 'bg-sky-50 text-sky-700 border-sky-200',
    device_sold: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    rescheduled: 'bg-amber-50 text-amber-700 border-amber-200',
    cancelled: 'bg-rose-50 text-rose-700 border-rose-200',
    accepted: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    rejected: 'bg-rose-50 text-rose-700 border-rose-200',
    needs_followup: 'bg-amber-50 text-amber-700 border-amber-200',
    delivered_successfully: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    customer_not_available: 'bg-amber-50 text-amber-700 border-amber-200',
    wrong_address: 'bg-orange-50 text-orange-700 border-orange-200',
    refused_delivery: 'bg-rose-50 text-rose-700 border-rose-200',
    installed_successfully: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    installation_incomplete: 'bg-amber-50 text-amber-700 border-amber-200',
    refused_installation: 'bg-rose-50 text-rose-700 border-rose-200',
    resolved: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    unresolved: 'bg-rose-50 text-rose-700 border-rose-200',
    needs_follow_up: 'bg-amber-50 text-amber-700 border-amber-200',
};

function getFinalDecisionMeta(value?: string | null, taskType?: string | null) {
    if (!value) {
        return { label: 'غير مسجلة بعد', cls: 'bg-slate-50 text-slate-600 border-slate-200' };
    }
    return {
        label: taskDecisionLabel(value, taskType),
        cls: FINAL_DECISION_STYLES[value] ?? 'bg-slate-50 text-slate-700 border-slate-200',
    };
}

function getDerivedOutcomeMeta(task: any) {
    const finalDecision = task.final_decision ?? null;
    const offers = Array.isArray(task.offers) && task.offers.length > 0
        ? task.offers
        : (Array.isArray(task.preOffers) ? task.preOffers : task.pre_offers ?? []);
    const count = (response: string) =>
        offers.filter((offer: any) => offer?.customerResponse === response).length;
    const accepted = count('accepted');
    const rejected = count('rejected');
    const extension = count('extension_requested');
    const total = offers.length;

    if (finalDecision === 'offer_presented') {
        if (accepted > 0) {
            return {
                label: accepted === 1 ? 'بيع من عرض مقبول' : `بيع من ${accepted} عروض مقبولة`,
                detail: total > 0 ? `${accepted}/${total} عروض مقبولة` : null,
                cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
                counts: { total, accepted, rejected, extension },
            };
        }
        if (extension > 0) {
            return {
                label: extension === 1 ? 'مهلة على عرض' : `مهلة على ${extension} عروض`,
                detail: 'تحتاج متابعة لاحقة',
                cls: 'bg-amber-50 text-amber-700 border-amber-200',
                counts: { total, accepted, rejected, extension },
            };
        }
        if (total > 0 && rejected === total) {
            return {
                label: 'لم يتم البيع',
                detail: 'كل العروض مرفوضة',
                cls: 'bg-rose-50 text-rose-700 border-rose-200',
                counts: { total, accepted, rejected, extension },
            };
        }
        return {
            label: total > 0 ? 'عرض بانتظار رد مكتمل' : 'تقديم عرض دون عروض مرتبطة',
            detail: total > 0 ? `${total} عروض مسجلة` : null,
            cls: 'bg-sky-50 text-sky-700 border-sky-200',
            counts: { total, accepted, rejected, extension },
        };
    }

    if (finalDecision === 'device_sold') {
        return {
            label: 'بيع مباشر',
            detail: 'سجل قديم أو مسار بيع مباشر',
            cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
            counts: { total, accepted, rejected, extension },
        };
    }

    if (finalDecision === 'rescheduled' || finalDecision === 'needs_followup') {
        return {
            label: 'تحتاج متابعة',
            detail: task.reason_code ? `السبب: ${task.reason_code}` : null,
            cls: 'bg-amber-50 text-amber-700 border-amber-200',
            counts: { total, accepted, rejected, extension },
        };
    }

    if (finalDecision === 'cancelled') {
        return {
            label: 'لم تنجز',
            detail: task.reason_code ? `السبب: ${task.reason_code}` : null,
            cls: 'bg-rose-50 text-rose-700 border-rose-200',
            counts: { total, accepted, rejected, extension },
        };
    }

    return {
        label: taskDecisionLabel(finalDecision, task.task_type),
        detail: null,
        cls: 'bg-slate-50 text-slate-600 border-slate-200',
        counts: { total, accepted, rejected, extension },
    };
}

type ContractDemoTasks = { taskIds: number[]; note: string | null };

function readContractDemoTasks(context: VisitContractCreationContext): ContractDemoTasks {
    const ids = Array.isArray(context.contractDemoTaskIds) && context.contractDemoTaskIds.length > 0
        ? context.contractDemoTaskIds
        : [context.deviceDemoTask.visitTaskId];
    return { taskIds: ids.map(Number), note: null };
}

/**
 * Refusals that only mean «no contract from this visit yet» stay silent; a
 * visit holding several eligible demos lists them; anything else is shown
 * (DEF-050: the page used to hide every refusal).
 */
const SILENT_CONTRACT_CONTEXT_CODES = new Set([
    'DEVICE_DEMO_TASK_CARDINALITY_INVALID',
    'DEVICE_DEMO_RESULT_NOT_ELIGIBLE',
    'ACCEPTED_OFFER_REQUIRED',
    'ASSIGNMENT_FORBIDDEN',
]);

function readContractContextRefusal(err: any): ContractDemoTasks {
    const payload = err?.payload ?? {};
    if (payload.code === 'DEVICE_DEMO_TASK_SELECTION_REQUIRED' && Array.isArray(payload.visitTaskIds)) {
        return { taskIds: payload.visitTaskIds.map(Number), note: null };
    }
    if (err?.status === 403 || SILENT_CONTRACT_CONTEXT_CODES.has(payload.code)) {
        return { taskIds: [], note: null };
    }
    return { taskIds: [], note: err?.message ?? 'تعذّر تجهيز بيانات العقد' };
}

function formatTime(ts: string | null | undefined) {
    if (!ts) return null;
    try { return new Date(ts).toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit', numberingSystem: 'latn' }); }
    catch { return ts; }
}

function formatDate(ts: string | null | undefined) {
    if (!ts) return null;
    try { return new Date(ts).toLocaleDateString('ar-SY', { numberingSystem: 'latn' }); }
    catch { return ts; }
}

const dash = (v: any) => (v === null || v === undefined || v === '' ? '—' : v);

// ── small presentational primitives ─────────────────────────────────────────

function Section({ icon: Icon, title, accent = 'text-sky-600', children, action }: {
    icon: any; title: string; accent?: string; children: React.ReactNode; action?: React.ReactNode;
}) {
    return (
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-sm">
            <div className="px-5 py-3 border-b border-slate-100 flex items-center gap-2">
                <Icon className={`w-4 h-4 ${accent}`} />
                <h2 className="text-lg font-bold text-slate-800">{title}</h2>
                {action && <div className="mr-auto">{action}</div>}
            </div>
            <div className="p-5">{children}</div>
        </div>
    );
}

function Field({ icon: Icon, label, value, mono = false, full = false, dir }: {
    icon?: any; label: string; value: any; mono?: boolean; full?: boolean; dir?: 'ltr' | 'rtl';
}) {
    return (
        <div className={full ? 'col-span-2 md:col-span-3' : ''}>
            <p className="text-xs text-slate-400 font-medium flex items-center gap-1">
                {Icon && <Icon className="w-3 h-3" />} {label}
            </p>
            <p className={`text-sm font-semibold text-slate-800 mt-1 ${mono ? 'font-mono' : ''}`} dir={dir}>
                {dash(value)}
            </p>
        </div>
    );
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
    // DEF-050: the device-demo tasks that can become a contract (a visit may hold
    // several), and why none can when the refusal is not an expected one.
    const [contractDemoTaskIds, setContractDemoTaskIds] = useState<number[]>([]);
    const [contractContextNote, setContractContextNote] = useState<string | null>(null);

    const [surveyOpen, setSurveyOpen] = useState(false);
    const [referralOpen, setReferralOpen] = useState(false);
    const [pullOpen, setPullOpen] = useState(false);
    const [removingTaskId, setRemovingTaskId] = useState<number | null>(null);
    const [resultTask, setResultTask] = useState<any | null>(null);
    const [reopening, setReopening] = useState(false);
    const [gpsReasonAction, setGpsReasonAction] = useState<'start' | 'end' | null>(null);
    const [cancelOpen, setCancelOpen] = useState(false);
    const [reassignOpen, setReassignOpen] = useState(false);
    const hasPermission = useAuthStore((s) => s.hasPermission);
    const canCreateComplaint = hasPermission('complaints.create_internal')
        && hasPermission('clients.view_list')
        && (hasPermission('clients.visits.view') || hasPermission('field_visits.view'));
    const canReopen = hasPermission('field_visits.reopen_closed');
    const canRecordResults = hasPermission('tasks.results.record');

    const visitId = Number(id);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const [data, creationContext] = await Promise.all([
                api.fieldVisits.get(visitId),
                hasPermission('contracts.create')
                    ? api.contracts.getCreationContextForVisit(visitId)
                        .then(readContractDemoTasks, readContractContextRefusal)
                    : Promise.resolve({ taskIds: [], note: null }),
            ]);
            setVisit(data);
            setContractDemoTaskIds(creationContext.taskIds);
            setContractContextNote(creationContext.note);
        } catch (err: any) {
            setError(err?.message ?? 'تعذّر تحميل الزيارة');
            setContractDemoTaskIds([]);
            setContractContextNote(null);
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
        let chain: Array<{ label: string | null; taskType: string }> = [];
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
        // The reason is chosen from its list (migr 521) in a window that shows the chain.
        setRevertError('');
        setRevertTarget({
            task,
            message: `${chainText}سيعكس النظام كل ما فعلته ${chain.length > 1 ? 'هذه النتائج' : 'هذه النتيجة'}، وتبقى المهام الموجودة قبل الزيارة فيها بانتظار نتيجة جديدة، والمهام التي أنشأتها النتائج تُلغى. النتائج القديمة تبقى في السجل.`,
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

    const status = STATUS_LABELS[visit.status] ?? { label: labelOf({}, visit.status), color: 'text-slate-700', bg: 'bg-slate-100' };
    const geo = visit.geo;
    const tasks: any[] = visit.tasks ?? [];
    const station: any[] = visit.station ?? [];
    const team = visit.team ?? {};
    const sheet = visit.referralSheet;
    const survey = visit.survey;
    const gps = visit.client_gps;

    const canExecute = hasPermission('field_visits.edit');
    const canStart = canExecute && visit.status === 'scheduled';
    const canCancel = canExecute && visit.status === 'scheduled';
    const canEnd = canExecute && visit.status === 'in_progress';
    const canManageReferral = visit.status === 'in_progress' || visit.status === 'ended';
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
    // DEC-026: a team is shown by its own slots; the fixed roles are for older snapshots.
    const teamMembersLabel = (t: any) => typedTeam(t) ? teamSlotsLabel(typedTeam(t)!) : [
        t?.supervisor?.name ? `مشرف: ${t.supervisor.name}` : null,
        t?.technician?.name ? `فني: ${t.technician.name}` : null,
        t?.trainee?.name ? `متدرّب: ${t.trainee.name}` : null,
    ].filter(Boolean).join(' · ') || '—';

    const answeredByLabel = visit.answered_by
        ? (labelOf(ANSWERED_BY_LABELS, visit.answered_by))
        : null;

    const gpsHref = gps?.lat && gps?.lng ? `https://www.google.com/maps?q=${gps.lat},${gps.lng}` : null;

    function TeamCard({ data, label, muted }: { data: any; label: string; muted?: boolean }) {
        const typed = typedTeam(data);
        if (typed) return <TeamSlotsCard team={typed} label={label} muted={muted} />;
        const roles = [
            { key: 'supervisor', title: 'المشرف', icon: UserCheck },
            { key: 'technician', title: 'الفني', icon: Wrench },
            { key: 'trainee', title: 'المتدرّب', icon: User },
        ];
        return (
            <div className={`rounded-xl border p-4 ${muted ? 'bg-slate-50 border-slate-200' : 'bg-indigo-50/40 border-indigo-200'}`}>
                <p className={`text-xs font-bold mb-3 ${muted ? 'text-slate-500' : 'text-indigo-700'}`}>{label}</p>
                <div className="grid grid-cols-3 gap-3">
                    {roles.map(({ key, title, icon: Icon }) => (
                        <div key={key} className="flex items-center gap-2">
                            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${muted ? 'bg-slate-200' : 'bg-white'}`}>
                                <Icon className={`w-4 h-4 ${muted ? 'text-slate-400' : 'text-indigo-500'}`} />
                            </div>
                            <div className="min-w-0">
                                <p className="text-xs text-slate-400">{title}</p>
                                <p className="text-xs font-semibold text-slate-700 truncate">{dash(data?.[key]?.name)}</p>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    function PurchaseRecordCard({ record: r }: { record: any }) {
        const isDevice = r.itemType === 'device';
        const isEmergency = r.itemType === 'emergency_part';
        const typeConfig: Record<string, { label: string; icon: any; iconClass: string; badgeClass: string }> = {
            device:         { label: 'جهاز',              icon: Smartphone, iconClass: 'text-blue-500',    badgeClass: 'bg-blue-50 text-blue-600'    },
            periodic_part:  { label: 'قطعة صيانة دورية', icon: Wrench,      iconClass: 'text-emerald-500', badgeClass: 'bg-emerald-50 text-emerald-600' },
            emergency_part: { label: 'قطعة صيانة طوارئ', icon: Zap,         iconClass: 'text-orange-500',  badgeClass: 'bg-orange-50 text-orange-600' },
            accessory:      { label: 'اكسسوار',           icon: Puzzle,      iconClass: 'text-purple-500',  badgeClass: 'bg-purple-50 text-purple-600' },
        };
        const tc = typeConfig[r.itemType] ?? typeConfig.accessory;
        const TypeIcon = tc.icon;
        return (
            <div className={`rounded-2xl border p-4 ${isDevice ? 'bg-blue-50/50 border-blue-200' : isEmergency ? 'bg-orange-50/50 border-orange-200' : 'bg-slate-50 border-slate-200'}`}>
                <div className="flex items-center gap-2 mb-2">
                    <TypeIcon className={`w-3.5 h-3.5 ${tc.iconClass}`} />
                    <span className="text-xs font-bold text-slate-700">{r.sourceLabel}</span>
                    <span className="text-xs text-slate-400">{r.purchaseDate}</span>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-black text-slate-800">{r.itemName}</span>
                    {r.itemCode && <span className="text-xs font-mono text-slate-400 bg-white px-1.5 py-0.5 rounded border border-slate-200">{r.itemCode}</span>}
                    <span className={`text-xs px-1.5 py-0.5 rounded ${tc.badgeClass}`}>{tc.label}</span>
                </div>
                <div className="flex items-center gap-2 mt-2 flex-wrap">
                    <span className="text-xs font-black text-slate-700">
                        {Number(r.totalPrice).toLocaleString('ar-SY', { numberingSystem: 'latn' })} ل.س
                    </span>
                    {r.quantity > 1 && <span className="text-xs text-slate-500">كمية: {r.quantity}</span>}
                </div>
            </div>
        );
    }

    return (
        <div className="h-full overflow-y-auto custom-scroll bg-slate-50/40">
            {/* ── Header ── */}
            <div className="bg-white border-b border-slate-200 px-6 py-4 flex items-center gap-4 sticky top-0 z-10">
                <button onClick={() => navigate(-1)}
                    className="w-8 h-8 rounded-lg border border-slate-200 flex items-center justify-center hover:bg-slate-50 text-slate-500">
                    <ArrowRight className="w-4 h-4" />
                </button>
                <div className="flex-1">
                    <h1 className="text-2xl font-bold text-slate-800">
                        {visit.client_name ?? `زيارة #${visit.id}`}
                        <span className="text-slate-300 font-mono text-sm mr-2">#{visit.id}</span>
                    </h1>
                    <div className="flex items-center gap-2 mt-0.5">
                        <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${status.bg} ${status.color}`}>{status.label}</span>
                        {visit.scheduled_date && <span className="text-xs text-slate-400">{formatDate(visit.scheduled_date)}</span>}
                        {visit.origin_type && (
                            <span className="text-xs text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
                                {labelOf(ORIGIN_LABELS, visit.origin_type)}
                            </span>
                        )}
                    </div>
                </div>

                {/* Action buttons */}
                <div className="flex items-center gap-2">
                    {canCreateComplaint && (
                        <button onClick={() => navigate(`/complaints/new?visitId=${visit.id}`)}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-700 text-sm font-bold hover:bg-amber-100 transition-colors">
                            <AlertTriangle className="w-4 h-4" /><span>تسجيل شكوى</span>
                        </button>
                    )}
                    {canStart && (
                        <button onClick={handleStart} disabled={actionLoading === 'start'}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 text-white text-sm font-bold hover:bg-blue-500 disabled:opacity-60 transition-colors">
                            {actionLoading === 'start' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                            <span>بدء الزيارة</span>
                        </button>
                    )}
                    {canCancel && (
                        <button onClick={() => setCancelOpen(true)} disabled={actionLoading === 'cancel'}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-rose-600 text-white text-sm font-bold hover:bg-rose-500 disabled:opacity-60 transition-colors">
                            {actionLoading === 'cancel' ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />}
                            <span>إلغاء الزيارة</span>
                        </button>
                    )}
                    {canEnd && (
                        <button onClick={handleEnd} disabled={actionLoading === 'end'}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-600 text-white text-sm font-bold hover:bg-amber-500 disabled:opacity-60 transition-colors">
                            {actionLoading === 'end' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Square className="w-4 h-4" />}
                            <span>إنهاء الزيارة</span>
                        </button>
                    )}
                    {canCloseVisit && (
                        <button onClick={handleClose} disabled={actionLoading === 'close'}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 text-white text-sm font-bold hover:bg-slate-700 disabled:opacity-60 transition-colors">
                            {actionLoading === 'close' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Lock className="w-4 h-4" />}
                            <span>إقفال المهام</span>
                        </button>
                    )}
                    {canManageReferral && (
                        <button onClick={() => setReferralOpen(true)}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sky-600 text-white text-sm font-bold hover:bg-sky-500 transition-colors">
                            <ListPlus className="w-4 h-4" /><span>اللائحة</span>
                        </button>
                    )}
                    {canManageReferral && (
                        <button onClick={() => setSurveyOpen(true)}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-700 text-white text-sm font-bold hover:bg-emerald-600 transition-colors">
                            <ClipboardCheck className="w-4 h-4" /><span>الاستبيان</span>
                        </button>
                    )}
                    {visit.status === 'closed' && canReopen && (
                        <button
                            onClick={async () => {
                                const reason = await promptDialog({ message: 'سبب فتح الزيارة المُقفلة:' });
                                if (!reason || !reason.trim()) return;
                                setReopening(true);
                                try { await api.fieldVisits.reopen(visit.id, reason.trim()); await load(); }
                                catch (e: any) { void alertDialog(e?.message ?? 'فشل الفتح'); }
                                finally { setReopening(false); }
                            }}
                            disabled={reopening}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-violet-600 text-white text-sm font-bold hover:bg-violet-500 disabled:opacity-60 transition-colors">
                            {reopening ? <Loader2 className="w-4 h-4 animate-spin" /> : <Unlock className="w-4 h-4" />}
                            <span>فتح المُقفل</span>
                        </button>
                    )}
                    {visit.status === 'closed' && !canReopen && (
                        <span className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-100 text-slate-500 text-xs">
                            <Lock className="w-3.5 h-3.5" /> مُقفلة
                        </span>
                    )}
                </div>
            </div>

            <div className="p-6 space-y-5 max-w-4xl mx-auto">

                {/* ── ١) معلومات الموعد ── */}
                <Section icon={CalendarClock} title="معلومات الموعد" accent="text-sky-600">
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-y-4 gap-x-4">
                        <Field icon={Calendar} label="تاريخ التنفيذ" value={formatDate(visit.scheduled_date)} />
                        <Field icon={Clock} label="الموعد المتوقع للوصول" value={visit.scheduled_time} mono />
                        <Field icon={Headphones} label="من رد على الاتصال" value={answeredByLabel} />
                        <Field icon={Calendar} label="تاريخ حجز الموعد" value={formatDate(visit.appointment_booked_at)} />
                        <Field icon={Clock} label="وقت حجز الموعد" value={formatTime(visit.appointment_booked_at)} mono />
                        <Field icon={User} label="التيليماركتر" value={visit.telemarketer_name} />
                        <Field icon={Droplets} label="مصدر المياه" value={visit.client_water_source} />
                        <Field icon={MessageSquare} label="ملاحظات التيليماركتر" value={visit.telemarketer_notes} full />
                        <Field icon={ClipboardList} label="تعليمات للفريق الميداني" value={visit.field_instructions} full />
                    </div>
                </Section>

                {/* ── ٣) محطة نطاق العمل والموقع ── */}
                <Section icon={MapIcon} title="محطة نطاق العمل والموقع" accent="text-rose-600">
                    {station.length > 0 ? (
                        <div className="flex items-center gap-1.5 flex-wrap mb-4">
                            {station.map((s: any, i: number) => (
                                <span key={s.id} className="flex items-center gap-1.5">
                                    {i > 0 && <ChevronLeft className="w-3.5 h-3.5 text-slate-300" />}
                                    <span className={`text-xs font-bold px-2.5 py-1 rounded-lg ${
                                        i === station.length - 1 ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-slate-100 text-slate-600'
                                    }`}>{s.name}</span>
                                </span>
                            ))}
                        </div>
                    ) : (
                        <p className="text-sm text-slate-400 mb-4">لم تُحدَّد المحطة بعد</p>
                    )}
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-y-4 gap-x-4">
                        {/* Client-address decision 5: a finished visit shows the address saved at booking. */}
                        <Field
                            icon={MapPin}
                            label={visit.visit_address_saved ? 'العنوان وقت الحجز' : 'العنوان التفصيلي'}
                            value={visit.visit_address_text ?? visit.client_detailed_address}
                            full
                        />
                        {gpsHref ? (
                            <div>
                                <p className="text-xs text-slate-400 font-medium flex items-center gap-1"><Navigation className="w-3 h-3" /> الموقع على الخريطة</p>
                                <a href={gpsHref} target="_blank" rel="noreferrer"
                                    className="text-sm font-semibold text-sky-600 hover:underline mt-1 inline-flex items-center gap-1">
                                    <MapPin className="w-3.5 h-3.5" /><span dir="ltr">{Number(gps.lat).toFixed(5)}, {Number(gps.lng).toFixed(5)}</span>
                                </a>
                            </div>
                        ) : (
                            <Field icon={Navigation} label="الموقع على الخريطة" value={null} />
                        )}
                    </div>
                </Section>

                {/* ── ٢) بيانات الزبون — ClientSnapshot المستوى الثاني ── */}
                <Section icon={User} title="بيانات الزبون" accent="text-indigo-600">
                    {visit.clientSnapshot
                        ? <ContextClientCard path={`/field-visits/${visit.id}`} />
                        : <p className="text-sm text-slate-400 text-center py-3">لا تتوفر بيانات الزبون</p>}
                </Section>

                {/* ── ٤) الفريق المسؤول ── */}
                <Section icon={Users} title="الفريق المسؤول عن الزيارة" accent="text-indigo-600"
                    action={canReassignTeam ? (
                        <button
                            onClick={() => setReassignOpen(true)}
                            className="flex items-center gap-1 text-xs font-bold text-indigo-600 hover:text-indigo-500">
                            <RefreshCw className="w-3.5 h-3.5" /> تغيير الفريق
                        </button>
                    ) : undefined}>
                    <div className="space-y-3">
                        <TeamCard data={currentTeam} label={replacedTeam ? 'الفريق الرديف (المسؤول حالياً)' : 'الفريق المكلّف'} />
                        {replacedTeam && (
                            <div>
                                <TeamCard data={replacedTeam} label="الفريق الأصلي (المُستبدَل)" muted />
                                {team.reassigned_at && (
                                    <p className="text-xs text-slate-400 mt-1.5 flex items-center gap-1">
                                        <Repeat className="w-3 h-3" /> تاريخ التغيير: {formatDate(team.reassigned_at)} {formatTime(team.reassigned_at)}
                                    </p>
                                )}
                            </div>
                        )}
                        {teamChanges.length > 0 && (
                            <div className="rounded-xl border border-slate-200 p-3">
                                <p className="text-xs font-bold text-slate-500 mb-2">سجل تغيير الفريق</p>
                                <div className="space-y-2">
                                    {teamChanges.map((c: any) => (
                                        <div key={c.id} className="text-xs text-slate-600 border-t border-slate-100 pt-2 first:border-t-0 first:pt-0">
                                            <p className="text-slate-400">
                                                {formatDate(c.changedAt)} {formatTime(c.changedAt)}
                                                {c.changedByName ? ` · ${c.changedByName}` : ''}
                                            </p>
                                            <p>
                                                <span className="line-through text-slate-400">{teamMembersLabel(c.from)}</span>
                                                {' ← '}
                                                <span className="font-semibold text-slate-700">{teamMembersLabel(c.to)}</span>
                                            </p>
                                            <p className="text-slate-500">السبب: {c.reasonLabel ?? '—'}{c.note ? ` — ${c.note}` : ''}</p>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </Section>

                {/* ── ٥) لائحة الأسماء ── */}
                <Section icon={ListPlus} title="لائحة الأسماء المقترحة" accent="text-sky-600"
                    action={canManageReferral ? (
                        <button onClick={() => setReferralOpen(true)}
                            className="flex items-center gap-1 text-xs font-bold text-sky-600 hover:text-sky-500">
                            <ListPlus className="w-3.5 h-3.5" /> {sheet ? 'تعديل اللائحة' : 'إضافة لائحة'}
                        </button>
                    ) : undefined}>
                    {sheet ? (
                        <div className="flex items-center gap-4 flex-wrap">
                            <div className="flex items-center gap-2">
                                <div className="w-9 h-9 rounded-lg bg-sky-50 flex items-center justify-center">
                                    <ListPlus className="w-5 h-5 text-sky-600" />
                                </div>
                                <div>
                                    <p className="text-sm font-bold text-slate-800">لائحة باسم {visit.client_name}</p>
                                    <p className="text-xs text-slate-400">رقم اللائحة #{sheet.id}</p>
                                </div>
                            </div>
                            <div className="flex items-center gap-2 mr-auto">
                                <div className="text-center px-3 py-1.5 rounded-lg bg-sky-50 border border-sky-200">
                                    <p className="text-base font-black text-sky-700">{sheet.target_candidates ?? 0}</p>
                                    <p className="text-xs text-sky-600">أسماء مقترحة</p>
                                </div>
                            </div>
                        </div>
                    ) : (
                        <p className="text-sm text-slate-400 text-center py-3">
                            {canManageReferral ? 'لا توجد لائحة بعد — أضف عدد الأسماء التي اقترحها الزبون.' : 'لم تُنشأ لائحة أسماء لهذه الزيارة.'}
                        </p>
                    )}
                </Section>

                {/* DEC-023 D6: edit mode banner */}
                {inEditSession && (
                    <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
                        <PencilLine className="h-5 w-5 shrink-0 text-amber-600" />
                        <div className="flex-1 min-w-[12rem]">
                            <p className="text-sm font-bold text-amber-800">الزيارة في وضع التعديل</p>
                            <p className="text-xs text-amber-700">
                                أعد إدخال نتيجة كل مهمة تراجعت عنها، ثم أنهِ التعديل.
                                {windowOver
                                    ? <> انتهت المهلة: أكمل هذه الجلسة فقط، ولا يمكن تراجع جديد.</>
                                    : resultEdit?.windowEndsAt && <> المهلة تنتهي {new Date(resultEdit.windowEndsAt).toLocaleString('ar-SY-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short' })}.</>}
                            </p>
                        </div>
                        {canCompleteSession && (
                            <button onClick={handleFinishEdit} disabled={actionLoading === 'finish-edit'}
                                className="flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-sm font-bold text-white hover:bg-amber-500 disabled:opacity-60">
                                {actionLoading === 'finish-edit' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                                إنهاء التعديل
                            </button>
                        )}
                    </div>
                )}

                {/* ── ٦) مهام الزيارة ── */}
                <Section icon={ClipboardList} title={`مهام الزيارة (${tasks.length})`} accent="text-indigo-600"
                    // DEC-023 D4/D6: in edit mode the editor pulls the task a re-entered result created.
                    action={visit.status === 'in_progress' || (canCompleteSession && inEditSession) ? (
                        <button onClick={() => setPullOpen(true)}
                            className="flex items-center gap-1 text-xs font-bold text-indigo-600 hover:text-indigo-500">
                            <ListPlus className="w-3.5 h-3.5" /> سحب مهمة
                        </button>
                    ) : undefined}>
                    {tasks.length === 0 && <p className="text-sm text-slate-400 text-center py-4">لا توجد مهام مرتبطة بهذه الزيارة</p>}
                    <div className="space-y-3">
                        {tasks.map((task: any) => {
                            const ts = TASK_STATUS_LABELS[task.status] ?? { label: 'حالة غير محددة', color: 'text-slate-500', bg: 'bg-slate-100' };
                            const hasResult = task.result_id != null;
                            // DEC-004 D15: task results may be recorded while the visit is
                            // `in_progress` (during the field work) and remain editable
                            // after it transitions to `ended`. The visit auto-completes
                            // once the last task result + the survey are in place.
                            // The server records a result only with tasks.results.record: without
                            // it the wizard opened and every save failed (2026-11-04).
                            const recordable = (visit.status === 'in_progress' || visit.status === 'ended') && !hasResult;
                            const canRecord = recordable && canRecordResults;
                            const canOpenResultModal = hasVisitTaskResultModal(task.task_type);
                            const revertible = revertibleTypes.includes(task.task_type);
                            // A revertible result is corrected only by reverting it (DEC-023 §3).
                            // Not revertible yet (maintenance): the editor saves it again, inside the window.
                            const canEditResult = canEditVisitResults && visit.status === 'completed' && hasResult && canOpenResultModal && !revertible;
                            const canRevert = canEditVisitResults && hasResult && revertible;
                            // DEC-023 D4: a reverted task waits for its new result in the same visit.
                            const canRedo = canCompleteSession && inEditSession && !hasResult
                                && task.status !== 'cancelled' && canOpenResultModal;
                            const decisionMeta = getFinalDecisionMeta(task.final_decision, task.task_type);
                            const outcomeMeta = getDerivedOutcomeMeta(task);
                            return (
                                <div key={task.id} className="rounded-xl border border-slate-200 p-4">
                                    <div className="flex items-start justify-between gap-3">
                                        <div>
                                            <p className="text-sm font-bold text-slate-800">
                                                {task.arabic_label?.trim() || labelOf(OPEN_TASK_TYPE_LABELS, task.task_type) || 'نوع مهمة غير محدد'}
                                                {task.sequence_no > 1 && <span className="text-slate-400 font-normal"> #{task.sequence_no}</span>}
                                            </p>
                                            <p className="text-xs text-slate-500 mt-0.5">
                                                {task.task_family === 'marketing' ? 'تسويق' : 'خدمة'}
                                                {task.contract_number && (
                                                    <span className="text-slate-400"> · عقد {task.contract_number}{task.device_model_name ? ` — ${task.device_model_name}` : ''}</span>
                                                )}
                                                {task.device_serial_number && (
                                                    <span className="text-blue-600 font-bold"> · جهاز {task.device_serial_number}</span>
                                                )}
                                            </p>
                                        </div>
                                        <span className={`text-xs font-bold px-2 py-1 rounded-full shrink-0 ${ts.bg} ${ts.color}`}>{ts.label}</span>
                                    </div>

                                    {hasResult && task.final_decision && (
                                        <div className="mt-3 rounded-2xl border border-slate-200 bg-slate-50/80 p-3">
                                            <div className="grid gap-2 md:grid-cols-2">
                                                <div className="rounded-xl border border-white bg-white px-3 py-2 shadow-sm">
                                                    <div className="mb-1 text-xs font-bold text-slate-400">النتيجة</div>
                                                    <span className={`inline-flex items-center rounded-lg border px-2.5 py-1 text-xs font-black ${decisionMeta.cls}`}>
                                                        {decisionMeta.label}
                                                    </span>
                                                </div>
                                                <div className="rounded-xl border border-white bg-white px-3 py-2 shadow-sm">
                                                    <div className="mb-1 text-xs font-bold text-slate-400">المحصلة</div>
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <span className={`inline-flex items-center rounded-lg border px-2.5 py-1 text-xs font-black ${outcomeMeta.cls}`}>
                                                            {outcomeMeta.label}
                                                        </span>
                                                        {outcomeMeta.detail && (
                                                            <span className="text-xs font-semibold text-slate-500">{outcomeMeta.detail}</span>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                            {outcomeMeta.counts.total > 0 && (
                                                <div className="mt-2 flex flex-wrap gap-1.5 text-xs font-bold">
                                                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">العروض: {outcomeMeta.counts.total}</span>
                                                    <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-700">مقبول: {outcomeMeta.counts.accepted}</span>
                                                    <span className="rounded-full bg-rose-50 px-2 py-0.5 text-rose-700">رفض: {outcomeMeta.counts.rejected}</span>
                                                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-700">مهلة: {outcomeMeta.counts.extension}</span>
                                                </div>
                                            )}
                                            {task.closing_notes && (
                                                <div className="mt-2 rounded-xl bg-white px-3 py-2 text-xs text-slate-600">
                                                    <span className="font-bold text-slate-500">ملاحظات النتيجة: </span>{task.closing_notes}
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {/* DEC-023 D5: النتائج المتراجَع عنها تبقى ظاهرة ولا تُحذف */}
                                    {Array.isArray(task.revertedResults) && task.revertedResults.length > 0 && (
                                        <div className="mt-3 space-y-1.5 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-2.5">
                                            <p className="flex items-center gap-1 text-xs font-bold text-slate-500">
                                                <RotateCcw className="h-3.5 w-3.5" /> نتائج متراجَع عنها ({task.revertedResults.length})
                                            </p>
                                            {task.revertedResults.map((old: any) => (
                                                <div key={old.id} className="text-xs text-slate-500">
                                                    <span className="font-semibold line-through">{taskDecisionLabel(old.finalDecision, task.task_type)}</span>
                                                    {' · '}تراجع {old.revertedBy ?? '—'} في {new Date(old.revertedAt).toLocaleString('ar-SY-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short' })}
                                                    {old.operationId != null && <span className="text-slate-400"> · عملية #{old.operationId}</span>}
                                                    {old.reason && <span> · السبب: {old.reason}</span>}
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* القطع والمبالغ لمهام الصيانة بهذه الزيارة */}
                                    {task.maintenanceFinance && <MaintenanceFinanceBlock finance={task.maintenanceFinance} />}

                                    {/* الإجراء حسب حالة الزيارة */}
                                    <div className="mt-3 flex items-center gap-2 flex-wrap">
                                        {visit.status === 'scheduled' && <span className="text-xs text-slate-400">عرض فقط — لم تبدأ الزيارة</span>}
                                        {visit.status === 'cancelled' && <span className="text-xs text-slate-400">الزيارة ملغاة</span>}
                                        {canRecord && canOpenResultModal && (
                                            <button onClick={() => setResultTask(task)}
                                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-500 transition-colors">
                                                <ClipboardCheck className="w-3.5 h-3.5" /> تسجيل النتيجة
                                            </button>
                                        )}
                                        {recordable && !canRecordResults && (
                                            <span className="text-xs text-slate-400">لا تملك صلاحية تسجيل النتيجة</span>
                                        )}
                                        {canRecord && !canOpenResultModal && (
                                            <span className="text-xs text-amber-600 bg-amber-50 px-2 py-1 rounded inline-flex items-center gap-1">
                                                <AlertCircle className="w-3 h-3" /> تسجيل نتيجة هذا النوع قيد التطوير
                                            </span>
                                        )}
                                        {canEditResult && (
                                            <button onClick={() => setEditReasonTask(task)}
                                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 text-xs font-bold hover:bg-indigo-100 transition-colors">
                                                <ClipboardCheck className="w-3.5 h-3.5" /> تعديل النتيجة
                                            </button>
                                        )}
                                        {task.task_type === 'device_demo' && contractContextNote && contractDemoTaskIds.length === 0 && (
                                            <span className="text-xs text-amber-700 bg-amber-50 px-2 py-1 rounded inline-flex items-center gap-1">
                                                <AlertCircle className="w-3 h-3" /> لا يمكن إنشاء عقد من هذه الزيارة: {contractContextNote}
                                            </span>
                                        )}
                                        {contractDemoTaskIds.includes(Number(task.id)) && (
                                            <button
                                                type="button"
                                                onClick={() => navigate(`/contracts/new?visitId=${visit.id}&visitTaskId=${task.id}`)}
                                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-500 transition-colors"
                                            >
                                                <FileText className="w-3.5 h-3.5" />
                                                إنشاء عقد للزبون
                                            </button>
                                        )}
                                        {/* D17: same permission and window as the revert, no edit mode. */}
                                        {canRevert && task.result_id != null && task.source_open_task_id != null && (
                                            <CorrectResultButton openTaskId={Number(task.source_open_task_id)}
                                                resultId={Number(task.result_id)} onDone={() => void load()} />
                                        )}
                                        {canRevert && (
                                            <button onClick={() => handleRevert(task)} disabled={actionLoading === `revert-${task.id}`}
                                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-800 text-xs font-bold hover:bg-amber-100 disabled:opacity-60 transition-colors">
                                                {actionLoading === `revert-${task.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />} تراجع من هنا
                                            </button>
                                        )}
                                        {canRevert && revertPreviewError?.visitId === visitId && revertPreviewError.taskId === Number(task.id) && (
                                            <div role="alert" className="w-full text-xs text-rose-700">{revertPreviewError.message}</div>
                                        )}
                                        {canRedo && (
                                            <button onClick={() => setResultTask(task)}
                                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-bold hover:bg-amber-500 transition-colors">
                                                <ClipboardCheck className="w-3.5 h-3.5" /> إعادة إدخال النتيجة
                                            </button>
                                        )}
                                        {visit.status === 'completed' && !hasResult && !canRedo && task.status !== 'cancelled' && (
                                            <span className="text-xs text-amber-700">بانتظار إعادة إدخال النتيجة</span>
                                        )}
                                        {!canRecord && hasResult && !canEditResult && (
                                            <span className="text-xs text-emerald-600 inline-flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> النتيجة مسجّلة</span>
                                        )}
                                        {/* DEC-010 D-PB8: undo a pulled, still-pending task */}
                                        {(visit.status === 'in_progress' || (canCompleteSession && inEditSession))
                                            && task.added_via === 'pull' && !hasResult && task.status !== 'cancelled' && (
                                            <button onClick={() => handleRemovePulled(task.id)} disabled={removingTaskId === task.id}
                                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-xs font-bold hover:bg-rose-100 disabled:opacity-60 transition-colors">
                                                {removingTaskId === task.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <XCircle className="w-3.5 h-3.5" />} إلغاء السحب
                                            </button>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </Section>

                {/* ── ٧) محصلة الزيارة ── */}
                <Section icon={Flag} title="محصلة الزيارة" accent="text-emerald-600">
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-y-4 gap-x-4">
                        <Field icon={Calendar} label="تاريخ الزيارة الفعلي" value={formatDate(geo?.actual_start_time)} />
                        <Field icon={Clock} label="وقت بدء الزيارة" value={formatTime(geo?.actual_start_time)} mono />
                        <Field icon={Clock} label="وقت انتهاء الزيارة" value={formatTime(geo?.actual_end_time)} mono />
                        <Field icon={Clock} label="مدة الزيارة" value={geo?.duration_minutes != null ? `${geo.duration_minutes} دقيقة` : null} />
                        <Field icon={Ruler} label="مسافة التنقل" value={geo?.distance_meters != null ? `${geo.distance_meters} م` : null} />
                        <div>
                            <p className="text-xs text-slate-400 font-medium flex items-center gap-1"><Flag className="w-3 h-3" /> حالة الزيارة</p>
                            <span className={`inline-block text-xs font-bold px-2 py-0.5 rounded-full mt-1 ${status.bg} ${status.color}`}>{status.label}</span>
                        </div>
                    </div>

                    {geo?.location_missing && (
                        <div className="flex items-center gap-1.5 text-xs text-amber-600 mt-4">
                            <AlertTriangle className="w-3.5 h-3.5" /> لم يُسجَّل موقع GPS لهذه الزيارة
                        </div>
                    )}

                    {visit.status === 'cancelled' && (
                        <div className="mt-4 pt-4 border-t border-slate-100 bg-rose-50/40 -mx-5 -mb-5 px-5 py-4">
                            <p className="text-xs font-bold text-rose-700 flex items-center gap-1 mb-2"><XCircle className="w-4 h-4" /> سبب إلغاء الزيارة</p>
                            <p className="text-sm font-semibold text-slate-800">{dash(visit.cancellation_reason_label)}</p>
                            {visit.cancellation_notes && <p className="text-xs text-slate-500 mt-1">{visit.cancellation_notes}</p>}
                        </div>
                    )}

                    {visit.field_notes && (
                        <div className="mt-4 pt-4 border-t border-slate-100">
                            <Field icon={FileText} label="ملاحظات الميدان" value={visit.field_notes} full />
                        </div>
                    )}

                    {survey && (
                        <div className="mt-4 pt-4 border-t border-slate-100 flex items-center gap-2 text-xs">
                            <ClipboardCheck className="w-4 h-4 text-emerald-500" />
                            <span className="text-slate-500">الاستبيان:</span>
                            {survey.is_skipped ? (
                                <span className="text-amber-600 bg-amber-50 px-2 py-0.5 rounded">تم تخطّيه{survey.skip_reason ? ` — ${survey.skip_reason}` : ''}</span>
                            ) : survey.filled_at ? (
                                <span className="text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded">
                                    مُعبَّأ{survey.filled_by_name ? ` بواسطة ${survey.filled_by_name}` : ''}
                                </span>
                            ) : (
                                <span className="text-slate-400">غير مُعبَّأ</span>
                            )}
                        </div>
                    )}
                </Section>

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
