import { useState, useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowLeft, Calendar, CheckCircle, ChevronLeft, ChevronRight, LayoutGrid, Plus, Save, X } from '../../components/ui/icons';
import { api } from '../../lib/api';
import { confirmDialog } from '../../lib/dialogs';
import PageHeader from '../../components/ui/PageHeader';
import IconButton from '../../components/ui/IconButton';
import DateField from '../../components/ui/DateField';
import Modal from '../../components/ui/Modal';
import Checkbox from '../../components/ui/Checkbox';
import { useBranchContextStore } from '../../hooks/useBranchContextStore';
import { isLockedTeam } from '@golden-crm/shared';
import type { DaySchedule, DayScheduleTeam, Employee, ScheduledTeamView, TeamMovesView, TeamTypeDef } from '../../lib/types';
import {
    countChanges,
    groupByRole,
    initialsOf,
    isNewEmployee,
    roleToneOf,
    teamReadiness,
    teamSignature,
    type RoleTone,
} from './teamSchedulerModel';
import StaffPanel, { matchesFilter, type StaffEntry, type StaffFilter, type StaffStatus } from './scheduler/StaffPanel';
import TeamCard from './scheduler/TeamCard';
import { typeTheme } from './scheduler/tones';

// DEC-026: every team has a type (its slots and allowed tasks come from the
// team types catalog) and an explicit key. Another branch's team arrives as
// `{ key, locked: true }`; it is hidden here and the server restores it from
// storage on save, so removing or adding a team never disturbs anyone else.
//
// The screen works both ways round: pick an employee and the slots that take
// them light up, or pick a slot and the staff list shows who fits it.

// Local calendar date (NOT UTC). toISOString() returns the UTC date, which is a day
// behind between local midnight and the UTC offset (01:00 in Damascus +03 is still
// "yesterday" in UTC) — that off-by-one showed 14/6 instead of 15/6.
const formatDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const getPlanningDate = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return formatDay(d);
};
const shiftDay = (day: string, by: number) => {
    const [y, m, d] = day.split('-').map(Number);
    return formatDay(new Date(y!, m! - 1, d! + by));
};
const weekdayOf = (day: string) => {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y!, m! - 1, d!).toLocaleDateString('ar-SY', { weekday: 'long' });
};

/** A team being edited. `localId` keeps React keys stable; new teams have no server key yet. */
type EditableTeam = ScheduledTeamView & { localId: string; isNew?: boolean };
type EditorEntry = EditableTeam | (DayScheduleTeam & { locked: true; localId: string });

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

/** Local wall-clock time of an ISO stamp, e.g. 14:05. */
function clockTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function changesCount(n: number): string {
    if (n === 1) return 'تغيير واحد غير محفوظ';
    if (n === 2) return 'تغييران غير محفوظين';
    if (n >= 3 && n <= 10) return `${n} تغييرات غير محفوظة`;
    return `${n} تغييراً غير محفوظ`;
}

