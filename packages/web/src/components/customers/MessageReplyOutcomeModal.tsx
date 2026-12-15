import { useState, useEffect } from 'react';
import DateField from '../ui/DateField';
import {
    CheckCircle2, Send, PhoneMissed, PhoneCall,
    PhoneForwarded, UserCheck, PhoneOff, Edit3, Calendar, Layers, AlertTriangle,
} from '../ui/icons';
import { TelemarketingOutcomeCode, OUTCOME_MAP, isFollowUpOutcomeCode } from '@golden-crm/shared';
import { api } from '../../lib/api';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import {
    getRefusableTasks, REFUSAL_OTHER_REASON_VALUE,
    type ReasonOption, type RefusableTaskSource,
} from '../telemarketing/cardOpenTasks';
import { getOutcomeSaveErrorMessage } from '../telemarketing/outcomeSaveError';

/** What the reply adds to the outcome — the same shapes as the outcome modal's SaveExtras. */
export interface MessageReplyReasons {
    /** Follow-up: mandatory reason; on a call list also the tasks (at least one), date and priority. */
    followUp?: { reasonId: number; taskIds: number[]; dueDate?: string; priority?: 'high' | 'medium' | 'low' };
    /** «غير مهتم»: mandatory reason; on a call list also the refused tasks (at least one). */
    refusal?: { taskIds: number[]; reasonId: number; reasonNote?: string };
}

interface Props {
    isOpen: boolean;
    onClose: () => void;
    /** Unused — kept for API compatibility with parent components */
    logId: string;
    /** canBook enables the "حجز موعد" tile */
    canBook?: boolean;
    /**
     * The card's open tasks when the reply is recorded from a call list: the
     * follow-up and refusal act on the tasks picked here (DEC-034 D2, DEC-033 D1).
     * Absent (client profile): the reason is recorded on the call only.
     */
    tasks?: RefusableTaskSource[];
    /** Reject on failure: the modal stays open and shows the error. */
    onSave: (outcome: TelemarketingOutcomeCode, notes: string, reasons?: MessageReplyReasons) => void | Promise<void>;
}

