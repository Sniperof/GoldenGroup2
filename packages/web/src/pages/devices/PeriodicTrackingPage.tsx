// DEC-031 — متابعة الصيانة الدورية للأجهزة: سطر لكل جهاز، حالة دوريته الحالية،
// والعدّادات المجمّدة للدوريات المنفذة.
import { labelOf } from '@golden-crm/shared';
import { useState, useEffect, useCallback, type ReactNode } from 'react';
import {
    CalendarClock, Eye, Loader2, Search, SlidersHorizontal, ChevronDown, X, XCircle,
    ShieldCheck, MapPin,
} from '../../components/ui/icons';
import SmartTable from '../../components/SmartTable';
import type { ColumnDef } from '../../components/SmartTable';
import { collectAllPages } from '../../components/tableExport';
import Select from '../../components/ui/Select';
import BranchScopeIndicator from '../../components/BranchScopeIndicator';
import { useGeoCascade, GeoCascadeFields } from '../../components/filters/GeoCascadeFilter';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api';
import { deviceModelName } from '../../lib/deviceModelLabel';
import { FaultyDeviceFlag, PERIODIC_STATE_CONFIG, periodicStateDetail } from '../../components/devices/PeriodicCommitmentBadge';
import type { PeriodicTrackingRow, PeriodicTrackingState, PeriodicCommitmentStatus } from '../../lib/api';
import { usePermissions } from '../../hooks/usePermissions';
import { useAuthStore } from '../../hooks/useAuthStore';
import { useBranchContextStore } from '../../hooks/useBranchContextStore';
import { useDidUpdateEffect, useScrollRestoration, useSessionState } from '../../hooks/useListStatePersistence';

const PERMISSION = 'installed_devices.periodic_tracking.view';

const STATE_CONFIG = PERIODIC_STATE_CONFIG;
const STATE_ORDER: PeriodicTrackingState[] = ['outside', 'within', 'neutral', 'no_periodic', 'not_covered'];

const EXECUTED_LABEL: Record<PeriodicCommitmentStatus, string> = {
    neutral: 'حيادي', within: 'ضمن الالتزام', outside: 'خارج الالتزام',
};

const TASK_STATUS_LABEL: Record<string, string> = {
    open: 'مفتوحة', assigned: 'مُسندة', in_scheduling: 'قيد الجدولة', scheduled: 'مجدولة',
    waiting_execution: 'بانتظار التنفيذ', in_execution: 'قيد التنفيذ', needs_follow_up: 'بحاجة متابعة',
};

// SmartTable column key → server sort key.
const SORT_KEY_MAP: Record<string, string> = {
    state: 'state', originalDueDate: 'dueDate', customerName: 'customerName',
    deviceModelName: 'deviceModelName', lastExecutedDate: 'lastExecutedDate',
};

const formatDate = (d: string | null) => {
    if (!d) return '—';
    const dt = new Date(String(d).slice(0, 10) + 'T00:00:00');
    return isNaN(dt.getTime()) ? '—' : dt.toLocaleDateString('ar-SY', { month: 'short', day: 'numeric', year: 'numeric' });
};

const stateDetail = (row: PeriodicTrackingRow, graceDays: number) => periodicStateDetail(row.state, row.daysFromDue, graceDays);

function FilterField({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="flex flex-col gap-1">
            <label className="px-1 text-[11px] font-bold text-slate-500">{label}</label>
            {children}
        </div>
    );
}

function ActiveFilterChip({ label, value, onRemove }: { label: string; value: string; onRemove: () => void }) {
    return (
        <span className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 text-sky-700 py-1 pr-2.5 pl-1.5 text-xs font-bold">
            <span className="font-medium opacity-60">{label}:</span>
            <span className="max-w-[160px] truncate">{value}</span>
            <button type="button" onClick={onRemove} aria-label={`إزالة فلتر ${label}`} className="rounded p-0.5 transition-colors hover:bg-white/70">
                <X className="h-3 w-3" />
            </button>
        </span>
    );
}

