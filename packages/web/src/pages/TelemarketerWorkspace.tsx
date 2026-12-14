import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
    Headset, Phone, FileText, CheckCircle2, History, CreditCard,
    AlertTriangle, Calendar, Send, User, Clock, CheckCircle,
    MapPin, PlusCircle, MessageSquare, ThumbsUp, Wrench, Activity, Briefcase,
    Search, ChevronLeft, ChevronRight, ChevronDown, Layers, Eye, Edit3, X, Cpu, Gift, Loader2, RefreshCw,
} from '../components/ui/icons';
import { toCallInstant } from '../lib/callDateTime';
import { api } from '../lib/api';
import { getOpenTaskDetailPath } from '../lib/taskRoutes';
import { legacyVisitOutcomeLabel } from '../lib/taskDecisionLabels';
import IconButton from '../components/ui/IconButton';
import { useBranchContextStore } from '../hooks/useBranchContextStore';
import { OPEN_TASK_TYPE_LABELS, OPEN_TASK_REASON_LABELS, isHiddenOperationalTaskType, taskRequiresInstalledDevice, labelOf } from '@golden-crm/shared';
import type { OpenTask, OpenTaskType, OpenTaskReason } from '@golden-crm/shared';
import { useTelemarketingStore } from '../hooks/useTelemarketingStore';
import TeamAgendaPanel, { getAppointmentDisplayKey } from '../components/telemarketing/TeamAgendaPanel';
import AppointmentsWorkspacePanel from '../components/telemarketing/AppointmentsWorkspacePanel';
import OutcomeRecorderModal, { SaveExtras } from '../components/telemarketing/OutcomeRecorderModal';
import MessageReplyOutcomeModal from '../components/customers/MessageReplyOutcomeModal';
import { useSystemList } from '../hooks/useSystemList';
import AppointmentSchedulerModal, { CustomerOpenTask } from '../components/telemarketing/AppointmentSchedulerModal';
import CustomerQueueCard, { classificationKey, QueueCardAttrs } from '../components/telemarketing/CustomerQueueCard';
import CustomerQueueFilters, { QueueSortMode, FilterOption, ActiveChip } from '../components/telemarketing/CustomerQueueFilters';
// Reused client-profile sections, surfaced in the telemarketer detail panel
import CustomerCallLog from '../components/customers/CustomerCallLog';
import { DevicesTab } from './clientProfile/DevicesTab';
import { PurchaseHistoryTab } from './clientProfile/PurchaseHistoryTab';
import { AccountStatementTab } from './clientProfile/AccountStatementTab';
import GiftsTab from './clientProfile/GiftsTab';
import { VisitsTab } from './ClientProfile';
import ClientModal from '../components/ClientModal';
import Select from '../components/ui/Select';
import Button from '../components/ui/Button';
import Modal from '../components/ui/Modal';
import Badge from '../components/ui/Badge';
import DataTable from '../components/ui/DataTable';
import DatePicker from '../components/ui/DatePicker';
import type { Contract, Visit, TaskListItem, Appointment, CustomerOwnership, ContactEntry, Client, Candidate } from '../lib/types';
import type { TelemarketingOutcomeCode, GeoUnit } from '@golden-crm/shared';
import { OUTCOME_MAP, getOutcomeMeta, normaliseOutcomeCode, PHONE_STATUS_TO_CONTACT_ENTRY } from '@golden-crm/shared';
import { buildGeoHierarchyLabel } from '../utils/addressUtils';
import { getEntityContacts } from '../lib/contactUtils';
import { useAuthStore } from '../hooks/useAuthStore';
import NewServiceRequestModal from '../components/service-requests/NewServiceRequestModal';

// ─── Date helpers ─────────────────────────────────────────────────────────────

const formatDateKey = (date: Date) => {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
};
const parseDateKey = (value: string) => { const [y, m, d] = value.split('-').map(Number); return new Date(y, m - 1, d); };
const getToday = () => formatDateKey(new Date());
const shiftDate = (dateStr: string, days: number) => { const d = parseDateKey(dateStr); d.setDate(d.getDate() + days); return formatDateKey(d); };
const getPlanningDate = () => shiftDate(getToday(), 1);

// The page does not refresh on its own, so a plan ended meanwhile surfaces as a
// server rejection (PLANNING_DAY_CLOSED). Word it so the telemarketer refreshes.
const PLAN_CLOSED_MESSAGE = 'انتهت خطة هذا الفريق لهذا اليوم، فلا يمكن تنفيذ هذا الإجراء. اضغط «تحديث البيانات» لعرض حالتها الحالية.';
const actionErrorMessage = (err: any, fallback: string): string =>
    err?.payload?.code === 'PLANNING_DAY_CLOSED' ? PLAN_CLOSED_MESSAGE : (err?.message || fallback);
