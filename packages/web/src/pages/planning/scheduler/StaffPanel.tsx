import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { Car, MapPin, Search, Users, X } from '../../../components/ui/icons';
import Input from '../../../components/ui/Input';
import type { Employee } from '../../../lib/types';
import { initialsOf, type RoleGroup, type RoleTone } from '../teamSchedulerModel';
import { TONE } from './tones';

/** Where an employee stands in today's schedule. */
export type StaffStatus =
    | { kind: 'free' }
    | { kind: 'assigned'; teams: string[] }
    | { kind: 'shared'; teams: string[] }
    | { kind: 'mover'; from: string[] }
    | { kind: 'ended'; teams: string[]; reason: string | null };

export type StaffFilter = 'all' | 'free' | 'assigned' | 'mover';

export interface StaffEntry {
    employee: Employee;
    status: StaffStatus;
    tone: RoleTone;
    isNew: boolean;
}

export function matchesFilter(status: StaffStatus, filter: StaffFilter): boolean {
    if (filter === 'all') return true;
    if (filter === 'free') return status.kind === 'free';
    if (filter === 'mover') return status.kind === 'mover';
    return status.kind === 'assigned' || status.kind === 'shared' || status.kind === 'ended';
}

function StatusPill({ status }: { status: StaffStatus }) {
    const base = 'shrink-0 max-w-[9rem] truncate rounded-full px-2 py-0.5 text-[11px] font-bold';
    switch (status.kind) {
        case 'free':
            return <span className={`${base} border border-amber-200 bg-amber-50 text-amber-700`}>غير موزّع</span>;
        case 'assigned':
            return <span className={`${base} bg-slate-100 text-slate-600`} title={status.teams.join('\n')}>{status.teams[0] ?? 'موزّع'}</span>;
        case 'shared':
            return <span className={`${base} bg-sky-50 text-sky-700`} title={status.teams.join('\n')}>{status.teams.length === 2 ? 'في فريقين' : `في ${status.teams.length} فرق`}</span>;
        case 'mover':
            return <span className={`${base} bg-emerald-50 text-emerald-700`} title={`من ${status.from.join('، ')}`}>متاح للانتقال</span>;
        case 'ended':
            return <span className={`${base} bg-slate-50 text-slate-400`} title={status.reason ?? status.teams.join('\n')}>انتهت خطته</span>;
    }
}

function onActivate(action: () => void) {
    return (event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            action();
        }
    };
}

export interface StaffPanelProps {
    groups: RoleGroup<StaffEntry>[];
    counts: Record<StaffFilter, number>;
    filter: StaffFilter;
    onFilter: (filter: StaffFilter) => void;
    query: string;
    onQuery: (query: string) => void;
    roleFilter: { key: string; label: string } | null;
    onClearRole: () => void;
    selectedEmployeeId: number | null;
    /** While a slot is selected: does the employee fit it? null = nothing selected. */
    fits: (employee: Employee) => boolean | null;
    /** What the panel is being used for right now, shown above the list. */
    prompt: ReactNode;
    onPick: (employeeId: number) => void;
    totalStaff: number;
    style?: CSSProperties;
    listMaxHeight?: string;
}

const FILTERS: Array<{ key: StaffFilter; label: string }> = [
    { key: 'all', label: 'الكل' },
    { key: 'free', label: 'غير موزّع' },
    { key: 'assigned', label: 'موزّع' },
    { key: 'mover', label: 'ينتقل' },
];

