import React, { useState, useEffect, useRef } from 'react';
import { useSystemList } from '../../hooks/useSystemList';
import { api } from '../../lib/api';
import DateField from '../ui/DateField';
import {
    Phone, CheckCircle2, PhoneOff, PhoneMissed, Send,
    MessageSquare, PhoneForwarded, UserCheck, PhoneCall,
    MapPin, AlertTriangle, Calendar, Edit3, Droplets, FileText,
} from '../ui/icons';
import Select from '../ui/Select';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import {
    TelemarketingOutcomeCode, OUTCOME_MAP, OUTCOMES_BY_GROUP,
    PHONE_STATUS_LABELS, PHONE_STATUS_TO_CONTACT_ENTRY,
    getOutcomeMeta, normaliseOutcomeCode,
    isFollowUpOutcomeCode,
} from '@golden-crm/shared';
import type { PhoneStatusUpdate } from '@golden-crm/shared';
import { TaskListItem, ContactStatus } from '../../lib/types';
import { getEntityContacts } from '../../lib/contactUtils';
import { CONTACT_STATUS_CONFIG, CONTACT_TYPE_CONFIG } from '../../lib/contactRules';
import { useAuthStore } from '../../hooks/useAuthStore';
import VisitTimePicker, { isVisitTimeConflict } from './VisitTimePicker';
import { getOutcomeSaveErrorMessage } from './outcomeSaveError';
import { getRefusableTasks, REFUSAL_OTHER_REASON_VALUE, type ReasonOption, type RefusableTaskSource } from './cardOpenTasks';

// ── Types ─────────────────────────────────────────────────────────────────────

export type CommunicationChannel =
    | 'cellular_call'
    | 'cellular_text'
    | 'whatsapp_call'
    | 'whatsapp_text';

export type AnsweredBy = 'customer' | 'spouse' | 'child';

export interface SaveExtras {
    answeredBy?: AnsweredBy;
    communicationChannel?: CommunicationChannel;
    status?: 'pending' | 'completed';
    callDateTime?: string;
    /** Phone status to apply to the selected contact (for not_reached outcomes that require it) */
    phoneStatusUpdate?: Exclude<PhoneStatusUpdate, 'none'> | null;
    /** Telemarketer: reject scheduling — returns task to open/pending, marks contact as rejected */
    rejectScheduling?: boolean;
    /** Reason label for rejection (display + log) */
    rejectionReason?: string;
    /**
     * DEC-034 D2 — follow-up outcomes: the mandatory reason (customer_followup_reasons).
     * On a call list also the tasks put on follow-up (at least one), date and priority;
     * a call from the client profile records the reason only (no tasks).
     */
    followUp?: { reasonId: number; taskIds: number[]; dueDate?: string; priority?: 'high' | 'medium' | 'low' };
    /** Task type selected when outcome = service_request */
    serviceTaskType?: string;
    /** Inline appointment booking data (when outcome = booked_marketing_appointment) */
    visitDate?: string;
    visitTime?: string;
    waterSource?: string;
    technicianNotes?: string;
    /**
     * DEC-033: "not interested" — the tasks the client refused and the mandatory reason.
     * From the client profile the reason only (taskIds is empty).
     */
    refusal?: { taskIds: number[]; reasonId: number; reasonNote?: string };
}

interface OutcomeRecorderModalProps {
    isOpen: boolean;
    onClose: () => void;
    task?: TaskListItem | null;
    entityDetails: any;
    /** Set when the customer's details failed to load; shown instead of the form. */
    entityDetailsError?: string | null;
    title?: string;
    /** Pre-selected contact — skips the contact picker when provided */
    preselectedContactId?: string;
    /** Whether the current user has telemarketing.appointments.book permission.
     *  Only relevant for non-free-call (task list) mode; ignored for free calls. */
    canBook?: boolean;
    /** Open tasks for this customer — water-source requirement and the "not interested" task picker */
    customerOpenTasks?: RefusableTaskSource[];
    appointmentDate?: string;
    /** HH:MM times already booked for the same team on this date (conflict guard). */
    bookedTimes?: string[];
    /** Reject on failure so the modal can keep the form open and show the error in context. */
    onSave: (
        contactId: string,
        outcome: TelemarketingOutcomeCode,
        notes: string,
        extras?: SaveExtras,
    ) => void | Promise<void>;
}

// ── Free-call outcome layout ──────────────────────────────────────────────────

const FREE_CALL_GROUPS: {
    key: string;
    label: string;
    outcomes: TelemarketingOutcomeCode[];
    isReached: boolean;
}[] = [
    {
        key: 'not_reached',
        label: 'لم يتم التواصل',
        isReached: false,
        outcomes: [
            'no_answer',
            'busy',
            'auto_disconnected',
            'out_of_coverage',
            'wrong_number',
            'not_in_service',
        ],
    },
    {
        key: 'follow_up',
        label: 'متابعة لاحقاً',
        isReached: true,
        outcomes: [
            'currently_busy',
            'customer_requested_followup', // DEC-006 D39: replaces other_company_callback + seen_offer_callback
        ],
    },
    {
        key: 'service_request',
        label: 'طلب خدمة',
        isReached: true,
        outcomes: [
            'service_request',
        ],
    },
    {
        key: 'not_interested',
        label: 'غير مهتم',
        isReached: true,
        outcomes: ['not_interested'],
    },
    {
        key: 'data_update',
        label: 'تعديل بيانات',
        isReached: true,
        outcomes: [
            'address_updated',
            'new_number',
        ],
    },
];

// Reason lists are loaded from system_lists (telemarketing_rejection_reason,
// not_interested_reasons, customer_followup_reasons). Managed via Admin → إدارة القوائم.

// ── Icons / colours ───────────────────────────────────────────────────────────

const GROUP_ICONS: Record<string, React.ReactNode> = {
    not_reached: <PhoneMissed className="w-4 h-4" />,
    reached: <PhoneCall className="w-4 h-4" />,
    follow_up: <PhoneForwarded className="w-4 h-4" />,
    service_request: <UserCheck className="w-4 h-4" />,
    booked: <Calendar className="w-4 h-4" />,
    not_interested: <PhoneOff className="w-4 h-4" />,
    data_update: <Edit3 className="w-4 h-4" />,
};