export default function PeriodicTrackingPage() {
    const navigate = useNavigate();
    const { hasPermission } = usePermissions();
    const getPermissionScope = useAuthStore((s) => s.getPermissionScope);
    const contextBranchId = useBranchContextStore((s) => s.branchId);
    const listKey = `periodic-tracking:${contextBranchId ?? 'all'}`;

    const canView = hasPermission(PERMISSION);
    const isGlobalView = getPermissionScope(PERMISSION) === 'GLOBAL';
    const geo = useGeoCascade({ branchId: isGlobalView ? contextBranchId : null, persistKey: listKey });

    const [rows, setRows] = useState<PeriodicTrackingRow[]>([]);
    const [total, setTotal] = useState(0);
    const [counts, setCounts] = useState<Record<PeriodicTrackingState, number> | null>(null);
    const [graceDays, setGraceDays] = useState(30);
    const [loading, setLoading] = useState(true);
    const [initialLoad, setInitialLoad] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    useScrollRestoration(listKey, !initialLoad);

    const [page, setPage] = useSessionState(`${listKey}:page`, 1);
    const [limit, setLimit] = useSessionState(`${listKey}:limit`, 25);
    const [sortKey, setSortKey] = useSessionState<string | null>(`${listKey}:sortKey`, null);
    const [sortDir, setSortDir] = useSessionState<'asc' | 'desc' | null>(`${listKey}:sortDir`, null);

    const [searchTerm, setSearchTerm] = useSessionState(`${listKey}:searchTerm`, '');
    const [debouncedSearch, setDebouncedSearch] = useState(searchTerm);
    const [filtersOpen, setFiltersOpen] = useSessionState(`${listKey}:filtersOpen`, false);
    const [filterState, setFilterState] = useSessionState<string>(`${listKey}:filterState`, 'all');
    const [filterGolden, setFilterGolden] = useSessionState(`${listKey}:filterGolden`, 'all');
    const [filterDeviceModel, setFilterDeviceModel] = useSessionState(`${listKey}:filterDeviceModel`, 'all');
    const [deviceModelOptions, setDeviceModelOptions] = useState<{ id: number; name: string }[]>([]);

    useDidUpdateEffect(() => {
        const t = setTimeout(() => { setDebouncedSearch(searchTerm); setPage(1); }, 300);
        return () => clearTimeout(t);
    }, [searchTerm]);

    useDidUpdateEffect(() => { setPage(1); }, [
        filterState, filterGolden, filterDeviceModel, contextBranchId,
        geo.gov, geo.region, geo.subarea, geo.hood,
    ]);

    useEffect(() => {
        api.deviceModels.list({ activeOnly: true })
            .then((list) => setDeviceModelOptions((list as any[]).map((m) => ({ id: m.id, name: deviceModelName(m) }))))
            .catch(() => setDeviceModelOptions([]));
    }, []);

    const buildParams = useCallback(() => {
        const useSort = sortDir != null && sortKey != null;
        return {
            branchId: isGlobalView ? contextBranchId : null,
            search: debouncedSearch,
            state: filterState,
            goldenWarranty: filterGolden,
            deviceModel: filterDeviceModel,
            geoIds: geo.geoIdsCsv || undefined,
            sortKey: useSort ? (SORT_KEY_MAP[sortKey!] ?? undefined) : undefined,
            sortDir: useSort ? sortDir! : undefined,
        };
    }, [isGlobalView, contextBranchId, debouncedSearch, filterState, filterGolden, filterDeviceModel, geo.geoIdsCsv, sortKey, sortDir]);

    const fetchRows = useCallback(async () => {
        const res = await api.installedDevices.listPeriodicTracking({ ...buildParams(), page, limit });
        setRows(res.items);
        setTotal(res.total);
        setCounts(res.counts);
        setGraceDays(res.graceDays);
        if (res.items.length === 0 && res.total > 0 && page > 1) setPage(Math.max(1, Math.ceil(res.total / limit)));
    }, [buildParams, page, limit]);

    const fetchAllFiltered = useCallback(() => collectAllPages<PeriodicTrackingRow>(async (exportPage, exportLimit) => {
        const res = await api.installedDevices.listPeriodicTracking({ ...buildParams(), page: exportPage, limit: exportLimit });
        return { items: res.items, total: res.total };
    }), [buildParams]);

    useEffect(() => {
        if (!canView) { setLoading(false); setInitialLoad(false); return; }
        let active = true;
        setLoading(true);
        fetchRows()
            .then(() => { if (active) setLoadError(null); })
            .catch((err) => { if (active) setLoadError(err?.message ?? 'تعذّر تحميل المتابعة'); })
            .finally(() => { if (active) { setLoading(false); setInitialLoad(false); } });
        return () => { active = false; };
    }, [canView, fetchRows]);

    const showBranchColumn = isGlobalView && contextBranchId == null;

    const clearAllFilters = () => {
        setSearchTerm(''); setFilterState('all'); setFilterGolden('all'); setFilterDeviceModel('all'); geo.reset();
    };

    type Chip = { key: string; label: string; value: string; onRemove: () => void };
    const filterChips: Chip[] = [];
    if (filterState !== 'all') filterChips.push({ key: 'state', label: 'حالة الدورية', value: STATE_CONFIG[filterState as PeriodicTrackingState]?.label ?? filterState, onRemove: () => setFilterState('all') });
    if (filterGolden !== 'all') filterChips.push({ key: 'golden', label: 'الكفالة الذهبية', value: filterGolden === 'yes' ? 'ذهبية' : 'بدون ذهبية', onRemove: () => setFilterGolden('all') });
    if (filterDeviceModel !== 'all') filterChips.push({ key: 'model', label: 'الموديل', value: deviceModelOptions.find((m) => String(m.id) === filterDeviceModel)?.name ?? filterDeviceModel, onRemove: () => setFilterDeviceModel('all') });
    if (geo.active) filterChips.push({ key: 'geo', label: 'الموقع', value: geo.chipLabel ?? '—', onRemove: geo.reset });

    const columns: ColumnDef<PeriodicTrackingRow>[] = [
        {
            key: 'deviceModelName', label: 'الجهاز', sortable: true,
            render: (r) => (
                <div>
                    <span className="text-sm font-semibold text-slate-800">{r.deviceModelName || '—'}</span>
                    {r.serialNumber && <span className="block text-xs text-slate-400 font-mono">{r.serialNumber}</span>}
                    {r.isGoldenWarranty && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600"><ShieldCheck className="w-3 h-3" />ذهبية</span>
                    )}
                </div>
            ),
        },
        {
            key: 'customerName', label: 'الزبون والموقع', sortable: true,
            render: (r) => (
                <div>
                    <span className="text-sm text-slate-700">{r.customerName || '—'}</span>
                    {r.installationGeoUnitName && (
                        <span className="flex items-center gap-1 text-xs text-slate-400"><MapPin className="w-3 h-3" />{r.installationGeoUnitName}</span>
                    )}
                </div>
            ),
        },
        ...(showBranchColumn ? [{
            key: 'branchName', label: 'الفرع',
            render: (r: PeriodicTrackingRow) => <span className="text-sm text-slate-600">{r.branchName || '—'}</span>,
        }] : []),
        {
            key: 'intervalDays', label: 'الفترة',
            render: (r) => <span className="text-sm text-slate-600">{r.intervalDays != null ? `${r.intervalDays} يوم` : '—'}</span>,
        },
        {
            key: 'originalDueDate', label: 'الدورية الحالية', sortable: true,
            render: (r) => r.currentTaskId ? (
                <div>
                    <button
                        type="button"
                        onClick={() => navigate(`/tasks/group/maintenance/${r.currentTaskId}`)}
                        className="text-sm font-bold text-sky-700 hover:underline"
                    >
                        #{r.currentTaskId}
                    </button>
                    <span className="block text-xs text-slate-500">الاستحقاق الأصلي: {formatDate(r.originalDueDate)}</span>
                    {r.currentTaskStatus && (
                        <span className="block text-[11px] text-slate-400">{labelOf(TASK_STATUS_LABEL, r.currentTaskStatus)}</span>
                    )}
                </div>
            ) : <span className="text-xs text-slate-400">—</span>,
        },
        {
            key: 'state', label: 'حالة الدورية', sortable: true,
            render: (r) => {
                const cfg = STATE_CONFIG[r.state];
                const detail = stateDetail(r, graceDays);
                return (
                    <div className="flex flex-col items-start gap-1">
                        <div className="flex flex-wrap items-center gap-1">
                            <span className={`px-2.5 py-1 rounded-full text-xs font-bold border ${cfg.badge}`}>{cfg.label}</span>
                            {r.deviceStatus === 'faulty' && r.currentTaskId != null && <FaultyDeviceFlag />}
                        </div>
                        {detail && <span className="text-[11px] text-slate-500">{detail}</span>}
                    </div>
                );
            },
        },
        {
            key: 'lastExecutedDate', label: 'آخر دورية منفذة', sortable: true,
            render: (r) => r.lastExecutedDate ? (
                <div>
                    <span className="text-sm text-slate-700">{formatDate(r.lastExecutedDate)}</span>
                    {r.lastExecutedState && (
                        <span className="block text-[11px] text-slate-500">
                            {EXECUTED_LABEL[r.lastExecutedState]}
                            {r.lastExecutedSource === 'backfill' && <span className="text-slate-400"> · تصنيف لاحق</span>}
                        </span>
                    )}
                </div>
            ) : <span className="text-xs text-slate-400">—</span>,
        },
        {
            key: 'executedWithin', label: 'المنفذة (حيادي / ضمن / خارج)',
            render: (r) => (
                <div className="flex items-center gap-1.5 text-xs font-bold" title="حيادي / ضمن الالتزام / خارج الالتزام">
                    <span className="min-w-[24px] text-center px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">{r.executedNeutral}</span>
                    <span className="min-w-[24px] text-center px-1.5 py-0.5 rounded bg-amber-50 text-amber-700">{r.executedWithin}</span>
                    <span className="min-w-[24px] text-center px-1.5 py-0.5 rounded bg-red-50 text-red-700">{r.executedOutside}</span>
                </div>
            ),
        },
    ];

    if (!canView) {
        return <div className="p-8 text-sm text-slate-500">لا تملك صلاحية عرض متابعة الصيانة الدورية.</div>;
    }

    if (initialLoad && loading) {
        return (
            <div className="flex items-center justify-center h-64">
                <Loader2 className="w-8 h-8 text-sky-500 animate-spin" />
            </div>
        );
    }

    return (
        <div className="p-8 space-y-6">
            {/* One card per state; clicking filters the table, clicking again clears it. */}
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                {STATE_ORDER.map((state) => {
                    const cfg = STATE_CONFIG[state];
                    const Icon = cfg.icon;
                    const selected = filterState === state;
                    return (
                        <button
                            key={state}
                            type="button"
                            onClick={() => setFilterState(selected ? 'all' : state)}
                            aria-pressed={selected}
                            className={`text-right rounded-2xl border p-4 transition-all ${cfg.card} ${selected ? 'ring-2 ring-offset-1 ring-sky-400 shadow-sm' : 'hover:shadow-sm'}`}
                        >
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-sm font-bold">{cfg.label}</span>
                                <Icon className="w-4 h-4 opacity-70" />
                            </div>
                            <div className="mt-2 text-2xl font-black">{(counts?.[state] ?? 0).toLocaleString('ar-SY')}</div>
                            <div className="mt-1 text-[11px] opacity-70">{cfg.hint}</div>
                        </button>
                    );
                })}
            </div>
            <p className="text-xs text-slate-500">
                فترة الالتزام الحالية: {graceDays} يوم قبل تاريخ الاستحقاق الأصلي و{graceDays} يوم بعده. تُضبط من إعدادات الصيانة الدورية.
            </p>

            <div className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center gap-3">
                    <div className="relative flex-1 min-w-[220px]">
                        <Search className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                        <input
                            type="text"
                            placeholder="بحث (موديل / رقم تسلسلي / زبون / رقم عقد)..."
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            className="w-full bg-slate-50 border border-slate-200 rounded-xl pr-10 pl-4 py-3 text-sm focus:border-sky-500 focus:outline-none transition-all focus:bg-white"
                        />
                    </div>
                    <button
                        onClick={() => setFiltersOpen((o) => !o)}
                        aria-expanded={filtersOpen}
                        className={`flex items-center gap-2 px-4 py-3 rounded-xl border text-sm font-bold transition-all ${filtersOpen || filterChips.length > 0 ? 'border-sky-200 bg-sky-50 text-sky-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}
                    >
                        <SlidersHorizontal className="w-4 h-4" /> الفلاتر
                        {filterChips.length > 0 && (
                            <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-sky-600 text-white text-[11px] font-black">{filterChips.length}</span>
                        )}
                        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${filtersOpen ? 'rotate-180' : ''}`} />
                    </button>
                    {(filterChips.length > 0 || searchTerm) && (
                        <button onClick={clearAllFilters} className="flex items-center gap-1 text-xs font-bold text-slate-500 hover:text-red-600 transition-colors">
                            <XCircle className="w-4 h-4" /> مسح الكل
                        </button>
                    )}
                </div>

                {filterChips.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                        {filterChips.map((chip) => (
                            <ActiveFilterChip key={chip.key} label={chip.label} value={chip.value} onRemove={chip.onRemove} />
                        ))}
                    </div>
                )}

                {filtersOpen && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 pt-3 border-t border-dashed border-slate-200">
                        <FilterField label="حالة الدورية">
                            <Select className="w-full" value={filterState} onChange={setFilterState} ariaLabel="حالة الدورية"
                                options={[{ value: 'all', label: 'كل الحالات' }, ...STATE_ORDER.map((s) => ({ value: s, label: STATE_CONFIG[s].label }))]} />
                        </FilterField>
                        <FilterField label="الكفالة الذهبية">
                            <Select className="w-full" value={filterGolden} onChange={setFilterGolden} ariaLabel="الكفالة الذهبية"
                                options={[{ value: 'all', label: 'الكل' }, { value: 'yes', label: 'ذهبية' }, { value: 'no', label: 'بدون ذهبية' }]} />
                        </FilterField>
                        {deviceModelOptions.length > 0 && (
                            <FilterField label="موديل الجهاز">
                                <Select className="w-full" value={filterDeviceModel} onChange={setFilterDeviceModel} ariaLabel="موديل الجهاز"
                                    options={[{ value: 'all', label: 'كل الموديلات' }, ...deviceModelOptions.map((m) => ({ value: String(m.id), label: m.name }))]} />
                            </FilterField>
                        )}
                        <GeoCascadeFields cascade={geo} />
                    </div>
                )}
            </div>

            {loadError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{loadError}</div>
            )}

            <div className={`transition-opacity ${loading ? 'opacity-60 pointer-events-none' : ''}`}>
                <SmartTable<PeriodicTrackingRow>
                    title="متابعة الصيانة الدورية"
                    icon={CalendarClock}
                    scopeIndicator={<BranchScopeIndicator />}
                    hideFilterBar={true}
                    data={rows}
                    columns={columns}
                    exportRows={fetchAllFiltered}
                    getId={(r) => r.id}
                    server={{
                        totalCount: total,
                        page,
                        itemsPerPage: limit,
                        onPageChange: setPage,
                        onItemsPerPageChange: (n) => { setLimit(n); setPage(1); },
                        sortKey,
                        sortDir,
                        onSortChange: (key, dir) => { setSortKey(key); setSortDir(dir); setPage(1); },
                    }}
                    actions={(r) => (
                        <button
                            onClick={() => navigate(`/installed-devices/${r.id}`)}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium transition-colors"
                        >
                            <Eye className="w-3.5 h-3.5" /><span>الجهاز</span>
                        </button>
                    )}
                    emptyIcon={CalendarClock}
                    emptyMessage="لا توجد أجهزة مطابقة"
                />
            </div>
        </div>
    );
}
