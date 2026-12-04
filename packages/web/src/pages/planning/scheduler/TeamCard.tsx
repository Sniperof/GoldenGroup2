import type { KeyboardEvent, ReactNode } from 'react';
import { AlertCircle, ArrowDown, CheckCircle, Lock, PhoneCall, Plus, User, UserCheck, Users, X } from '../../../components/ui/icons';
import IconButton from '../../../components/ui/IconButton';
import type { TeamTypeDef, TeamTypeSlotDef } from '../../../lib/types';
import type { RoleTone, TeamReadiness } from '../teamSchedulerModel';
import { TONE, typeTheme } from './tones';

function slotIcon(slot: TeamTypeSlotDef) {
    if (slot.slotFunction === 'lead') return UserCheck;
    if (slot.slotFunction === 'caller') return PhoneCall;
    return User;
}

function ReadinessBadge({ readiness }: { readiness: TeamReadiness }) {
    const base = 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold';
    switch (readiness.state) {
        case 'complete':
            return <span className={`${base} bg-emerald-50 text-emerald-700`}><CheckCircle className="w-3 h-3" />مكتمل</span>;
        case 'incomplete':
            return <span className={`${base} bg-rose-50 text-rose-700`}><AlertCircle className="w-3 h-3" />ينقصه: {readiness.missing.join('، ')}</span>;
        case 'closed':
            return <span className={`${base} bg-slate-200 text-slate-600`}><Lock className="w-3 h-3" />الخطة منتهية</span>;
        case 'unknownType':
            return <span className={`${base} bg-red-50 text-red-700`}><AlertCircle className="w-3 h-3" />نوع غير معروف</span>;
    }
}

export interface TeamCardProps {
    teamTypeKey: string;
    type: TeamTypeDef | null;
    title: string;
    typeLabel: string;
    members: Record<string, number[]>;
    closed: boolean;
    readiness: TeamReadiness;
    /** Added or edited since the day was loaded. */
    changed: boolean;
    fault: string | null;
    /** The card holds the employee picked in the staff panel. */
    highlighted: boolean;
    selectedSlotKey: string | null;
    /** Name of the employee being placed, when one is picked first. */
    placingName: string | null;
    canPlace: (slotKey: string) => boolean;
    memberTone: (employeeId: number) => RoleTone;
    memberName: (employeeId: number) => string;
    memberAvatar: (employeeId: number, tone: RoleTone) => ReactNode;
    memberBadge: (employeeId: number) => ReactNode;
    onSlot: (slotKey: string) => void;
    onUnassign: (slotKey: string, employeeId: number) => void;
    onRemove: () => void;
}