export default function MessageReplyOutcomeModal({ isOpen, onClose, canBook = false, tasks, onSave }: Props) {
    const onCallList = tasks !== undefined;
    const [topLevel, setTopLevel] = useState<'not_reached' | 'reached' | null>(null);
    const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
    const [outcome, setOutcome] = useState<TelemarketingOutcomeCode | null>(null);
    const [notes, setNotes] = useState('');
    const [followUpDate, setFollowUpDate] = useState('');
    const [followUpPriority, setFollowUpPriority] = useState<'high' | 'medium' | 'low' | ''>('');
    const [followUpReasons, setFollowUpReasons] = useState<ReasonOption[]>([]);
    const [refusalReasons, setRefusalReasons] = useState<ReasonOption[]>([]);
    const [reasonId, setReasonId] = useState<number | null>(null);
    const [refusalNote, setRefusalNote] = useState('');
    const [taskIds, setTaskIds] = useState<number[]>([]);
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);

    useEffect(() => {
        if (!isOpen) return;
        const toOptions = (data: any[]) => data.map(item => ({ id: Number(item.id), value: String(item.value) }));
        api.systemLists.list({ category: 'customer_followup_reasons', activeOnly: true })
            .then((data: any[]) => setFollowUpReasons(toOptions(data)))
            .catch(() => setFollowUpReasons([]));
        api.systemLists.list({ category: 'not_interested_reasons', activeOnly: true })
            .then((data: any[]) => setRefusalReasons(toOptions(data)))
            .catch(() => setRefusalReasons([]));
    }, [isOpen]);

    useEffect(() => {
        if (isOpen) {
            setTopLevel(null);
            setExpandedGroup(null);
            setOutcome(null);
            setNotes('');
            setFollowUpDate('');
            setFollowUpPriority('');
            setReasonId(null);
            setRefusalNote('');
            setTaskIds([]);
            setSaveError(null);
        }
    }, [isOpen]);

    const isFollowUp = !!outcome && isFollowUpOutcomeCode(outcome);
    const isRefusal = outcome === 'not_interested';
    const cardTasks = onCallList && (isFollowUp || isRefusal) ? getRefusableTasks(tasks ?? []) : [];

    // Every task is picked by default; a new outcome choice starts over.
    useEffect(() => {
        setReasonId(null);
        setRefusalNote('');
        setTaskIds(onCallList && outcome && (isFollowUpOutcomeCode(outcome) || outcome === 'not_interested')
            ? getRefusableTasks(tasks ?? []).map(t => t.id)
            : []);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [outcome]);

    const reasons = isFollowUp ? followUpReasons : isRefusal ? refusalReasons : [];
    const selectedReason = reasons.find(r => r.id === reasonId) ?? null;
    const needsRefusalNote = isRefusal && selectedReason?.value === REFUSAL_OTHER_REASON_VALUE;
    const reasonsValid = !(isFollowUp || isRefusal) || (
        selectedReason != null
        && (!onCallList || taskIds.length > 0)
        && (!needsRefusalNote || refusalNote.trim().length > 0)
    );
    const canSave = !!outcome && reasonsValid && !saving;

    const toggleTask = (taskId: number) => setTaskIds(ids =>
        ids.includes(taskId) ? ids.filter(id => id !== taskId) : [...ids, taskId]);

    const handleClose = () => { if (!saving) onClose(); };

    const handleSave = async () => {
        if (!outcome || !canSave) return;
        const reasonsPayload: MessageReplyReasons = {};
        if (isFollowUp && selectedReason) {
            reasonsPayload.followUp = {
                reasonId: selectedReason.id,
                taskIds: onCallList ? taskIds : [],
                dueDate: onCallList && followUpDate ? followUpDate : undefined,
                priority: onCallList && followUpPriority ? followUpPriority : undefined,
            };
        }
        if (isRefusal && selectedReason) {
            reasonsPayload.refusal = {
                reasonId: selectedReason.id,
                taskIds: onCallList ? taskIds : [],
                reasonNote: refusalNote.trim() || undefined,
            };
        }
        setSaveError(null);
        setSaving(true);
        try {
            await onSave(outcome, notes, reasonsPayload);
        } catch (error) {
            setSaveError(getOutcomeSaveErrorMessage(error));
        } finally {
            setSaving(false);
        }
    };

    const tone = isFollowUp
        ? { box: 'bg-violet-50 border-violet-200', head: 'bg-violet-100 border-violet-200 text-violet-700', label: 'text-violet-700', on: 'bg-violet-600 border-violet-600 text-white shadow-sm', off: 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50', check: 'accent-violet-600' }
        : { box: 'bg-slate-50 border-slate-200', head: 'bg-slate-100 border-slate-200 text-slate-700', label: 'text-slate-700', on: 'bg-slate-700 border-slate-700 text-white shadow-sm', off: 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50', check: 'accent-slate-700' };

    return (
        <Modal
            isOpen={isOpen}
            onClose={handleClose}
            size="md"
            closeOnBackdrop={false}
            closeOnEsc={!saving}
            title={
                <span className="flex items-center gap-3">
                    <span className="w-10 h-10 rounded-xl bg-amber-50 flex items-center justify-center shrink-0">
                        <Send className="w-5 h-5 text-amber-600" />
                    </span>
                    تعديل نتيجة الرسالة
                </span>
            }
            subtitle="تم الرد على الرسالة — سجّل النتيجة"
            footer={
                <div className="w-full space-y-3">
                    {saveError && (
                        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-bold text-red-700">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                            <span>{saveError}</span>
                        </div>
                    )}
                    <div className="flex items-center justify-end gap-2">
                        <Button variant="ghost" onClick={handleClose} disabled={saving}>إلغاء</Button>
                        <Button variant="gold" onClick={handleSave} disabled={!canSave} icon={CheckCircle2}>
                            حفظ النتيجة
                        </Button>
                    </div>
                </div>
            }
        >
                {/* Body */}
                <div className="p-5 space-y-4">

                    {/* Outcome selection */}
                    <div className="space-y-3">
                        <label className="text-sm font-bold text-slate-700">
                            نتيجة التواصل <span className="text-red-500">*</span>
                        </label>

                        {/* Step 1 */}
                        {!topLevel && (
                            <div className="grid grid-cols-2 gap-3">
                                <button type="button"
                                    onClick={() => { setTopLevel('not_reached'); setOutcome(null); setExpandedGroup(null); }}
                                    className="flex items-center justify-center gap-2 p-4 rounded-xl border-2 border-red-200 bg-red-50 text-red-700 hover:bg-red-100 transition-all text-sm font-bold">
                                    <PhoneMissed className="w-5 h-5" />
                                    لم يتم التواصل
                                </button>
                                <button type="button"
                                    onClick={() => { setTopLevel('reached'); setOutcome(null); setExpandedGroup(null); }}
                                    className="flex items-center justify-center gap-2 p-4 rounded-xl border-2 border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition-all text-sm font-bold">
                                    <PhoneCall className="w-5 h-5" />
                                    تم التواصل
                                </button>
                            </div>
                        )}

                        {/* Step 2a — not reached (text-appropriate only) */}
                        {topLevel === 'not_reached' && (
                            <div className="space-y-1.5">
                                {(['out_of_coverage', 'wrong_number', 'not_in_service'] as TelemarketingOutcomeCode[]).map(code => (
                                    <button key={code} type="button" onClick={() => setOutcome(code)}
                                        className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg border-2 transition-all text-right ${outcome === code
                                            ? 'bg-red-50 border-red-300 text-red-700 ring-2 ring-offset-1 ring-red-200 shadow-sm'
                                            : 'bg-white border-slate-100 text-slate-600 hover:border-slate-200 hover:bg-slate-50'}`}>
                                        <span className="text-sm font-bold">{OUTCOME_MAP[code].label}</span>
                                        {outcome === code && <CheckCircle2 className="w-4 h-4 shrink-0" />}
                                    </button>
                                ))}
                                <button type="button" onClick={() => { setTopLevel(null); setOutcome(null); }}
                                    className="w-full text-xs text-slate-400 font-bold py-2 hover:text-slate-600">
                                    ← تغيير
                                </button>
                            </div>
                        )}

                        {/* Step 2b — reached flat tiles */}
                        {topLevel === 'reached' && (
                            <div className="space-y-3">
                                <div className="grid grid-cols-2 gap-2">
                                    {([
                                        { key: 'follow_up',       code: 'currently_busy' as TelemarketingOutcomeCode,           label: 'متابعة لاحقاً',  icon: PhoneForwarded, active: 'bg-violet-600  border-violet-600  text-white  ring-2 ring-violet-300',  idle: 'bg-violet-50  border-violet-200  text-violet-700  hover:bg-violet-100'  },
                                        { key: 'service_request', code: 'service_request'  as TelemarketingOutcomeCode,          label: 'طلب خدمة',       icon: UserCheck,      active: 'bg-indigo-600  border-indigo-600  text-white  ring-2 ring-indigo-300',  idle: 'bg-indigo-50  border-indigo-200  text-indigo-700  hover:bg-indigo-100'  },
                                        { key: 'not_interested',  code: 'not_interested'  as TelemarketingOutcomeCode,           label: 'غير مهتم',       icon: PhoneOff,       active: 'bg-red-600     border-red-600     text-white  ring-2 ring-red-300',     idle: 'bg-red-50     border-red-200     text-red-700     hover:bg-red-100'     },
                                        { key: 'data_update',     code: null,                                                    label: 'تعديل بيانات',   icon: Edit3,          active: 'bg-sky-600     border-sky-600     text-white  ring-2 ring-sky-300',     idle: 'bg-sky-50     border-sky-200     text-sky-700     hover:bg-sky-100'     },
                                        ...(canBook ? [{ key: 'booked', code: 'booked_marketing_appointment' as TelemarketingOutcomeCode, label: 'حجز موعد زيارة', icon: Calendar, active: 'bg-emerald-600 border-emerald-600 text-white  ring-2 ring-emerald-300', idle: 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100' }] : []),
                                    ] as { key: string; code: TelemarketingOutcomeCode | null; label: string; icon: any; active: string; idle: string }[]).map(({ key, code, label, icon: Icon, active, idle }) => (
                                        <button key={key} type="button"
                                            onClick={() => {
                                                setExpandedGroup(key);
                                                if (code) setOutcome(code);
                                                else setOutcome(null);
                                            }}
                                            className={`flex items-center justify-center gap-2 p-3.5 rounded-xl border-2 transition-all text-sm font-bold ${expandedGroup === key ? active : idle}`}>
                                            <Icon className="w-4 h-4 shrink-0" />
                                            {label}
                                        </button>
                                    ))}
                                </div>

                                {/* تعديل بيانات sub-options */}
                                {expandedGroup === 'data_update' && (
                                    <div className="grid grid-cols-2 gap-2 p-3 bg-sky-50 rounded-xl border border-sky-200">
                                        {(['address_updated', 'new_number'] as TelemarketingOutcomeCode[]).map(code => (
                                            <button key={code} type="button" onClick={() => setOutcome(code)}
                                                className={`flex items-center justify-between px-3 py-2.5 rounded-lg border-2 transition-all text-right ${outcome === code
                                                    ? 'bg-sky-50 border-sky-400 text-sky-700 ring-2 ring-sky-200 shadow-sm'
                                                    : 'bg-white border-slate-100 text-slate-600 hover:border-slate-200 hover:bg-slate-50'}`}>
                                                <span className="text-sm font-bold">{OUTCOME_MAP[code].label}</span>
                                                {outcome === code && <CheckCircle2 className="w-4 h-4 shrink-0" />}
                                            </button>
                                        ))}
                                    </div>
                                )}

                                <button type="button" onClick={() => { setTopLevel(null); setOutcome(null); setExpandedGroup(null); }}
                                    className="w-full text-xs text-slate-400 font-bold py-2 hover:text-slate-600">
                                    ← تغيير
                                </button>
                            </div>
                        )}
                    </div>

                    {/* متابعة / غير مهتم — tasks (call list), mandatory reason */}
                    {(isFollowUp || isRefusal) && (
                        <div className={`border rounded-xl overflow-hidden ${tone.box}`}>
                            <div className={`px-4 py-2.5 border-b ${tone.head}`}>
                                <p className="text-xs font-black">{isFollowUp ? 'تفاصيل المتابعة' : 'تفاصيل عدم الاهتمام'}</p>
                            </div>
                            <div className="px-4 py-3 space-y-3">
                                {onCallList && (
                                    <div className="space-y-1.5">
                                        <label className={`text-xs font-bold ${tone.label}`}>
                                            {isFollowUp ? 'المهام التي تحتاج متابعة' : 'المهام التي رفضها الزبون'} <span className="text-red-500">*</span>
                                        </label>
                                        {cardTasks.length === 0 ? (
                                            <p className="text-xs text-red-600">لا توجد مهام مفتوحة لهذه الجهة.</p>
                                        ) : (
                                            <div className="space-y-1.5">
                                                {cardTasks.map(task => (
                                                    <label key={task.id} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-bold text-slate-700 cursor-pointer">
                                                        <input
                                                            type="checkbox"
                                                            checked={taskIds.includes(task.id)}
                                                            onChange={() => toggleTask(task.id)}
                                                            className={`h-4 w-4 ${tone.check}`}
                                                        />
                                                        <span>{task.label}</span>
                                                        <span className="text-xs font-normal text-slate-400">#{task.id}</span>
                                                    </label>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="space-y-1.5">
                                    <label className={`text-xs font-bold ${tone.label}`}>
                                        {isFollowUp ? 'سبب المتابعة' : 'سبب عدم الاهتمام'} <span className="text-red-500">*</span>
                                    </label>
                                    {reasons.length === 0 ? (
                                        <p className="text-xs text-red-600">قائمة الأسباب فارغة؛ يجب أن يضيف المدير أسبابها أولاً.</p>
                                    ) : (
                                        <div className="grid grid-cols-2 gap-1.5">
                                            {reasons.map(r => (
                                                <button key={r.id} type="button"
                                                    onClick={() => setReasonId(id => id === r.id ? null : r.id)}
                                                    className={`px-2.5 py-2 rounded-lg border text-xs font-bold text-right transition-all ${reasonId === r.id ? tone.on : tone.off}`}>
                                                    {r.value}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                    {needsRefusalNote && (
                                        <textarea
                                            value={refusalNote}
                                            onChange={e => setRefusalNote(e.target.value)}
                                            placeholder="اكتب السبب..."
                                            rows={2}
                                            className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm focus:border-slate-500 focus:ring-2 focus:ring-slate-500/20 focus:outline-none resize-none"
                                        />
                                    )}
                                </div>

                                {/* Date and priority apply to the tasks — call list only */}
                                {isFollowUp && onCallList && (
                                    <>
                                        <div className="space-y-1.5">
                                            <label className="text-xs font-bold text-violet-700 flex items-center gap-1.5">
                                                <Calendar className="w-3.5 h-3.5" />
                                                الموعد المتوقع <span className="text-violet-400 font-normal">(اختياري)</span>
                                            </label>
                                            <DateField value={followUpDate} onChange={setFollowUpDate}
                                                min={new Date().toISOString().split('T')[0]}
                                                className="w-full bg-white border border-violet-200 rounded-lg pl-3 py-2 text-sm focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20 focus:outline-none" />
                                        </div>
                                        <div className="space-y-1.5">
                                            <label className="text-xs font-bold text-violet-700">أولوية المهمة</label>
                                            <div className="flex gap-2">
                                                {([
                                                    { v: 'high',   label: 'عالية',   cls: 'bg-red-500 border-red-500 text-white' },
                                                    { v: 'medium', label: 'متوسطة',  cls: 'bg-amber-500 border-amber-500 text-white' },
                                                    { v: 'low',    label: 'منخفضة',  cls: 'bg-slate-500 border-slate-500 text-white' },
                                                ] as { v: 'high'|'medium'|'low'; label: string; cls: string }[]).map(opt => (
                                                    <button key={opt.v} type="button"
                                                        onClick={() => setFollowUpPriority(p => p === opt.v ? '' : opt.v)}
                                                        className={`flex-1 py-2 rounded-lg border-2 text-xs font-bold transition-all ${followUpPriority === opt.v
                                                            ? opt.cls
                                                            : 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50'}`}>
                                                        {opt.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>
                    )}

                    {/* Notes */}
                    <div className="space-y-2">
                        <label className="text-sm font-bold text-slate-700 flex items-center gap-1.5">
                            <Layers className="w-4 h-4 text-violet-500" />
                            ملاحظات <span className="text-slate-400 font-normal text-xs">(اختياري)</span>
                        </label>
                        <textarea value={notes} onChange={e => setNotes(e.target.value)}
                            placeholder="أي تفاصيل إضافية..."
                            className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-sm placeholder:text-slate-400 focus:bg-white focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20 focus:outline-none min-h-[72px] resize-none transition-all" />
                    </div>
                </div>
        </Modal>
    );
}
