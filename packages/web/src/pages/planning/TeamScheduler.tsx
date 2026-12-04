import { useState, useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Calendar, Users, UserCheck, Plus, User, Save, X, PhoneCall, CheckCircle, AlertCircle, LayoutGrid, ArrowLeft } from '../../components/ui/icons';
import { api } from '../../lib/api';
import PageHeader from '../../components/ui/PageHeader';
import IconButton from '../../components/ui/IconButton';
import DateField from '../../components/ui/DateField';
import Modal from '../../components/ui/Modal';
import Checkbox from '../../components/ui/Checkbox';
import { useBranchContextStore } from '../../hooks/useBranchContextStore';
import { isLockedTeam } from '@golden-crm/shared';
import type { DaySchedule, DayScheduleTeam, Employee, ScheduledTeamView, TeamMovesView, TeamTypeDef, TeamTypeSlotDef } from '../../lib/types';

// DEC-026: every team has a type (its slots and allowed tasks come from the
// team types catalog) and an explicit key. Another branch's team arrives as
// `{ key, locked: true }`; it is hidden here and the server restores it from
// storage on save, so removing or adding a team never disturbs anyone else.

// Local calendar date (NOT UTC). toISOString() returns the UTC date, which is a day
// behind between local midnight and the UTC offset (01:00 in Damascus +03 is still
// "yesterday" in UTC) — that off-by-one showed 14/6 instead of 15/6.
const getPlanningDate = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A team being edited. `localId` keeps React keys stable; new teams have no server key yet. */
type EditableTeam = ScheduledTeamView & { localId: string; isNew?: boolean };
type EditorEntry = EditableTeam | (DayScheduleTeam & { locked: true; localId: string });

const STANDARD = 'standard';
const EMERGENCY = 'emergency';

function typeTheme(typeKey: string) {
    if (typeKey === EMERGENCY) return { card: 'border-orange-200', head: 'bg-orange-50 border-orange-200', icon: 'bg-orange-100 text-orange-600', button: 'border-orange-200 text-orange-600 hover:bg-orange-50' };
    if (typeKey === STANDARD) return { card: 'border-slate-200', head: 'bg-slate-50 border-slate-200', icon: 'bg-sky-100 text-sky-600', button: 'bg-sky-600 hover:bg-sky-500 text-white border-sky-600' };
    return { card: 'border-violet-200', head: 'bg-violet-50 border-violet-200', icon: 'bg-violet-100 text-violet-600', button: 'border-violet-200 text-violet-700 hover:bg-violet-50' };
}

function slotIcon(slot: TeamTypeSlotDef) {
    if (slot.slotFunction === 'lead') return UserCheck;
    if (slot.slotFunction === 'caller') return PhoneCall;
    return User;
}

let localCounter = 0;
const nextLocalId = () => `local_${++localCounter}`;

function toEditor(teams: DayScheduleTeam[]): EditorEntry[] {
    return teams.map(team => ({ ...team, localId: team.key || nextLocalId() } as EditorEntry));
}

/** DEC-028 D1: may a mover free since `since` join this team? Mirrors the server rule. */
function isNewTeamFor(team: { isNew?: boolean; createdAt?: string | null }, since: string | null): boolean {
    if (team.isNew) return true;
    if (!team.createdAt || !since) return false;
    return Date.parse(team.createdAt) > Date.parse(since);
}

/** Enter / Space on a clickable non-button element. */
function onActivate(action: () => void) {
    return (event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            action();
        }
    };
}