const formatDateArabic = (dateStr: string) => parseDateKey(dateStr).toLocaleDateString('ar-SY', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

// ─── Customer grouping ────────────────────────────────────────────────────────

/** A customer is the contact unit. They may have multiple open tasks. */
interface CustomerGroup {
    key: string;          // contact-target scoped when available, otherwise `${entityType}:${entityId}`
    entityType: 'candidate' | 'client';
    entityId: number;
    name: string;
    mobile: string;
    addressText: string;
    geoUnitId: number | null;
    /** Where the team goes NOW (client's current address / device installation). */
    currentGeoUnitId: number | null;
    currentAddressText: string | null;
    contactTargetId: number | undefined;
    contactTargetStatus?: string | null;
    contactTargetClosingReason?: string | null;
    contactTargetClosedAt?: string | null;
    lockedByHrUserId?: number | null;
    lockedByHrUserName?: string | null;
    /** The first item is used as the primary item for call-log linkage. */
    primaryItem: TaskListItem;
    /** All task list items for this customer. */
    allItems: TaskListItem[];
    /** Open tasks nested under this customer — drives the booking modal. */
    openTasks: CustomerOpenTask[];
    /** Derived overall status. 'booked' wins if any item is booked. */
    status: 'pending' | 'called' | 'booked';
    callOutcome?: string;
}

interface CrossTeamTarget {
    id: number;
    customerId: number;
    teamKey: string | null;
    date: string;
    status: string;
    visitType: string | null;
    latestCallOutcome: string | null;
    latestVisitId: number | null;
    closingReason: string | null;
    closedAt: string | null;
    workLocationGeoUnitId: number | null;
    workLocationName: string | null;
    /** Client's current place when it differs from the saved workLocation (decision 4). */
    currentWorkLocationName?: string | null;
    lockedByHrUserId: number | null;
    lockedByHrUserName: string | null;
    firstContactedByHrUserName: string | null;
    visitStatus: string | null;
    visitDate: string | null;
    visitTime: string | null;
    taskCount: number;
    latestTelemarketingOutcome: string | null;
    latestCallAt: string | null;
}

interface SelectedClientDetailRequest {
    clientId: number;
    client: Client | null;
    loading: boolean;
    error: string | null;
}

function groupByCustomer(items: TaskListItem[]): CustomerGroup[] {
    const map = new Map<string, CustomerGroup>();
    for (const item of items) {
        const key = item.contactTargetId ? `ct:${item.contactTargetId}` : `${item.entityType}:${item.entityId}`;
        if (!map.has(key)) {
            map.set(key, {
                key,
                entityType: item.entityType,
                entityId: item.entityId,
                name: item.name,
                mobile: item.mobile,
                addressText: item.addressText,
                geoUnitId: item.geoUnitId,
                currentGeoUnitId: item.currentGeoUnitId ?? null,
                currentAddressText: item.currentAddressText ?? null,
                contactTargetId: item.contactTargetId,
                contactTargetStatus: item.contactTargetStatus ?? null,
                contactTargetClosingReason: item.contactTargetClosingReason ?? null,
                contactTargetClosedAt: item.contactTargetClosedAt ?? null,
                lockedByHrUserId: item.lockedByHrUserId ?? null,
                lockedByHrUserName: item.lockedByHrUserName ?? null,
                primaryItem: item,
                allItems: [],
                openTasks: [],
                status: 'pending',
                callOutcome: undefined,
            });
        }
        const group = map.get(key)!;
        group.allItems.push(item);
        if (item.openTaskId != null) {
            group.openTasks.push({
                taskListItemId: item.id,
                openTaskId: item.openTaskId,
                openTaskType: item.openTaskType,
                openTaskReason: item.openTaskReason,
                openTaskStatus: item.openTaskStatus,
                openTaskExpectedDate: item.openTaskExpectedDate ?? null,
                openTaskExpectedTime: item.openTaskExpectedTime ?? null,
                periodicCommitmentState: item.periodicCommitmentState ?? null,
            });
        }
        // Status: booked > called > pending
        if (item.status === 'booked') {
            group.status = 'booked';
            group.callOutcome = item.callOutcome;
        } else if (item.status === 'called' && group.status !== 'booked') {
            group.status = 'called';
            group.callOutcome = item.callOutcome;
        }
    }
    return Array.from(map.values());
}

// ─── Contact-target lifecycle stages (§6.3 task-lifecycle-analysis.md) ────────
//
//   ضمن القائمة  →  أُضيفت للقائمة ولم يُسجَّل أي اتصال بعد
//   تم التواصل   →  سُجِّل اتصال واحد على الأقل، والـ CT لا تزال مفتوحة
//   مغلقة        →  انتهت المحاولة (حجز موعد / رفض / إغلاق يدوي)

type StatusFilter = 'all' | 'in_list' | 'contacted' | 'closed';

const statusFilterConfig: Record<StatusFilter, { label: string; activeBg: string; activeText: string; inactiveBg: string; inactiveText: string }> = {
    all:       { label: 'الكل',          activeBg: 'bg-slate-700',   activeText: 'text-white',       inactiveBg: 'bg-transparent',   inactiveText: 'text-slate-500' },
    in_list:   { label: 'ضمن القائمة',   activeBg: 'bg-sky-600',     activeText: 'text-white',       inactiveBg: 'bg-transparent',   inactiveText: 'text-slate-500' },
    contacted: { label: 'تم التواصل',    activeBg: 'bg-amber-500',   activeText: 'text-white',       inactiveBg: 'bg-transparent',   inactiveText: 'text-slate-500' },
    closed:    { label: 'مغلقة',         activeBg: 'bg-slate-600',   activeText: 'text-white',       inactiveBg: 'bg-transparent',   inactiveText: 'text-slate-500' },
};

/** Returns true if the contact target is closed for any reason. */
const isContactTargetClosed = (cg: CustomerGroup, hasAppointment: boolean): boolean => {
    if (cg.contactTargetStatus === 'closed') return true;
    if (cg.status === 'booked' || hasAppointment) return true;
    if (cg.callOutcome) {
        if (cg.callOutcome === 'manual_close') return true;
        const meta = getOutcomeMeta(cg.callOutcome);
        if (meta.closesContactTarget) return true;
    }
    return false;
};

/**
 * Maps a customer group to the 3 CT lifecycle stages.
 * Requires cgCallLogs to distinguish "ضمن القائمة" (no call yet)
 * from "تم التواصل" (attempted but not closed).
 */
const getCustomerStatusGroup = (cg: CustomerGroup, hasAppointment: boolean, cgCallLogs: any[]): StatusFilter => {
    if (isContactTargetClosed(cg, hasAppointment)) return 'closed';
    if (cgCallLogs.length > 0) return 'contacted';
    return 'in_list';
};

const getOutcomeDisplay = (code: string): { label: string; color: string; bg: string } => {
    const meta = getOutcomeMeta(code);
    const colors: Record<string, { color: string; bg: string }> = {
        no_answer: { color: 'text-orange-700', bg: 'bg-orange-100' },
        busy: { color: 'text-amber-700', bg: 'bg-amber-100' },
        not_in_service: { color: 'text-red-600', bg: 'bg-red-100' },
        wrong_number: { color: 'text-red-700', bg: 'bg-red-100' },
        not_interested: { color: 'text-red-700', bg: 'bg-red-100' },
        booked_marketing_appointment: { color: 'text-emerald-700', bg: 'bg-emerald-100' },
    };
    return { label: meta.label, ...(colors[code] ?? { color: 'text-slate-700', bg: 'bg-slate-100' }) };
};

const getInitials = (name: string) => name.trim().split(' ').map(n => n[0]).slice(0, 2).join('') || 'U';

const SOURCE_CHANNEL_LABELS: Record<string, string> = {
    Acquaintance: 'معرفة شخصية',
    PhoneCall: 'اتصال هاتفي',
    SocialMedia: 'تواصل اجتماعي',
    Campaign: 'حملة',
    App: 'تطبيق',
};

const RATING_LABELS: Record<string, string> = {
    Committed: 'ملتزم',
    NotCommitted: 'غير ملتزم',
    Undefined: 'غير مصنف',
};

const getAppointmentForCustomer = (cg: CustomerGroup, appointments: Appointment[], teamKey: string, date: string): Appointment | undefined =>
    appointments.find(a =>
        a.entityType === cg.entityType &&
        a.entityId === cg.entityId &&
        a.teamKey === teamKey &&
        a.date === date &&
        (cg.contactTargetId ? a.contactTargetId === cg.contactTargetId : true),
    );

const getPriorityLabel = (priority: string | null | undefined) => {
    if (!priority) return '-';
    if (priority === 'high') return 'عالية';
    if (priority === 'medium') return 'متوسطة';
    if (priority === 'low') return 'منخفضة';
    return priority;
};

const OwnershipBadge = ({ ownership }: { ownership?: CustomerOwnership | null }) => {
    const label = ownership?.ownerLabel || 'الشركة العامة';
    const isPersonal = (ownership?.ownerType ?? '').startsWith('personal');
    return (
        <span className={`text-xs px-1.5 py-0.5 rounded font-bold border ${
            isPersonal
                ? 'bg-indigo-50 text-indigo-700 border-indigo-100'
                : 'bg-slate-50 text-slate-600 border-slate-200'
        }`}>
            {label}
        </span>
    );
};

// ─── Component ────────────────────────────────────────────────────────────────

export default function TelemarketerWorkspace() {
    // Candidate rows for the entities on today's task list. Fetched by id — this
    // workspace used to read a globally-loaded array, so candidate cards lost their
    // name and details whenever the records page had not been opened first.
    const [candidates, setCandidates] = useState<Candidate[]>([]);
    // Client rows for exactly the clients on the open contact list (cards +
    // details panel). Loaded per list — never the branch's whole client roster,
    // which took over a minute and >100 MB on large branches.
    const [listClients, setListClients] = useState<Client[]>([]);
    const { taskLists, appointments, callLogs, availableTeams, loadData, addCallLog, addAppointment, addDirectAppointment, updateTaskListItemStatus, getTaskList, getAppointmentsForTeamDate } = useTelemarketingStore();
    const canBook = useAuthStore(state => state.hasPermission('telemarketing.appointments.book'));
    const authUser = useAuthStore(state => state.user);
    const { items: rejectionReasons } = useSystemList('telemarketing_rejection_reason');
    const [taskTypeOptions, setTaskTypeOptions] = useState<{ taskType: string; arabicLabel: string }[]>([]);
    useEffect(() => {
        api.telemarketing.taskTypeOptions().then(setTaskTypeOptions).catch(() => {});
    }, []);
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const workspaceView = searchParams.get('view') === 'appointments' ? 'appointments' : 'contacts';

    const [contracts, setContracts] = useState<Contract[]>([]);
    const [visits, setVisits] = useState<Visit[]>([]);
    const [geoUnits, setGeoUnits] = useState<GeoUnit[]>([]);
    // React to the external branch switcher (no full reload — §4).
    const branchId = useBranchContextStore(s => s.branchId);
    const [date, setDate] = useState(getPlanningDate());
    // Manual date selection — the calendar icon in the header opens this popover.
    const [isDatePickerOpen, setIsDatePickerOpen] = useState(false);
    const dateAnchorRef = useRef<HTMLButtonElement>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
    // Six advanced queue filters + sort (DEC: rich queue redesign)
    const [referrerFilter, setReferrerFilter] = useState('');
    const [stationFilter, setStationFilter] = useState('');
    const [lastOutcomeFilter, setLastOutcomeFilter] = useState('');
    const [taskTypeFilter, setTaskTypeFilter] = useState('');
    const [classificationFilter, setClassificationFilter] = useState<string[]>([]);
    const [ratingFilter, setRatingFilter] = useState<string[]>([]);
    const [periodicStateFilter, setPeriodicStateFilter] = useState<string[]>([]);
    const [queueSortMode, setQueueSortMode] = useState<QueueSortMode>('station');
    const [filtersOpen, setFiltersOpen] = useState(false);
    const appointmentDate = date;

    const changeDateBy = useCallback((days: number) => setDate(prev => shiftDate(prev, days)), []);
    const goToPlanningDate = useCallback(() => setDate(getPlanningDate()), []);

    // The page never refreshes on its own: data loads on open and when the date,
    // branch or filters change, otherwise only through «تحديث البيانات».
    // A plan ended meanwhile is still enforced by the server (PLANNING_DAY_CLOSED).
    const [refreshing, setRefreshing] = useState(false);
    const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
    const [crossTeamReloadKey, setCrossTeamReloadKey] = useState(0);

    useEffect(() => {
        setLastRefreshedAt(null);
        void loadData(date, appointmentDate).then(() => setLastRefreshedAt(new Date()));
        setSelectedCustomerKey(null);
        // Only light reference data is loaded for the whole page. Clients come
        // per contact list, and contracts / maintenance requests / visits per
        // selected customer (effects below) — never the branch's full tables.
        let active = true;
        api.geoUnits.list()
            .then(g => { if (active) setGeoUnits(g); })
            .catch(() => { if (active) setGeoUnits([]); });
        setVisits([]); // reset while a new date/customer set is loading
        return () => { active = false; };
    }, [loadData, date, appointmentDate, branchId]);

    // Manual refresh: the operational snapshot and the cross-team targets together.
    const refreshNow = useCallback(async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
            await loadData(date, appointmentDate);
            setCrossTeamReloadKey(key => key + 1);
            setLastRefreshedAt(new Date());
        } finally {
            setRefreshing(false);
        }
    }, [refreshing, loadData, date, appointmentDate]);

    const [selectedTeamKey, setSelectedTeamKey] = useState<string>('');
    const [selectedCustomerKey, setSelectedCustomerKey] = useState<string | null>(null);
    // The customer an outcome flow acts on, from the outcome modal to its last
    // follow-up dialog. Saving a call can drop the customer from the active filter
    // («ضمن القائمة»); while pinned, the selection stays on them instead of
    // jumping to the next card, so no dialog or retry lands on another customer.
    const [pinnedCustomerKey, setPinnedCustomerKey] = useState<string | null>(null);
    // Below md the page is a single-column master-detail, so we must NOT auto-select
    // the first customer (that would trap the user on a detail with no way back to
    // the list). Desktop/tablet keep the always-visible detail + auto-select.
    const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches);
    useEffect(() => {
        const mq = window.matchMedia('(max-width: 767px)');
        const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
        mq.addEventListener('change', handler);
        return () => mq.removeEventListener('change', handler);
    }, []);

    const pendingTeamSelectionRef = useRef<string | null>(null);
    const [lastBookedAppointment, setLastBookedAppointment] = useState<{
        key: string;
        customerName: string;
        teamKey: string;
        date: string;
        timeSlot: string;
    } | null>(null);

    const setWorkspaceView = useCallback((view: 'contacts' | 'appointments') => {
        const next = new URLSearchParams(searchParams);
        if (view === 'contacts') next.delete('view');
        else next.set('view', view);
        setSearchParams(next);
    }, [searchParams, setSearchParams]);

    const showBookedAppointment = useCallback(() => {
        if (!lastBookedAppointment) return;
        pendingTeamSelectionRef.current = lastBookedAppointment.teamKey;
        setDate(lastBookedAppointment.date);
        setSelectedTeamKey(lastBookedAppointment.teamKey);
        setWorkspaceView('appointments');
    }, [lastBookedAppointment, setWorkspaceView]);

    useEffect(() => {
        const validKeys = availableTeams.map(t => t.key);
        const pendingTeamKey = pendingTeamSelectionRef.current;
        if (pendingTeamKey && validKeys.includes(pendingTeamKey)) {
            pendingTeamSelectionRef.current = null;
            setSelectedTeamKey(pendingTeamKey);
            return;
        }
        if (pendingTeamKey && validKeys.length > 0) {
            pendingTeamSelectionRef.current = null;
        }
        if (!validKeys.includes(selectedTeamKey)) {
            setSelectedTeamKey(validKeys[0] || '');
            setSelectedCustomerKey(null);
        }
    }, [availableTeams, selectedTeamKey]);

    const activeTaskList = useMemo(() => {
        if (!selectedTeamKey) return null;
        return getTaskList(selectedTeamKey, date);
    }, [getTaskList, selectedTeamKey, date, taskLists]);

    // Group task list items by customer — each customer appears exactly once.
    const customerGroups = useMemo((): CustomerGroup[] => {
        const raw = activeTaskList?.items || [];
        // Keep the list's own (route) order whatever the call outcome: a called or
        // booked customer must not sink below the uncalled ones, so the caller can
        // see which customer to retry and which station is fully done. The status
        // tabs and the «حالة جهة الاتصال» sort separate them when wanted.
        return groupByCustomer(raw);
    }, [activeTaskList]);

    const teamAppointments = useMemo(() => getAppointmentsForTeamDate(selectedTeamKey, appointmentDate), [getAppointmentsForTeamDate, selectedTeamKey, appointmentDate, appointments]);

    // HH:MM times already booked for the selected team on the plan date. The
    // booking conflict guard (visitBooking.ts) keys on (team + date + HH:MM),
    // so surfacing these lets the telemarketer pick any other free minute.
    const bookedTimes = useMemo(
        () => teamAppointments.map(a => String(a.timeSlot || '').slice(0, 5)).filter(Boolean),
        [teamAppointments],
    );

    const getCustomerAppointment = useCallback((cg: CustomerGroup) => getAppointmentForCustomer(cg, teamAppointments, selectedTeamKey, appointmentDate), [teamAppointments, selectedTeamKey, appointmentDate]);

    // The client ids on the board as a stable key, so a store update that keeps
    // the same clients (e.g. after a call) does not re-fetch everything.
    const clientIdsKey = useMemo(
        () => Array.from(new Set(
            customerGroups.filter(cg => cg.entityType === 'client').map(cg => cg.entityId),
        )).sort((a, b) => a - b).join(','),
        [customerGroups],
    );

    useEffect(() => {
        const clientIds = clientIdsKey ? clientIdsKey.split(',').map(Number) : [];
        if (clientIds.length === 0) {
            setCrossTeamTargetsByClient({});
            setCrossTeamLoading(false);
            return;
        }

        // One request for the whole board (it used to be one request per client).
        // Loads with the board and on «تحديث البيانات» (crossTeamReloadKey); never on a timer.
        let cancelled = false;
        setCrossTeamLoading(true);
        api.telemarketing.customersTargetsToday(clientIds, date)
            .then(result => {
                if (cancelled) return;
                const next: Record<number, CrossTeamTarget[]> = {};
                clientIds.forEach(clientId => {
                    next[clientId] = (result.itemsByCustomer?.[String(clientId)] || []) as CrossTeamTarget[];
                });
                setCrossTeamTargetsByClient(next);
            })
            .catch(() => {
                if (!cancelled) setCrossTeamTargetsByClient({});
            })
            .finally(() => {
                if (!cancelled) setCrossTeamLoading(false);
            });

        return () => {
            cancelled = true;
        };
    }, [clientIdsKey, date, crossTeamReloadKey]);

    // Client rows for the open list: one contextual request per list, reloaded
    // with «تحديث البيانات». Same access as the per-item client-details call.
    const activeTaskListId = activeTaskList?.id ?? null;
    useEffect(() => {
        if (!activeTaskListId || !clientIdsKey) {
            setListClients([]);
            return;
        }
        let active = true;
        api.telemarketing.taskListClients(activeTaskListId)
            .then(rows => {
                if (!active) return;
                setListClients(rows as Client[]);
            })
            .catch(err => {
                if (!active) return;
                console.error('Failed to load contact list clients:', err);
                setListClients([]);
            });
        return () => { active = false; };
    }, [activeTaskListId, clientIdsKey, crossTeamReloadKey]);

    // One scoped request for exactly the candidate ids on the board.
    const candidateIdsKey = useMemo(
        () => customerGroups.filter(cg => cg.entityType === 'candidate').map(cg => cg.entityId).sort((a, b) => a - b).join(','),
        [customerGroups],
    );

    useEffect(() => {
        if (!candidateIdsKey) { setCandidates([]); return; }
        let active = true;
        api.candidates.listPaged({ ids: candidateIdsKey, limit: 500 })
            .then(res => { if (active) setCandidates(res.items as Candidate[]); })
            .catch(err => { if (active) { console.error('Failed to load board candidates:', err); setCandidates([]); } });
        return () => { active = false; };
    }, [candidateIdsKey]);

    // ── Rich-card attributes + filter inputs, computed per customer ──────────
    const clientsById = useMemo(() => new Map(listClients.map(c => [c.id, c])), [listClients]);
    const candidatesById = useMemo(() => new Map(candidates.map(c => [c.id, c])), [candidates]);
    const geoUnitsById = useMemo(() => new Map(geoUnits.map(g => [g.id, g])), [geoUnits]);
    const latestOutcomeByEntity = useMemo(() => {
        const m = new Map<string, { outcome: string; ts: number }>();
        callLogs.forEach(l => {
            const k = `${l.entityType}:${l.entityId}`;
            const ts = new Date(l.timestamp).getTime();
            const prev = m.get(k);
            if (!prev || ts > prev.ts) m.set(k, { outcome: l.outcome, ts });
        });
        return m;
    }, [callLogs]);

    interface CardComputed {
        attrs: QueueCardAttrs;
        referrerName: string;
        stationId: number | null;
        /** The saved station the card was generated at — its place in the route. */
        routeStationLabel: string | null;
        taskTypes: string[];
        periodicStates: string[];
        lastOutcome: string;
        classKey: 'FOP' | 'OP' | 'LEAD' | null;
        ratingKey: string | null;
        ownershipLabel: string | null;
    }
    const cardData = useMemo(() => {
        const m = new Map<string, CardComputed>();
        customerGroups.forEach(cg => {
            const client = cg.entityType === 'client' ? clientsById.get(cg.entityId) : undefined;
            const cand = cg.entityType === 'candidate' ? candidatesById.get(cg.entityId) : undefined;
            const rec: any = client || cand;
            const fullName = client
                ? [client.firstName, client.fatherName, client.lastName].filter(Boolean).join(' ') || client.name || cg.name
                : cand
                    ? [cand.firstName, cand.lastName].filter(Boolean).join(' ') || cg.name
                    : cg.name;
            const referrerName = (client?.referrerName || cand?.referralNameSnapshot || '').trim();
            // Client-address decision 1: the card keeps its place in the route by
            // the saved station, but shows where the team goes now, and warns when
            // that place is outside the team's route for the day.
            const stationId = cg.geoUnitId ?? null;
            const routeStationLabel = stationId != null
                ? (geoUnitsById.get(stationId)?.name || cg.addressText || null)
                : (cg.addressText || null);
            const currentId = cg.currentGeoUnitId ?? null;
            const stationLabel = currentId != null
                ? (geoUnitsById.get(currentId)?.name || routeStationLabel)
                : routeStationLabel;
            const routeZones = activeTaskList?.stationOrder ?? [];
            const outsideRoute = currentId != null
                && currentId !== stationId
                && routeZones.length > 0
                && !routeZones.includes(currentId);
            const classification =
                client?.candidateStatus === 'OP' || client?.candidateStatus === 'FOP' || client?.candidateStatus === 'LEAD'
                    ? client.candidateStatus
                    : null;
            const classKey = classificationKey(classification, cg.entityType);
            const ratingKey = client?.rating === 'Committed' || client?.rating === 'NotCommitted' ? client.rating : null;
            const ownershipLabel = cg.entityType === 'client'
                ? (cg.primaryItem.ownership?.ownerLabel || 'عامة')
                : null;
            m.set(cg.key, {
                attrs: {
                    fullName,
                    nickname: rec?.nickname ?? null,
                    entityType: cg.entityType,
                    gender: client?.gender ?? null,
                    dataQuality: client?.dataQuality ?? null,
                    classification,
                    rating: client?.rating ?? null,
                    stationLabel,
                    outsideRoute,
                    taskCount: cg.openTasks.length,
                },
                referrerName,
                stationId,
                routeStationLabel,
                taskTypes: cg.openTasks.map(t => t.openTaskType || '').filter(Boolean),
                periodicStates: cg.openTasks.map(t => t.periodicCommitmentState || '').filter(Boolean),
                lastOutcome: latestOutcomeByEntity.get(`${cg.entityType}:${cg.entityId}`)?.outcome || '',
                classKey,
                ratingKey,
                ownershipLabel,
            });
        });
        return m;
    }, [customerGroups, clientsById, candidatesById, geoUnitsById, latestOutcomeByEntity, activeTaskList?.stationOrder]);

    const referrerOptions = useMemo<FilterOption[]>(() => {
        const s = new Set<string>();
        cardData.forEach(d => { if (d.referrerName) s.add(d.referrerName); });
        return Array.from(s).sort((a, b) => a.localeCompare(b, 'ar')).map(v => ({ value: v, label: v }));
    }, [cardData]);
    const stationOptions = useMemo<FilterOption[]>(() => {
        const m = new Map<string, string>();
        cardData.forEach(d => { if (d.stationId != null) m.set(String(d.stationId), d.routeStationLabel || String(d.stationId)); });
        return Array.from(m.entries())
            .sort((a, b) => a[1].localeCompare(b[1], 'ar'))
            .map(([value, label], i) => ({ value, label: `محطة ${i + 1} — ${label}` }));
    }, [cardData]);
    const outcomeOptions = useMemo<FilterOption[]>(() => {
        const s = new Set<string>();
        cardData.forEach(d => { if (d.lastOutcome) s.add(d.lastOutcome); });
        return Array.from(s).map(code => ({ value: code, label: getOutcomeMeta(code).label }));
    }, [cardData]);
    const taskTypeOptionsFilter = useMemo<FilterOption[]>(() => {
        const s = new Set<string>();
        cardData.forEach(d => d.taskTypes.forEach(t => s.add(t)));
        return Array.from(s)
            .filter(t => !isHiddenOperationalTaskType(t))
            .map(t => ({ value: t, label: (OPEN_TASK_TYPE_LABELS as Record<string, string>)[t] || t }));
    }, [cardData]);

    const toggleClassification = useCallback((v: string) => setClassificationFilter(prev => prev.includes(v) ? prev.filter(x => x !== v) : [...prev, v]), []);
    const toggleRating = useCallback((v: string) => setRatingFilter(prev => prev.includes(v) ? prev.filter(x => x !== v) : [...prev, v]), []);
    const togglePeriodicState = useCallback((v: string) => setPeriodicStateFilter(prev => prev.includes(v) ? prev.filter(x => x !== v) : [...prev, v]), []);
    // DEC-031: the server sends a state only to holders of the tracking permission,
    // so no states in the list → no options → the filter stays hidden.
    const periodicStateOptions = useMemo(() => {
        const options = [
            { value: 'outside', label: 'خارج الالتزام' },
            { value: 'within', label: 'ضمن الالتزام' },
            { value: 'neutral', label: 'حيادي' },
        ].map(o => ({ ...o, count: [...cardData.values()].filter(d => d.periodicStates.includes(o.value)).length }));
        return options.some(o => o.count > 0) ? options : [];
    }, [cardData]);
    const clearAllFilters = useCallback(() => {
        setReferrerFilter(''); setStationFilter(''); setLastOutcomeFilter('');
        setTaskTypeFilter(''); setClassificationFilter([]); setRatingFilter([]);
        setPeriodicStateFilter([]);
    }, []);
    const activeChips = useMemo<ActiveChip[]>(() => {
        const chips: ActiveChip[] = [];
        if (referrerFilter) chips.push({ key: 'ref', label: `وسيط: ${referrerFilter}`, onRemove: () => setReferrerFilter('') });
        if (stationFilter) chips.push({ key: 'st', label: stationOptions.find(o => o.value === stationFilter)?.label || 'محطة', onRemove: () => setStationFilter('') });
        if (lastOutcomeFilter) chips.push({ key: 'oc', label: getOutcomeMeta(lastOutcomeFilter).label, onRemove: () => setLastOutcomeFilter('') });
        if (taskTypeFilter) chips.push({ key: 'tt', label: (OPEN_TASK_TYPE_LABELS as Record<string, string>)[taskTypeFilter] || taskTypeFilter, onRemove: () => setTaskTypeFilter('') });
        classificationFilter.forEach(v => chips.push({ key: `cl_${v}`, label: v, onRemove: () => toggleClassification(v) }));
        ratingFilter.forEach(v => chips.push({ key: `rt_${v}`, label: v === 'Committed' ? 'ملتزم' : 'غير ملتزم', onRemove: () => toggleRating(v) }));
        const periodicLabel: Record<string, string> = { outside: 'خارج الالتزام', within: 'ضمن الالتزام', neutral: 'حيادي' };
        periodicStateFilter.forEach(v => chips.push({ key: `pc_${v}`, label: `دورية: ${periodicLabel[v] || v}`, onRemove: () => togglePeriodicState(v) }));
        return chips;
    }, [referrerFilter, stationFilter, lastOutcomeFilter, taskTypeFilter, classificationFilter, ratingFilter, periodicStateFilter, stationOptions, toggleClassification, toggleRating, togglePeriodicState]);

    const counts = useMemo(() => {
        const cgLogs = (cg: CustomerGroup) =>
            callLogs.filter(l => l.entityId === cg.entityId && l.entityType === cg.entityType);
        return {
            in_list:   customerGroups.filter(cg => getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs(cg)) === 'in_list').length,
            contacted: customerGroups.filter(cg => getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs(cg)) === 'contacted').length,
            closed:    customerGroups.filter(cg => getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs(cg)) === 'closed').length,
        };
    }, [customerGroups, teamAppointments, callLogs, selectedTeamKey, date]);

    const filteredGroups = useMemo(() => {
        let result = customerGroups;
        if (statusFilter !== 'all') {
            result = result.filter(cg => {
                const cgLogs = callLogs.filter(l => l.entityId === cg.entityId && l.entityType === cg.entityType);
                return getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs) === statusFilter;
            });
        }
        if (searchQuery) {
            const q = searchQuery.toLowerCase();
            result = result.filter(cg => {
                const d = cardData.get(cg.key);
                return cg.name.toLowerCase().includes(q)
                    || (d?.attrs.fullName || '').toLowerCase().includes(q)
                    || (cg.mobile && cg.mobile.toLowerCase().includes(q));
            });
        }
        // Six advanced filters
        result = result.filter(cg => {
            const d = cardData.get(cg.key);
            if (!d) return true;
            if (referrerFilter && d.referrerName !== referrerFilter) return false;
            if (stationFilter && String(d.stationId ?? '') !== stationFilter) return false;
            if (lastOutcomeFilter && d.lastOutcome !== lastOutcomeFilter) return false;
            if (taskTypeFilter && !d.taskTypes.includes(taskTypeFilter)) return false;
            if (classificationFilter.length > 0 && !(d.classKey && classificationFilter.includes(d.classKey))) return false;
            if (ratingFilter.length > 0 && !(d.ratingKey && ratingFilter.includes(d.ratingKey))) return false;
            if (periodicStateFilter.length > 0 && !d.periodicStates.some(s => periodicStateFilter.includes(s))) return false;
            return true;
        });
        // Sort: by work-scope station order, or by contact-target lifecycle stage
        const stageRank = (cg: CustomerGroup) => {
            const cgLogs = callLogs.filter(l => l.entityId === cg.entityId && l.entityType === cg.entityType);
            const s = getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs);
            return s === 'in_list' ? 0 : s === 'contacted' ? 1 : s === 'closed' ? 3 : 2;
        };
        const sorted = [...result];
        if (queueSortMode === 'station') {
            // «ترتيب نطاق العمل»: the route's station order (start → end), not the
            // station name. Stations outside the scope / no station go last; the
            // name keeps customers of one station together otherwise.
            const position = new Map((activeTaskList?.stationOrder ?? []).map((geoUnitId, index) => [geoUnitId, index]));
            const rank = (cg: CustomerGroup) => {
                const stationId = cardData.get(cg.key)?.stationId;
                return stationId != null ? position.get(stationId) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
            };
            const label = (cg: CustomerGroup) => cardData.get(cg.key)?.routeStationLabel || '';
            sorted.sort((a, b) => (rank(a) - rank(b)) || label(a).localeCompare(label(b), 'ar'));
        } else {
            sorted.sort((a, b) => stageRank(a) - stageRank(b));
        }
        return sorted;
    }, [customerGroups, statusFilter, searchQuery, callLogs, getCustomerAppointment, cardData,
        referrerFilter, stationFilter, lastOutcomeFilter, taskTypeFilter, classificationFilter, ratingFilter, periodicStateFilter, queueSortMode,
        activeTaskList?.stationOrder]);

    // Auto-select first customer when list changes.
    useEffect(() => {
        if (pinnedCustomerKey) return;
        if (selectedCustomerKey && !filteredGroups.some(cg => cg.key === selectedCustomerKey)) {
            setSelectedCustomerKey(filteredGroups[0]?.key || null);
            return;
        }
        if (!selectedCustomerKey && filteredGroups.length > 0 && !isMobile) {
            const firstPending = filteredGroups.find(cg => cg.status === 'pending') || filteredGroups[0];
            setSelectedCustomerKey(firstPending.key);
        }
    }, [filteredGroups, selectedCustomerKey, isMobile, pinnedCustomerKey]);

    const [activeTab, setActiveTab] = useState<'calllog' | 'devices' | 'purchase' | 'gifts' | 'account' | 'openTasks' | 'visits'>('calllog');
    // Team-agenda ("مواعيد الفريق"): a persistent, collapsible rail on desktop (lg+)
    // and an on-demand drawer on mobile/tablet — replacing the old dual placement
    // (giant empty-state block when idle + a buried 8th tab while working).
    const [agendaRailOpen, setAgendaRailOpen] = useState(true);
    const [agendaDrawerOpen, setAgendaDrawerOpen] = useState(false);
    // Mobile detail view: the secondary customer info collapses so the working
    // tabs (call log, …) get the screen. Desktop/tablet always show it.
    const [mobileInfoOpen, setMobileInfoOpen] = useState(false);
    const [isOutcomeModalOpen, setIsOutcomeModalOpen] = useState(false);
    const [isAppointmentModalOpen, setIsAppointmentModalOpen] = useState(false);
    const [appointmentMode, setAppointmentMode] = useState<'call_result' | 'direct'>('call_result');
    const [isClientEditModalOpen, setIsClientEditModalOpen] = useState(false);
    const [callLogSaveError, setCallLogSaveError] = useState<string | null>(null);
    const [openTaskDetails, setOpenTaskDetails] = useState<Record<number, OpenTask>>({});
    const [openTaskDetailsLoading, setOpenTaskDetailsLoading] = useState(false);
    // Manual close modal (also used as step-2 after reject-scheduling)
    const [isManualCloseOpen, setIsManualCloseOpen] = useState(false);
    const [manualCloseReason, setManualCloseReason] = useState('');
    const [manualCloseSaving, setManualCloseSaving] = useState(false);
    // Service task creation modal — opens after service_request outcome
    const [isServiceTaskOpen, setIsServiceTaskOpen] = useState(false);
    const [serviceTaskType, setServiceTaskType] = useState('');
    const [serviceTaskTypeLabel, setServiceTaskTypeLabel] = useState('');
    const [serviceTaskNotes, setServiceTaskNotes] = useState('');
    const [serviceTaskPriority, setServiceTaskPriority] = useState('');
    const [serviceTaskSaving, setServiceTaskSaving] = useState(false);
    const [serviceTaskDevices, setServiceTaskDevices] = useState<Array<{
        id: number;
        status: string;
        serialNumber: string | null;
        deviceModelName: string;
        eligible: boolean;
        eligibilityReason: string;
    }>>([]);
    const [serviceTaskDeviceId, setServiceTaskDeviceId] = useState('');
    const [serviceTaskDevicesLoading, setServiceTaskDevicesLoading] = useState(false);
    const [serviceTaskDeviceError, setServiceTaskDeviceError] = useState('');
    const [pendingEmergencyCall, setPendingEmergencyCall] = useState<{
        contactId: string;
        contactNumber: string | null;
        contactLabel: string | null;
        notes: string;
        communicationMethod: 'phone' | 'cellular_text' | 'whatsapp_text' | 'whatsapp_voice';
        extras?: SaveExtras;
    } | null>(null);
    // Pre-selected contact — set when user picks a number in the contact picker
    const [preselectedContactId, setPreselectedContactId] = useState<string>('');
    // Contact picker modal (step 1 before outcome modal)
    const [isContactPickerOpen, setIsContactPickerOpen] = useState(false);
    // Message reply modal — used when updating outcome of a previously sent message
    const [isMessageReplyOpen, setIsMessageReplyOpen] = useState(false);
    const [messageReplyContactId, setMessageReplyContactId] = useState<string>('');
    const [crossTeamTargetsByClient, setCrossTeamTargetsByClient] = useState<Record<number, CrossTeamTarget[]>>({});
    const [crossTeamLoading, setCrossTeamLoading] = useState(false);
    const [selectedClientDetailRequest, setSelectedClientDetailRequest] = useState<SelectedClientDetailRequest | null>(null);
    const [selectedClientDetailReloadKey, setSelectedClientDetailReloadKey] = useState(0);

    const selectedCustomer = useMemo(() => filteredGroups.find(cg => cg.key === selectedCustomerKey)
        // A pinned customer stays selected even after leaving the active filter.
        || (pinnedCustomerKey != null && pinnedCustomerKey === selectedCustomerKey
            ? customerGroups.find(cg => cg.key === pinnedCustomerKey)
            : undefined)
        || null, [filteredGroups, customerGroups, selectedCustomerKey, pinnedCustomerKey]);

    // Pin the customer while any step of an outcome flow is open; release once the
    // last one closes (the list then re-selects as usual).
    const outcomeFlowOpen = isContactPickerOpen || isOutcomeModalOpen || isManualCloseOpen
        || isServiceTaskOpen || isAppointmentModalOpen || isClientEditModalOpen
        || isMessageReplyOpen || pendingEmergencyCall != null;
    useEffect(() => {
        setPinnedCustomerKey(prev => (outcomeFlowOpen ? prev ?? selectedCustomerKey : null));
        // Pin only on open/close: a later selection change must not re-pin.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [outcomeFlowOpen]);

    useEffect(() => {
        if (!isServiceTaskOpen || !selectedCustomer || !taskRequiresInstalledDevice(serviceTaskType)) {
            setServiceTaskDevices([]);
            setServiceTaskDeviceId('');
            setServiceTaskDevicesLoading(false);
            setServiceTaskDeviceError('');
            return;
        }
        if (selectedCustomer.entityType !== 'client') {
            setServiceTaskDevices([]);
            setServiceTaskDeviceId('');
            setServiceTaskDeviceError('هذه المهمة تحتاج زبونا مسجلا وجهازا مركبا');
            return;
        }

        let cancelled = false;
        setServiceTaskDevicesLoading(true);
        setServiceTaskDeviceError('');
        setServiceTaskDeviceId('');
        api.telemarketing.serviceTaskDevices(selectedCustomer.entityId, serviceTaskType)
            .then((rows) => {
                if (cancelled) return;
                setServiceTaskDevices(rows);
                const eligible = rows.filter(device => device.eligible);
                if (eligible.length === 1) setServiceTaskDeviceId(String(eligible[0].id));
                if (rows.length === 0) setServiceTaskDeviceError('لا يوجد جهاز مرتبط بهذا الزبون ضمن الفرع الحالي');
                else if (eligible.length === 0) setServiceTaskDeviceError('لا يوجد جهاز مؤهل لإنشاء هذه المهمة حاليا');
            })
            .catch((error: any) => {
                if (!cancelled) {
                    setServiceTaskDevices([]);
                    setServiceTaskDeviceError(error?.message || 'تعذر تحميل أجهزة الزبون');
                }
            })
            .finally(() => { if (!cancelled) setServiceTaskDevicesLoading(false); });
        return () => { cancelled = true; };
    }, [isServiceTaskOpen, selectedCustomer, serviceTaskType]);
    const listedSelectedClient = useMemo(() => {
        if (!selectedCustomer || selectedCustomer.entityType !== 'client') return null;
        return clientsById.get(selectedCustomer.entityId) || null;
    }, [selectedCustomer, clientsById]);

    useEffect(() => {
        if (!selectedCustomer || selectedCustomer.entityType !== 'client' || listedSelectedClient || !activeTaskList) {
            setSelectedClientDetailRequest(null);
            return;
        }

        const clientId = selectedCustomer.entityId;
        let cancelled = false;
        setSelectedClientDetailRequest({ clientId, client: null, loading: true, error: null });

        api.telemarketing.clientDetails(activeTaskList.id, selectedCustomer.primaryItem.id)
            .then((client: Client) => {
                if (!cancelled) {
                    setSelectedClientDetailRequest({ clientId, client, loading: false, error: null });
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setSelectedClientDetailRequest({
                        clientId,
                        client: null,
                        loading: false,
                        error: 'تعذر تحميل تفاصيل الزبون. تحقق من الصلاحية أو الاتصال ثم أعد المحاولة.',
                    });
                }
            });

        return () => { cancelled = true; };
    }, [selectedCustomer, listedSelectedClient, selectedClientDetailReloadKey, activeTaskList]);

    const updateWorkspaceClient = useCallback(async (id: number, updates: Partial<Client>) => {
        const listedClient = clientsById.get(id);
        if (listedClient) {
            // Same behaviour as the former client store: a failed save is logged,
            // not thrown, for clients already on the list.
            try {
                const updatedClient = await api.clients.update(id, { ...listedClient, ...updates });
                setListClients(current => current.map(client => (client.id === id ? updatedClient : client)));
            } catch (error) {
                console.error('Failed to update client via API:', error);
            }
            return;
        }

        const fallbackClient = selectedClientDetailRequest?.clientId === id
            ? selectedClientDetailRequest.client
            : null;
        if (!fallbackClient) {
            throw new Error('Client details are not loaded');
        }

        const updatedClient = await api.clients.update(id, { ...fallbackClient, ...updates });
        setSelectedClientDetailRequest(current => current?.clientId === id
            ? { clientId: id, client: updatedClient, loading: false, error: null }
            : current);
    }, [clientsById, selectedClientDetailRequest]);

    // Replaces the legacy bulk `api.visits.list()` load. The new field_visits
    // endpoint requires a clientId (or date) filter — so we fetch visits per
    // selected customer and adapt the shape to what the timeline below
    // expects (Visit interface in @golden-crm/shared).
    useEffect(() => {
        if (!selectedCustomer || selectedCustomer.entityType !== 'client') {
            setVisits([]);
            return;
        }
        let cancelled = false;
        api.fieldVisits.list({ clientId: selectedCustomer.entityId })
            .then((rows: any[]) => {
                if (cancelled) return;
                const adapted: Visit[] = (rows || []).map((fv: any) => ({
                    id: String(fv.id),
                    date: fv.scheduledDate || '',
                    customerId: Number(fv.clientId) || selectedCustomer.entityId,
                    employeeId: 0,
                    employeeName: fv?.team?.teamName || '',
                    outcome:
                        fv.status === 'completed' || fv.status === 'closed'
                            ? 'Completed'
                            : fv.status === 'cancelled'
                                ? 'Cancelled'
                                : 'Pending',
                    notes: fv.fieldNotes || undefined,
                }));
                setVisits(adapted);
            })
            .catch(() => { if (!cancelled) setVisits([]); });
        return () => { cancelled = true; };
    }, [selectedCustomer]);

    // Contracts of the selected client only, for the timeline (they used to be
    // loaded for the whole branch on every open). The legacy maintenance
    // requests are retired (the API answers 410) and no longer shown here.
    const selectedClientId = selectedCustomer?.entityType === 'client' ? selectedCustomer.entityId : null;
    useEffect(() => {
        setContracts([]);
        if (selectedClientId == null) return;
        let cancelled = false;
        api.contracts.list({ customerId: selectedClientId })
            .then(rows => { if (!cancelled) setContracts(rows); })
            .catch(() => { if (!cancelled) setContracts([]); });
        return () => { cancelled = true; };
    }, [selectedClientId]);
    const selectedAppointment = useMemo(() => selectedCustomer ? getCustomerAppointment(selectedCustomer) : null, [selectedCustomer, getCustomerAppointment]);
    const selectedCrossTeamTargets = useMemo(() => {
        if (!selectedCustomer || selectedCustomer.entityType !== 'client') return [];
        return crossTeamTargetsByClient[selectedCustomer.entityId] || [];
    }, [selectedCustomer, crossTeamTargetsByClient]);
    const selectedOtherTargets = useMemo(() => {
        if (!selectedCustomer) return [];
        return selectedCrossTeamTargets.filter(target => target.id !== selectedCustomer.contactTargetId);
    }, [selectedCustomer, selectedCrossTeamTargets]);
    const getOtherTeamsCount = useCallback((cg: CustomerGroup) => {
        if (cg.entityType !== 'client') return 0;
        const items = crossTeamTargetsByClient[cg.entityId] || [];
        return new Set(
            items
                .filter(item => item.id !== cg.contactTargetId && item.teamKey && item.teamKey !== selectedTeamKey)
                .map(item => item.teamKey as string),
        ).size;
    }, [crossTeamTargetsByClient, selectedTeamKey]);
    /**
     * DEC-005 D27/D28: one contact target per work location. When the same
     * person has another location in THIS team's list today, the telemarketer
     * sees two cards — flag it so both visits are arranged in one call.
     */
    const getOtherLocationsInTeamCount = useCallback((cg: CustomerGroup) => {
        if (cg.entityType !== 'client') return 0;
        const items = crossTeamTargetsByClient[cg.entityId] || [];
        return items.filter(item => item.id !== cg.contactTargetId && item.teamKey === selectedTeamKey).length;
    }, [crossTeamTargetsByClient, selectedTeamKey]);
    /** True when the appointment has been booked (controls "جدولة زيارة" button). */
    const isBookedForSelected = useMemo(() => {
        if (!selectedCustomer) return false;
        return selectedCustomer.status === 'booked' || !!selectedAppointment;
    }, [selectedCustomer, selectedAppointment]);
    /** True when the contact target is closed for ANY reason — disables call/close actions. */
    const isCtClosedForSelected = useMemo(() => {
        if (!selectedCustomer) return false;
        return activeTaskList?.status === 'closed'
            || isContactTargetClosed(selectedCustomer, !!selectedAppointment);
    }, [selectedCustomer, selectedAppointment, activeTaskList?.status]);
    const isSelectedPlanEnded = activeTaskList?.status === 'closed';

    const isLockedByOtherForSelected = useMemo(() => {
        if (!selectedCustomer?.lockedByHrUserId || !authUser?.id) return false;
        return selectedCustomer.lockedByHrUserId !== authUser.id;
    }, [selectedCustomer, authUser]);

    const directBookingTask = useMemo(() => {
        if (!selectedCustomer) return null;
        return selectedCustomer.openTasks.find(task =>
            task.openTaskId != null &&
            !!task.openTaskExpectedDate &&
            ['needs_follow_up', 'assigned', 'in_scheduling'].includes(task.openTaskStatus || ''),
        ) || null;
    }, [selectedCustomer]);

    const claimSelectedContactTarget = useCallback(async (): Promise<boolean> => {
        if (!selectedCustomer?.contactTargetId) return true;
        try {
            setCallLogSaveError(null);
            await api.telemarketing.claimContactTarget(selectedCustomer.contactTargetId);
            return true;
        } catch (err: any) {
            setCallLogSaveError(err?.message || 'جهة الاتصال مقفلة حاليا باسم تيلماركتر آخر');
            await loadData(date, appointmentDate);
            return false;
        }
    }, [selectedCustomer, loadData, date, appointmentDate]);

    const canDirectBookSelected = !!canBook && !!selectedCustomer && !isBookedForSelected
        && !isCtClosedForSelected && !isLockedByOtherForSelected && !!directBookingTask;

    const entityDetails = useMemo(() => {
        if (!selectedCustomer) return null;
        if (selectedCustomer.entityType === 'candidate') return candidates.find(c => c.id === selectedCustomer.entityId);
        if (listedSelectedClient) return listedSelectedClient;
        return selectedClientDetailRequest?.clientId === selectedCustomer.entityId
            ? selectedClientDetailRequest.client
            : null;
    }, [selectedCustomer, candidates, listedSelectedClient, selectedClientDetailRequest]);

    const entityDetailsLoading = !!selectedCustomer &&
        selectedCustomer.entityType === 'client' &&
        !listedSelectedClient &&
        (selectedClientDetailRequest?.clientId !== selectedCustomer.entityId || selectedClientDetailRequest.loading);
    const entityDetailsError = selectedCustomer?.entityType === 'client' &&
        selectedClientDetailRequest?.clientId === selectedCustomer.entityId
        ? selectedClientDetailRequest.error
        : null;

    const selectedContacts = useMemo(() => {
        if (!entityDetails) return [];
        return getEntityContacts(entityDetails as any).filter(contact => contact.number);
    }, [entityDetails]);

    const primarySelectedContact = useMemo(() => {
        return selectedContacts.find(contact => contact.isPrimary) || selectedContacts[0] || null;
    }, [selectedContacts]);

    const secondarySelectedContacts = useMemo(() => {
        if (!primarySelectedContact) return selectedContacts;
        return selectedContacts.filter(contact => contact.id !== primarySelectedContact.id && contact.number !== primarySelectedContact.number);
    }, [selectedContacts, primarySelectedContact]);

    const selectedAddressLabel = useMemo(() => {
        if (!selectedCustomer) return '';
        return buildGeoHierarchyLabel({
            geoUnits,
            neighborhoodId: selectedCustomer.currentGeoUnitId ?? selectedCustomer.geoUnitId,
            fallback: selectedCustomer.currentAddressText || selectedCustomer.addressText,
        });
    }, [geoUnits, selectedCustomer]);

    const selectedSnapshotMeta = useMemo(() => {
        const details: any = entityDetails || {};
        const rawSource = details.sourceChannel || details.referralOriginChannel || '';
        const referrers = Array.isArray(details.referrers) ? details.referrers : [];
        const referrersCount = referrers.length || (details.referrerName || details.referralNameSnapshot ? 1 : 0);
        const referrerName = details.referrerName || details.referralNameSnapshot || '';
        const rawRating = details.rating || '';
        const classification = selectedCustomer?.entityType === 'client'
            ? (details.classification || details.candidateStatus || 'زبون')
            : 'مقترح';
        return {
            classification,
            nickname: details.nickname || '',
            occupation: details.occupation || '',
            spouseOccupation: details.spouseOccupation || '',
            notes: details.notes || '',
            sourceChannel: rawSource ? labelOf(SOURCE_CHANNEL_LABELS, rawSource) : '',
            referrerName,
            referrersCount,
            rating: rawRating ? labelOf(RATING_LABELS, rawRating) : '',
            branchName: details.branchName || '',
            detailedAddress: details.detailedAddress || '',
            gpsCoordinates: details.gpsCoordinates || null,
        };
    }, [entityDetails, selectedCustomer]);

    useEffect(() => {
        if (!selectedCustomer) {
            setOpenTaskDetails({});
            setOpenTaskDetailsLoading(false);
            return;
        }

        const openTaskIds = Array.from(new Set(selectedCustomer.openTasks.map(task => task.openTaskId).filter((id): id is number => typeof id === 'number')));
        if (openTaskIds.length === 0) {
            setOpenTaskDetails({});
            setOpenTaskDetailsLoading(false);
            return;
        }

        let cancelled = false;
        setOpenTaskDetailsLoading(true);
        Promise.all(openTaskIds.map(id => api.openTasks.get(id)))
            .then(rows => {
                if (cancelled) return;
                const details: Record<number, OpenTask> = {};
                rows.forEach(row => {
                    details[row.id] = row;
                });
                setOpenTaskDetails(details);
            })
            .catch(() => {
                if (!cancelled) setOpenTaskDetails({});
            })
            .finally(() => {
                if (!cancelled) setOpenTaskDetailsLoading(false);
            });

        return () => {
            cancelled = true;
        };
    }, [selectedCustomer]);

    // ── Call outcome handler ──────────────────────────────────────────────────

    const handleSaveOutcome = async (contactId: string, outcome: TelemarketingOutcomeCode, notes: string, extras?: SaveExtras) => {
        if (!selectedCustomer || !activeTaskList) {
            throw new Error('تعذر حفظ النتيجة لأن سياق جهة الاتصال لم يعد متاحاً. أعد فتح النافذة وحاول مجدداً.');
        }

        const meta = OUTCOME_MAP[outcome] ?? OUTCOME_MAP['no_answer'];
        const entityContacts = getEntityContacts(entityDetails as any);
        const selectedContact = entityContacts.find(c => c.id === contactId) || entityContacts[0];

        let communicationMethod: 'phone' | 'cellular_text' | 'whatsapp_text' | 'whatsapp_voice' | undefined;
        const ch = extras?.communicationChannel;
        if (ch === 'whatsapp_text') communicationMethod = 'whatsapp_text';
        else if (ch === 'whatsapp_call') communicationMethod = 'whatsapp_voice';
        else if (ch === 'cellular_text') communicationMethod = 'cellular_text';
        else communicationMethod = 'phone';

        if (outcome === 'service_request'
            && (extras?.serviceTaskType === 'emergency_maintenance'
                || extras?.serviceTaskType === 'periodic_maintenance'
                || extras?.serviceTaskType === 'golden_warranty_offer')) {
            if (selectedCustomer.entityType !== 'client') {
                throw new Error('طلب الصيانة من هذه البوابة يتطلب زبوناً مسجلاً.');
            }
            setPendingEmergencyCall({
                contactId,
                contactNumber: selectedContact?.number ?? null,
                contactLabel: selectedContact?.label ?? null,
                notes,
                communicationMethod,
                extras,
            });
            setIsOutcomeModalOpen(false);
            return;
        }

        // DEC-033 — «غير مهتم»: the server records the call, cancels or defers the
        // refused tasks and closes the target in one transaction. Nothing else is
        // written from the browser for this outcome.
        if (outcome === 'not_interested' && selectedCustomer.entityType === 'client') {
            if (!extras?.refusal) {
                throw new Error('اختر المهام المرفوضة وسبب عدم الاهتمام');
            }
            setCallLogSaveError(null);
            try {
                await api.contactTargets.recordRefusal(activeTaskList.id, selectedCustomer.primaryItem.id, {
                    refusedTaskIds: extras.refusal.taskIds,
                    reasonId: extras.refusal.reasonId,
                    reasonNote: extras.refusal.reasonNote,
                    contactId: selectedContact?.id ?? null,
                    contactNumber: selectedContact?.number ?? null,
                    contactLabel: selectedContact?.label ?? null,
                    communicationMethod: communicationMethod ?? null,
                    notes: notes || null,
                });
            } catch (err: any) {
                if (err?.payload?.code === 'PLANNING_DAY_CLOSED') throw new Error(PLAN_CLOSED_MESSAGE);
                throw new Error(actionErrorMessage(err, 'فشل تسجيل رفض الزبون — تحقق من الاتصال وحاول مجدداً'));
            }
            setIsOutcomeModalOpen(false);
            await loadData(date, appointmentDate);
            setTimeout(() => {
                const pendingGroups = filteredGroups.filter(cg => cg.status === 'pending' && cg.key !== selectedCustomer.key);
                if (pendingGroups.length > 0) setSelectedCustomerKey(pendingGroups[0].key);
            }, 500);
            return;
        }

        // Log the call — failure is surfaced to the user rather than swallowed.
        setCallLogSaveError(null);
        let bookingCallLogId: string | null = null;
        try {
            const savedCallLog = await addCallLog({
                entityType: selectedCustomer.entityType,
                entityId: selectedCustomer.entityId,
                taskListId: activeTaskList.id,
                taskListItemId: selectedCustomer.primaryItem.id,
                teamKey: selectedTeamKey,
                outcome,
                contactLabel: selectedContact?.label,
                contactNumber: selectedContact?.number,
                notes,
                communicationMethod,
            });
            bookingCallLogId = savedCallLog.id;
        } catch (err: any) {
            if (err?.payload?.code === 'PLANNING_DAY_CLOSED') throw new Error(PLAN_CLOSED_MESSAGE);
            throw new Error('فشل حفظ سجل الاتصال — تحقق من الاتصال وحاول مجدداً');
        }

        // Also save to customer_call_logs for client entities.
        if (selectedCustomer.entityType === 'client' && entityDetails?.id) {
            await api.customerCalls.create(entityDetails.id, {
                contactId: selectedContact?.id || null,
                contactNumber: selectedContact?.number || null,
                contactLabel: selectedContact?.label || null,
                outcome,
                notes: notes || null,
                sourceType: 'telemarketing_task',
                sourceId: selectedCustomer.primaryItem.id,
                taskId: selectedCustomer.primaryItem.openTaskId ?? null,
                taskListId: activeTaskList.id,
                taskListItemId: selectedCustomer.primaryItem.id,
                answeredBy: extras?.answeredBy ?? null,
                communicationChannel: extras?.communicationChannel ?? null,
                status: extras?.status ?? 'completed',
                callDate: toCallInstant(extras?.callDateTime),
                actionLog: {},
            }).catch(() => {});
        }

        // Apply phone status update to the selected contact (for not_reached outcomes)
        if (
            meta.requiresPhoneStatusUpdate &&
            extras?.phoneStatusUpdate &&
            selectedContact?.id &&
            selectedCustomer.entityType === 'client' &&
            entityDetails?.contacts
        ) {
            const newContactStatus = PHONE_STATUS_TO_CONTACT_ENTRY[extras.phoneStatusUpdate] as ContactEntry['status'];
            if (newContactStatus) {
                const updatedContacts = (entityDetails.contacts as ContactEntry[]).map(c =>
                    c.id === selectedContact.id ? { ...c, status: newContactStatus } : c
                );
                await updateWorkspaceClient(selectedCustomer.entityId, { contacts: updatedContacts }).catch(() => {});
            }
        }

        // Follow-up outcomes: set expected date, priority, and structured waiting reason
        // DEC-006 D39: customer_requested_followup replaces other_company_callback + seen_offer_callback.
        // The two legacy codes are retained in the list so historical records still update correctly.
        const isFollowUpOc = ['currently_busy', 'customer_requested_followup', 'other_company_callback', 'seen_offer_callback'].includes(outcome);
        if (isFollowUpOc && selectedCustomer.entityType === 'client') {
            const taskUpdate: Record<string, any> = { status: 'needs_follow_up' };
            if (extras?.followUpDueDate) taskUpdate.expectedDate = extras.followUpDueDate;
            if (extras?.followUpPriority) taskUpdate.priority = extras.followUpPriority;
            if (extras?.rescheduleReason) {
                taskUpdate.waitingReasonText = extras.rescheduleReason;
                taskUpdate.notes = `متابعة — ${extras.rescheduleReason}`;
            }
            await Promise.all(
                selectedCustomer.openTasks
                    .filter(ot => ot.openTaskId != null)
                    .map(ot => api.openTasks.update(ot.openTaskId!, taskUpdate).catch(() => {}))
            );
        }

        // ── Inline appointment booking — atomic: no separate modal ──────────────
        if (outcome === 'booked_marketing_appointment' && extras?.visitDate && extras?.visitTime && activeTaskList) {
            // Filter out tasks with no linked openTaskId (backend rejects null IDs via G-PL-05)
            const selectedTaskEntries = selectedCustomer.openTasks
                .filter(t => t.openTaskId != null)
                .map(t => ({
                    taskListItemId: t.taskListItemId,
                    openTaskId: t.openTaskId,
                    taskType: t.openTaskType || 'device_demo',
                }));

            const bookedAppointment = {
                entityId: selectedCustomer.entityId,
                teamKey: selectedTeamKey,
                date: extras.visitDate,
                timeSlot: extras.visitTime,
            };

            try {
                await addAppointment({
                    entityType: selectedCustomer.entityType,
                    entityId: selectedCustomer.entityId,
                    customerName: selectedCustomer.name,
                    customerAddress: selectedCustomer.currentAddressText || selectedCustomer.addressText,
                    customerMobile: selectedCustomer.mobile,
                    teamKey: selectedTeamKey,
                    taskListItemId: selectedCustomer.primaryItem.id,
                    taskListId: activeTaskList.id,
                    date: bookedAppointment.date,
                    timeSlot: extras.visitTime,
                    occupation: '',
                    waterSource: extras.waterSource || '',
                    notes: extras.technicianNotes || '',
                    visitTasks: selectedTaskEntries.map(t => t.taskType),
                    requestedDeviceModelId: null,
                    requestedDeviceName: '',
                }, selectedTaskEntries.length > 0 ? selectedTaskEntries : undefined, {
                    callLogId: bookingCallLogId,
                    telemarketerNotes: notes || null,
                    answeredBy: extras?.answeredBy ?? null,
                    fieldInstructions: extras?.technicianNotes ?? null,
                });
            } catch (err: any) {
                throw new Error(actionErrorMessage(err, 'فشل حجز الموعد — تحقق من التفاصيل وحاول مجدداً'));
            }

            // The visit is committed. Leave the editable validation state before
            // secondary synchronization can publish the new slot back to the modal.
            setIsOutcomeModalOpen(false);

            let clientSyncFailed = false;
            if (selectedCustomer.entityType === 'client' && extras.waterSource) {
                try {
                    await updateWorkspaceClient(selectedCustomer.entityId, { waterSource: extras.waterSource });
                } catch {
                    clientSyncFailed = true;
                }
            }
            // Mark as booked AFTER appointment is confirmed.
            await Promise.all(selectedCustomer.allItems.map(item =>
                updateTaskListItemStatus(activeTaskList.id, item.id, 'booked', outcome)
            ));
            await loadData(date, appointmentDate);
            setLastBookedAppointment({
                ...bookedAppointment,
                key: getAppointmentDisplayKey(bookedAppointment),
                customerName: selectedCustomer.name,
            });
            if (clientSyncFailed) {
                setCallLogSaveError('تم حجز الموعد بنجاح، لكن تعذر تحديث مصدر المياه في بيانات الزبون.');
            }
            return;
        }

        // ── Normal flow for all other outcomes ────────────────────────────────────
        const newStatus = meta.itemStatusAfterSave;
        await Promise.all(selectedCustomer.allItems.map(item =>
            updateTaskListItemStatus(activeTaskList.id, item.id, newStatus, outcome)
        ));

        setIsOutcomeModalOpen(false);

        if (extras?.rejectScheduling) {
            setManualCloseReason(extras.rejectionReason ?? '');
            setIsManualCloseOpen(true);
        } else if (outcome === 'service_request' && extras?.serviceTaskType) {
            setServiceTaskType(extras.serviceTaskType);
            const foundLabel = taskTypeOptions.find(t => t.taskType === extras.serviceTaskType)?.arabicLabel;
            setServiceTaskTypeLabel(foundLabel ?? extras.serviceTaskType);
            setServiceTaskNotes('');
            setServiceTaskPriority('');
            setServiceTaskDeviceId('');
            setServiceTaskDeviceError('');
            setIsServiceTaskOpen(true);
        } else if (meta.opensAppointment) {
            // Fallback: legacy path if inline data is missing
            setAppointmentMode('call_result');
            setIsAppointmentModalOpen(true);
        } else if (outcome === 'address_updated' || outcome === 'new_number') {
            setIsClientEditModalOpen(true);
        } else if (newStatus !== 'pending') {
            setTimeout(() => {
                const pendingGroups = filteredGroups.filter(cg => cg.status === 'pending' && cg.key !== selectedCustomer.key);
                if (pendingGroups.length > 0) setSelectedCustomerKey(pendingGroups[0].key);
            }, 500);
        }
    };

    // ── Appointment save handler ──────────────────────────────────────────────

    const handleSaveAppointment = async (data: {
        visitDate?: string;
        visitTime: string;
        selectedTaskEntries: import('../components/telemarketing/AppointmentSchedulerModal').SelectedTaskEntry[];
        waterSource: string;
        requestedDeviceModelId: number | null;
        requestedDeviceName: string;
        technicianNotes: string;
    }) => {
        if (!selectedCustomer || !activeTaskList) return;

        const visitTaskTypes = data.selectedTaskEntries.map(t => t.taskType);
        const bookedDate = data.visitDate || appointmentDate;
        const appointmentPayload = {
            entityType: selectedCustomer.entityType,
            entityId: selectedCustomer.entityId,
            customerName: selectedCustomer.name,
            customerAddress: selectedCustomer.currentAddressText || selectedCustomer.addressText,
            customerMobile: selectedCustomer.mobile,
            teamKey: selectedTeamKey,
            taskListItemId: selectedCustomer.primaryItem.id,
            taskListId: activeTaskList.id,
            date: bookedDate,
            timeSlot: data.visitTime,
            occupation: '',
            waterSource: data.waterSource,
            notes: data.technicianNotes,
            visitTasks: visitTaskTypes,
            requestedDeviceModelId: data.requestedDeviceModelId,
            requestedDeviceName: data.requestedDeviceName,
            contactTargetId: selectedCustomer.contactTargetId,
        };

        if (appointmentMode === 'direct') {
            await addDirectAppointment(appointmentPayload, data.selectedTaskEntries);
        } else {
            await addAppointment(appointmentPayload, data.selectedTaskEntries);
        }

        // Booking succeeded; close immediately before live appointments update
        // can make the submitted slot collide with itself in the open modal.
        setIsAppointmentModalOpen(false);
        setAppointmentMode('call_result');

        let clientSyncFailed = false;
        if (selectedCustomer.entityType === 'client' && data.waterSource) {
            try {
                await updateWorkspaceClient(selectedCustomer.entityId, { waterSource: data.waterSource });
            } catch {
                clientSyncFailed = true;
            }
        }

        // Update ALL items for this customer as booked in the store.
        await Promise.all(selectedCustomer.allItems.map(item =>
            updateTaskListItemStatus(activeTaskList.id, item.id, 'booked', 'booked_marketing_appointment')
        ));

        await loadData(date, appointmentDate);
        setLastBookedAppointment({
            key: getAppointmentDisplayKey({
                entityId: selectedCustomer.entityId,
                teamKey: selectedTeamKey,
                date: bookedDate,
                timeSlot: data.visitTime,
            }),
            customerName: selectedCustomer.name,
            teamKey: selectedTeamKey,
            date: bookedDate,
            timeSlot: data.visitTime,
        });
        if (clientSyncFailed) {
            setCallLogSaveError('تم حجز الموعد بنجاح، لكن تعذر تحديث مصدر المياه في بيانات الزبون.');
        }
    };

    // ── Manual close handler ─────────────────────────────────────────────────

    const handleCreateServiceTask = async () => {
        if (!selectedCustomer || !serviceTaskType) return;
        if (taskRequiresInstalledDevice(serviceTaskType) && !serviceTaskDeviceId) {
            setServiceTaskDeviceError('يجب اختيار جهاز مؤهل قبل إنشاء المهمة');
            return;
        }
        setServiceTaskSaving(true);
        try {
            await api.telemarketing.createServiceTask({
                clientId: selectedCustomer.entityId,
                taskType: serviceTaskType,
                installedDeviceId: serviceTaskDeviceId ? Number(serviceTaskDeviceId) : undefined,
                notes: serviceTaskNotes || undefined,
                priority: serviceTaskPriority || undefined,
            });
            setIsServiceTaskOpen(false);
            setServiceTaskDeviceId('');
            setServiceTaskDevices([]);
            setServiceTaskType('');
            setServiceTaskTypeLabel('');
            setServiceTaskNotes('');
            setServiceTaskPriority('');
            await loadData(date, appointmentDate);
        } catch (err: any) {
            console.error('Service task creation failed:', err);
        } finally {
            setServiceTaskSaving(false);
        }
    };

    const handleManualClose = async () => {
        if (!selectedCustomer || !activeTaskList) return;
        if (!(await claimSelectedContactTarget())) return;
        setManualCloseSaving(true);
        try {
            await api.contactTargets.manualClose(
                activeTaskList.id,
                selectedCustomer.primaryItem.id,
                { reason: manualCloseReason || undefined },
            );
            setIsManualCloseOpen(false);
            setManualCloseReason('');
            await loadData(date, appointmentDate);
        } catch (err: any) {
            console.error('Manual close failed:', err);
            setCallLogSaveError(actionErrorMessage(err, 'فشل إغلاق جهة الاتصال'));
        } finally {
            setManualCloseSaving(false);
        }
    };

    // ── Journey events ────────────────────────────────────────────────────────

    const entityCallLogs = useMemo(() => {
        if (!selectedCustomer) return [];
        return callLogs.filter(log => log.entityId === selectedCustomer.entityId && log.entityType === selectedCustomer.entityType)
            .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    }, [selectedCustomer, callLogs]);

    const journeyEvents = useMemo(() => {
        if (!selectedCustomer) return [];
        const events: any[] = [];

        if (selectedCustomer.entityType === 'candidate') {
            const cand = candidates.find(c => c.id === selectedCustomer.entityId);
            if (cand) {
                events.push({ id: 'cand_' + cand.id, date: cand.createdAt, type: 'suggestion', icon: ThumbsUp, color: 'text-amber-600', bg: 'bg-amber-100',
                    content: <><p className="text-sm font-bold text-slate-800">تم اقتراح الزبون من قبل الوسيط <span className="text-amber-700">"{cand.referralNameSnapshot || 'غير محدد'}"</span></p><p className="text-xs text-slate-600 mt-1">المصدر: {cand.referralOriginChannel}</p></> });
            }
        }

        if (selectedCustomer.entityType === 'client') {
            const client = entityDetails as Client | null;
            if (client) {
                events.push({ id: 'client_' + client.id, date: client.createdAt, type: 'suggestion', icon: User, color: 'text-amber-600', bg: 'bg-amber-100',
                    content: <><p className="text-sm font-bold text-slate-800">تم تسجيل الزبون في النظام</p>{client.referrerName && <p className="text-xs text-slate-600 mt-1">الوسيط: {client.referrerName}</p>}</> });
            }

            contracts.filter(c => c.customerId === selectedCustomer.entityId).forEach(c => {
                events.push({ id: 'contract_' + c.id, date: c.contractDate || c.createdAt, type: 'contract', icon: FileText, color: 'text-emerald-600', bg: 'bg-emerald-100',
                    content: <><p className="text-sm font-bold text-slate-800">تم شراء جهاز <span className="text-emerald-700">"{c.deviceModelName}"</span> بعقد #{c.contractNumber}</p><p className="text-xs text-slate-600 mt-1">القيمة: {c.finalPrice.toLocaleString()} ل.س | {c.paymentType === 'cash' ? 'نقدي' : 'أقساط'}</p></> });
            });
        }

        visits.filter(v => v.customerId === selectedCustomer.entityId).forEach(v => {
            events.push({ id: 'visit_' + v.id, date: v.date, type: 'visit', icon: Calendar, color: 'text-sky-600', bg: 'bg-sky-100',
                content: <><p className="text-sm font-bold text-slate-800">زيارة {legacyVisitOutcomeLabel(v.outcome)}</p><p className="text-xs text-slate-600 mt-1">بواسطة الفني: {v.employeeName}</p>{v.notes && <p className="text-xs text-slate-500 mt-1 border border-slate-200 bg-slate-50 p-1.5 rounded">ملاحظات: {v.notes}</p>}</> });
        });

        const taskCalls = callLogs.filter(log => log.entityId === selectedCustomer.entityId && log.entityType === selectedCustomer.entityType)
            .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

        taskCalls.forEach((log, index) => {
            const isTextMsg = log.outcome === 'message_sent' || log.communicationMethod === 'cellular_text';
            const isWhatsApp = log.communicationMethod?.startsWith('whatsapp');
            const isLatest = index === taskCalls.length - 1;
            events.push({
                id: 'call_' + log.id, date: log.timestamp, type: 'call',
                icon: (isTextMsg || isWhatsApp) ? MessageSquare : Headset,
                color: isTextMsg ? 'text-amber-600' : 'text-slate-600',
                bg: isTextMsg ? 'bg-amber-50' : 'bg-slate-100',
                content: (
                    <>
                        <p className="text-sm font-bold text-slate-800 flex items-center justify-between">
                            <span>
                                {isTextMsg ? 'رسالة مُرسَلة' : 'محاولة تواصل'}{' '}
                                <span className={`px-1.5 py-0.5 rounded text-xs mr-1 ${getOutcomeDisplay(log.outcome).bg} ${getOutcomeDisplay(log.outcome).color}`}>{getOutcomeDisplay(log.outcome).label}</span>
                                {isTextMsg && (
                                    <span className="text-xs px-1.5 py-0.5 rounded border border-amber-300 bg-amber-100 text-amber-700 font-bold mr-1">منتظر رد</span>
                                )}
                            </span>
                            <span className="text-xs text-slate-500 font-bold bg-slate-100 rounded px-2 py-0.5" dir="ltr">المحاولة {index + 1}</span>
                        </p>
                        <p className="text-xs text-slate-600 mt-2" dir="ltr">{log.contactNumber} ({log.contactLabel})</p>
                        {log.notes && <p className="text-xs text-slate-500 mt-2 border border-slate-200 bg-slate-50 p-2.5 rounded shadow-sm">ملاحظات: {log.notes}</p>}
                        {isLatest && log.outcome === 'message_sent' && (
                            <button
                                onClick={() => {
                                    const contacts = entityDetails ? ((entityDetails as any).contacts as any[] ?? []) : [];
                                    const match = contacts.find((c: any) => c.number === log.contactNumber);
                                    const contactId = match?.id ?? contacts.find((c: any) => c.isPrimary)?.id ?? contacts[0]?.id ?? '';
                                    setMessageReplyContactId(contactId);
                                    setIsMessageReplyOpen(true);
                                }}
                                className="mt-3 text-xs flex items-center gap-1 text-amber-700 font-bold bg-amber-50 hover:bg-amber-100 px-3 py-2 rounded-lg border border-amber-200 transition-colors w-full justify-center shadow-sm"
                            >
                                <Edit3 className="w-3.5 h-3.5" /> تعديل نتيجة الرسالة
                            </button>
                        )}
                        {isLatest && log.outcome !== 'message_sent' && !getOutcomeMeta(log.outcome).closesContactTarget && !getOutcomeMeta(log.outcome).opensAppointment && taskCalls.length < 3 && (
                            <Button variant="secondary" size="sm" fullWidth icon={Phone} onClick={() => setIsOutcomeModalOpen(true)} className="mt-3 bg-violet-50 border-violet-200 text-violet-600 hover:bg-violet-100">
                                محاولة مرة أخرى
                            </Button>
                        )}
                        {isLatest && log.outcome !== 'message_sent' && taskCalls.length >= 3 && !getOutcomeMeta(log.outcome).closesContactTarget && !getOutcomeMeta(log.outcome).opensAppointment && (
                            <div className="mt-3 text-xs font-bold text-amber-700 bg-amber-50 rounded-lg p-3 border border-amber-200 shadow-sm flex items-start gap-2">
                                <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                                <div>
                                    3 محاولات قد تكون كافية.
                                    <button onClick={() => { setPreselectedContactId(''); setIsOutcomeModalOpen(true); }} className="block mt-1 underline text-amber-600">جرّب تغيير الرقم</button>
                                    <button onClick={() => setIsManualCloseOpen(true)} className="block mt-0.5 underline text-amber-600">أو ارفض الجدولة</button>
                                </div>
                            </div>
                        )}
                    </>
                ),
            });
        });

        return events.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    }, [selectedCustomer, entityDetails, candidates, contracts, visits, callLogs]);

    const openTaskRows = useMemo(() => {
        if (!selectedCustomer) return [];

        return selectedCustomer.openTasks.map(task => {
            const details = task.openTaskId ? openTaskDetails[task.openTaskId] : undefined;
            return {
                key: task.taskListItemId,
                id: task.openTaskId,
                taskType: details?.taskType || task.openTaskType || '-',
                taskTypeLabel: details ? (OPEN_TASK_TYPE_LABELS as Record<string, string>)[details.taskType] || details.taskType : (OPEN_TASK_TYPE_LABELS as Record<string, string>)[task.openTaskType || ''] || task.openTaskType || '-',
                contractLabel: details?.contractSnapshot?.contractNumber || '-',
                reasonLabel: details ? (OPEN_TASK_REASON_LABELS as Record<string, string>)[details.reason] || details.reason : (OPEN_TASK_REASON_LABELS as Record<string, string>)[task.openTaskReason || ''] || task.openTaskReason || '-',
                priorityLabel: getPriorityLabel(details?.priority || null),
            };
        });
    }, [selectedCustomer, openTaskDetails]);

    // ── Summary metrics ───────────────────────────────────────────────────────

    const inListCount = useMemo(() => {
        const cgLogs = (cg: CustomerGroup) => callLogs.filter(l => l.entityId === cg.entityId && l.entityType === cg.entityType);
        return customerGroups.filter(cg => getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs(cg)) === 'in_list').length;
    }, [customerGroups, callLogs, getCustomerAppointment]);
    const closedCount = useMemo(() => {
        const cgLogs = (cg: CustomerGroup) => callLogs.filter(l => l.entityId === cg.entityId && l.entityType === cg.entityType);
        return customerGroups.filter(cg => getCustomerStatusGroup(cg, !!getCustomerAppointment(cg), cgLogs(cg)) === 'closed').length;
    }, [customerGroups, callLogs, getCustomerAppointment]);
    const bookedCount = customerGroups.filter(cg => cg.status === 'booked' || !!getCustomerAppointment(cg)).length;
    const bookingRate = closedCount > 0 ? Math.round((bookedCount / closedCount) * 100) : 0;
    const totalScheduled = teamAppointments.length;
    const isPlanningDate = date === getPlanningDate();

    const renderEmptyState = (icon: React.ReactNode, message: string) => (
        <div className="flex-1 flex items-center justify-center flex-col text-slate-400 bg-slate-50 relative overflow-hidden p-6">
            {icon}
            <p className="font-bold text-slate-500 text-center mt-3 text-sm">{message}</p>
        </div>
    );

    // ── Render ────────────────────────────────────────────────────────────────

    return (
        <div className="h-full flex flex-col overflow-hidden bg-slate-100" dir="rtl">
            {/* TOP BAR */}
            <div className="bg-white border-b border-slate-200 px-4 py-3 flex items-center justify-between shadow-sm z-10 shrink-0">
                <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-violet-600 flex items-center justify-center shadow-lg shadow-violet-500/20">
                        <Headset className="w-5 h-5 text-white" />
                    </div>
                    <h1 className="text-2xl font-bold text-slate-800">إدارة المواعيد <span className="text-slate-400 font-bold text-sm">| Telemarketing</span></h1>
                </div>
                <div className="flex items-center gap-2" dir="rtl">
                    {/* Tablet only: open team agenda as a drawer. Mobile has its own
                        sub-bar below the top nav; desktop (lg+) uses the persistent rail. */}
                    <button
                        type="button"
                        onClick={() => setAgendaDrawerOpen(true)}
                        title="مواعيد الفريق"
                        className="hidden md:flex lg:hidden items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 text-xs font-bold hover:bg-emerald-100 transition-colors"
                    >
                        <Calendar className="w-4 h-4" />
                        <span>{teamAppointments.length}</span>
                    </button>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={() => void refreshNow()}
                            disabled={refreshing}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-sky-200 bg-sky-50 text-sky-700 text-xs font-bold hover:bg-sky-100 transition-colors disabled:opacity-50"
                            title="إعادة تحميل قوائم الاتصال والمواعيد من الخادم — الصفحة لا تتحدث تلقائيًا"
                        >
                            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
                            {refreshing ? 'جارٍ التحديث…' : 'تحديث البيانات'}
                        </button>
                        <span className="hidden sm:inline text-[11px] font-bold text-slate-400">
                            {lastRefreshedAt
                                ? `آخر تحديث ${lastRefreshedAt.toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
                                : 'جارٍ التحميل…'}
                        </span>
                    </div>
                    <button type="button" onClick={() => changeDateBy(-1)} className="flex items-center gap-1 p-1.5 rounded-lg hover:bg-slate-100 transition-colors border border-slate-200">
                        <ChevronRight className="w-4 h-4 text-slate-600" />
                    </button>
                    <button type="button" onClick={goToPlanningDate} className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors border ${isPlanningDate ? 'bg-violet-600 text-white border-violet-700' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
                        {formatDateArabic(date)}
                    </button>
                    <button
                        ref={dateAnchorRef}
                        type="button"
                        onClick={() => setIsDatePickerOpen(o => !o)}
                        aria-label="اختيار تاريخ محدد"
                        title="اختيار تاريخ محدد"
                        className="p-1.5 rounded-lg hover:bg-slate-100 transition-colors border border-slate-200 text-slate-600"
                    >
                        <Calendar className="w-4 h-4" />
                    </button>
                    <button type="button" onClick={() => changeDateBy(1)} className="flex items-center gap-1 p-1.5 rounded-lg hover:bg-slate-100 transition-colors border border-slate-200">
                        <ChevronLeft className="w-4 h-4 text-slate-600" />
                    </button>
                    <DatePicker
                        isOpen={isDatePickerOpen}
                        onClose={() => setIsDatePickerOpen(false)}
                        anchorRef={dateAnchorRef}
                        value={parseDateKey(date)}
                        onChange={(d) => setDate(formatDateKey(d))}
                    />
                </div>
            </div>

            {/* Mobile-only sub-bar — team-agenda entry moved out of the crowded top nav
                so the title + date controls get their full width. */}
            <div className="md:hidden bg-white border-b border-slate-200 px-4 py-2 shrink-0">
                <button
                    type="button"
                    onClick={() => setAgendaDrawerOpen(true)}
                    className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 text-sm font-bold hover:bg-emerald-100 transition-colors"
                >
                    <Calendar className="w-4 h-4" />
                    <span>مواعيد الفريق</span>
                    <span className="text-xs font-black bg-white border border-emerald-200 rounded px-1.5 py-0.5">{teamAppointments.length}</span>
                </button>
            </div>

            {/* Page-level modes — both stay under /telemarketer. */}
            <div className="shrink-0 border-b border-slate-200 bg-white px-4">
                <div className="flex items-center gap-2" role="tablist" aria-label="أقسام إدارة المواعيد">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={workspaceView === 'contacts'}
                        onClick={() => setWorkspaceView('contacts')}
                        className={`relative inline-flex items-center gap-2 px-4 py-3 text-sm font-black transition-colors ${workspaceView === 'contacts'
                            ? 'text-violet-700 after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t after:bg-violet-600'
                            : 'text-slate-500 hover:text-slate-800'}`}
                    >
                        <Phone className="h-4 w-4" />
                        جهات الاتصال
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={workspaceView === 'appointments'}
                        onClick={() => setWorkspaceView('appointments')}
                        className={`relative inline-flex items-center gap-2 px-4 py-3 text-sm font-black transition-colors ${workspaceView === 'appointments'
                            ? 'text-violet-700 after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t after:bg-violet-600'
                            : 'text-slate-500 hover:text-slate-800'}`}
                    >
                        <Calendar className="h-4 w-4" />
                        جدول المواعيد
                        {appointments.length > 0 && (
                            <span className={`rounded-md px-1.5 py-0.5 text-xs font-black ${workspaceView === 'appointments' ? 'bg-violet-100 text-violet-700' : 'bg-slate-100 text-slate-600'}`}>
                                {appointments.length}
                            </span>
                        )}
                    </button>
                </div>
            </div>
            {lastBookedAppointment && workspaceView === 'contacts' && (
                <div className="mx-3 mt-3 shrink-0 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                        <p className="text-sm font-black text-emerald-800">تم حجز موعد {lastBookedAppointment.customerName} بنجاح</p>
                        <p className="mt-0.5 text-xs font-bold text-emerald-600" dir="ltr">{lastBookedAppointment.date} · {lastBookedAppointment.timeSlot}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        <Button type="button" size="sm" icon={Calendar} onClick={showBookedAppointment} className="bg-emerald-700 hover:bg-emerald-800">
                            عرض في الجدول
                        </Button>
                        <IconButton icon={X} label="إخفاء التنبيه" size="sm" onClick={() => setLastBookedAppointment(null)} className="text-emerald-700 hover:bg-emerald-100" />
                    </div>
                </div>
            )}

            {workspaceView === 'contacts' ? (
            /* CONTACTS WORKSPACE */
            <div className="flex-1 flex overflow-hidden p-3 gap-3">

                {/* COLUMN 1: Customer queue (20%). On mobile it's full-width and hides
                    when a customer is selected (master-detail); tablet/desktop unchanged. */}
                <div className={`${selectedCustomer ? 'hidden md:flex' : 'flex'} w-full md:w-1/4 md:min-w-[300px] bg-white border border-slate-200 rounded-xl flex-col overflow-hidden`}>
                    {/* Team KPIs strip */}
                    <div className="grid grid-cols-3 gap-1.5 p-2.5 border-b border-slate-100 shrink-0 text-center">
                        <div className="bg-sky-50 rounded-lg py-1.5">
                            <p className="text-base font-black text-sky-700 leading-none">{bookingRate}%</p>
                            <p className="text-[11px] font-bold text-sky-700/80 mt-1 leading-tight">نسبة النجاح</p>
                        </div>
                        <div className="bg-slate-100 rounded-lg py-1.5">
                            <p className="text-base font-black text-slate-700 leading-none">{closedCount}</p>
                            <p className="text-[11px] font-bold text-slate-500 mt-1 leading-tight">جهات مغلقة</p>
                        </div>
                        <div className="bg-emerald-50 rounded-lg py-1.5">
                            <p className="text-base font-black text-emerald-700 leading-none">{totalScheduled}</p>
                            <p className="text-[11px] font-bold text-emerald-700/80 mt-1 leading-tight">زيارات مجدولة</p>
                        </div>
                    </div>

                    {/* Team Selector */}
                    <div className="p-3 border-b border-slate-100 bg-slate-50">
                        <label className="text-xs font-bold text-slate-500 mb-1.5 block">اختر أحد الفرق النشطة</label>
                        <Select<string>
                            value={selectedTeamKey}
                            onChange={(v) => { setSelectedTeamKey(v); setSelectedCustomerKey(null); }}
                            options={availableTeams.length === 0
                                ? [{ value: '', label: 'لا يوجد فرق' }]
                                : availableTeams.map(t => ({ value: t.key, label: t.label }))
                            }
                            className="w-full"
                        />
                    </div>

                    {/* CT lifecycle filter tabs */}
                    <div className="px-2 py-2 border-b border-slate-100 flex flex-wrap gap-1">
                        {(Object.keys(statusFilterConfig) as StatusFilter[]).map(filter => {
                            const config = statusFilterConfig[filter];
                            const count = filter === 'all' ? customerGroups.length : counts[filter as keyof typeof counts] ?? 0;
                            const isActive = statusFilter === filter;
                            return (
                                <button key={filter} onClick={() => setStatusFilter(filter)}
                                    className={`px-2 py-1 rounded-lg text-xs font-bold transition-all ${isActive ? `${config.activeBg} ${config.activeText} shadow-sm` : `${config.inactiveBg} ${config.inactiveText} hover:bg-slate-100`}`}>
                                    {config.label} ({count})
                                </button>
                            );
                        })}
                    </div>

                    {/* Search */}
                    <div className="px-2 py-2 border-b border-slate-100">
                        <div className="relative">
                            <Search className="absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
                            <input type="text" placeholder="بحث بالاسم أو الرقم..." value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
                                className="w-full pr-8 pl-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:border-violet-400 focus:outline-none bg-white" />
                        </div>
                    </div>

                    {/* Advanced filters + sort */}
                    <CustomerQueueFilters
                        open={filtersOpen}
                        onToggle={() => setFiltersOpen(o => !o)}
                        activeCount={activeChips.length}
                        activeChips={activeChips}
                        onClearAll={clearAllFilters}
                        referrer={referrerFilter} setReferrer={setReferrerFilter} referrerOptions={referrerOptions}
                        station={stationFilter} setStation={setStationFilter} stationOptions={stationOptions}
                        lastOutcome={lastOutcomeFilter} setLastOutcome={setLastOutcomeFilter} outcomeOptions={outcomeOptions}
                        taskType={taskTypeFilter} setTaskType={setTaskTypeFilter} taskTypeOptions={taskTypeOptionsFilter}
                        classification={classificationFilter} toggleClassification={toggleClassification}
                        rating={ratingFilter} toggleRating={toggleRating}
                        periodicStates={periodicStateFilter} togglePeriodicState={togglePeriodicState} periodicStateOptions={periodicStateOptions}
                        sortMode={queueSortMode} setSortMode={setQueueSortMode}
                    />

                    {/* Queue header */}
                    <div className="sticky top-0 z-10 px-4 py-2.5 border-b border-slate-100 flex items-center justify-between bg-white shrink-0">
                        <h2 className="text-sm font-bold text-slate-800">قائمة الزبائن</h2>
                        <span className="px-2 py-0.5 rounded-lg text-xs font-bold bg-violet-100 text-violet-700 border border-violet-200">{inListCount} ضمن القائمة</span>
                    </div>

                    {activeTaskList?.status === 'closed' && (
                        <div className="mx-3 mt-3 rounded-xl border border-slate-300 bg-slate-100 px-3 py-2.5 text-xs font-bold text-slate-700">
                            <span className="flex items-center gap-2">
                                <CheckCircle2 className="h-4 w-4 shrink-0" />
                                انتهت خطة هذا الفريق. القائمة محفوظة للسجل ولا يمكن تسجيل اتصالات أو نتائج جديدة.
                            </span>
                        </div>
                    )}

                    {/* Customer list */}
                    <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1 custom-scroll">
                        {availableTeams.length === 0 && renderEmptyState(<AlertTriangle className="w-10 h-10 text-slate-300" />, 'لا يوجد جدول فرق لهذا التاريخ')}
                        {availableTeams.length > 0 && !activeTaskList && renderEmptyState(<Calendar className="w-10 h-10 text-slate-300" />, 'لم يتم توليد قائمة الاتصال لهذا الفريق بعد')}
                        {activeTaskList && filteredGroups.length === 0 && customerGroups.length > 0 && renderEmptyState(<Search className="w-10 h-10 text-slate-300" />, 'لا توجد نتائج مطابقة')}
                        {activeTaskList && customerGroups.length === 0 && renderEmptyState(<AlertTriangle className="w-10 h-10 text-slate-300" />, 'لا يوجد زبائن في قائمة الاتصال')}

                        {filteredGroups.map(cg => {
                            const cgAppt = getCustomerAppointment(cg);
                            const isBooked = cg.status === 'booked' || !!cgAppt;
                            const cgLogs = callLogs.filter(l => l.entityId === cg.entityId && l.entityType === cg.entityType);
                            const ctStage = getCustomerStatusGroup(cg, isBooked, cgLogs);
                            const ctClosed = isContactTargetClosed(cg, isBooked);
                            const d = cardData.get(cg.key);
                            if (!d) return null;
                            return (
                                <CustomerQueueCard
                                    key={cg.key}
                                    attrs={d.attrs}
                                    status={{
                                        booked: isBooked,
                                        closed: ctClosed,
                                        contacted: ctStage === 'contacted',
                                        manualClose: cg.callOutcome === 'manual_close',
                                        apptTime: cgAppt?.timeSlot,
                                        contactedCount: cgLogs.length,
                                        planEnded: activeTaskList?.status === 'closed',
                                    }}
                                    isActive={cg.key === selectedCustomerKey}
                                    otherTeamsCount={getOtherTeamsCount(cg)}
                                    otherLocationsInTeamCount={getOtherLocationsInTeamCount(cg)}
                                    ownershipLabel={d.ownershipLabel}
                                    onClick={() => setSelectedCustomerKey(cg.key)}
                                />
                            );
                        })}
                    </div>
                </div>

                {/* COLUMN 2: Customer detail (55%). On mobile it's full-width and shows
                    only when a customer is selected (master-detail); tablet/desktop unchanged. */}
                <div className={`${selectedCustomer ? 'flex' : 'hidden md:flex'} w-full md:w-auto md:flex-1 min-w-0 bg-white border border-slate-200 rounded-xl flex-col shadow-md overflow-hidden relative`}>
                    {selectedCustomer && (
                        <button
                            type="button"
                            onClick={() => setSelectedCustomerKey(null)}
                            className="md:hidden flex items-center gap-1.5 px-4 py-2.5 border-b border-slate-100 text-sm font-bold text-slate-600 hover:bg-slate-50 shrink-0"
                        >
                            <ChevronRight className="w-4 h-4" /> عودة لقائمة الزبائن
                        </button>
                    )}
                    {selectedCustomer && entityDetails ? (
                        <>
                            {/* Client snapshot */}
                            <div className="px-4 py-3 md:px-6 md:py-5 border-b border-slate-100 bg-white shrink-0">
                                <div className="flex items-start justify-between gap-3 md:gap-5">
                                    <div className="flex items-start gap-3 md:gap-4 min-w-0">
                                        <div className={`w-12 h-12 md:w-16 md:h-16 rounded-2xl flex items-center justify-center text-lg md:text-xl font-black shrink-0 ring-1 shadow-sm ${
                                            selectedCustomer.entityType === 'client'
                                                ? 'bg-gradient-to-br from-sky-50 to-sky-100 text-sky-700 ring-sky-200/70'
                                                : 'bg-gradient-to-br from-amber-50 to-amber-100 text-amber-700 ring-amber-200/70'
                                        }`}>
                                            {getInitials(selectedCustomer.name)}
                                        </div>
                                        <div className="min-w-0">
                                            <div className="flex items-baseline gap-2 flex-wrap">
                                                <h2 className="text-xl font-black text-slate-900 leading-tight tracking-tight">{selectedCustomer.name}</h2>
                                                {selectedSnapshotMeta.nickname && (
                                                    <span className="text-sm font-bold text-slate-400">({selectedSnapshotMeta.nickname})</span>
                                                )}
                                            </div>
                                            <div className="mt-2.5 flex items-center gap-1.5 flex-wrap">
                                                <Badge variant={selectedCustomer.entityType === 'client' ? 'info' : 'gold'}>
                                                    {selectedSnapshotMeta.classification}
                                                </Badge>
                                                {selectedSnapshotMeta.rating && selectedSnapshotMeta.classification === 'OP' && (
                                                    <Badge variant="success">{selectedSnapshotMeta.rating}</Badge>
                                                )}
                                                {selectedCustomer.entityType === 'client' ? (
                                                    <OwnershipBadge ownership={selectedCustomer.primaryItem.ownership} />
                                                ) : null}
                                                {selectedSnapshotMeta.branchName && (
                                                    <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-500 bg-slate-100 rounded-md px-2 py-1">
                                                        <MapPin className="w-3 h-3 text-slate-400" />
                                                        {selectedSnapshotMeta.branchName}
                                                    </span>
                                                )}
                                                {selectedCustomer.lockedByHrUserName && (
                                                    <Badge variant="warning">قيد المتابعة: {selectedCustomer.lockedByHrUserName}</Badge>
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    {primarySelectedContact && (
                                        <a
                                            href={`tel:${primarySelectedContact.number}`}
                                            className="h-11 px-5 rounded-full bg-emerald-600 text-white hover:bg-emerald-700 transition-colors font-black flex items-center gap-2 shrink-0 shadow-sm shadow-emerald-600/25"
                                        >
                                            <Phone className="w-4 h-4" />
                                            <span dir="ltr" className="tracking-wide">{primarySelectedContact.number}</span>
                                        </a>
                                    )}
                                </div>

                                {/* Mobile: 1-line address inside the slim header */}
                                <div className="md:hidden mt-2 flex items-center gap-1.5 text-xs font-bold text-slate-500 min-w-0">
                                    <MapPin className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                                    <span className="truncate">{selectedAddressLabel || 'لا يوجد عنوان محدد'}</span>
                                </div>

                                {/* Mobile: collapse the secondary info so the working tabs get the screen */}
                                <button
                                    type="button"
                                    onClick={() => setMobileInfoOpen(o => !o)}
                                    aria-expanded={mobileInfoOpen}
                                    className="md:hidden mt-3 w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 text-xs font-bold text-slate-600 hover:bg-slate-100 transition-colors"
                                >
                                    <span className="flex items-center gap-1.5"><Layers className="w-3.5 h-3.5 text-slate-400" /> تفاصيل الزبون</span>
                                    <ChevronDown className={`w-4 h-4 transition-transform ${mobileInfoOpen ? 'rotate-180' : ''}`} />
                                </button>

                                {/* Secondary info — collapsible on mobile (toggle above), always shown on md+ */}
                                <div className={`${mobileInfoOpen ? 'block' : 'hidden'} md:block`}>

                                {/* Key trio — task · customer-source · referrer, three across on
                                    web/tablet so all three read together at full width. */}
                                <div className="mt-5 grid grid-cols-2 md:grid-cols-3 gap-2.5">
                                    <div className="rounded-xl border border-violet-100 bg-violet-50/50 px-3.5 py-2.5">
                                        <p className="text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1"><Layers className="w-3 h-3" />المهمة</p>
                                        <p className="text-sm font-black text-slate-800 truncate">
                                            {(() => {
                                                const tasks = selectedCustomer.openTasks || [];
                                                if (!tasks.length) return '—';
                                                const first = (OPEN_TASK_TYPE_LABELS as Record<string, string>)[tasks[0].openTaskType as string] || tasks[0].openTaskType || 'مهمة';
                                                return tasks.length > 1 ? `${first} +${tasks.length - 1}` : first;
                                            })()}
                                        </p>
                                    </div>
                                    <div className="rounded-xl border border-slate-200/70 bg-slate-50/60 px-3.5 py-2.5">
                                        <p className="text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1"><Activity className="w-3 h-3" />مصدر الزبون</p>
                                        <p className="text-sm font-black text-slate-800 truncate">{selectedSnapshotMeta.sourceChannel || '—'}</p>
                                    </div>
                                    <div className="rounded-xl border border-slate-200/70 bg-slate-50/60 px-3.5 py-2.5">
                                        <p className="text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1"><Search className="w-3 h-3" />الوسيط</p>
                                        <p className="text-sm font-black text-slate-800 truncate">
                                            {selectedSnapshotMeta.referrersCount > 0
                                                ? `${selectedSnapshotMeta.referrerName || `${selectedSnapshotMeta.referrersCount} وسيط`}${selectedSnapshotMeta.referrerName && selectedSnapshotMeta.referrersCount > 1 ? ` +${selectedSnapshotMeta.referrersCount - 1}` : ''}`
                                                : '—'}
                                        </p>
                                    </div>
                                </div>
                                {(selectedSnapshotMeta.occupation || selectedSnapshotMeta.spouseOccupation) && (
                                    <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                                        {selectedSnapshotMeta.occupation && (
                                            <div className="rounded-xl border border-slate-200/70 bg-slate-50/60 px-3.5 py-2.5">
                                                <p className="text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1"><Briefcase className="w-3 h-3" />المهنة</p>
                                                <p className="text-sm font-black text-slate-800 truncate">{selectedSnapshotMeta.occupation}</p>
                                            </div>
                                        )}
                                        {selectedSnapshotMeta.spouseOccupation && (
                                            <div className="rounded-xl border border-slate-200/70 bg-slate-50/60 px-3.5 py-2.5">
                                                <p className="text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1"><User className="w-3 h-3" />مهنة الزوج/الزوجة</p>
                                                <p className="text-sm font-black text-slate-800 truncate">{selectedSnapshotMeta.spouseOccupation}</p>
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="mt-4 grid grid-cols-1 xl:grid-cols-[1.35fr_1fr] gap-3">
                                    <div className="rounded-xl border border-sky-100 bg-sky-50/50 px-4 py-3">
                                        <div className="flex items-start gap-2.5">
                                            <span className="w-7 h-7 rounded-lg bg-white border border-sky-100 flex items-center justify-center shrink-0 shadow-sm">
                                                <MapPin className="w-4 h-4 text-sky-500" />
                                            </span>
                                            <div className="min-w-0">
                                                <p className="text-[11px] text-slate-400 font-black mb-0.5">العنوان المعتمد للتواصل</p>
                                                <p className="text-sm text-slate-900 font-black leading-relaxed">{selectedAddressLabel}</p>
                                                {selectedCustomer && cardData.get(selectedCustomer.key)?.attrs.outsideRoute && (
                                                    <p className="mt-1 text-xs font-black text-amber-700">
                                                        تغيّر العنوان — خارج مسار الفريق
                                                        {cardData.get(selectedCustomer.key)?.routeStationLabel
                                                            ? ` (كان: ${cardData.get(selectedCustomer.key)?.routeStationLabel})`
                                                            : ''}
                                                    </p>
                                                )}
                                                {selectedSnapshotMeta.detailedAddress && (
                                                    <p className="text-xs text-slate-500 font-semibold mt-1 leading-relaxed">{selectedSnapshotMeta.detailedAddress}</p>
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="rounded-xl border border-slate-200/70 bg-slate-50/60 px-4 py-3">
                                        <div className="flex items-center justify-between gap-3 mb-2">
                                            <p className="text-[11px] text-slate-400 font-black flex items-center gap-1"><Phone className="w-3 h-3" />أرقام إضافية</p>
                                            {selectedOtherTargets.length > 0 && (
                                                <span className="text-[11px] px-2 py-0.5 rounded-md bg-teal-50 text-teal-700 border border-teal-100 font-black">
                                                    {selectedOtherTargets.length} جهة أخرى اليوم
                                                </span>
                                            )}
                                        </div>
                                        {secondarySelectedContacts.length > 0 ? (
                                            <div className="flex flex-wrap gap-2">
                                                {secondarySelectedContacts.map(contact => (
                                                    <a
                                                        key={contact.id || contact.number}
                                                        href={`tel:${contact.number}`}
                                                        className="flex items-center gap-2 px-3 py-1.5 rounded-lg border bg-white border-slate-200 text-slate-700 hover:bg-slate-50 hover:border-slate-300 text-sm font-bold transition-colors shadow-sm"
                                                    >
                                                        <Phone className="w-3.5 h-3.5 text-slate-400" />
                                                        <span dir="ltr">{contact.number}</span>
                                                        {contact.label && <span className="text-xs text-slate-500">{contact.label}</span>}
                                                        {contact.hasWhatsApp && <MessageSquare className="w-3.5 h-3.5 text-green-500" />}
                                                    </a>
                                                ))}
                                            </div>
                                        ) : (
                                            <p className="text-xs text-slate-400 font-bold">لا توجد أرقام إضافية.</p>
                                        )}
                                    </div>
                                </div>

                                {(selectedCustomer.openTasks.length > 0 || selectedSnapshotMeta.notes) && (
                                    <div className="mt-4 flex flex-wrap items-start gap-2 border-t border-slate-100 pt-3">
                                        {selectedCustomer.openTasks.map(ot => (
                                            <span key={ot.taskListItemId} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border bg-violet-50 border-violet-100 text-violet-700 font-black">
                                                <Layers className="w-3 h-3" />
                                                {(OPEN_TASK_TYPE_LABELS as Record<string, string>)[ot.openTaskType as OpenTaskType] || ot.openTaskType}
                                                {ot.openTaskReason && <span className="text-violet-400">{(OPEN_TASK_REASON_LABELS as Record<string, string>)[ot.openTaskReason as OpenTaskReason] || ot.openTaskReason}</span>}
                                            </span>
                                        ))}
                                        {selectedSnapshotMeta.notes && (
                                            <span className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border bg-slate-50 border-slate-200 text-slate-600 font-bold max-w-full">
                                                <FileText className="w-3 h-3 shrink-0" />
                                                <span className="truncate">{selectedSnapshotMeta.notes}</span>
                                            </span>
                                        )}
                                    </div>
                                )}
                                </div>
                            </div>

                            {/* Cross-team awareness for the selected customer */}
                            {selectedOtherTargets.length > 0 && (
                                <div className="px-6 pb-4 bg-white shrink-0">
                                    <div className="rounded-lg bg-teal-50/60 border border-teal-100 p-3">
                                        <h3 className="text-xs font-bold text-slate-600 mb-2 flex items-center gap-1.5">
                                            <Layers className="w-3.5 h-3.5 text-teal-600" /> الوعي عبر الفرق — جهات أخرى لهذا الزبون اليوم
                                            {crossTeamLoading && <span className="text-xs font-bold text-teal-600">· تحميل...</span>}
                                        </h3>
                                        <div className="space-y-2 max-h-40 overflow-y-auto custom-scroll">
                                            {selectedOtherTargets.map(target => {
                                                const isClosed = target.status === 'closed';
                                                const outcome = target.latestTelemarketingOutcome || target.latestCallOutcome;
                                                const outcomeLabel = outcome ? getOutcomeDisplay(outcome).label : 'بدون نتيجة';
                                                return (
                                                    <div key={target.id} className="rounded-lg bg-white border border-teal-100 px-3 py-2">
                                                        <div className="flex items-center justify-between gap-2">
                                                            <span className="text-xs font-black text-slate-800 truncate">{target.teamKey || 'فريق غير محدد'}</span>
                                                            <span className={`text-xs px-1.5 py-0.5 rounded border font-bold ${isClosed ? 'bg-slate-100 text-slate-600 border-slate-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>
                                                                {isClosed ? 'مغلقة' : target.status}
                                                            </span>
                                                        </div>
                                                        <div className="mt-1 grid grid-cols-2 gap-1 text-xs font-bold text-slate-500">
                                                            <span className="truncate" title={target.currentWorkLocationName ? `تغيّر العنوان: ${target.currentWorkLocationName}` : undefined}>
                                                                الموقع: {target.workLocationName || '-'}
                                                                {target.currentWorkLocationName && (
                                                                    <span className="mr-1 text-amber-700">· تغيّر العنوان: {target.currentWorkLocationName}</span>
                                                                )}
                                                            </span>
                                                            <span className="truncate">المهام: {target.taskCount}</span>
                                                            <span className="truncate">آخر نتيجة: {outcomeLabel}</span>
                                                            <span className="truncate">القفل: {target.lockedByHrUserName || '-'}</span>
                                                        </div>
                                                        {target.latestVisitId && (
                                                            <div className="mt-1 flex items-center gap-1 text-xs font-bold text-emerald-700">
                                                                <Calendar className="w-3 h-3" />
                                                                زيارة {target.visitDate || ''} {target.visitTime || ''}
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* Tabs — horizontal scroll with no visible scrollbar (fits on desktop,
                                swipes on mobile without an ugly bar). */}
                            <div className="px-4 flex gap-1 border-b border-slate-200 shrink-0 bg-white z-10 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                                {[
                                    { id: 'calllog', label: 'سجل الاتصال', icon: Phone },
                                    { id: 'devices', label: 'الأجهزة', icon: Cpu },
                                    { id: 'purchase', label: 'سجل المشتريات', icon: History },
                                    { id: 'gifts', label: 'الهدايا', icon: Gift },
                                    { id: 'account', label: 'كشف الحساب', icon: FileText },
                                    { id: 'openTasks', label: 'المهام المفتوحة', icon: Layers },
                                    { id: 'visits', label: 'الزيارات', icon: Wrench },
                                ].map(tab => (
                                    <button key={tab.id} onClick={() => setActiveTab(tab.id as any)}
                                        className={`relative inline-flex items-center gap-1.5 px-3 py-2.5 text-sm font-bold whitespace-nowrap transition-colors ${activeTab === tab.id
                                            ? 'text-sky-600 after:absolute after:inset-x-2 after:-bottom-px after:h-[2.5px] after:bg-sky-600 after:rounded-t'
                                            : 'text-slate-500 hover:text-slate-800'}`}>
                                        <tab.icon className="w-4 h-4" /> {tab.label}
                                    </button>
                                ))}
                            </div>

                            {/* Tab content — reuses the client-profile sections */}
                            <div className="flex-1 overflow-y-auto p-4 bg-slate-50/50 custom-scroll relative">
                                {(() => {
                                    const clientForTabs = (selectedCustomer?.entityType === 'client' ? entityDetails : null) as Client | null;
                                    const onlyClients = (
                                        <div className="text-center bg-white border border-dashed border-slate-300 rounded-xl p-8 max-w-md mx-auto mt-6">
                                            <User className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                                            <p className="text-sm font-bold text-slate-500">هذه البيانات متاحة للزبائن فقط — الجهة الحالية مقترحة.</p>
                                        </div>
                                    );
                                    if (activeTab === 'calllog') return clientForTabs ? <CustomerCallLog customerId={clientForTabs.id} canEdit={!!canBook} /> : onlyClients;
                                    if (activeTab === 'devices') return clientForTabs ? <DevicesTab client={clientForTabs} /> : onlyClients;
                                    if (activeTab === 'purchase') return clientForTabs ? <PurchaseHistoryTab client={clientForTabs} /> : onlyClients;
                                    if (activeTab === 'gifts') return clientForTabs ? <GiftsTab client={clientForTabs} /> : onlyClients;
                                    if (activeTab === 'account') return clientForTabs ? <AccountStatementTab client={clientForTabs} /> : onlyClients;
                                    if (activeTab === 'visits') return clientForTabs ? <VisitsTab client={clientForTabs} /> : onlyClients;
                                    return null;
                                })()}
                                {activeTab === 'openTasks' && (
                                    <div className="space-y-4">
                                        <div className="flex items-center justify-between gap-3">
                                            <div>
                                                <h3 className="text-base font-bold text-slate-800">جدول المهام المفتوحة</h3>
                                                <p className="text-xs text-slate-500 mt-1">{selectedCustomer?.openTasks.length || 0} مهمة مرتبطة بهذا الزبون</p>
                                            </div>
                                            {openTaskDetailsLoading && <span className="text-xs font-bold text-violet-600 bg-violet-50 border border-violet-100 px-2.5 py-1 rounded-lg">جارٍ التحميل...</span>}
                                        </div>

                                        {openTaskRows.length === 0 ? (
                                            <div className="text-center bg-white border border-dashed border-slate-300 rounded-xl p-8">
                                                <Layers className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                                                <p className="text-sm font-bold text-slate-500">لا توجد مهام مفتوحة لهذا الزبون</p>
                                            </div>
                                        ) : (
                                            <DataTable card>
                                                <DataTable.Head>
                                                    <DataTable.Row>
                                                        <DataTable.Th>نوع المهمة</DataTable.Th>
                                                        <DataTable.Th>العقد</DataTable.Th>
                                                        <DataTable.Th>السبب</DataTable.Th>
                                                        <DataTable.Th>الأولوية</DataTable.Th>
                                                        <DataTable.Th align="center">إجراء</DataTable.Th>
                                                    </DataTable.Row>
                                                </DataTable.Head>
                                                <DataTable.Body>
                                                    {openTaskRows.map(row => {
                                                        const detailPath = getOpenTaskDetailPath(row.taskType, row.id);
                                                        return (
                                                            <DataTable.Row key={row.key} className="hover:bg-violet-50/40">
                                                                <DataTable.Td className="font-bold text-slate-800">{row.taskTypeLabel}</DataTable.Td>
                                                                <DataTable.Td className="text-slate-600">{row.contractLabel}</DataTable.Td>
                                                                <DataTable.Td className="text-slate-600">{row.reasonLabel}</DataTable.Td>
                                                                <DataTable.Td className="text-slate-600">{row.priorityLabel}</DataTable.Td>
                                                                <DataTable.Td align="center">
                                                                    {detailPath ? (
                                                                        <Button type="button" variant="secondary" size="sm" icon={Eye} onClick={() => navigate(detailPath)} className="bg-violet-50 border-violet-100 text-violet-700 hover:bg-violet-100">
                                                                            عرض التفاصيل
                                                                        </Button>
                                                                    ) : (
                                                                        <span className="text-xs text-slate-400 font-bold">-</span>
                                                                    )}
                                                                </DataTable.Td>
                                                            </DataTable.Row>
                                                        );
                                                    })}
                                                </DataTable.Body>
                                            </DataTable>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* Call log save error banner */}
                            {callLogSaveError && (
                                <div className="mx-2 mb-1 px-3 py-2 bg-red-50 border border-red-200 rounded-lg flex items-center justify-between gap-2 text-xs text-red-700 font-bold">
                                    <span className="flex items-center gap-1.5">
                                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                        {callLogSaveError}
                                    </span>
                                    <IconButton icon={X} label="إغلاق" size="sm" className="text-red-400 hover:text-red-600" onClick={() => setCallLogSaveError(null)} />
                                </div>
                            )}

                            {/* Action bar */}
                            <div className="p-2 bg-white border-t border-slate-200 flex gap-2 shrink-0 shadow-[0_-10px_15px_-3px_rgba(0,0,0,0.05)] z-20">
                                <button
                                    onClick={async () => {
                                        if (!(await claimSelectedContactTarget())) return;
                                        if (!entityDetails) return;
                                        const contacts = getEntityContacts(entityDetails as any);
                                        if (contacts.length === 1) {
                                            // Single contact — skip picker, go directly to outcome modal
                                            setPreselectedContactId(contacts[0].id);
                                            setIsOutcomeModalOpen(true);
                                        } else {
                                            setIsContactPickerOpen(true);
                                        }
                                    }}
                                    disabled={isCtClosedForSelected || isLockedByOtherForSelected}
                                    className={`flex-1 py-1.5 px-3 flex items-center justify-center gap-2 border-none rounded-xl transition-all shadow-sm group active:scale-[0.98] ${isCtClosedForSelected || isLockedByOtherForSelected ? 'bg-slate-100 border border-slate-200 text-slate-400 grayscale cursor-not-allowed shadow-none' : 'bg-gradient-to-br from-violet-600 to-violet-700 hover:from-violet-700 hover:to-violet-800 shadow-violet-500/10'}`}>
                                    <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${isCtClosedForSelected || isLockedByOtherForSelected ? 'bg-slate-200' : 'bg-white/20'}`}>
                                        <Send className={`w-3.5 h-3.5 ${isCtClosedForSelected || isLockedByOtherForSelected ? 'text-slate-400' : 'text-white'}`} />
                                    </div>
                                    <div className="text-right overflow-hidden">
                                        <p className={`font-black text-xs leading-tight truncate ${isCtClosedForSelected ? 'text-slate-500' : 'text-white'}`}>{isSelectedPlanEnded ? 'انتهت الخطة' : isCtClosedForSelected ? 'جهة الاتصال مغلقة' : 'تسجيل نتيجة التواصل'}</p>
                                        <p className={`text-xs font-bold opacity-70 truncate ${isCtClosedForSelected ? 'text-slate-400' : 'text-violet-100'}`}>{isSelectedPlanEnded ? 'القائمة للقراءة فقط' : isCtClosedForSelected ? 'لا يمكن تسجيل نتيجة' : 'تحديث الحالة'}</p>
                                    </div>
                                </button>

                                {/* Appointment badge — shown when visit is confirmed */}
                                {selectedAppointment && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setLastBookedAppointment({
                                                key: getAppointmentDisplayKey(selectedAppointment),
                                                customerName: selectedAppointment.customerName,
                                                teamKey: selectedAppointment.teamKey,
                                                date: selectedAppointment.date,
                                                timeSlot: selectedAppointment.timeSlot,
                                            });
                                            setWorkspaceView('appointments');
                                        }}
                                        className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 transition-colors shrink-0"
                                        title="عرض الموعد في جدول الفريق"
                                    >
                                        <Calendar className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                        <div className="text-right">
                                            <p className="font-black text-xs text-emerald-700 leading-tight">موعد مؤكد</p>
                                            <p className="text-xs font-bold text-emerald-500" dir="ltr">{selectedAppointment.date} {selectedAppointment.timeSlot}</p>
                                        </div>
                                    </button>
                                )}

                                {isLockedByOtherForSelected && (
                                    <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-700 shrink-0">
                                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                        <div className="text-right">
                                            <p className="font-black text-xs leading-tight">محجوزة</p>
                                            <p className="text-xs font-bold">{selectedCustomer.lockedByHrUserName || 'تيلماركتر آخر'}</p>
                                        </div>
                                    </div>
                                )}

                                {canDirectBookSelected && (
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        size="sm"
                                        icon={Calendar}
                                        onClick={async () => {
                                            if (!(await claimSelectedContactTarget())) return;
                                            setAppointmentMode('direct');
                                            setIsAppointmentModalOpen(true);
                                        }}
                                        title="حجز زيارة بدون تسجيل نتيجة مكالمة جديدة"
                                        className="bg-sky-50 border-sky-200 text-sky-700 hover:bg-sky-100"
                                    >
                                        حجز مباشر
                                    </Button>
                                )}

                                {/* Manual close button — only when CT is not yet closed */}
                                {!isCtClosedForSelected && !isLockedByOtherForSelected && (
                                    <button
                                        onClick={() => setIsManualCloseOpen(true)}
                                        title="إغلاق يدوي وإعادة المهمة لقيد الانتظار"
                                        className="py-1.5 px-2.5 flex items-center justify-center rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-500 hover:text-red-700 transition-all active:scale-[0.98]">
                                        <X className="w-4 h-4" />
                                    </button>
                                )}
                            </div>

                            {/* Manual close modal */}
                            <Modal
                                isOpen={isManualCloseOpen}
                                onClose={() => { setIsManualCloseOpen(false); setManualCloseReason(''); }}
                                size="sm"
                                title="إغلاق جهة الاتصال"
                                subtitle="تعود المهمة إلى مرحلة قيد الانتظار"
                                footer={
                                    <div className="w-full flex gap-3">
                                        <Button variant="secondary" onClick={() => { setIsManualCloseOpen(false); setManualCloseReason(''); }} className="flex-1">
                                            إلغاء
                                        </Button>
                                        <Button variant="danger" loading={manualCloseSaving} onClick={handleManualClose} className="flex-1">
                                            إغلاق وإعادة للانتظار
                                        </Button>
                                    </div>
                                }
                            >
                                        <div className="px-5 py-4">
                                            <label className="block text-xs font-bold text-slate-600 mb-1">سبب الإغلاق (اختياري)</label>
                                            <Select<string>
                                                value={manualCloseReason}
                                                onChange={setManualCloseReason}
                                                options={[
                                                    { value: '', label: '— بدون سبب محدد —' },
                                                    ...rejectionReasons.map(r => ({ value: r, label: r })),
                                                ]}
                                                className="w-full"
                                            />
                                        </div>
                            </Modal>
                        </>
                    ) : selectedCustomer && entityDetailsLoading ? (
                        <div className="flex-1 flex items-center justify-center flex-col text-slate-500 bg-slate-50">
                            <Loader2 className="w-8 h-8 mb-3 animate-spin text-violet-500" />
                            <p className="font-bold text-sm">جارٍ تحميل تفاصيل الزبون</p>
                        </div>
                    ) : selectedCustomer && entityDetailsError ? (
                        <div className="flex-1 flex items-center justify-center flex-col text-center text-slate-500 bg-slate-50 px-8">
                            <AlertTriangle className="w-10 h-10 mb-3 text-red-400" />
                            <p className="font-bold text-sm text-slate-700">{entityDetailsError}</p>
                            <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                icon={RefreshCw}
                                onClick={() => setSelectedClientDetailReloadKey(key => key + 1)}
                                className="mt-4"
                            >
                                إعادة المحاولة
                            </Button>
                        </div>
                    ) : (
                        <div className="flex-1 flex flex-col items-center justify-center text-center text-slate-400 bg-slate-50 p-8">
                            <Headset className="w-16 h-16 mb-3 text-sky-100" />
                            <p className="font-bold text-slate-500">يرجى اختيار زبون من قائمة الفريق</p>
                            <p className="text-xs text-slate-400 mt-1">اختر زبوناً لعرض تفاصيله وتسجيل نتيجة التواصل</p>
                            <button type="button" onClick={() => setWorkspaceView('appointments')} className="mt-2 text-xs font-bold text-violet-600 hover:text-violet-800">
                                الانتقال إلى جدول المواعيد
                            </button>
                        </div>
                    )}
                </div>

                {/* COLUMN 3: Team-agenda rail — persistent on desktop (lg+), collapsible.
                    On mobile/tablet it becomes an on-demand drawer (top-bar button). */}
                <div className={`hidden lg:flex shrink-0 transition-[width] duration-200 ${agendaRailOpen ? 'w-[300px] xl:w-[340px]' : 'w-12'}`}>
                    {agendaRailOpen ? (
                        <div className="flex-1 min-w-0 bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col shadow-md">
                            <TeamAgendaPanel appointments={teamAppointments} date={appointmentDate} onCollapse={() => setAgendaRailOpen(false)} />
                        </div>
                    ) : (
                        <button
                            type="button"
                            onClick={() => setAgendaRailOpen(true)}
                            title="مواعيد الفريق"
                            className="flex-1 w-full bg-white border border-slate-200 rounded-xl flex flex-col items-center gap-3 py-4 hover:bg-slate-50 transition-colors shadow-md"
                        >
                            <Calendar className="w-5 h-5 text-emerald-600" />
                            <span className="text-xs font-black text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-md px-1.5 py-0.5">{teamAppointments.length}</span>
                            <span className="[writing-mode:vertical-rl] text-xs font-bold text-slate-500 tracking-wide">مواعيد الفريق</span>
                        </button>
                    )}
                </div>

            </div>
            ) : (
                <AppointmentsWorkspacePanel
                    appointments={appointments}
                    date={appointmentDate}
                    teams={availableTeams}
                    selectedTeamKey={selectedTeamKey}
                    onSelectTeam={(teamKey) => {
                        setSelectedTeamKey(teamKey);
                        setSelectedCustomerKey(null);
                    }}
                    highlightedAppointmentKey={lastBookedAppointment?.date === appointmentDate
                        ? lastBookedAppointment.key
                        : null}
                />
            )}

            {/* Mobile/tablet team-agenda drawer — desktop uses the persistent rail. */}
            {agendaDrawerOpen && (
                <div className="lg:hidden fixed inset-0 z-50 flex" dir="rtl">
                    <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm" onClick={() => setAgendaDrawerOpen(false)} />
                    <div className="relative ml-auto h-full w-[88%] max-w-sm bg-white shadow-2xl flex flex-col">
                        <TeamAgendaPanel appointments={teamAppointments} date={appointmentDate} onCollapse={() => setAgendaDrawerOpen(false)} />
                    </div>
                </div>
            )}

            {/* Message Reply Modal — updates outcome of a previously sent text message */}
            <MessageReplyOutcomeModal
                isOpen={isMessageReplyOpen}
                onClose={() => { setIsMessageReplyOpen(false); setMessageReplyContactId(''); }}
                logId=""
                canBook={canBook}
                onSave={async (outcome, notes) => {
                    setIsMessageReplyOpen(false);
                    await handleSaveOutcome(messageReplyContactId, outcome, notes, {
                        communicationChannel: 'cellular_call',
                        status: 'completed',
                    });
                    setMessageReplyContactId('');
                }}
            />

            {/* Step-1 Contact Picker Modal — user selects which number to call */}
            <Modal
                isOpen={isContactPickerOpen && !!selectedCustomer && !!entityDetails}
                onClose={() => setIsContactPickerOpen(false)}
                size="sm"
                title="اختر رقم التواصل"
                subtitle={selectedCustomer?.name}
            >
                        {/* Contact list */}
                        <div className="p-3 space-y-2">
                            {entityDetails && getEntityContacts(entityDetails as any).map(contact => (
                                <button
                                    key={contact.id}
                                    type="button"
                                    onClick={() => {
                                        setPreselectedContactId(contact.id);
                                        setIsContactPickerOpen(false);
                                        setIsOutcomeModalOpen(true);
                                    }}
                                    className="w-full flex items-center gap-3 px-4 py-3 rounded-xl border border-slate-200 hover:border-violet-300 hover:bg-violet-50 transition-all text-right group active:scale-[0.98]"
                                >
                                    <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${contact.hasWhatsApp ? 'bg-green-100' : 'bg-slate-100'}`}>
                                        {contact.hasWhatsApp
                                            ? <MessageSquare className="w-4.5 h-4.5 text-green-600" />
                                            : <Phone className="w-4.5 h-4.5 text-slate-500" />}
                                    </div>
                                    <div className="flex-1 min-w-0 text-right">
                                        <p className="text-sm font-black text-slate-800" dir="ltr">{contact.number}</p>
                                        <p className="text-xs text-slate-400 mt-0.5">
                                            {contact.label}
                                            {contact.hasWhatsApp && <span className="text-green-600"> · يدعم واتساب</span>}
                                        </p>
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                        {contact.isPrimary && (
                                            <span className="text-xs bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded font-bold border border-emerald-200">أساسي</span>
                                        )}
                                        <Send className="w-3.5 h-3.5 text-slate-300 group-hover:text-violet-500 transition-colors" />
                                    </div>
                                </button>
                            ))}
                        </div>
            </Modal>

            {/* Service Task Creation Modal — step-2 after service_request outcome */}
            <Modal
                isOpen={isServiceTaskOpen && !!selectedCustomer}
                onClose={() => setIsServiceTaskOpen(false)}
                size="md"
                title="إنشاء مهمة خدمة"
                subtitle={selectedCustomer?.name}
                footer={
                    <div className="w-full flex gap-3">
                        <Button variant="secondary" onClick={() => setIsServiceTaskOpen(false)} className="flex-1">
                            تخطي
                        </Button>
                        <Button
                            loading={serviceTaskSaving}
                            disabled={serviceTaskDevicesLoading || (taskRequiresInstalledDevice(serviceTaskType) && !serviceTaskDeviceId)}
                            onClick={handleCreateServiceTask}
                            className="flex-1 bg-indigo-600 hover:bg-indigo-500"
                        >
                            إنشاء المهمة
                        </Button>
                    </div>
                }
            >
                        <div className="px-5 py-4 space-y-3">
                            {/* Task type — pre-filled, read-only display */}
                            <div>
                                <label className="block text-xs font-bold text-slate-600 mb-1">نوع المهمة</label>
                                <div className="w-full rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2.5 text-sm font-bold text-indigo-800">
                                    {serviceTaskTypeLabel || serviceTaskType}
                                </div>
                            </div>
                            {taskRequiresInstalledDevice(serviceTaskType) && (
                                <div>
                                    <label className="block text-xs font-bold text-slate-600 mb-1">جهاز الزبون *</label>
                                    <Select<string>
                                        value={serviceTaskDeviceId}
                                        onChange={(value) => {
                                            setServiceTaskDeviceId(String(value));
                                            setServiceTaskDeviceError('');
                                        }}
                                        disabled={serviceTaskDevicesLoading}
                                        placeholder={serviceTaskDevicesLoading ? 'جاري تحميل الأجهزة...' : 'اختر الجهاز'}
                                        ariaLabel="جهاز الزبون"
                                        className="w-full"
                                        options={serviceTaskDevices.map(device => ({
                                            value: String(device.id),
                                            label: `${device.deviceModelName} — ${device.serialNumber || `#${device.id}`}${device.eligible ? '' : ` — ${device.eligibilityReason}`}`,
                                            disabled: !device.eligible,
                                        }))}
                                    />
                                    {serviceTaskDeviceError && (
                                        <div className="mt-2 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">
                                            {serviceTaskDeviceError}
                                        </div>
                                    )}
                                </div>
                            )}
                            {/* Notes */}
                            <div>
                                <label className="block text-xs font-bold text-slate-600 mb-1">ملاحظات (اختياري)</label>
                                <textarea
                                    value={serviceTaskNotes}
                                    onChange={e => setServiceTaskNotes(e.target.value)}
                                    placeholder="تفاصيل الطلب..."
                                    rows={2}
                                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500 resize-none"
                                />
                            </div>
                            {/* Priority */}
                            <div>
                                <label className="block text-xs font-bold text-slate-600 mb-1">الأولوية (اختياري)</label>
                                <div className="flex gap-2">
                                    {[{ v: 'high', label: 'عالية', cls: 'border-red-400 bg-red-500 text-white' },
                                      { v: 'medium', label: 'متوسطة', cls: 'border-amber-400 bg-amber-500 text-white' },
                                      { v: 'low', label: 'منخفضة', cls: 'border-slate-400 bg-slate-500 text-white' }].map(opt => (
                                        <button key={opt.v} type="button"
                                            onClick={() => setServiceTaskPriority(p => p === opt.v ? '' : opt.v)}
                                            className={`flex-1 py-2 rounded-lg border-2 text-xs font-bold transition-all ${serviceTaskPriority === opt.v ? opt.cls : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                                            {opt.label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        </div>
            </Modal>

            {/* Modals */}
            <OutcomeRecorderModal
                isOpen={isOutcomeModalOpen}
                onClose={() => { setIsOutcomeModalOpen(false); setPreselectedContactId(''); setIsContactPickerOpen(false); }}
                task={selectedCustomer?.primaryItem || null}
                entityDetails={entityDetails}
                entityDetailsError={entityDetailsError}
                canBook={canBook}
                preselectedContactId={preselectedContactId || undefined}
                customerOpenTasks={selectedCustomer?.openTasks}
                appointmentDate={appointmentDate}
                bookedTimes={bookedTimes}
                onSave={handleSaveOutcome}
            />

            {pendingEmergencyCall && selectedCustomer?.entityType === 'client' && activeTaskList && (
                <NewServiceRequestModal
                    channel="phone"
                    initialRequestType={pendingEmergencyCall.extras?.serviceTaskType === 'periodic_maintenance'
                        ? 'periodic_maintenance'
                        : pendingEmergencyCall.extras?.serviceTaskType === 'golden_warranty_offer'
                          ? 'golden_warranty'
                          : 'emergency_maintenance'}
                    requesterClientId={selectedCustomer.entityId}
                    requesterClientName={selectedCustomer.name}
                    beneficiaryClientId={selectedCustomer.entityId}
                    beneficiaryClientName={selectedCustomer.name}
                    callContext={{
                        customerId: selectedCustomer.entityId,
                        contactId: pendingEmergencyCall.contactId,
                        contactNumber: pendingEmergencyCall.contactNumber,
                        contactLabel: pendingEmergencyCall.contactLabel,
                        callDate: toCallInstant(pendingEmergencyCall.extras?.callDateTime),
                        taskListItemId: selectedCustomer.primaryItem.id,
                        answeredBy: pendingEmergencyCall.extras?.answeredBy ?? null,
                        communicationChannel: pendingEmergencyCall.extras?.communicationChannel ?? null,
                        notes: pendingEmergencyCall.notes || null,
                    }}
                    onClose={() => setPendingEmergencyCall(null)}
                    onCreated={async () => {
                        const pending = pendingEmergencyCall;
                        setPendingEmergencyCall(null);
                        try {
                            await addCallLog({
                                entityType: selectedCustomer.entityType,
                                entityId: selectedCustomer.entityId,
                                taskListId: activeTaskList.id,
                                taskListItemId: selectedCustomer.primaryItem.id,
                                teamKey: selectedTeamKey,
                                outcome: 'service_request',
                                contactLabel: pending.contactLabel ?? undefined,
                                contactNumber: pending.contactNumber ?? undefined,
                                notes: pending.notes,
                                communicationMethod: pending.communicationMethod,
                            });
                            await Promise.all(selectedCustomer.allItems.map(item =>
                                updateTaskListItemStatus(
                                    activeTaskList.id,
                                    item.id,
                                    OUTCOME_MAP.service_request.itemStatusAfterSave,
                                    'service_request',
                                )
                            ));
                            await loadData(date, appointmentDate);
                        } catch {
                            setCallLogSaveError('تم إنشاء طلب الصيانة، لكن تعذر تحديث سجل قائمة اتصالات التيلماركتر.');
                        }
                    }}
                />
            )}

            <AppointmentSchedulerModal
                isOpen={isAppointmentModalOpen}
                onClose={() => {
                    setIsAppointmentModalOpen(false);
                    setAppointmentMode('call_result');
                }}
                customerName={selectedCustomer?.name || ''}
                defaultDate={appointmentDate}
                defaultTime={appointmentMode === 'direct' ? directBookingTask?.openTaskExpectedTime || undefined : undefined}
                bookedTimes={bookedTimes}
                customerOpenTasks={selectedCustomer?.openTasks || []}
                entityDetails={entityDetails}
                onSave={handleSaveAppointment}
            />

            {isClientEditModalOpen && selectedCustomer?.entityType === 'client' && entityDetails && (
                <ClientModal
                    isOpen={isClientEditModalOpen}
                    onClose={() => setIsClientEditModalOpen(false)}
                    onSave={(updatedClient: Client) => {
                        // updateWorkspaceClient refreshes the list's row from the server reply;
                        // the branch-wide client reload that used to follow is no longer needed.
                        updateWorkspaceClient(updatedClient.id, updatedClient).catch(() => {});
                        setIsClientEditModalOpen(false);
                    }}
                    initialData={entityDetails as Client}
                    geoUnits={geoUnits}
                />
            )}
        </div>
    );
}