export default function StaffPanel(props: StaffPanelProps) {
    const { groups, counts, filter, onFilter, query, onQuery, roleFilter, onClearRole, selectedEmployeeId, fits, prompt, onPick, totalStaff } = props;
    const visibleCount = groups.reduce((sum, group) => sum + group.items.length, 0);

    return (
        <aside className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden lg:sticky self-start" style={props.style} aria-label="موظفو الفرع">
            <div className="px-4 pt-3 pb-2 border-b border-slate-100 space-y-2">
                <div className="flex items-center gap-2">
                    <Users className="w-4 h-4 text-slate-400" />
                    <h2 className="text-sm font-bold text-slate-700">موظفو الفرع</h2>
                    <span className="text-xs text-slate-400">{totalStaff}</span>
                </div>
                <Input
                    inputSize="sm"
                    value={query}
                    onChange={event => onQuery(event.target.value)}
                    placeholder="ابحث باسم موظف"
                    aria-label="بحث باسم موظف"
                    leading={<Search className="w-4 h-4 text-slate-400" />}
                />
                <div className="flex flex-wrap gap-1" role="group" aria-label="فرز حسب الحالة">
                    {FILTERS.filter(f => f.key !== 'mover' || counts.mover > 0).map(f => (
                        <button
                            key={f.key}
                            type="button"
                            aria-pressed={filter === f.key}
                            onClick={() => onFilter(f.key)}
                            className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${filter === f.key ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                        >
                            {f.label} <span className={filter === f.key ? 'text-slate-300' : 'text-slate-400'}>{counts[f.key]}</span>
                        </button>
                    ))}
                    {roleFilter && (
                        <button type="button" onClick={onClearRole} className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100">
                            {roleFilter.label} <X className="w-3 h-3" aria-label="إلغاء فرز الدور" />
                        </button>
                    )}
                </div>
            </div>

            {prompt && <div className="px-4 py-2 border-b border-sky-100 bg-sky-50 text-xs text-sky-800">{prompt}</div>}

            <div className="overflow-y-auto custom-scroll" style={{ maxHeight: props.listMaxHeight }}>
                {visibleCount === 0 ? (
                    <p className="text-center text-slate-400 text-sm py-10 px-4">
                        {totalStaff === 0 ? 'لا يوجد موظفون يظهرون في جدولة هذا الفرع' : 'لا أحد يطابق البحث أو الفرز'}
                    </p>
                ) : groups.map(group => {
                    const tone = TONE[group.tone];
                    const free = group.items.filter(item => item.status.kind === 'free').length;
                    return (
                        <section key={group.key} aria-label={group.label}>
                            <h3 className={`sticky top-0 z-[1] flex items-center gap-2 bg-white/95 px-4 py-1.5 text-xs font-bold border-b border-slate-100 ${tone.head}`}>
                                <span className={`w-2 h-2 rounded-full ${tone.dot}`} aria-hidden="true" />
                                {group.label}
                                <span className="text-slate-400 font-medium">{group.items.length}</span>
                                {free > 0 && <span className="ms-auto text-[11px] font-medium text-amber-600">{free} غير موزّع</span>}
                            </h3>
                            <ul className="p-1.5 space-y-0.5">
                                {group.items.map(({ employee, status, isNew }) => {
                                    const fit = fits(employee);
                                    const selected = selectedEmployeeId === employee.id;
                                    return (
                                        <li key={employee.id}>
                                            <div
                                                role="button"
                                                tabIndex={fit === false ? -1 : 0}
                                                aria-pressed={selected}
                                                aria-disabled={fit === false}
                                                onClick={() => { if (fit !== false) onPick(employee.id); }}
                                                onKeyDown={onActivate(() => { if (fit !== false) onPick(employee.id); })}
                                                className={`flex items-center gap-3 rounded-lg px-2.5 py-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                                                    selected ? 'bg-sky-50 ring-1 ring-sky-300'
                                                        : fit === false ? 'opacity-40 cursor-not-allowed'
                                                            : fit === true ? 'cursor-pointer bg-emerald-50/50 hover:bg-emerald-50'
                                                                : 'cursor-pointer hover:bg-slate-50'}`}
                                            >
                                                {employee.avatar
                                                    ? <img src={employee.avatar} alt="" className="w-9 h-9 shrink-0 rounded-full object-cover border border-slate-100" />
                                                    : <span className={`w-9 h-9 shrink-0 rounded-full flex items-center justify-center text-xs font-bold ${tone.avatar}`} aria-hidden="true">{initialsOf(employee.name)}</span>}
                                                <div className="flex-1 min-w-0">
                                                    <p className="flex items-center gap-1.5 text-sm font-medium text-slate-800">
                                                        <span className="truncate">{employee.name}</span>
                                                        {isNew && <span className="shrink-0 rounded bg-sky-100 px-1 text-[10px] font-bold text-sky-700">جديد</span>}
                                                    </p>
                                                    <p className="flex items-center gap-2 text-[11px] text-slate-500 min-w-0">
                                                        {employee.residenceShort
                                                            ? <span className="inline-flex items-center gap-0.5 truncate"><MapPin className="w-3 h-3 shrink-0" />{employee.residenceShort}</span>
                                                            : <span className="truncate">{employee.jobTitle || ''}</span>}
                                                        {employee.hasCar && <span className="inline-flex items-center gap-0.5 shrink-0 text-slate-600" title="لديه سيارة"><Car className="w-3 h-3" />سيارة</span>}
                                                    </p>
                                                </div>
                                                <StatusPill status={status} />
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        </section>
                    );
                })}
            </div>
        </aside>
    );
}