/** Local wall-clock time of an ISO stamp, e.g. 14:05. */
function clockTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default function TeamScheduler() {
    const navigate = useNavigate();
    const [teams, setTeams] = useState<EditorEntry[]>([]);
    const [date, setDate] = useState(getPlanningDate);
    const [selectedSlot, setSelectedSlot] = useState<{ localId: string; slotKey: string } | null>(null);
    const [employees, setEmployees] = useState<Employee[]>([]);
    const [catalog, setCatalog] = useState<TeamTypeDef[]>([]);
    const [branchTypeIds, setBranchTypeIds] = useState<number[]>([]);
    const [loading, setLoading] = useState(true);
    const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
    const [saveError, setSaveError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    // The card a save failure points at (server teamKey / teamIndex).
    const [errorTeamId, setErrorTeamId] = useState<string | null>(null);
    // From GET /schedules: names of members outside the pool, and the types the
    // day uses (a stored team keeps a type deactivated since).
    const [memberNames, setMemberNames] = useState<Record<string, string>>({});
    const [dayTypes, setDayTypes] = useState<TeamTypeDef[]>([]);
    // The revision of the loaded teams; a save from an outdated copy is refused.
    const [revision, setRevision] = useState<string | null>(null);
    // The day failed to load: saving the empty editor would delete the day's teams.
    const [loadFailed, setLoadFailed] = useState(false);
    // Every date/branch view gets a number; a late response of an older view is dropped.
    const viewSeq = useRef(0);
    const [officeNotices, setOfficeNotices] = useState<Awaited<ReturnType<typeof api.schedules.officeCollectionNotices>>>([]);
    // DEC-028: computed move eligibility of today's scheduled employees.
    const [moves, setMoves] = useState<TeamMovesView | null>(null);
    // DEC-026 D2: the branch picks which company team types it schedules with.
    const [typesOpen, setTypesOpen] = useState(false);
    const [typesDraft, setTypesDraft] = useState<number[]>([]);
    const [typesSaving, setTypesSaving] = useState(false);
    const [typesError, setTypesError] = useState<string | null>(null);
    // React to the external branch switcher (no full reload — §4).
    const branchId = useBranchContextStore(s => s.branchId);

    useEffect(() => {
        let active = true;
        api.employees.schedulePool().then((data: Employee[]) => { if (active) setEmployees(data); }).catch(() => { if (active) setEmployees([]); });
        api.teamTypes.list().then(data => { if (active) setCatalog(data); }).catch(() => { if (active) setCatalog([]); });
        api.teamTypes.branch().then(r => { if (active) setBranchTypeIds(r.teamTypeIds); }).catch(() => { if (active) setBranchTypeIds([]); });
        return () => { active = false; };
    }, [branchId]);

    /** Show a schedule response, unless the view changed since it was asked for. */
    function applySchedule(seq: number, data: DaySchedule | null) {
        if (viewSeq.current !== seq) return;
        setLoadFailed(data == null);
        setTeams(toEditor(Array.isArray(data?.teams) ? data!.teams : []));
        setMemberNames(data?.memberNames ?? {});
        setDayTypes(Array.isArray(data?.teamTypes) ? data!.teamTypes : []);
        setRevision(data?.revision ?? null);
    }

    useEffect(() => {
        // Keys repeat every day (team_0, team_1 …): another day's or branch's
        // teams or closed keys must never show under this view, nor be saved to it.
        const seq = ++viewSeq.current;
        setLoading(true);
        setTeams([]);
        setMoves(null);
        setErrorTeamId(null);
        setSaveError(null);
        setSaveStatus('idle');
        setSaving(false); // a save of the previous view is dropped when it returns
        api.schedules.get(date)
            .then(data => applySchedule(seq, data))
            .catch(() => applySchedule(seq, null))
            .finally(() => { if (viewSeq.current === seq) setLoading(false); });
        loadMoves(date, seq);
    }, [date, branchId]);

    function loadMoves(day: string, seq: number) {
        api.schedules.teamMoves(day)
            .then(data => { if (viewSeq.current === seq) setMoves(data.date === day ? data : null); })
            .catch(() => { if (viewSeq.current === seq) setMoves(null); });
    }

    useEffect(() => {
        let active = true;
        setOfficeNotices([]);
        async function refresh() {
            try {
                const notices = await api.schedules.officeCollectionNotices(date);
                if (active) setOfficeNotices(notices);
            } catch {
                // Retain the last successful response for this day and branch.
            }
        }
        void refresh();
        const timer = window.setInterval(() => {
            if (document.visibilityState === 'visible') void refresh();
        }, 30_000);
        return () => { active = false; window.clearInterval(timer); };
    }, [date, branchId]);

    const typeByKey = useMemo(
        () => new Map([...dayTypes, ...catalog].map(type => [type.key, type])),
        [catalog, dayTypes],
    );
    const addableTypes = useMemo(
        () => catalog.filter(type => type.isActive && branchTypeIds.includes(type.id)),
        [catalog, branchTypeIds],
    );
    const employeeById = useMemo(() => new Map(employees.map(e => [e.id, e])), [employees]);

    const ownTeams = teams.filter((t): t is EditableTeam => !isLockedTeam(t));
    const assignedIds = new Set(ownTeams.flatMap(t => Object.values(t.members).flat()));
    const poolEmployees = employees.filter(e => e.canAppearInSchedule === true && e.status === 'active' && !assignedIds.has(e.id));

    // DEC-028: a team whose plan ended is closed; a new (unsaved) team is open.
    const closedKeys = new Set(moves?.closedTeamKeys ?? []);
    const isClosedTeam = (team: EditableTeam) => !team.isNew && closedKeys.has(team.key);
    const moveById = new Map((moves?.employees ?? []).map(m => [m.employeeId, m]));
    const teamsOf = (empId: number) => ownTeams.filter(t => Object.values(t.members).some(ids => ids.includes(empId)));
    const inOpenTeam = (empId: number) => teamsOf(empId).some(t => !isClosedTeam(t));
    const isCallerSlotOf = (team: EditableTeam, slotKey: string) =>
        typeByKey.get(team.teamType)?.slots.find(s => s.slotKey === slotKey)?.slotFunction === 'caller';
    // DEC-029: someone holding caller slots only may serve the callers of several teams.
    const isCallerOnly = (empId: number) => {
        const places = ownTeams.flatMap(t => Object.entries(t.members).filter(([, ids]) => ids.includes(empId)).map(([slotKey]) => ({ t, slotKey })));
        return places.length > 0 && places.every(p => isCallerSlotOf(p.t, p.slotKey));
    };

    const selected = selectedSlot ? ownTeams.find(t => t.localId === selectedSlot.localId) : null;
    const selectedDef = selected ? typeByKey.get(selected.teamType)?.slots.find(s => s.slotKey === selectedSlot!.slotKey) ?? null : null;
    const callerSlotSelected = selectedDef?.slotFunction === 'caller' && selected != null && !isClosedTeam(selected);
    // Callers already in other teams, offered while a caller slot of an open team is selected.
    const sharedCallers = callerSlotSelected
        ? employees.filter(e => assignedIds.has(e.id) && e.status === 'active' && isCallerOnly(e.id) && !teamsOf(e.id).includes(selected!))
        : [];
    const sharedCallerIds = new Set(sharedCallers.map(e => e.id));
    // Scheduled employees who may move now and have not been placed in an open team yet.
    const moverEmployees = employees.filter(e =>
        assignedIds.has(e.id) && e.status === 'active' && moveById.get(e.id)?.eligible === true && !inOpenTeam(e.id) && !sharedCallerIds.has(e.id));

    const fitsSelected = (e: Employee) => {
        if (!selectedDef || !selected || e.roleId == null || !selectedDef.roleIds.includes(e.roleId)) return false;
        // DEC-028: a team whose plan ended takes nobody new.
        if (isClosedTeam(selected)) return false;
        if (!assignedIds.has(e.id)) return true;
        if (teamsOf(e.id).includes(selected)) return false;
        if (callerSlotSelected && isCallerOnly(e.id)) return true;
        // DEC-028 D1: a moving employee goes to another, open team only…
        const move = moveById.get(e.id);
        if (move?.eligible !== true || inOpenTeam(e.id)) return false;
        // …and only a new one: created in this edit, or saved after their plan ended.
        return isNewTeamFor(selected, move.freeSince ?? null);
    };

    const updateTeam = (localId: string, change: (team: EditableTeam) => EditableTeam) =>
        setTeams(list => list.map(t => (!isLockedTeam(t) && t.localId === localId ? change(t as EditableTeam) : t)));

    const addTeam = (type: TeamTypeDef) => {
        const localId = nextLocalId();
        setTeams(list => [...list, { key: '', teamType: type.key, teamTypeName: type.name, members: {}, localId, isNew: true }]);
    };

    const removeTeam = (localId: string) => {
        setTeams(list => list.filter(t => t.localId !== localId));
        if (selectedSlot?.localId === localId) setSelectedSlot(null);
    };

    const selectSlot = (localId: string, slotKey: string) =>
        setSelectedSlot(s => (s && s.localId === localId && s.slotKey === slotKey ? null : { localId, slotKey }));

    const assignEmployee = (empId: number) => {
        if (!selectedSlot || !selectedDef) return;
        const emp = employeeById.get(empId);
        if (!emp || !fitsSelected(emp)) return;
        const { slotKey } = selectedSlot;
        updateTeam(selectedSlot.localId, team => {
            const current = team.members[slotKey] ?? [];
            if (current.includes(empId)) return team;
            const next = selectedDef.maxMembers === 1
                ? [empId]
                : (selectedDef.maxMembers != null && current.length >= selectedDef.maxMembers ? current : [...current, empId]);
            return { ...team, members: { ...team.members, [slotKey]: next } };
        });
        if (selectedDef.maxMembers === 1) setSelectedSlot(null);
    };

    const unassign = (localId: string, slotKey: string, empId: number) =>
        updateTeam(localId, team => ({
            ...team,
            members: { ...team.members, [slotKey]: (team.members[slotKey] ?? []).filter(id => id !== empId) },
        }));

    const saveSchedule = async () => {
        // One save at a time: a second click would send the new teams again
        // without the keys the first save gave them.
        if (saving || loadFailed) return;
        const seq = viewSeq.current;
        const ownOrder = ownTeams.map(t => t.localId);
        setSaving(true);
        setErrorTeamId(null);
        setSaveError(null);
        setSaveStatus('idle');
        try {
            // A new team has no key: the server gives it a fresh, never-used one.
            const payload = teams.map(t => {
                if (isLockedTeam(t)) return { key: t.key, locked: true as const };
                const team = t as EditableTeam;
                const members = Object.fromEntries(Object.entries(team.members).filter(([, ids]) => ids.length > 0));
                return team.isNew
                    ? { teamType: team.teamType, members }
                    : { key: team.key, teamType: team.teamType, members };
            });
            const saved = await api.schedules.save(date, { teams: payload, ...(revision ? { revision } : {}) });
            if (viewSeq.current !== seq) return; // the date or branch changed meanwhile
            applySchedule(seq, saved);
            loadMoves(date, seq);
            setSelectedSlot(null);
            setSaveStatus('success');
            setTimeout(() => setSaveStatus(s => (s === 'success' ? 'idle' : s)), 3000);
        } catch (err: any) {
            if (viewSeq.current !== seq) return;
            const data = err?.response?.data ?? {};
            setSaveError(data.error || err?.message || null);
            setSaveStatus('error');
            // Point at the card: a stored team by key, a new one by its position.
            const byKey = typeof data.teamKey === 'string'
                ? ownTeams.find(t => !t.isNew && t.key === data.teamKey)?.localId ?? null
                : null;
            const byIndex = Number.isInteger(data.teamIndex) ? ownOrder[data.teamIndex] ?? null : null;
            setErrorTeamId(byKey ?? byIndex);
        } finally {
            if (viewSeq.current === seq) setSaving(false);
        }
    };

    const dismissError = () => {
        setSaveStatus('idle');
        setSaveError(null);
        setErrorTeamId(null);
    };

    const empName = (id: number) => employeeById.get(id)?.name || memberNames[String(id)] || `#${id}`;

    const avatarOf = (id: number, size: string) => {
        const src = employeeById.get(id)?.avatar;
        return src
            ? <img src={src} alt="" className={`${size} rounded-full object-cover`} />
            : <span className={`${size} rounded-full bg-slate-200 inline-flex items-center justify-center`}><User className="w-3 h-3 text-slate-400" /></span>;
    };

    const teamTitle = (team: EditableTeam) => {
        const type = typeByKey.get(team.teamType);
        const leadSlot = type?.slots.find(s => s.slotFunction === 'lead');
        const leadId = leadSlot ? team.members[leadSlot.slotKey]?.[0] : undefined;
        const typeName = type?.name ?? team.teamTypeName ?? 'فريق';
        return leadId != null ? `${typeName}: ${empName(leadId)}` : typeName;
    };

    /** A pool row; `fromTeams` is set for a scheduled employee who may move (DEC-028). */
    const renderPoolRow = (e: Employee, fromTeams: string | null, prefix = 'من') => {
        const enabled = !selectedDef || fitsSelected(e);
        return (
            <motion.div
                key={e.id}
                role="button"
                tabIndex={selectedDef ? 0 : -1}
                aria-disabled={!selectedDef || !enabled}
                onClick={() => assignEmployee(e.id)}
                onKeyDown={onActivate(() => assignEmployee(e.id))}
                className={`flex items-center gap-3 p-3 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${enabled ? 'cursor-pointer hover:bg-sky-50' : 'opacity-40 grayscale cursor-not-allowed'}`}
            >
                <div className="relative">
                    {e.avatar
                        ? <img src={e.avatar} alt="" className="w-9 h-9 rounded-full border border-slate-100 object-cover" />
                        : <span className="w-9 h-9 rounded-full border border-slate-100 bg-slate-100 flex items-center justify-center"><User className="w-4 h-4 text-slate-400" /></span>}
                    <span className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-white bg-emerald-500"></span>
                </div>
                <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-slate-700 truncate">{e.name}</p>
                    <p className="text-xs text-slate-500 truncate">{fromTeams ? `${prefix} ${fromTeams}` : (e.jobTitle || '')}</p>
                </div>
            </motion.div>
        );
    };

    /** DEC-028 labels on a member chip: joined time, moved away, or move eligibility in a closed team. */
    const memberBadge = (team: EditableTeam, empId: number) => {
        const joined = team.joinedAt?.[String(empId)];
        if (joined) return <span className="text-[10px] font-bold text-sky-700 bg-sky-50 rounded-full px-1.5">انضم الساعة {clockTime(joined)}</span>;
        const teamCount = teamsOf(empId).length;
        if (teamCount > 1 && isCallerOnly(empId)) {
            return <span className="text-[10px] font-bold text-sky-700 bg-sky-50 rounded-full px-1.5" title={teamsOf(empId).map(teamTitle).join('\n')}>{teamCount === 2 ? 'في فريقين' : `في ${teamCount} فرق`}</span>;
        }
        if (!isClosedTeam(team)) return null;
        if (teamsOf(empId).some(t => t !== team)) return <span className="text-[10px] font-bold text-violet-700 bg-violet-50 rounded-full px-1.5">انتقل</span>;
        const move = moveById.get(empId);
        if (!move) return null;
        return move.eligible
            ? <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 rounded-full px-1.5">متاح للانتقال</span>
            : <span className="text-[10px] font-bold text-slate-500 bg-slate-100 rounded-full px-1.5" title={move.reasons.join('\n')}>غير متاح: {move.reasons[0] ?? ''}</span>;
    };

    const openBranchTypes = () => {
        setTypesDraft(branchTypeIds);
        setTypesError(null);
        setTypesOpen(true);
    };

    const saveBranchTypes = async () => {
        setTypesSaving(true);
        setTypesError(null);
        try {
            const result = await api.teamTypes.saveBranch(typesDraft);
            setBranchTypeIds(result.teamTypeIds);
            setTypesOpen(false);
        } catch (err: any) {
            setTypesError(err?.message || 'تعذر حفظ أنواع فرق الفرع');
        } finally {
            setTypesSaving(false);
        }
    };

    if (loading) {
        return (
            <div className="h-full overflow-y-auto p-8 custom-scroll">
                <div className="flex items-center justify-center h-64">
                    <div className="text-slate-400 text-lg">جاري التحميل...</div>
                </div>
            </div>
        );
    }

    return (
        <div className="h-full overflow-y-auto p-8 custom-scroll">
            <PageHeader
                className="mb-6"
                title="جدولة الفرق"
                subtitle="تشكيل فرق اليوم حسب أنواع الفرق المفعّلة للفرع."
                actions={
                    <button
                        type="button"
                        onClick={() => navigate('/planning/zone-map')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-bold text-white hover:bg-sky-500"
                    >
                        <LayoutGrid className="w-3.5 h-3.5" /> دراسة النطاقات <ArrowLeft className="w-3.5 h-3.5" />
                    </button>
                }
            />

            {officeNotices.length > 0 && (
                <section aria-live="polite" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
                    <h2 className="font-bold">مواعيد تحررت بسبب التحصيل من المكتب</h2>
                    <ul className="mt-1 space-y-1">
                        {officeNotices.map(notice => (
                            <li key={notice.visitId}>
                                أُلغيت الزيارة #{notice.visitId}{notice.scheduledTime ? ` · ${notice.scheduledTime.slice(0, 5)}` : ''}
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {/* Control Bar */}
            <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 mb-6 flex items-center gap-4 flex-wrap">
                <DateField value={date} onChange={v => { setDate(v); setSelectedSlot(null); }} className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none" />
                <div className="h-8 w-px bg-slate-200" />
                <div className="flex items-center gap-1.5 text-sm"><Users className="w-4 h-4 text-emerald-500" /><span className="text-slate-500">موظفون متاحون:</span><span className="text-slate-900 font-bold">{poolEmployees.length}</span></div>
                <div className="mr-auto flex items-center gap-2">
                    {loadFailed && <span role="alert" className="flex items-center gap-1 text-red-500 text-sm font-medium"><AlertCircle className="w-4 h-4" />تعذّر تحميل جدول هذا اليوم. أعد تحميل الصفحة قبل التعديل.</span>}
                    {saveStatus === 'success' && <span className="flex items-center gap-1 text-emerald-600 text-sm font-medium"><CheckCircle className="w-4 h-4" />تم الحفظ</span>}
                    {saveStatus === 'error' && (
                        <span role="alert" className="flex items-center gap-1 text-red-500 text-sm font-medium">
                            <AlertCircle className="w-4 h-4 shrink-0" />{saveError || 'خطأ في الحفظ'}
                            <IconButton icon={X} label="إخفاء الرسالة" size="sm" onClick={dismissError} />
                        </span>
                    )}
                    <button type="button" onClick={saveSchedule} disabled={saving || loadFailed}className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 disabled:cursor-wait text-white px-4 py-2 rounded-lg text-sm font-bold shadow-lg transition-all"><Save className="w-4 h-4" /><span>{saving ? 'جارٍ الحفظ…' : 'حفظ الجدول'}</span></button>
                </div>
            </div>

            <div className="grid grid-cols-3 gap-6">
                {/* Staff Pool */}
                <div className="col-span-1">
                    <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden sticky top-0">
                        <div className="px-4 py-3 bg-slate-50 border-b border-slate-100">
                            <h3 className="text-slate-500 font-bold text-base uppercase tracking-wider flex items-center gap-2"><Users className="w-4 h-4 text-slate-400" />الموظفون المتاحون</h3>
                            {selectedDef && <p className="text-xs text-sky-600 mt-1">اختر موظفاً لخانة «{selectedDef.label}»</p>}
                        </div>
                        <div className="divide-y divide-slate-100 max-h-[60vh] overflow-y-auto custom-scroll">
                            {poolEmployees.length === 0 && moverEmployees.length === 0 && sharedCallers.length === 0 ? (
                                <p className="text-center text-slate-400 text-sm py-8">لا يوجد موظفون متاحون</p>
                            ) : (
                                <>
                                    {poolEmployees.map(e => renderPoolRow(e, null))}
                                    {sharedCallers.length > 0 && (
                                        <div className="px-4 py-2 bg-sky-50 text-xs font-bold text-sky-700">مسوّقون يخدمون فرقاً أخرى اليوم</div>
                                    )}
                                    {sharedCallers.map(e => renderPoolRow(e, teamsOf(e.id).map(teamTitle).join('، '), 'مع'))}
                                    {moverEmployees.length > 0 && (
                                        <div className="px-4 py-2 bg-emerald-50 text-xs font-bold text-emerald-700">متاحون للانتقال إلى فريق جديد</div>
                                    )}
                                    {moverEmployees.length > 0 && selected && !isClosedTeam(selected)
                                        && moverEmployees.every(e => !isNewTeamFor(selected, moveById.get(e.id)?.freeSince ?? null)) && (
                                        <p className="px-4 py-1.5 text-[11px] text-emerald-800 bg-emerald-50/60">
                                            هذا الفريق أُنشئ قبل انتهاء خطتهم، وهم ينتقلون إلى فريق جديد فقط. أضِف فريقاً جديداً لهم.
                                        </p>
                                    )}
                                    {moverEmployees.map(e => renderPoolRow(e, teamsOf(e.id).map(teamTitle).join('، ')))}
                                </>
                            )}
                        </div>
                    </div>
                </div>

                {/* Teams Area */}
                <div className="col-span-2 space-y-4">
                    <div className="flex gap-2 flex-wrap">
                        {addableTypes.map(type => {
                            const theme = typeTheme(type.key);
                            return (
                                <button key={type.id} onClick={() => addTeam(type)} className={`flex items-center gap-2 px-4 py-2 rounded-lg border text-sm font-bold transition-all ${theme.button}`}>
                                    {type.key === EMERGENCY ? <AlertCircle className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                                    <span>{type.name}</span>
                                </button>
                            );
                        })}
                        {addableTypes.length === 0 && <p className="text-sm text-slate-400">لا توجد أنواع فرق مفعّلة لهذا الفرع</p>}
                        <button onClick={openBranchTypes} className="mr-auto flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-medium">
                            <LayoutGrid className="w-3.5 h-3.5" /><span>أنواع فرق الفرع</span>
                        </button>
                    </div>

                    {ownTeams.length === 0 ? (
                        <div className="text-center text-slate-400 py-10"><Calendar className="w-10 h-10 mx-auto mb-3 opacity-30" /><p>اختر نوع فريق من الأزرار أعلاه لبدء الجدولة</p></div>
                    ) : (
                        <div className="space-y-4">
                            {ownTeams.map(team => {
                                const type = typeByKey.get(team.teamType) ?? null;
                                const theme = typeTheme(team.teamType);
                                const title = teamTitle(team);
                                const closed = isClosedTeam(team);
                                const faulty = errorTeamId === team.localId;
                                return (
                                    <motion.div key={team.localId} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className={`bg-white rounded-xl shadow-sm border overflow-hidden ${faulty ? 'border-red-400 ring-2 ring-red-200' : theme.card}`}>
                                        <div className={`p-3 border-b flex justify-between items-center ${theme.head}`}>
                                            <div className="flex items-center gap-2">
                                                <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${theme.icon}`}>{team.teamType === EMERGENCY ? <AlertCircle className="w-4 h-4" /> : <Users className="w-4 h-4" />}</div>
                                                <span className="font-bold text-slate-800 text-sm">{title}</span>
                                                {!team.isNew && <span className="text-xs text-slate-400" dir="ltr">{team.key}</span>}
                                                {closed && <span className="text-xs font-bold text-slate-600 bg-slate-200 rounded-full px-2 py-0.5">الخطة منتهية</span>}
                                            </div>
                                            {!closed && <IconButton icon={X} label="حذف" variant="danger" size="sm" onClick={() => removeTeam(team.localId)} />}
                                        </div>
                                        {faulty && saveError && (
                                            <p className="px-4 py-2 text-xs font-medium text-red-600 bg-red-50 border-b border-red-100">{saveError}</p>
                                        )}
                                        {!type ? (
                                            <p className="p-4 text-sm text-red-500">نوع الفريق «{team.teamType}» غير موجود في الكتالوج</p>
                                        ) : (
                                            <div className="p-4 grid grid-cols-2 gap-3">
                                                {type.slots.map(slot => {
                                                    const ids = team.members[slot.slotKey] ?? [];
                                                    const isSelected = selectedSlot?.localId === team.localId && selectedSlot.slotKey === slot.slotKey;
                                                    const required = slot.minMembers >= 1;
                                                    const missing = ids.length < slot.minMembers;
                                                    const Icon = slotIcon(slot);
                                                    const wide = slot.slotFunction === 'caller' || slot.maxMembers !== 1;
                                                    const capacity = slot.maxMembers == null ? '' : ` (${ids.length}/${slot.maxMembers})`;
                                                    return (
                                                        <div
                                                            key={slot.slotKey}
                                                            role="button"
                                                            tabIndex={closed ? -1 : 0}
                                                            aria-pressed={isSelected}
                                                            aria-disabled={closed}
                                                            aria-label={`${slot.label}${ids.length > 0 ? `: ${ids.map(empName).join('، ')}` : ''}`}
                                                            onClick={() => { if (!closed) selectSlot(team.localId, slot.slotKey); }}
                                                            onKeyDown={event => {
                                                                if (event.target !== event.currentTarget) return; // a chip's own button
                                                                onActivate(() => { if (!closed) selectSlot(team.localId, slot.slotKey); })(event);
                                                            }}
                                                            className={`${wide ? 'col-span-2' : ''} p-3 rounded-lg border-2 transition-all ${closed ? 'cursor-default border-solid border-slate-200 bg-slate-50' : 'cursor-pointer'} ${closed ? '' : isSelected ? 'border-sky-500 bg-sky-50' : missing ? 'border-dashed border-red-300 hover:border-sky-300' : 'border-dashed border-slate-300 hover:border-sky-300'}`}
                                                        >
                                                            {ids.length > 0 ? (
                                                                <div className="space-y-2">
                                                                    <p className="text-xs font-bold text-slate-500">{slot.label}{capacity}</p>
                                                                    <div className="flex flex-wrap gap-2">
                                                                        {ids.map(id => (
                                                                            <div key={id} className="flex items-center gap-1.5 bg-white border border-slate-200 rounded-full pl-1.5 pr-3 py-1 shadow-sm">
                                                                                {avatarOf(id, 'w-5 h-5')}
                                                                                <span className="text-xs font-medium text-slate-700">{empName(id)}</span>
                                                                                {memberBadge(team, id)}
                                                                                {!closed && <IconButton icon={X} label="حذف" variant="danger" size="sm" className="ml-1" onClick={e => { e.stopPropagation(); unassign(team.localId, slot.slotKey, id); }} />}
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                    {isSelected && slot.maxMembers !== 1 && <p className="text-xs text-sky-600 text-center">انقر على موظف من القائمة جانباً للإضافة</p>}
                                                                </div>
                                                            ) : (
                                                                <div className="text-center py-2">
                                                                    <Icon className={`w-5 h-5 mx-auto mb-1 ${missing ? 'text-red-400' : 'text-slate-400'}`} />
                                                                    <p className={`text-xs ${missing ? 'text-red-400' : 'text-slate-400'}`}>{slot.label} {required ? '(مطلوب)' : '(اختياري)'}</p>
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </motion.div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            <Modal
                isOpen={typesOpen}
                onClose={() => !typesSaving && setTypesOpen(false)}
                title="أنواع فرق الفرع"
                subtitle="الأنواع التي تظهر في جدولة هذا الفرع. الفريق المجدول من نوع أُلغي اختياره يبقى كما هو."
                size="md"
                footer={
                    <div className="flex items-center gap-3 w-full">
                        {typesError && <span className="text-sm text-red-600">{typesError}</span>}
                        <button type="button" disabled={typesSaving || typesDraft.length === 0} onClick={saveBranchTypes} className="mr-auto inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-60">
                            <Save className="w-4 h-4" /> حفظ
                        </button>
                    </div>
                }
            >
                <div className="space-y-2">
                    {catalog.filter(type => type.isActive).map(type => (
                        <Checkbox
                            key={type.id}
                            checked={typesDraft.includes(type.id)}
                            onCheckedChange={on => setTypesDraft(list => (on ? [...list, type.id] : list.filter(id => id !== type.id)))}
                        >
                            <span className="text-sm text-slate-700">{type.name}</span>
                            {type.description && <span className="block text-xs text-slate-400">{type.description}</span>}
                        </Checkbox>
                    ))}
                </div>
            </Modal>
        </div>
    );
}