const OUTCOME_ICON_COLORS: Record<string, { color: string; bg: string; border: string }> = {
    no_answer: { color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200' },
    busy: { color: 'text-amber-700', bg: 'bg-amber-50', border: 'border-amber-200' },
    out_of_coverage: { color: 'text-orange-600', bg: 'bg-orange-50', border: 'border-orange-200' },
    not_in_service: { color: 'text-red-600', bg: 'bg-red-50', border: 'border-red-200' },
    wrong_number: { color: 'text-red-700', bg: 'bg-red-50', border: 'border-red-200' },
    auto_disconnected: { color: 'text-orange-600', bg: 'bg-orange-50', border: 'border-orange-200' },
    currently_busy: { color: 'text-amber-700', bg: 'bg-amber-50', border: 'border-amber-200' },
    interrupted: { color: 'text-amber-600', bg: 'bg-amber-50', border: 'border-amber-200' },
    not_interested: { color: 'text-red-700', bg: 'bg-red-50', border: 'border-red-200' },
    // Legacy (DEC-006 D39): kept so existing call_log rows render with consistent colors
    other_company_not_interested: { color: 'text-red-700', bg: 'bg-red-50', border: 'border-red-200' },
    seen_offer_not_interested: { color: 'text-red-700', bg: 'bg-red-50', border: 'border-red-200' },
    address_updated: { color: 'text-sky-700', bg: 'bg-sky-50', border: 'border-sky-200' },
    new_number: { color: 'text-sky-700', bg: 'bg-sky-50', border: 'border-sky-200' },
    customer_requested_followup: { color: 'text-violet-700', bg: 'bg-violet-50', border: 'border-violet-200' },
    other_company_callback: { color: 'text-violet-700', bg: 'bg-violet-50', border: 'border-violet-200' },
    seen_offer_callback: { color: 'text-violet-700', bg: 'bg-violet-50', border: 'border-violet-200' },
    service_request: { color: 'text-indigo-700', bg: 'bg-indigo-50', border: 'border-indigo-200' },
    company_customer_missing_phone: { color: 'text-indigo-700', bg: 'bg-indigo-50', border: 'border-indigo-200' },
    booked_marketing_appointment: { color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200' },
    message_sent: { color: 'text-amber-600', bg: 'bg-amber-50', border: 'border-amber-200' },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function getTomorrow(): string {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function nowLocal(): string {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
}

function methodToChannel(
    method: 'cellular' | 'whatsapp',
    cellularSubtype: 'cellular_call' | 'cellular_text',
    whatsappSubtype: 'whatsapp_text' | 'whatsapp_voice',
): CommunicationChannel {
    if (method === 'cellular') return cellularSubtype;
    return whatsappSubtype === 'whatsapp_voice' ? 'whatsapp_call' : 'whatsapp_text';
}

function outcomeIsReached(code: TelemarketingOutcomeCode | null): boolean {
    if (!code) return false;
    const group = OUTCOME_MAP[code]?.group;
    return group !== 'not_reached';
}

// ── Outcome button ────────────────────────────────────────────────────────────

function OutcomeButton({
    code,
    isActive,
    onClick,
}: {
    code: TelemarketingOutcomeCode;
    isActive: boolean;
    onClick: () => void;
}) {
    const meta = OUTCOME_MAP[code];
    if (!meta) return null;
    const colors = OUTCOME_ICON_COLORS[code] || { color: 'text-slate-700', bg: 'bg-slate-50', border: 'border-slate-200' };
    return (
        <button
            type="button"
            onClick={onClick}
            className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg border-2 transition-all text-right ${isActive
                ? `${colors.bg} ${colors.border} ${colors.color} ring-2 ring-offset-1 ring-violet-300 shadow-sm`
                : 'bg-white border-slate-100 text-slate-600 hover:border-slate-200 hover:bg-slate-50'}`}
        >
            <span className="text-sm font-bold">{meta.label}</span>
            {isActive && <CheckCircle2 className="w-4 h-4 shrink-0" />}
        </button>
    );
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function OutcomeRecorderModal({
    isOpen,
    onClose,
    task,
    entityDetails,
    entityDetailsError = null,
    title,
    preselectedContactId,
    canBook = false,
    customerOpenTasks = [],
    appointmentDate,
    bookedTimes = [],
    onSave,
}: OutcomeRecorderModalProps) {
    const [method, setMethod] = useState<'cellular' | 'whatsapp'>('cellular');
    const [cellularSubtype, setCellularSubtype] = useState<'cellular_call' | 'cellular_text'>('cellular_call');
    const [whatsappSubtype, setWhatsappSubtype] = useState<'whatsapp_text' | 'whatsapp_voice'>('whatsapp_text');
    const [selectedContactId, setSelectedContactId] = useState<string>('');
    const [outcome, setOutcome] = useState<TelemarketingOutcomeCode | null>(null);
    const [notes, setNotes] = useState('');
    const [answeredBy, setAnsweredBy] = useState<AnsweredBy | ''>('');
    const [topLevel, setTopLevel] = useState<'not_reached' | 'reached' | null>(null);
    const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
    const [callDateTime, setCallDateTime] = useState<string>(nowLocal);
    const [selectedPhoneStatus, setSelectedPhoneStatus] = useState<Exclude<PhoneStatusUpdate, 'none'> | ''>('');
    const [rejectScheduling, setRejectScheduling] = useState(false);
    const [rejectionReason, setRejectionReason] = useState('');
    const [followUpDueDate, setFollowUpDueDate] = useState('');
    const [followUpPriority, setFollowUpPriority] = useState<'high' | 'medium' | 'low' | ''>('');
    // DEC-034 D2 — follow-up: reason from customer_followup_reasons, chosen tasks
    const [followUpReasons, setFollowUpReasons] = useState<ReasonOption[]>([]);
    const [followUpReasonId, setFollowUpReasonId] = useState<number | null>(null);
    const [followUpTaskIds, setFollowUpTaskIds] = useState<number[]>([]);
    // DEC-033 — refusal ("not interested")
    const [refusalReasons, setRefusalReasons] = useState<ReasonOption[]>([]);
    const [refusedTaskIds, setRefusedTaskIds] = useState<number[]>([]);
    const [refusalReasonId, setRefusalReasonId] = useState<number | null>(null);
    const [refusalNote, setRefusalNote] = useState('');
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const currentUser = useAuthStore((state) => state.user);
    const { items: rejectionReasons } = useSystemList('telemarketing_rejection_reason');
    const { items: waterSourceOptions } = useSystemList('water_source');
    const [taskTypeOptions, setTaskTypeOptions] = useState<{ taskType: string; arabicLabel: string }[]>([]);
    const [serviceTaskType, setServiceTaskType] = useState('');
    // ── Inline appointment booking state ─────────────────────────────────────────
    const [visitDate, setVisitDate] = useState('');
    const [visitTime, setVisitTime] = useState('');
    const [apptWaterSource, setApptWaterSource] = useState('');
    const [apptNotes, setApptNotes] = useState('');
    // Contact time is "now" by default and rarely edited — collapsed by default.
    const [editingCallTime, setEditingCallTime] = useState(false);
    // Parent data is refreshed in the background while this modal is open. Those
    // refreshes replace `task`/`entityDetails` object references, but must not
    // erase the outcome or appointment details the operator is entering.
    const openSessionInitializedRef = useRef(false);

    useEffect(() => {
        api.telemarketing.taskTypeOptions()
            .then(data => setTaskTypeOptions(data))
            .catch(() => setTaskTypeOptions([]));
    }, []);

    useEffect(() => {
        api.systemLists.list({ category: 'not_interested_reasons', activeOnly: true })
            .then((data: any[]) => setRefusalReasons(
                data.map(item => ({ id: Number(item.id), value: String(item.value) })),
            ))
            .catch(() => setRefusalReasons([]));
        api.systemLists.list({ category: 'customer_followup_reasons', activeOnly: true })
            .then((data: any[]) => setFollowUpReasons(
                data.map(item => ({ id: Number(item.id), value: String(item.value) })),
            ))
            .catch(() => setFollowUpReasons([]));
    }, []);

    const outcomeMeta = outcome ? OUTCOME_MAP[outcome] : null;
    const isFreeCall = !task;

    useEffect(() => {
        if (!isOpen) {
            openSessionInitializedRef.current = false;
            return;
        }
        // Wait for the customer's details: the water-source default is read from them.
        if (!openSessionInitializedRef.current && entityDetails) {
            openSessionInitializedRef.current = true;
            setMethod('cellular');
            setCellularSubtype('cellular_call');
            setWhatsappSubtype('whatsapp_text');
            setSelectedContactId(preselectedContactId ?? '');
            setOutcome(null);
            setNotes('');
            setAnsweredBy('');
            setTopLevel(null);
            setExpandedGroup(null);
            setCallDateTime(nowLocal());
            setSelectedPhoneStatus('');
            setRejectScheduling(false);
            setRejectionReason('');
            setFollowUpDueDate('');
            setFollowUpPriority('');
            setFollowUpReasonId(null);
            setFollowUpTaskIds([]);
            setRefusedTaskIds([]);
            setRefusalReasonId(null);
            setRefusalNote('');
            setServiceTaskType('');
            setVisitDate(appointmentDate || getTomorrow());
            setVisitTime('');
            setApptWaterSource((entityDetails as any)?.waterSource || '');
            setApptNotes('');
            setEditingCallTime(false);
            setSaveError(null);
        }
    }, [isOpen, task, preselectedContactId, appointmentDate, entityDetails]);

    // Auto-populate default phone status when outcome changes
    useEffect(() => {
        if (outcome) {
            const meta = OUTCOME_MAP[outcome];
            if (meta?.requiresPhoneStatusUpdate && meta.defaultPhoneStatus) {
                setSelectedPhoneStatus(meta.defaultPhoneStatus);
            } else {
                setSelectedPhoneStatus('');
            }
        } else {
            setSelectedPhoneStatus('');
        }
        // DEC-033 D1: every open task is picked by default; the telemarketer unticks
        // the ones the client did not refuse. Read once per outcome choice on
        // purpose: background refreshes must not reset the operator's picks.
        setRefusedTaskIds(outcome === 'not_interested'
            ? getRefusableTasks(customerOpenTasks).map(t => t.id)
            : []);
        // DEC-034 D2: the same default for a follow-up.
        setFollowUpTaskIds(outcome && isFollowUpOutcomeCode(outcome)
            ? getRefusableTasks(customerOpenTasks).map(t => t.id)
            : []);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [outcome]);

    // Closing is deliberate only: a text selection released outside the panel
    // lands as a backdrop click, and Escape is one stray key — neither may discard
    // the form. Nothing closes it while a save is in flight.
    const handleClose = () => { if (!saving) onClose(); };

    if (!isOpen) return null;

    // Never vanish mid-flow when the details are briefly missing: say why instead.
    if (!entityDetails) {
        return (
            <Modal isOpen onClose={handleClose} size="md" closeOnBackdrop={false} title={title || 'تسجيل نتيجة التواصل'}>
                <div role="status" className="py-8 text-center text-sm font-bold">
                    {entityDetailsError
                        ? <span className="text-red-600">{entityDetailsError}</span>
                        : <span className="text-slate-500">جاري تحميل بيانات الزبون…</span>}
                </div>
            </Modal>
        );
    }

    const contacts = getEntityContacts(entityDetails);
    const preselectedContact = contacts.find(c => c.id === preselectedContactId);
    const selectedContact = contacts.find(c => c.id === selectedContactId);
    // The active contact follows the in-modal selection so the telemarketer can
    // switch numbers mid-call; preselection only seeds the initial choice.
    const relevantContact = selectedContact || preselectedContact;
    const hasWhatsAppTarget = relevantContact?.hasWhatsApp === true;
    const showWhatsAppOption = !relevantContact || hasWhatsAppTarget;

    // Auto-switch to cellular if whatsapp selected but contact doesn't support it
    if (method === 'whatsapp' && relevantContact && !hasWhatsAppTarget) {
        setMethod('cellular');
    }

    const isWhatsAppSelectable = method === 'whatsapp' ? hasWhatsAppTarget : true;

    const requiresNotes = outcomeMeta?.requiresNotes ?? false;
    const isReached = outcomeIsReached(outcome);

    // "من ردّ؟" shown when: method is cellular_call or whatsapp_voice AND outcome is in a "reached" group
    const showAnsweredBy =
        isReached &&
        ((method === 'cellular' && cellularSubtype === 'cellular_call') || (method === 'whatsapp' && whatsappSubtype === 'whatsapp_voice'));

    const isTextMessage =
        (method === 'cellular' && cellularSubtype === 'cellular_text') ||
        (method === 'whatsapp' && whatsappSubtype === 'whatsapp_text');

    const requiresPhoneStatus = !isTextMessage && (outcomeMeta?.requiresPhoneStatusUpdate ?? false);
    const isFollowUpOutcome = !!outcome && isFollowUpOutcomeCode(outcome);
    const isNotReachedOutcome = outcomeMeta?.group === 'not_reached';
    const showRejectScheduling = !isFreeCall && isNotReachedOutcome && !!outcome && !isTextMessage;
    const showFollowUpDate = isFollowUpOutcome && !isTextMessage;

    const requiresRejectionReason = showRejectScheduling && rejectScheduling;

    // Inline booking
    const isBookingOutcome = outcome === 'booked_marketing_appointment' && !isFreeCall;
    const lockedVisitDate = appointmentDate || visitDate || getTomorrow();
    const hasDeviceDemo = customerOpenTasks.some(t => t.openTaskType === 'device_demo');
    const bookingTimeConflict = isBookingOutcome && isVisitTimeConflict(visitTime, bookedTimes);
    const bookingValid = !isBookingOutcome || (
        !!lockedVisitDate && !!visitTime && !bookingTimeConflict && (!hasDeviceDemo || !!apptWaterSource)
    );

    // DEC-033 — "not interested" from a call list is a refusal of chosen tasks;
    // from the client profile the reason is still mandatory, with no task effect.
    const needsRefusalReason = outcome === 'not_interested' && !isTextMessage;
    const isRefusal = needsRefusalReason && !isFreeCall;
    const refusableTasks = isRefusal ? getRefusableTasks(customerOpenTasks) : [];
    const selectedRefusalReason = refusalReasons.find(r => r.id === refusalReasonId) ?? null;
    const refusalNeedsNote = selectedRefusalReason?.value === REFUSAL_OTHER_REASON_VALUE;
    const refusalValid = !needsRefusalReason || (
        (!isRefusal || refusedTaskIds.length > 0)
        && selectedRefusalReason != null
        && (!refusalNeedsNote || refusalNote.trim().length > 0)
    );
    // DEC-034 D2 — follow-up: reason always; on a call list at least one task.
    const followUpTasks = showFollowUpDate && !isFreeCall ? getRefusableTasks(customerOpenTasks) : [];
    const selectedFollowUpReason = followUpReasons.find(r => r.id === followUpReasonId) ?? null;
    const followUpValid = !showFollowUpDate || (
        selectedFollowUpReason != null
        && (isFreeCall || followUpTaskIds.length > 0)
    );
    const toggleFollowUpTask = (taskId: number) => setFollowUpTaskIds(ids =>
        ids.includes(taskId) ? ids.filter(id => id !== taskId) : [...ids, taskId]);
    const toggleRefusedTask = (taskId: number) => setRefusedTaskIds(ids =>
        ids.includes(taskId) ? ids.filter(id => id !== taskId) : [...ids, taskId]);

    const canSave =
        !!(selectedContactId || preselectedContactId) &&
        (isTextMessage || !!outcome) &&
        isWhatsAppSelectable &&
        (!requiresNotes || notes.trim().length > 0) &&
        (!requiresPhoneStatus || !!selectedPhoneStatus) &&
        (!requiresRejectionReason || !!rejectionReason) &&
        bookingValid &&
        refusalValid &&
        followUpValid;

    const handleSave = async () => {
        if (!canSave || saving) return;
        setSaveError(null);
        setSaving(true);

        const communicationChannel = methodToChannel(method, cellularSubtype, whatsappSubtype);
        const status: 'pending' | 'completed' = isTextMessage ? 'pending' : 'completed';

        // For text messages, auto-set outcome to message_sent
        const finalOutcome = isTextMessage ? 'message_sent' : outcome!;

        const extras: SaveExtras = {
            communicationChannel,
            status,
            answeredBy: answeredBy || undefined,
            callDateTime,
            phoneStatusUpdate: (outcomeMeta?.requiresPhoneStatusUpdate && selectedPhoneStatus)
                ? selectedPhoneStatus as Exclude<PhoneStatusUpdate, 'none'>
                : null,
            rejectScheduling: showRejectScheduling ? rejectScheduling : undefined,
            serviceTaskType: (finalOutcome === 'service_request' && serviceTaskType) ? serviceTaskType : undefined,
            visitDate:  isBookingOutcome ? lockedVisitDate  : undefined,
            visitTime:  isBookingOutcome ? visitTime  : undefined,
            waterSource: isBookingOutcome ? apptWaterSource : undefined,
            technicianNotes: isBookingOutcome && apptNotes ? apptNotes : undefined,
            // "رفض الجدولة" checkbox (not-reached outcomes)
            rejectionReason: rejectionReason || undefined,
            refusal: needsRefusalReason && selectedRefusalReason
                ? {
                    taskIds: isRefusal ? refusedTaskIds : [],
                    reasonId: selectedRefusalReason.id,
                    reasonNote: refusalNote.trim() || undefined,
                }
                : undefined,
            followUp: showFollowUpDate && selectedFollowUpReason
                ? {
                    reasonId: selectedFollowUpReason.id,
                    taskIds: isFreeCall ? [] : followUpTaskIds,
                    dueDate: !isFreeCall && followUpDueDate ? followUpDueDate : undefined,
                    priority: !isFreeCall && followUpPriority ? followUpPriority as 'high' | 'medium' | 'low' : undefined,
                }
                : undefined,
        };

        try {
            await onSave(selectedContactId || preselectedContactId || '', finalOutcome, notes, extras);
        } catch (error) {
            setSaveError(getOutcomeSaveErrorMessage(error));
        } finally {
            setSaving(false);
        }
    };

    // ── Outcome groups to render ──────────────────────────────────────────────
    const groupsToRender = isFreeCall
        ? FREE_CALL_GROUPS
        : OUTCOMES_BY_GROUP.map(g => ({
              key: g.key,
              label: g.label,
              isReached: g.key !== 'not_reached',
              outcomes: g.outcomes.map(o => o.code),
          }));

    return (
        <Modal
            isOpen={isOpen}
            onClose={handleClose}
            closeOnBackdrop={false}
            closeOnEsc={!saving}
            size="6xl"
            title={
                <span className="flex items-center gap-2">
                    <Send className="w-5 h-5 text-violet-600" />
                    {title || 'تسجيل نتيجة التواصل'}
                </span>
            }
            subtitle={task?.name || undefined}
            footer={
                <div className="w-full space-y-3">
                    {saveError && (
                        <div
                            role="alert"
                            aria-live="assertive"
                            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-bold text-red-700"
                        >
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                            <span>{saveError}</span>
                        </div>
                    )}
                    <div className="flex items-center justify-end gap-2">
                        <Button variant="ghost" onClick={handleClose} disabled={saving}>إلغاء</Button>
                        <Button
                            icon={CheckCircle2}
                            loading={saving}
                            disabled={!canSave || saving}
                            onClick={handleSave}
                        >
                            {isTextMessage ? 'إرسال الرسالة'
                                : isBookingOutcome ? 'حجز الموعد وحفظ النتيجة'
                                : 'حفظ النتيجة'}
                        </Button>
                    </div>
                </div>
            }
        >
                {/* Body - two-pane: left = context + channel (sticky), right = outcome + details */}
                <div className="px-6 py-5">
                    <div className="grid md:grid-cols-[minmax(310px,0.9fr)_1fr] gap-6 items-start">

                    {/* ── LEFT RAIL: who + how ───────────────────────────────── */}
                    <div className="space-y-4 md:sticky md:top-0 md:pl-6 md:border-l md:border-slate-100">

                    {/* Communication method — 4 one-click channel chips */}
                    <div className="space-y-2.5">
                        <label className="text-sm font-black text-slate-800 flex items-center justify-between">
                            <span>قناة التواصل <span className="text-red-500">*</span></span>
                            {preselectedContactId && !relevantContact?.hasWhatsApp && (
                                <span className="text-xs text-slate-400 font-normal">واتساب غير متاح</span>
                            )}
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                            {([
                                { key: 'cell_call', label: 'اتصال شبكة', icon: Phone, isWa: false,
                                  on: method === 'cellular' && cellularSubtype === 'cellular_call',
                                  set: () => { setMethod('cellular'); setCellularSubtype('cellular_call'); } },
                                { key: 'cell_text', label: 'رسالة شبكة', icon: MessageSquare, isWa: false,
                                  on: method === 'cellular' && cellularSubtype === 'cellular_text',
                                  set: () => { setMethod('cellular'); setCellularSubtype('cellular_text'); } },
                                { key: 'wa_call', label: 'واتساب مكالمة', icon: PhoneCall, isWa: true,
                                  on: method === 'whatsapp' && whatsappSubtype === 'whatsapp_voice',
                                  set: () => { setMethod('whatsapp'); setWhatsappSubtype('whatsapp_voice'); } },
                                { key: 'wa_text', label: 'واتساب رسالة', icon: MessageSquare, isWa: true,
                                  on: method === 'whatsapp' && whatsappSubtype === 'whatsapp_text',
                                  set: () => { setMethod('whatsapp'); setWhatsappSubtype('whatsapp_text'); } },
                            ] as { key: string; label: string; icon: any; isWa: boolean; on: boolean; set: () => void }[]).map(ch => {
                                const disabled = ch.isWa && !showWhatsAppOption;
                                const activeCls = ch.isWa
                                    ? 'bg-emerald-50 border-emerald-300 text-emerald-700 ring-2 ring-emerald-100 shadow-sm'
                                    : 'bg-sky-50 border-sky-300 text-sky-700 ring-2 ring-sky-100 shadow-sm';
                                return (
                                    <button
                                        key={ch.key}
                                        type="button"
                                        disabled={disabled}
                                        onClick={ch.set}
                                        className={`flex items-center justify-center gap-2 px-3 py-3 rounded-xl border transition-all text-sm font-black ${
                                            disabled ? 'bg-slate-100 border-slate-100 text-slate-300 cursor-not-allowed'
                                            : ch.on ? activeCls
                                            : 'bg-white border-slate-200 text-slate-600 hover:border-sky-200 hover:bg-sky-50/50'}`}
                                    >
                                        <ch.icon className="w-5 h-5 shrink-0" />
                                        {ch.label}
                                    </button>
                                );
                            })}
                        </div>

                        <p className="text-xs text-slate-500 font-bold bg-slate-50 px-2.5 py-1.5 rounded-lg border border-slate-100 w-fit">
                            الموظف: {currentUser?.name || 'غير معروف'}
                        </p>

                        {isTextMessage && (
                            <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                                <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                                <p className="text-xs text-amber-700 font-bold">
                                    ستُسجّل الرسالة كـ «منتظر رد» — يمكن تعديل النتيجة لاحقاً
                                </p>
                            </div>
                        )}
                    </div>

                    {/* Contact selection — switchable phonebook for this call */}
                    <div className="space-y-2">
                        <label className="text-sm font-bold text-slate-700 flex items-center justify-between">
                            <span className="flex items-center gap-1.5">
                                <Phone className="w-4 h-4 text-sky-500" />
                                أرقام التواصل <span className="text-red-500">*</span>
                            </span>
                            {contacts.length > 1 && (
                                <span className="text-xs text-slate-400 font-normal">{contacts.length} أرقام · اضغط للتبديل</span>
                            )}
                        </label>
                        <div className="space-y-1.5">
                            {contacts.map(contact => {
                                const isActive = contact.id === selectedContactId;
                                const statusCfg = contact.status ? CONTACT_STATUS_CONFIG[contact.status] : null;
                                const typeCfg = CONTACT_TYPE_CONFIG[contact.type] ?? null;
                                const isDead = contact.status === 'invalid';
                                return (
                                    <div
                                        key={contact.id}
                                        className={`flex items-stretch rounded-xl border-2 overflow-hidden transition-all ${
                                            isActive ? 'border-sky-300 ring-2 ring-sky-200 bg-sky-50/60'
                                            : 'border-slate-100 bg-white hover:border-slate-200'} ${isDead ? 'opacity-60' : ''}`}
                                    >
                                        <button
                                            type="button"
                                            onClick={() => setSelectedContactId(contact.id)}
                                            className="flex-1 min-w-0 flex items-center gap-2.5 px-3 py-2.5 text-right"
                                        >
                                            <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                                                isActive ? (method === 'whatsapp' ? 'bg-emerald-100' : 'bg-sky-100') : 'bg-slate-100'}`}>
                                                {contact.hasWhatsApp
                                                    ? <MessageSquare className={`w-4 h-4 ${isActive ? 'text-emerald-600' : 'text-slate-400'}`} />
                                                    : <Phone className={`w-4 h-4 ${isActive ? 'text-sky-600' : 'text-slate-400'}`} />}
                                            </div>
                                            <div className="flex-1 min-w-0">
                                                <p className="text-base font-black text-slate-800 leading-tight" dir="ltr">{contact.number}</p>
                                                <div className="flex flex-wrap items-center gap-1 mt-1">
                                                    {typeCfg && <span className="text-xs text-slate-500 font-bold">{typeCfg.label}</span>}
                                                    {contact.label && <span className="text-xs text-slate-400">· {contact.label}</span>}
                                                    {contact.isPrimary && <span className="text-xs font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">أساسي</span>}
                                                    {contact.hasWhatsApp && <span className="text-xs font-bold px-1.5 py-0.5 rounded bg-green-50 text-green-700 border border-green-200">واتساب</span>}
                                                    {statusCfg && <span className={`text-xs font-bold px-1.5 py-0.5 rounded border ${statusCfg.style}`}>{statusCfg.label}</span>}
                                                </div>
                                            </div>
                                            {isActive && <CheckCircle2 className="w-4 h-4 text-sky-500 shrink-0" />}
                                        </button>
                                        <a
                                            href={`tel:${contact.number}`}
                                            title="اتصال"
                                            onClick={e => e.stopPropagation()}
                                            className="flex items-center justify-center px-3.5 bg-slate-50 hover:bg-emerald-50 text-slate-400 hover:text-emerald-600 border-r border-slate-100 transition-colors"
                                        >
                                            <PhoneCall className="w-4 h-4" />
                                        </a>
                                    </div>
                                );
                            })}
                        </div>
                        {method === 'whatsapp' && selectedContactId && !hasWhatsAppTarget && (
                            <p className="text-xs text-red-600 font-bold mt-1">
                                هذا الرقم لا يدعم واتساب — اختر رقماً آخر أو غيّر القناة.
                            </p>
                        )}
                    </div>

                    {/* Date/time — collapsed to a chip; defaults to "now" */}
                    <div className="space-y-1.5">
                        {editingCallTime ? (
                            <>
                                <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                                    <Calendar className="w-3.5 h-3.5 text-violet-500" />
                                    وقت التواصل
                                </label>
                                <input
                                    type="datetime-local"
                                    value={callDateTime}
                                    onChange={e => setCallDateTime(e.target.value)}
                                    dir="ltr"
                                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm focus:bg-white focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 focus:outline-none transition-all"
                                />
                            </>
                        ) : (
                            <button
                                type="button"
                                onClick={() => setEditingCallTime(true)}
                                className="w-full flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-100 transition-colors"
                            >
                                <span className="flex items-center gap-1.5">
                                    <Calendar className="w-3.5 h-3.5 text-sky-500" />
                                    وقت التواصل: <span dir="ltr">{callDateTime ? callDateTime.slice(0, 16).replace('T', ' • ') : 'الآن'}</span>
                                </span>
                                <span className="text-sky-600 underline">تغيير</span>
                            </button>
                        )}
                    </div>

                    </div>{/* ── END LEFT RAIL ── */}

                    {/* ── RIGHT PANE: outcome + conditional details ──────────── */}
                    <div className="space-y-4 min-w-0">

                    {/* Outcome selection — two level (hidden for text messages) */}
                    {!isTextMessage && (
                    <div
                        className="space-y-3"
                        style={{
                            opacity: (selectedContactId || preselectedContactId) && isWhatsAppSelectable ? 1 : 0.5,
                            pointerEvents: (selectedContactId || preselectedContactId) && isWhatsAppSelectable ? 'auto' : 'none',
                        }}
                    >
                        <label className="text-sm font-black text-slate-800">
                            نتيجة التواصل <span className="text-red-500">*</span>
                        </label>

                        {/* Step 1: top-level choice */}
                        {!topLevel && (
                            <div className="grid grid-cols-2 gap-3">
                                <button
                                    type="button"
                                    onClick={() => { setTopLevel('not_reached'); setOutcome(null); setExpandedGroup(null); }}
                                    className="group flex min-h-[56px] sm:min-h-[112px] flex-row sm:flex-col items-center justify-center gap-2 sm:gap-2 rounded-2xl border border-red-200 bg-red-50/80 px-3 py-2.5 sm:px-4 sm:py-5 text-red-700 shadow-sm transition-all hover:border-red-300 hover:bg-red-50 hover:shadow-md text-sm sm:text-base font-black"
                                >
                                    <span className="flex h-7 w-7 sm:h-10 sm:w-10 items-center justify-center rounded-lg sm:rounded-xl bg-white text-red-600 shadow-sm">
                                        <PhoneMissed className="w-4 h-4 sm:w-6 sm:h-6" />
                                    </span>
                                    لم يتم التواصل
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { setTopLevel('reached'); setOutcome(null); setExpandedGroup(null); }}
                                    className="group flex min-h-[56px] sm:min-h-[112px] flex-row sm:flex-col items-center justify-center gap-2 sm:gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/80 px-3 py-2.5 sm:px-4 sm:py-5 text-emerald-700 shadow-sm transition-all hover:border-emerald-300 hover:bg-emerald-50 hover:shadow-md text-sm sm:text-base font-black"
                                >
                                    <span className="flex h-7 w-7 sm:h-10 sm:w-10 items-center justify-center rounded-lg sm:rounded-xl bg-white text-emerald-600 shadow-sm">
                                        <PhoneCall className="w-4 h-4 sm:w-6 sm:h-6" />
                                    </span>
                                    تم التواصل
                                </button>
                            </div>
                        )}

                        {/* Step 2a: not-reached outcomes */}
                        {topLevel === 'not_reached' && (
                            <div className="space-y-1.5">
                                {(['no_answer','busy','auto_disconnected','out_of_coverage','wrong_number','not_in_service'] as TelemarketingOutcomeCode[]).map(code => (
                                    <OutcomeButton key={code} code={code} isActive={outcome===code} onClick={() => setOutcome(code)} />
                                ))}
                                <Button type="button" variant="ghost" size="sm" fullWidth onClick={() => { setTopLevel(null); setOutcome(null); }} className="text-slate-400 hover:text-slate-600 hover:bg-slate-50">
                                    ← تغيير
                                </Button>
                            </div>
                        )}

                        {/* Step 2b: reached — flat main outcome buttons (no accordion) */}
                        {topLevel === 'reached' && (
                            <div className="space-y-3">
                                {/* 5 main outcome tiles */}
                                <div className="grid grid-cols-2 gap-2">
                                    {([
                                        { key: 'follow_up',       code: 'currently_busy' as TelemarketingOutcomeCode,           label: 'متابعة لاحقاً',   icon: PhoneForwarded, active: 'bg-violet-600  border-violet-600  text-white  ring-2 ring-violet-300',  idle: 'bg-violet-50  border-violet-200  text-violet-700  hover:bg-violet-100'  },
                                        { key: 'service_request', code: 'service_request' as TelemarketingOutcomeCode,           label: 'طلب خدمة',        icon: UserCheck,      active: 'bg-indigo-600  border-indigo-600  text-white  ring-2 ring-indigo-300',  idle: 'bg-indigo-50  border-indigo-200  text-indigo-700  hover:bg-indigo-100'  },
                                        { key: 'not_interested',  code: 'not_interested'  as TelemarketingOutcomeCode,           label: 'غير مهتم',        icon: PhoneOff,       active: 'bg-red-600     border-red-600     text-white  ring-2 ring-red-300',     idle: 'bg-red-50     border-red-200     text-red-700     hover:bg-red-100'     },
                                        { key: 'data_update',     code: null,                                                    label: 'تعديل بيانات',    icon: Edit3,          active: 'bg-sky-600     border-sky-600     text-white  ring-2 ring-sky-300',     idle: 'bg-sky-50     border-sky-200     text-sky-700     hover:bg-sky-100'     },
                                        ...(!isFreeCall && canBook
                                            ? [{ key: 'booked', code: 'booked_marketing_appointment' as TelemarketingOutcomeCode, label: 'حجز موعد زيارة', icon: Calendar,       active: 'bg-emerald-600 border-emerald-600 text-white  ring-2 ring-emerald-300', idle: 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100' }]
                                            : []),
                                    ] as { key: string; code: TelemarketingOutcomeCode | null; label: string; icon: any; active: string; idle: string }[]).map(({ key, code, label, icon: Icon, active, idle }) => (
                                        <button
                                            key={key}
                                            type="button"
                                            onClick={() => {
                                                setExpandedGroup(key);
                                                setRejectionReason('');
                                                if (code) setOutcome(code);
                                                else setOutcome(null); // data_update: sub-choice below
                                            }}
                                            className={`flex items-center justify-center gap-2 p-4 rounded-xl border-2 transition-all text-sm font-bold ${expandedGroup === key ? active : idle}`}
                                        >
                                            <Icon className="w-5 h-5 shrink-0" />
                                            {label}
                                        </button>
                                    ))}
                                </div>

                                {/* تعديل بيانات sub-options (inline, no accordion) */}
                                {expandedGroup === 'data_update' && (
                                    <div className="grid grid-cols-2 gap-2 p-3 bg-sky-50 rounded-xl border border-sky-200">
                                        <OutcomeButton code="address_updated" isActive={outcome === 'address_updated'} onClick={() => setOutcome('address_updated')} />
                                        <OutcomeButton code="new_number"      isActive={outcome === 'new_number'}      onClick={() => setOutcome('new_number')} />
                                    </div>
                                )}

                                <Button type="button" variant="ghost" size="sm" fullWidth onClick={() => { setTopLevel(null); setOutcome(null); setExpandedGroup(null); setRejectionReason(''); }} className="text-slate-400 hover:text-slate-600 hover:bg-slate-50">
                                    ← تغيير
                                </Button>
                            </div>
                        )}
                    </div>
                    )}

                    {/* نوع الخدمة المطلوبة — telemarketer only, when service_request is selected */}
                    {outcome === 'service_request' && !isFreeCall && !isTextMessage && taskTypeOptions.length > 0 && (
                        <div className="space-y-2">
                            <label className="text-sm font-bold text-slate-700 flex items-center justify-between">
                                <span>نوع الخدمة المطلوبة</span>
                                <span className="text-xs text-slate-400 font-normal">اختياري</span>
                            </label>
                            <Select
                                value={serviceTaskType}
                                onChange={value => setServiceTaskType(String(value))}
                                placeholder="— اختر نوع الخدمة —"
                                ariaLabel="نوع الخدمة المطلوبة"
                                className="w-full"
                                options={taskTypeOptions.map(t => ({ value: t.taskType, label: t.arabicLabel }))}
                            />
                        </div>
                    )}

                    {/* ── تفاصيل الموعد — inline booking (expands when حجز موعد is selected) ── */}
                    {isBookingOutcome && (
                        <div className="bg-emerald-50 border border-emerald-200 rounded-2xl overflow-hidden">
                            <div className="px-4 py-3 bg-emerald-100 border-b border-emerald-200 flex items-center gap-2">
                                <Calendar className="w-4 h-4 text-emerald-700" />
                                <p className="text-sm font-black text-emerald-800">تفاصيل الموعد</p>
                            </div>
                            <div className="px-4 py-4 space-y-4">
                                {/* Visit time. The visit date is locked by the workspace plan date. */}
                                <VisitTimePicker
                                    value={visitTime}
                                    onChange={setVisitTime}
                                    bookedTimes={bookedTimes}
                                    submitting={saving}
                                />

                                {/* Water source — only for device_demo tasks */}
                                {hasDeviceDemo && (
                                    <div className="space-y-1.5">
                                        <label className="text-xs font-bold text-emerald-800 flex items-center gap-1">
                                            <Droplets className="w-3.5 h-3.5" />
                                            مصدر المياه <span className="text-red-500">*</span>
                                        </label>
                                        <Select
                                            value={apptWaterSource}
                                            onChange={value => setApptWaterSource(String(value))}
                                            placeholder="— اختر مصدر المياه —"
                                            ariaLabel="مصدر المياه"
                                            className="w-full"
                                            options={waterSourceOptions.map(o => ({ value: o, label: o }))}
                                        />
                                    </div>
                                )}

                                {/* Pre-visit instructions for the field team */}
                                <div className="space-y-1.5">
                                    <label className="text-xs font-bold text-emerald-800 flex items-center gap-1">
                                        <FileText className="w-3.5 h-3.5" />
                                        تعليمات للفريق الميداني
                                        <span className="text-emerald-500 font-normal">(اختياري)</span>
                                    </label>
                                    <textarea
                                        value={apptNotes}
                                        onChange={e => setApptNotes(e.target.value)}
                                        placeholder="أي تعليمات خاصة للفريق الميداني..."
                                        rows={2}
                                        className="w-full bg-white border border-emerald-200 rounded-xl px-3 py-2 text-sm focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 focus:outline-none resize-none"
                                    />
                                </div>
                            </div>
                        </div>
                    )}

                    {/* DEC-033 — «غير مهتم»: المهام المرفوضة (من الكشف) + السبب الإلزامي */}
                    {needsRefusalReason && (
                        <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                            {isRefusal && (
                            <div className="space-y-2">
                                <label className="text-sm font-bold text-slate-700">المهام التي رفضها الزبون</label>
                                {refusableTasks.length === 0 ? (
                                    <p className="text-xs text-red-600">لا توجد مهام مفتوحة يمكن تسجيل رفضها لهذه الجهة.</p>
                                ) : (
                                    <div className="space-y-1.5">
                                        {refusableTasks.map(task => (
                                            <label
                                                key={task.id}
                                                className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-bold text-slate-700 cursor-pointer"
                                            >
                                                <input
                                                    type="checkbox"
                                                    checked={refusedTaskIds.includes(task.id)}
                                                    onChange={() => toggleRefusedTask(task.id)}
                                                    className="h-4 w-4 accent-slate-700"
                                                />
                                                <span>{task.label}</span>
                                                <span className="text-xs font-normal text-slate-400">#{task.id}</span>
                                            </label>
                                        ))}
                                    </div>
                                )}
                                <p className="text-xs text-slate-500">
                                    مهام التسويق المرفوضة تُلغى. مهام الخدمة والتحصيل تعود للانتظار وتُؤجَّل عن الكشوف.
                                    إذا رُفضت كل المهام تُغلق جهة الاتصال.
                                </p>
                            </div>
                            )}

                            <div className="space-y-2">
                                <label className="text-sm font-bold text-slate-700">سبب عدم الاهتمام <span className="text-red-500">*</span></label>
                                {refusalReasons.length === 0 ? (
                                    <p className="text-xs text-red-600">قائمة أسباب عدم الاهتمام فارغة؛ يجب أن يضيف المدير أسبابها أولاً.</p>
                                ) : (
                                    <div className="grid grid-cols-2 gap-1.5">
                                        {refusalReasons.map(r => (
                                            <button
                                                key={r.id}
                                                type="button"
                                                onClick={() => setRefusalReasonId(id => id === r.id ? null : r.id)}
                                                className={`px-2.5 py-2 rounded-lg border text-xs font-bold text-right transition-all ${refusalReasonId === r.id
                                                    ? 'bg-slate-700 border-slate-700 text-white shadow-sm'
                                                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}
                                            >
                                                {r.value}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                {refusalNeedsNote && (
                                    <textarea
                                        value={refusalNote}
                                        onChange={e => setRefusalNote(e.target.value)}
                                        placeholder="اكتب السبب..."
                                        rows={2}
                                        className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm focus:border-slate-500 focus:ring-2 focus:ring-slate-500/20 focus:outline-none resize-none"
                                    />
                                )}
                            </div>
                        </div>
                    )}

                    {/* من ردّ؟ — shown for reached calls (phone or whatsapp voice) */}
                    {showAnsweredBy && (
                        <div className="space-y-2">
                            <label className="text-sm font-bold text-slate-700">من ردّ؟</label>
                            <div className="flex items-center gap-3">
                                {(
                                    [
                                        { value: 'customer', label: 'الزبون شخصياً' },
                                        { value: 'spouse', label: 'الزوج/الزوجة' },
                                        { value: 'child', label: 'الولد/البنت' },
                                    ] as { value: AnsweredBy; label: string }[]
                                ).map(opt => (
                                    <label
                                        key={opt.value}
                                        className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border cursor-pointer text-sm font-bold transition-all ${answeredBy === opt.value
                                            ? 'bg-violet-50 border-violet-300 text-violet-700 ring-1 ring-violet-200'
                                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}
                                    >
                                        <input
                                            type="radio"
                                            name="answeredBy"
                                            value={opt.value}
                                            checked={answeredBy === opt.value}
                                            onChange={() => setAnsweredBy(opt.value)}
                                            className="w-3.5 h-3.5 text-violet-600"
                                        />
                                        {opt.label}
                                    </label>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Phone status — shown for not_reached outcomes that require it */}
                    {requiresPhoneStatus && (
                        <div className="space-y-2">
                            <label className="text-sm font-bold text-slate-700 flex items-center gap-1.5">
                                <Phone className="w-4 h-4 text-red-500" />
                                حالة الرقم <span className="text-red-500">*</span>
                            </label>
                            <div className="grid grid-cols-2 gap-2">
                                {(Object.entries(PHONE_STATUS_LABELS) as [Exclude<PhoneStatusUpdate, 'none'>, string][]).map(([status, label]) => (
                                    <button
                                        key={status}
                                        type="button"
                                        onClick={() => setSelectedPhoneStatus(status)}
                                        className={`px-3 py-2 rounded-lg border-2 text-xs font-bold transition-all text-right ${selectedPhoneStatus === status
                                            ? 'bg-red-50 border-red-400 text-red-700 ring-2 ring-red-200 shadow-sm'
                                            : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50'}`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                            {!selectedPhoneStatus && (
                                <p className="text-xs text-red-600 font-bold">يرجى تحديد حالة الرقم قبل الحفظ</p>
                            )}
                        </div>
                    )}

                    {/* ── رفض الجدولة — telemarketer only, not-reached outcomes ── */}
                    {showRejectScheduling && (
                        <div className="rounded-xl border-2 overflow-hidden transition-all border-red-300">
                            <div
                                onClick={() => { setRejectScheduling(v => !v); if (rejectScheduling) setRejectionReason(''); }}
                                className={`cursor-pointer flex items-center gap-3 px-4 py-3 transition-all ${rejectScheduling ? 'bg-red-600' : 'bg-red-50 hover:bg-red-100'}`}
                            >
                                <input
                                    type="checkbox"
                                    checked={rejectScheduling}
                                    onChange={() => {}}
                                    className="w-4 h-4 accent-white shrink-0 pointer-events-none"
                                />
                                <div>
                                    <p className={`text-sm font-black ${rejectScheduling ? 'text-white' : 'text-red-700'}`}>
                                        رفض الجدولة وإغلاق ملف الاتصال
                                    </p>
                                    <p className={`text-xs mt-0.5 ${rejectScheduling ? 'text-red-100' : 'text-red-400'}`}>
                                        يعيد المهمة لحالة الانتظار ويمنع إعادة جدولة هذا الاتصال
                                    </p>
                                </div>
                            </div>
                            {rejectScheduling && (
                                <div className="bg-red-50 px-4 py-3 border-t border-red-200 space-y-2">
                                    <label className="text-xs font-bold text-red-700">سبب الرفض <span className="text-red-500">*</span></label>
                                    <div className="grid grid-cols-2 gap-1.5">
                                        {rejectionReasons.map(r => (
                                            <button
                                                key={r}
                                                type="button"
                                                onClick={() => setRejectionReason(r)}
                                                className={`px-2.5 py-2 rounded-lg border text-xs font-bold text-right transition-all ${rejectionReason === r
                                                    ? 'bg-red-600 border-red-600 text-white shadow-sm'
                                                    : 'bg-white border-red-200 text-red-700 hover:bg-red-50'}`}
                                            >
                                                {r}
                                            </button>
                                        ))}
                                    </div>
                                    {!rejectionReason && (
                                        <p className="text-xs text-red-500 font-bold">يرجى تحديد سبب الرفض</p>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* ── متابعة لاحقاً — follow-up outcomes ── */}
                    {showFollowUpDate && (
                        <div className="bg-violet-50 border border-violet-200 rounded-xl overflow-hidden">
                            <div className="px-4 py-2.5 bg-violet-100 border-b border-violet-200">
                                <p className="text-xs font-black text-violet-700">تفاصيل المتابعة</p>
                            </div>
                            <div className="px-4 py-3 space-y-3">
                                {/* DEC-034 D2 — the tasks put on follow-up (call list only) */}
                                {!isFreeCall && (
                                    <div className="space-y-1.5">
                                        <label className="text-xs font-bold text-violet-700">المهام التي تحتاج متابعة <span className="text-red-500">*</span></label>
                                        {followUpTasks.length === 0 ? (
                                            <p className="text-xs text-red-600">لا توجد مهام مفتوحة يمكن وضعها في المتابعة لهذه الجهة.</p>
                                        ) : (
                                            <div className="space-y-1.5">
                                                {followUpTasks.map(task => (
                                                    <label
                                                        key={task.id}
                                                        className="flex items-center gap-2 rounded-lg border border-violet-200 bg-white px-3 py-2 text-sm font-bold text-slate-700 cursor-pointer"
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            checked={followUpTaskIds.includes(task.id)}
                                                            onChange={() => toggleFollowUpTask(task.id)}
                                                            className="h-4 w-4 accent-violet-600"
                                                        />
                                                        <span>{task.label}</span>
                                                        <span className="text-xs font-normal text-slate-400">#{task.id}</span>
                                                    </label>
                                                ))}
                                            </div>
                                        )}
                                        <p className="text-xs text-violet-500">المهام غير المحددة تبقى كما هي.</p>
                                    </div>
                                )}
                                {/* Follow-up reason — mandatory (customer_followup_reasons) */}
                                <div className="space-y-1.5">
                                    <label className="text-xs font-bold text-violet-700">سبب المتابعة <span className="text-red-500">*</span></label>
                                    {followUpReasons.length === 0 ? (
                                        <p className="text-xs text-red-600">قائمة أسباب المتابعة فارغة؛ يجب أن يضيف المدير أسبابها أولاً.</p>
                                    ) : (
                                        <div className="grid grid-cols-2 gap-1.5">
                                            {followUpReasons.map(r => (
                                                <button
                                                    key={r.id}
                                                    type="button"
                                                    onClick={() => setFollowUpReasonId(id => id === r.id ? null : r.id)}
                                                    className={`px-2.5 py-2 rounded-lg border text-xs font-bold text-right transition-all ${followUpReasonId === r.id
                                                        ? 'bg-violet-600 border-violet-600 text-white shadow-sm'
                                                        : 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50'}`}
                                                >
                                                    {r.value}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                                {/* Follow-up date — applies to the tasks, so call list only */}
                                {!isFreeCall && (
                                <div className="space-y-1.5">
                                    <label className="text-xs font-bold text-violet-700 flex items-center gap-1.5">
                                        <Calendar className="w-3.5 h-3.5" />
                                        الموعد المتوقع <span className="text-violet-400 font-normal">(اختياري)</span>
                                    </label>
                                    <DateField
                                        value={followUpDueDate}
                                        onChange={setFollowUpDueDate}
                                        min={new Date().toISOString().split('T')[0]}
                                        className="w-full bg-white border border-violet-200 rounded-lg pl-3 py-2 text-sm focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20 focus:outline-none"
                                    />
                                </div>
                                )}
                                {/* Task priority */}
                                {!isFreeCall && (
                                    <div className="space-y-1.5">
                                        <label className="text-xs font-bold text-violet-700">أولوية المهمة</label>
                                        <div className="flex gap-2">
                                            {([
                                                { v: 'high',   label: 'عالية',    cls: 'bg-red-500 border-red-500 text-white' },
                                                { v: 'medium', label: 'متوسطة',   cls: 'bg-amber-500 border-amber-500 text-white' },
                                                { v: 'low',    label: 'منخفضة',   cls: 'bg-slate-500 border-slate-500 text-white' },
                                            ] as { v: 'high'|'medium'|'low'; label: string; cls: string }[]).map(opt => (
                                                <button
                                                    key={opt.v}
                                                    type="button"
                                                    onClick={() => setFollowUpPriority(p => p === opt.v ? '' : opt.v)}
                                                    className={`flex-1 py-2 rounded-lg border-2 text-xs font-bold transition-all ${followUpPriority === opt.v
                                                        ? opt.cls
                                                        : 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50'}`}
                                                >
                                                    {opt.label}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {/* ── Service request prompt ── */}
                    {outcome === 'service_request' && !isTextMessage && (
                        <div className="bg-indigo-50 border border-indigo-200 rounded-xl px-3 py-2.5 text-xs text-indigo-700 font-bold flex items-start gap-2">
                            <span className="text-indigo-400 shrink-0 mt-0.5">ℹ</span>
                            <span>وصف نوع الخدمة أو الصيانة المطلوبة في حقل الملاحظات لتسهيل المتابعة</span>
                        </div>
                    )}

                    {/* Notes */}
                    <div className="space-y-2">
                        <label className="text-sm font-bold text-slate-700 flex items-center gap-1.5">
                            <MessageSquare className="w-4 h-4 text-violet-500" />
                            ملاحظات{' '}
                            {requiresNotes
                                ? <span className="text-red-500">*</span>
                                : <span className="text-slate-400 font-normal">(اختياري)</span>}
                        </label>
                        <textarea
                            value={notes}
                            onChange={e => setNotes(e.target.value)}
                            placeholder={requiresNotes ? 'مطلوب — أدخل التفاصيل هنا...' : 'أي تفاصيل إضافية حول التواصل...'}
                            className={`w-full bg-slate-50 border rounded-xl px-4 py-3 text-sm placeholder:text-slate-400 focus:bg-white focus:ring-2 focus:outline-none min-h-[150px] resize-none transition-all ${requiresNotes && !notes.trim()
                                ? 'border-amber-300 focus:border-amber-500 focus:ring-amber-500/20'
                                : 'border-slate-200 focus:border-violet-500 focus:ring-violet-500/20'}`}
                        />
                        {requiresNotes && !notes.trim() && (
                            <p className="text-xs text-amber-600 font-bold">يرجى إدخال ملاحظات لهذه النتيجة</p>
                        )}
                    </div>

                    </div>{/* ── END RIGHT PANE ── */}
                    </div>{/* ── END TWO-PANE GRID ── */}
                </div>
        </Modal>
    );
}