export default function TeamScheduler() {
    const navigate = useNavigate();
    const [teams, setTeams] = useState<EditorEntry[]>([]);
    const [date, setDate] = useState(getPlanningDate);
    const [selectedSlot, setSelectedSlot] = useState<{ localId: string; slotKey: string } | null>(null);
    // Employee-first placing: the slots that take this employee light up.
    const [selectedEmployeeId, setSelectedEmployeeId] = useState<number | null>(null);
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
    // Signatures of the teams as loaded, to count unsaved changes.
    const [loadedSignatures, setLoadedSignatures] = useState<Map<string, string>>(new Map());
    // The day failed to load: saving the empty editor would delete the day's teams.
    const [loadFailed, setLoadFailed] = useState(false);
    // Every date/branch view gets a number; a late response of an older view is dropped.
    const viewSeq = useRef(0);
    const [officeNotices, setOfficeNotices] = useState<Awaited<ReturnType<typeof api.schedules.officeCollectionNotices>>>([]);
    // DEC-028: computed move eligibility of today's scheduled employees.
    const [moves, setMoves] = useState<TeamMovesView | null>(null);
    // Staff panel view.
    const [filter, setFilter] = useState<StaffFilter>('all');
    const [roleKey, setRoleKey] = useState<string | null>(null);
    const [query, setQuery] = useState('');
    // DEC-026 D2: the branch picks which company team types it schedules with.
    const [typesOpen, setTypesOpen] = useState(false);
    const [typesDraft, setTypesDraft] = useState<number[]>([]);
    const [typesSaving, setTypesSaving] = useState(false);
    const [typesError, setTypesError] = useState<string | null>(null);
    // React to the external branch switcher (no full reload — §4).
    const branchId = useBranchContextStore(s => s.branchId);
    // The day bar sticks to the top; the staff panel sticks below it.
    const barRef = useRef<HTMLDivElement>(null);
    const [barHeight, setBarHeight] = useState(0);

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
        const list = Array.isArray(data?.teams) ? data!.teams : [];
        setLoadFailed(data == null);
        setTeams(toEditor(list));
        setLoadedSignatures(new Map(list.filter((t): t is ScheduledTeamView => !isLockedTeam(t)).map(t => [t.key, teamSignature(t)])));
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
        setSelectedSlot(null);
        setSelectedEmployeeId(null);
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

    useLayoutEffect(() => {
        const bar = barRef.current;
        if (!bar) return;
        const observer = new ResizeObserver(() => setBarHeight(bar.offsetHeight));
        observer.observe(bar);
        setBarHeight(bar.offsetHeight);
        return () => observer.disconnect();
    }, [loading]);

    const typeByKey = useMemo(
        () => new Map([...dayTypes, ...catalog].map(type => [type.key, type])),
        [catalog, dayTypes],
    );
    const addableTypes = useMemo(
        () => catalog.filter(type => type.isActive && branchTypeIds.includes(type.id)),
        [catalog, branchTypeIds],
    );
    const employeeById = useMemo(() => new Map(employees.map(e => [e.id, e])), [employees]);
    // A role's color follows what it does in the branch's team types.
    const toneTypes = addableTypes.length > 0 ? addableTypes : catalog;
    const toneOfRole = useMemo(() => {
        const cache = new Map<number, RoleTone>();
        return (roleId: number | null | undefined): RoleTone => {
            if (roleId == null) return 'other';
            if (!cache.has(roleId)) cache.set(roleId, roleToneOf(roleId, toneTypes));
            return cache.get(roleId)!;
        };
    }, [toneTypes]);

    const ownTeams = teams.filter((t): t is EditableTeam => !isLockedTeam(t));
    const assignedIds = new Set(ownTeams.flatMap(t => Object.values(t.members).flat()));
    const staff = employees.filter(e => e.canAppearInSchedule === true && e.status === 'active');
    const changes = countChanges(loadedSignatures, ownTeams);

    // Leaving the page with unsaved edits asks first.
    useEffect(() => {
        if (changes === 0) return;
        const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [changes]);

    // DEC-028: a team whose plan ended is closed; a new (unsaved) team is open.
    const closedKeys = new Set(moves?.closedTeamKeys ?? []);
    const isClosedTeam = (team: EditableTeam) => !team.isNew && closedKeys.has(team.key);
    const moveById = new Map((moves?.employees ?? []).map(m => [m.employeeId, m]));
    const teamsOf = (empId: number) => ownTeams.filter(t => Object.values(t.members).some(ids => ids.includes(empId)));
    const inOpenTeam = (empId: number) => teamsOf(empId).some(t => !isClosedTeam(t));
    const slotOf = (team: EditableTeam, slotKey: string) => typeByKey.get(team.teamType)?.slots.find(s => s.slotKey === slotKey) ?? null;
    // DEC-029: someone holding caller slots only may serve the callers of several teams.
    const isCallerOnly = (empId: number) => {
        const places = ownTeams.flatMap(t => Object.entries(t.members).filter(([, ids]) => ids.includes(empId)).map(([slotKey]) => ({ t, slotKey })));
        return places.length > 0 && places.every(p => slotOf(p.t, p.slotKey)?.slotFunction === 'caller');
    };

    /** May this employee go into this slot now? Mirrors the server rules. */
    const fitsSlot = (e: Employee, team: EditableTeam, slotKey: string): boolean => {
        const def = slotOf(team, slotKey);
        if (!def || e.roleId == null || !def.roleIds.includes(e.roleId)) return false;
        // DEC-028: a team whose plan ended takes nobody new.
        if (isClosedTeam(team)) return false;
        const current = team.members[slotKey] ?? [];
        if (current.includes(e.id)) return false;
        if (def.maxMembers != null && def.maxMembers !== 1 && current.length >= def.maxMembers) return false;
        if (!assignedIds.has(e.id)) return true;
        if (teamsOf(e.id).includes(team)) return false;
        if (def.slotFunction === 'caller' && isCallerOnly(e.id)) return true;
        // DEC-028 D1: a moving employee goes to another, open team only…
        const move = moveById.get(e.id);
        if (move?.eligible !== true || inOpenTeam(e.id)) return false;
        // …and only a new one: created in this edit, or saved after their plan ended.
        return isNewTeamFor(team, move.freeSince ?? null);
    };

    const selected = selectedSlot ? ownTeams.find(t => t.localId === selectedSlot.localId) ?? null : null;
    const selectedDef = selected ? slotOf(selected, selectedSlot!.slotKey) : null;
    const pickedEmployee = selectedEmployeeId != null ? employeeById.get(selectedEmployeeId) ?? null : null;

    const teamTitle = (team: EditableTeam) => {
        const type = typeByKey.get(team.teamType);
        const leadSlot = type?.slots.find(s => s.slotFunction === 'lead');
        const leadId = leadSlot ? team.members[leadSlot.slotKey]?.[0] : undefined;
        const typeName = type?.name ?? team.teamTypeName ?? 'فريق';
        return leadId != null ? `${typeName}: ${empName(leadId)}` : typeName;
    };

    const statusOf = (e: Employee): StaffStatus => {
        const mine = teamsOf(e.id);
        if (mine.length === 0) return { kind: 'free' };
        const move = moveById.get(e.id);
        if (!inOpenTeam(e.id)) {
            return move?.eligible
                ? { kind: 'mover', from: mine.map(teamTitle) }
                : { kind: 'ended', teams: mine.map(teamTitle), reason: move?.reasons[0] ?? null };
        }
        if (mine.length > 1 && isCallerOnly(e.id)) return { kind: 'shared', teams: mine.map(teamTitle) };
        return { kind: 'assigned', teams: mine.filter(t => !isClosedTeam(t)).map(teamTitle) };
    };

    const entries: StaffEntry[] = staff.map(e => ({
        employee: e,
        status: statusOf(e),
        tone: toneOfRole(e.roleId),
        isNew: isNewEmployee(e.startWorkDate, date),
    }));
    const allGroups = groupByRole(entries, entry => entry.employee, toneTypes);
    const counts: Record<StaffFilter, number> = {
        all: entries.length,
        free: entries.filter(x => matchesFilter(x.status, 'free')).length,
        assigned: entries.filter(x => matchesFilter(x.status, 'assigned')).length,
        mover: entries.filter(x => matchesFilter(x.status, 'mover')).length,
    };
    const needle = query.trim().toLowerCase();
    const shownGroups = allGroups
        .filter(group => roleKey == null || group.key === roleKey)
        .map(group => ({
            ...group,
            items: group.items.filter(x => matchesFilter(x.status, filter) && (!needle || x.employee.name.toLowerCase().includes(needle))),
        }))
        .filter(group => group.items.length > 0);
    const unassignedByRole = allGroups
        .map(group => ({ key: group.key, label: group.label, tone: group.tone, free: group.items.filter(x => x.status.kind === 'free').length }))
        .filter(group => group.free > 0);
    const roleFilter = roleKey != null ? allGroups.find(g => g.key === roleKey) ?? null : null;

    const readinessOf = (team: EditableTeam) => teamReadiness(team.members, typeByKey.get(team.teamType) ?? null, isClosedTeam(team));
    const completeTeams = ownTeams.filter(t => readinessOf(t).state === 'complete').length;
    const incompleteTeams = ownTeams.filter(t => readinessOf(t).state === 'incomplete').length;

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

    const assign = (empId: number, localId: string, slotKey: string) => {
        const team = ownTeams.find(t => t.localId === localId);
        const emp = employeeById.get(empId);
        const def = team ? slotOf(team, slotKey) : null;
        if (!team || !emp || !def || !fitsSlot(emp, team, slotKey)) return false;
        updateTeam(localId, current => {
            const ids = current.members[slotKey] ?? [];
            if (ids.includes(empId)) return current;
            const next = def.maxMembers === 1 ? [empId] : [...ids, empId];
            return { ...current, members: { ...current.members, [slotKey]: next } };
        });
        return true;
    };

    const unassign = (localId: string, slotKey: string, empId: number) =>
        updateTeam(localId, team => ({
            ...team,
            members: { ...team.members, [slotKey]: (team.members[slotKey] ?? []).filter(id => id !== empId) },
        }));

    /** A click on a staff row: fill the selected slot, or pick the employee to place. */
    const pickEmployee = (empId: number) => {
        if (selectedSlot && selectedDef) {
            if (assign(empId, selectedSlot.localId, selectedSlot.slotKey) && selectedDef.maxMembers === 1) setSelectedSlot(null);
            return;
        }
        setSelectedEmployeeId(current => (current === empId ? null : empId));
    };

    /** A click on a slot: place the picked employee there, or select the slot. */
    const clickSlot = (team: EditableTeam, slotKey: string) => {
        if (isClosedTeam(team)) return;
        if (pickedEmployee && fitsSlot(pickedEmployee, team, slotKey)) {
            assign(pickedEmployee.id, team.localId, slotKey);
            setSelectedEmployeeId(null);
            return;
        }
        setSelectedEmployeeId(null);
        setSelectedSlot(s => (s && s.localId === team.localId && s.slotKey === slotKey ? null : { localId: team.localId, slotKey }));
    };

    const clearSelection = () => {
        setSelectedSlot(null);
        setSelectedEmployeeId(null);
    };

    const changeDate = async (next: string) => {
        if (!next || next === date) return;
        if (changes > 0) {
            const leave = await confirmDialog({
                title: 'تغييرات غير محفوظة',
                message: `على جدول ${date} ${changesCount(changes)}. الانتقال إلى يوم آخر يتجاهلها.`,
                confirmText: 'تجاهلها وانتقل',
                cancelText: 'البقاء',
                tone: 'danger',
            });
            if (!leave) return;
        }
        setDate(next);
    };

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
            clearSelection();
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

    function empName(id: number) {
        return employeeById.get(id)?.name || memberNames[String(id)] || `#${id}`;
    }
    const memberTone = (id: number) => toneOfRole(employeeById.get(id)?.roleId);
    const memberAvatar = (id: number, tone: RoleTone) => {
        const src = employeeById.get(id)?.avatar;
        const toneClass = { lead: 'bg-violet-200 text-violet-800', field: 'bg-teal-200 text-teal-800', caller: 'bg-amber-200 text-amber-900', other: 'bg-slate-200 text-slate-700' }[tone];
        return src
            ? <img src={src} alt="" className="w-5 h-5 rounded-full object-cover" />
            : <span className={`w-5 h-5 rounded-full inline-flex items-center justify-center text-[9px] font-bold ${toneClass}`} aria-hidden="true">{initialsOf(empName(id))}</span>;
    };

    /** DEC-028 labels on a member chip: joined time, moved away, or move eligibility in a closed team. */
    const memberBadgeOf = (team: EditableTeam) => (empId: number) => {
        const joined = team.joinedAt?.[String(empId)];
        if (joined) return <span className="text-[10px] font-bold text-sky-700 bg-white/80 rounded-full px-1.5">انضم الساعة {clockTime(joined)}</span>;
        const mine = teamsOf(empId);
        if (mine.length > 1 && isCallerOnly(empId)) {
            return <span className="text-[10px] font-bold text-sky-700 bg-white/80 rounded-full px-1.5" title={mine.map(teamTitle).join('\n')}>{mine.length === 2 ? 'في فريقين' : `في ${mine.length} فرق`}</span>;
        }
        if (!isClosedTeam(team)) return null;
        if (mine.some(t => t !== team)) return <span className="text-[10px] font-bold text-violet-700 bg-white/80 rounded-full px-1.5">انتقل</span>;
        const move = moveById.get(empId);
        if (!move) return null;
        return move.eligible
            ? <span className="text-[10px] font-bold text-emerald-700 bg-white/80 rounded-full px-1.5">متاح للانتقال</span>
            : <span className="text-[10px] font-bold text-slate-500 bg-white/80 rounded-full px-1.5" title={move.reasons.join('\n')}>غير متاح: {move.reasons[0] ?? ''}</span>;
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

    // What the staff panel is being used for right now.
    const fittingCount = selected && selectedDef ? staff.filter(e => fitsSlot(e, selected, selectedDef.slotKey)).length : 0;
    const movers = entries.filter(x => x.status.kind === 'mover');
    const panelPrompt = selected && selectedDef ? (
        <div className="flex items-start gap-2">
            <span className="flex-1">
                اختر موظفاً لخانة «{selectedDef.label}» في {teamTitle(selected)}.
                {' '}{fittingCount > 0 ? `يناسبها ${fittingCount}.` : 'لا أحد متاحاً يناسبها.'}
                {movers.length > 0 && !isClosedTeam(selected) && movers.every(x => !isNewTeamFor(selected, moveById.get(x.employee.id)?.freeSince ?? null)) && (
                    <span className="block mt-1 text-emerald-800">المتاحون للانتقال ينتقلون إلى فريق جديد فقط، وهذا الفريق أُنشئ قبل انتهاء خطتهم. أضِف فريقاً جديداً لهم.</span>
                )}
            </span>
            <button type="button" onClick={clearSelection} className="shrink-0 font-bold text-sky-700 hover:underline">إلغاء</button>
        </div>
    ) : pickedEmployee ? (
        <div className="flex items-start gap-2">
            <span className="flex-1">اختر خانة لـ {pickedEmployee.name} من الفرق. الخانات التي تقبله مُعلّمة بـ «ضع هنا».</span>
            <button type="button" onClick={clearSelection} className="shrink-0 font-bold text-sky-700 hover:underline">إلغاء</button>
        </div>
    ) : null;

    if (loading) {
        return (
            <div className="h-full overflow-y-auto p-8 custom-scroll">
                <div className="flex items-center justify-center h-64">
                    <div className="text-slate-400 text-lg">جاري التحميل...</div>
                </div>
            </div>
        );
    }

    const distributed = counts.all - counts.free;

    return (
        <div
            className="h-full overflow-y-auto px-6 pb-8 custom-scroll"
            onKeyDown={(event: KeyboardEvent) => { if (event.key === 'Escape') clearSelection(); }}
        >
            <PageHeader
                className="pt-6 mb-4"
                title="جدولة الفرق"
                subtitle="وزّع موظفي الفرع على فرق اليوم: اختر موظفاً ثم خانته، أو اختر خانة ثم الموظف."
                actions={
                    <button
                        type="button"
                        onClick={() => navigate('/planning/zone-map')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-white px-3 py-2 text-xs font-bold text-sky-700 hover:bg-sky-50"
                    >
                        <LayoutGrid className="w-3.5 h-3.5" /> دراسة النطاقات <ArrowLeft className="w-3.5 h-3.5" />
                    </button>
                }
            />

            {officeNotices.length > 0 && (
                <section aria-live="polite" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
                    <h2 className="font-bold">مواعيد تحررت بسبب التحصيل من المكتب</h2>
                    <ul className="mt-1 space-y-1">
                        {officeNotices.map(n => (
                            <li key={n.visitId}>
                                أُلغيت الزيارة #{n.visitId}{n.scheduledTime ? ` · ${n.scheduledTime.slice(0, 5)}` : ''}
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {/* Day bar: the day, how far its schedule is, and saving. */}
            <div ref={barRef} className="sticky top-0 z-20 -mx-6 px-6 pt-2 pb-3 bg-slate-50/95 backdrop-blur">
                <div className="bg-white rounded-xl shadow-sm border border-slate-200 px-4 py-3 space-y-2.5">
                    <div className="flex items-center gap-x-5 gap-y-2 flex-wrap">
                        <div className="flex items-center gap-1.5">
                            <IconButton icon={ChevronRight} label="اليوم السابق" variant="outline" size="sm" onClick={() => void changeDate(shiftDay(date, -1))} />
                            <DateField value={date} onChange={v => void changeDate(v)} className="bg-white border border-slate-200 rounded-lg px-3 py-1.5 text-sm text-slate-900 focus:border-sky-500 focus:outline-none" />
                            <IconButton icon={ChevronLeft} label="اليوم التالي" variant="outline" size="sm" onClick={() => void changeDate(shiftDay(date, 1))} />
                            <span className="ms-1 text-sm font-bold text-slate-700">{weekdayOf(date)}</span>
                        </div>
                        <div className="flex items-center gap-4 text-sm">
                            <span className="text-slate-500">الفرق <b className="text-slate-900">{ownTeams.length}</b>
                                {completeTeams > 0 && <span className="text-xs text-emerald-600"> · {completeTeams} مكتمل</span>}
                                {incompleteTeams > 0 && <span className="text-xs text-rose-600"> · {incompleteTeams} ناقص</span>}
                            </span>
                            <span className="text-slate-500">الموزّعون <b className="text-slate-900">{distributed}</b> من {counts.all}</span>
                        </div>
                        <div className="ms-auto flex items-center gap-2 flex-wrap">
                            {loadFailed && <span role="alert" className="flex items-center gap-1 text-red-500 text-sm font-medium"><AlertCircle className="w-4 h-4" />تعذّر تحميل جدول هذا اليوم. أعد تحميل الصفحة قبل التعديل.</span>}
                            {saveStatus === 'success' && <span className="flex items-center gap-1 text-emerald-600 text-sm font-medium"><CheckCircle className="w-4 h-4" />تم الحفظ</span>}
                            {saveStatus === 'error' && (
                                <span role="alert" className="flex items-center gap-1 text-red-500 text-sm font-medium">
                                    <AlertCircle className="w-4 h-4 shrink-0" />{saveError || 'خطأ في الحفظ'}
                                    <IconButton icon={X} label="إخفاء الرسالة" size="sm" onClick={dismissError} />
                                </span>
                            )}
                            {changes > 0 && saveStatus !== 'error' && (
                                <span className="rounded-full bg-amber-50 border border-amber-200 px-2.5 py-1 text-xs font-bold text-amber-700">{changesCount(changes)}</span>
                            )}
                            <button
                                type="button"
                                onClick={saveSchedule}
                                disabled={saving || loadFailed}
                                className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white shadow-sm hover:bg-emerald-500 disabled:opacity-60 disabled:cursor-wait"
                            >
                                <Save className="w-4 h-4" /><span>{saving ? 'جارٍ الحفظ…' : 'حفظ الجدول'}</span>
                            </button>
                        </div>
                    </div>
                    {unassignedByRole.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap text-xs">
                            <span className="text-slate-500">غير موزّعين:</span>
                            {unassignedByRole.map(group => (
                                <button
                                    key={group.key}
                                    type="button"
                                    onClick={() => { setFilter('free'); setRoleKey(group.key); }}
                                    className={`rounded-full border px-2.5 py-0.5 font-medium hover:brightness-95 ${{ lead: 'bg-violet-50 border-violet-200 text-violet-800', field: 'bg-teal-50 border-teal-200 text-teal-800', caller: 'bg-amber-50 border-amber-200 text-amber-800', other: 'bg-slate-50 border-slate-200 text-slate-700' }[group.tone]}`}
                                >
                                    {group.label} {group.free}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            </div>

            <div className="grid gap-5 lg:grid-cols-[minmax(0,21rem)_minmax(0,1fr)] items-start">
                <StaffPanel
                    groups={shownGroups}
                    counts={counts}
                    filter={filter}
                    onFilter={setFilter}
                    query={query}
                    onQuery={setQuery}
                    roleFilter={roleFilter ? { key: roleFilter.key, label: roleFilter.label } : null}
                    onClearRole={() => setRoleKey(null)}
                    selectedEmployeeId={selectedEmployeeId}
                    fits={e => (selected && selectedDef ? fitsSlot(e, selected, selectedDef.slotKey) : null)}
                    prompt={panelPrompt}
                    onPick={pickEmployee}
                    totalStaff={counts.all}
                    style={{ top: barHeight + 8 }}
                    listMaxHeight={`calc(100dvh - ${barHeight + 260}px)`}
                />

                <section className="space-y-4 min-w-0" aria-label="فرق اليوم">
                    <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-slate-600">إضافة فريق:</span>
                        {addableTypes.map(type => (
                            <button key={type.id} type="button" onClick={() => addTeam(type)} className={`flex items-center gap-1.5 rounded-lg border bg-white px-3 py-1.5 text-sm font-bold transition-colors ${typeTheme(type.key).button}`}>
                                {type.key === 'emergency' ? <AlertCircle className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                                <span>{type.name}</span>
                            </button>
                        ))}
                        {addableTypes.length === 0 && <p className="text-sm text-slate-400">لا توجد أنواع فرق مفعّلة لهذا الفرع</p>}
                        <button type="button" onClick={openBranchTypes} className="ms-auto flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50">
                            <LayoutGrid className="w-3.5 h-3.5" /><span>أنواع فرق الفرع</span>
                        </button>
                    </div>

                    {ownTeams.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-slate-300 bg-white py-12 text-center text-slate-500">
                            <Calendar className="w-10 h-10 mx-auto mb-3 text-slate-300" />
                            <p className="font-medium text-slate-600">لا فرق في جدول هذا اليوم بعد</p>
                            <p className="mt-1 text-sm">أضِف فريقاً من الأزرار أعلاه.</p>
                        </div>
                    ) : (
                        <div className="grid gap-4 2xl:grid-cols-2">
                            {ownTeams.map(team => {
                                const type = typeByKey.get(team.teamType) ?? null;
                                const closed = isClosedTeam(team);
                                const faulty = errorTeamId === team.localId;
                                return (
                                    <TeamCard
                                        key={team.localId}
                                        teamTypeKey={team.teamType}
                                        type={type}
                                        title={teamTitle(team)}
                                        typeLabel={team.isNew ? `${type?.name ?? team.teamTypeName ?? ''} · جديد` : (type?.name ?? team.teamTypeName ?? '')}
                                        members={team.members}
                                        closed={closed}
                                        readiness={readinessOf(team)}
                                        changed={team.isNew === true || (loadedSignatures.has(team.key) && loadedSignatures.get(team.key) !== teamSignature(team))}
                                        fault={faulty ? saveError : null}
                                        highlighted={pickedEmployee != null && teamsOf(pickedEmployee.id).includes(team)}
                                        selectedSlotKey={selectedSlot?.localId === team.localId ? selectedSlot.slotKey : null}
                                        placingName={pickedEmployee?.name ?? null}
                                        canPlace={slotKey => pickedEmployee != null && fitsSlot(pickedEmployee, team, slotKey)}
                                        memberTone={memberTone}
                                        memberName={empName}
                                        memberAvatar={memberAvatar}
                                        memberBadge={memberBadgeOf(team)}
                                        onSlot={slotKey => clickSlot(team, slotKey)}
                                        onUnassign={(slotKey, id) => unassign(team.localId, slotKey, id)}
                                        onRemove={() => removeTeam(team.localId)}
                                    />
                                );
                            })}
                        </div>
                    )}
                </section>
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