export default function TeamCard(props: TeamCardProps) {
    const { type, closed, members, selectedSlotKey, placingName, canPlace } = props;
    const theme = typeTheme(props.teamTypeKey);
    const ring = props.fault
        ? 'border-red-400 ring-2 ring-red-200'
        : props.highlighted ? 'border-sky-300 ring-2 ring-sky-200' : 'border-slate-200';

    return (
        <article className={`rounded-xl border shadow-sm overflow-hidden ${closed ? 'bg-slate-50' : 'bg-white'} ${ring}`} aria-label={props.title}>
            <header className="flex items-center gap-2.5 px-4 py-2.5 border-b border-slate-100">
                <span className={`w-8 h-8 shrink-0 rounded-lg flex items-center justify-center ${theme.icon}`} aria-hidden="true">
                    {props.teamTypeKey === 'emergency' ? <AlertCircle className="w-4 h-4" /> : <Users className="w-4 h-4" />}
                </span>
                <div className="min-w-0">
                    <h3 className="truncate text-sm font-bold text-slate-800">{props.title}</h3>
                    <p className="text-[11px] text-slate-400">
                        {props.typeLabel}
                        {props.changed && <span className="ms-1.5 font-bold text-amber-600">· غير محفوظ</span>}
                    </p>
                </div>
                <div className="ms-auto flex items-center gap-1">
                    <ReadinessBadge readiness={props.readiness} />
                    {!closed && <IconButton icon={X} label="حذف الفريق" variant="danger" size="sm" onClick={props.onRemove} />}
                </div>
            </header>

            {props.fault && <p role="alert" className="px-4 py-2 text-xs font-medium text-red-600 bg-red-50 border-b border-red-100">{props.fault}</p>}

            {!type ? (
                <p className="p-4 text-sm text-red-500">نوع الفريق «{props.teamTypeKey}» غير موجود في الكتالوج</p>
            ) : (
                <div className="divide-y divide-slate-100">
                    {type.slots.map(slot => {
                        const ids = members[slot.slotKey] ?? [];
                        const selected = selectedSlotKey === slot.slotKey;
                        const missing = ids.length < slot.minMembers;
                        const full = slot.maxMembers != null && ids.length >= slot.maxMembers;
                        const placeable = !closed && placingName != null && canPlace(slot.slotKey);
                        const Icon = slotIcon(slot);
                        const activate = () => { if (!closed) props.onSlot(slot.slotKey); };
                        return (
                            <div
                                key={slot.slotKey}
                                role="button"
                                tabIndex={closed ? -1 : 0}
                                aria-pressed={selected}
                                aria-disabled={closed}
                                aria-label={`${slot.label}${ids.length > 0 ? `: ${ids.map(props.memberName).join('، ')}` : ''}`}
                                onClick={activate}
                                onKeyDown={(event: KeyboardEvent) => {
                                    if (event.target !== event.currentTarget) return; // a chip's own button
                                    if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault();
                                        activate();
                                    }
                                }}
                                className={`flex items-start gap-3 px-4 py-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400 ${
                                    closed ? 'cursor-default'
                                        : selected ? 'bg-sky-50 cursor-pointer'
                                            : placeable ? 'bg-sky-50/40 cursor-pointer hover:bg-sky-50'
                                                : 'cursor-pointer hover:bg-slate-50'}`}
                            >
                                <div className={`w-24 shrink-0 pt-1 flex items-center gap-1 text-xs font-medium ${missing && !closed ? 'text-rose-600' : 'text-slate-500'}`}>
                                    <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                    <span className="truncate">{slot.label}</span>
                                    {slot.maxMembers != null && slot.maxMembers > 1 && <span className="text-slate-400">{ids.length}/{slot.maxMembers}</span>}
                                </div>
                                <div className="flex-1 min-w-0 flex flex-wrap items-center gap-1.5 min-h-7">
                                    {ids.map(id => {
                                        const tone = props.memberTone(id);
                                        return (
                                            <span key={id} className={`inline-flex items-center gap-1.5 rounded-full border ps-1 pe-1.5 py-0.5 text-xs ${TONE[tone].chip}`}>
                                                {props.memberAvatar(id, tone)}
                                                <span className="font-medium">{props.memberName(id)}</span>
                                                {props.memberBadge(id)}
                                                {!closed && (
                                                    <button
                                                        type="button"
                                                        aria-label={`إخراج ${props.memberName(id)} من خانة ${slot.label}`}
                                                        title="إخراج من الخانة"
                                                        onClick={event => { event.stopPropagation(); props.onUnassign(slot.slotKey, id); }}
                                                        className="rounded-full p-0.5 text-slate-400 hover:bg-white hover:text-red-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
                                                    >
                                                        <X className="w-3 h-3" />
                                                    </button>
                                                )}
                                            </span>
                                        );
                                    })}
                                    {placeable && (
                                        <span className="inline-flex items-center gap-1 rounded-full border border-dashed border-sky-400 bg-white px-2.5 py-0.5 text-xs font-medium text-sky-700">
                                            <ArrowDown className="w-3 h-3" />{full && slot.maxMembers === 1 ? `استبدل بـ ${placingName}` : `ضع ${placingName} هنا`}
                                        </span>
                                    )}
                                    {!placeable && !closed && !full && (
                                        <span className={`inline-flex items-center gap-1 text-xs ${selected ? 'text-sky-700 font-medium' : missing ? 'text-rose-500' : 'text-slate-400'}`}>
                                            <Plus className="w-3 h-3" />
                                            {selected ? 'اختر من قائمة الموظفين' : ids.length > 0 ? 'إضافة' : slot.minMembers > 0 ? 'مطلوب' : 'اختياري'}
                                        </span>
                                    )}
                                    {!placeable && selected && full && slot.maxMembers === 1 && (
                                        <span className="text-xs font-medium text-sky-700">اختر من القائمة للاستبدال</span>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </article>
    );
}
