import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Loader2, Monitor, Filter, Wrench, DollarSign, RefreshCw, Gift, ShieldCheck, UserCheck, Unplug, PackageMinus, Undo2, ArrowLeftRight } from '../../components/ui/icons';
import { api } from '../../lib/api';
import { useBranchListScope } from '../../hooks/useBranchListScope';
import ClientCardPopup from '../../components/ClientCardPopup';
import Select from '../../components/ui/Select';
import DateField from '../../components/ui/DateField';
import PageHeader from '../../components/ui/PageHeader';
import SmartTable from '../../components/SmartTable';
import type { ColumnDef } from '../../components/SmartTable';
import {
  OPEN_TASK_STATUS_LABELS,
  OPEN_TASK_PHASE_LABELS,
  OPEN_TASK_PHASE_COLORS,
  OPEN_TASK_TYPE_LABELS,
  getTaskPhase,
  type OpenTaskStatus,
  type CustomerOwnership,
} from '@golden-crm/shared';
import { getExpectedDateStatus, getDueDateStatus } from '../../lib/taskDateStatus';
import { getGeoUnits, type GeoUnit } from '../../lib/geoUnitsCache';
import BranchScopeIndicator from '../../components/BranchScopeIndicator';
import InstallmentCurrencyBadge from '../../components/contracts/InstallmentCurrencyBadge';

// ============================================================
// TaskGroupPage — Unified tasks list for all 6 display_groups.
// Constitution: docs/constitution/templates/unified-task-template.md
//
// One table layout shared by every task group, with group-aware API wiring.
// ============================================================

type GroupKey =
  | 'device-demo'
  | 'maintenance'
  | 'collection'
  | 'after-sale-services'
  | 'gift-delivery'
  | 'warranty-services'
  | 'device-delivery'
  | 'device-installation'
  | 'device-activation'
  | 'device-disconnection'
  | 'device-retrieval'
  | 'device-return'
  | 'device-transfer'
  | 'my-customers';

type GroupConfig = {
  label: string;
  subtitle: string;
  taskTypes: string[];
  Icon: typeof Monitor;
  accentBg: string;
  accentRing: string;
  detailHref: string;
};

const GROUP_CONFIG: Record<GroupKey, GroupConfig> = {
  'device-demo': {
    label: 'مهام عرض الجهاز',
    subtitle: 'عرض جهاز فلتر مياه على زبون مرشَّح وتقديم عرض مالي',
    taskTypes: ['device_demo'],
    Icon: Monitor,
    accentBg: 'bg-indigo-500',
    accentRing: 'shadow-indigo-500/20',
    detailHref: '/tasks/group/device-demo',
  },
  'maintenance': {
    label: 'مهام الصيانة',
    subtitle: 'الصيانة الدورية والصيانة الطارئة للأجهزة المركّبة',
    taskTypes: ['periodic_maintenance', 'emergency_maintenance'],
    Icon: Wrench,
    accentBg: 'bg-amber-500',
    accentRing: 'shadow-amber-500/20',
    detailHref: '/tasks/group/maintenance',
  },
  'collection': {
    label: 'مهام تسديد الذمم',
    subtitle: 'تسديد الذمم المفتوحة المرتبطة بالأقساط ومصادرها',
    taskTypes: ['installment_collection'],
    Icon: DollarSign,
    accentBg: 'bg-emerald-500',
    accentRing: 'shadow-emerald-500/20',
    detailHref: '/tasks/group/collection',
  },
  'after-sale-services': {
    label: 'مهام خدمات ما بعد البيع',
    subtitle: 'الفحص والسحب والإرجاع والنقل',
    taskTypes: ['device_checkup', 'device_retrieval', 'device_return', 'device_transfer'],
    Icon: RefreshCw,
    accentBg: 'bg-sky-500',
    accentRing: 'shadow-sky-500/20',
    detailHref: '/tasks/group/after-sale-services',
  },
  'gift-delivery': {
    label: 'مهام تسليم الهدايا',
    subtitle: 'تسليم الهدايا للزبائن المؤهَّلين',
    taskTypes: ['gift_delivery'],
    Icon: Gift,
    accentBg: 'bg-rose-500',
    accentRing: 'shadow-rose-500/20',
    detailHref: '/tasks/group/gift-delivery',
  },
  'warranty-services': {
    label: 'مهام خدمات الكفالة',
    subtitle: 'عروض الكفالة الذهبية وتسليم بطاقاتها',
    taskTypes: ['golden_warranty_offer', 'golden_warranty_card_delivery'],
    Icon: ShieldCheck,
    accentBg: 'bg-violet-500',
    accentRing: 'shadow-violet-500/20',
    detailHref: '/tasks/group/warranty-services',
  },
  'device-delivery': {
    label: 'مهام تسليم الجهاز',
    subtitle: 'تسليم الأجهزة المباعة إلى الزبائن',
    taskTypes: ['device_delivery'],
    Icon: Gift,
    accentBg: 'bg-sky-500',
    accentRing: 'shadow-sky-500/20',
    detailHref: '/tasks/group/device-delivery',
  },
  'device-installation': {
    label: 'مهام تركيب الجهاز',
    subtitle: 'تركيب الأجهزة في مواقع الزبائن',
    taskTypes: ['device_installation'],
    Icon: Wrench,
    accentBg: 'bg-amber-500',
    accentRing: 'shadow-amber-500/20',
    detailHref: '/tasks/group/device-installation',
  },
  'device-activation': {
    label: 'مهام تشغيل الجهاز',
    subtitle: 'تشغيل الأجهزة المركّبة وتفعيلها',
    taskTypes: ['device_activation'],
    Icon: Monitor,
    accentBg: 'bg-indigo-500',
    accentRing: 'shadow-indigo-500/20',
    detailHref: '/tasks/group/device-activation',
  },
  'device-disconnection': {
    label: 'مهام فك الجهاز',
    subtitle: 'فك الجهاز أو إيقاف تشغيله في موقعه الحالي دون افتراض سحبه',
    taskTypes: ['device_disconnection'],
    Icon: Unplug,
    accentBg: 'bg-slate-600',
    accentRing: 'shadow-slate-500/20',
    detailHref: '/tasks/group/device-disconnection',
  },
  'device-retrieval': {
    label: 'مهام سحب الجهاز',
    subtitle: 'سحب الجهاز من موقع الزبون إلى الفرع',
    taskTypes: ['device_retrieval'],
    Icon: PackageMinus,
    accentBg: 'bg-orange-500',
    accentRing: 'shadow-orange-500/20',
    detailHref: '/tasks/group/device-retrieval',
  },
  'device-return': {
    label: 'مهام إرجاع الجهاز',
    subtitle: 'إرجاع الجهاز إلى الزبون بعد الصيانة',
    taskTypes: ['device_return'],
    Icon: Undo2,
    accentBg: 'bg-teal-600',
    accentRing: 'shadow-teal-500/20',
    detailHref: '/tasks/group/device-return',
  },
  'device-transfer': {
    label: 'مهام نقل الجهاز',
    subtitle: 'نقل الجهاز إلى عنوان أو زبون آخر',
    taskTypes: ['device_transfer'],
    Icon: ArrowLeftRight,
    accentBg: 'bg-cyan-600',
    accentRing: 'shadow-cyan-500/20',
    detailHref: '/tasks/group/device-transfer',
  },
  // ASSIGNED-scope aggregate (§7, مُسنَد): every task of customers the user
  // personally owns, regardless of type. Served by /open-tasks/my-customers;
  // row clicks route per-row by task type (see TASK_TYPE_DETAIL_HREF).
  'my-customers': {
    label: 'مهامي',
    subtitle: 'كل مهام الزبائن المملوكين لك شخصياً، من جميع الأنواع',
    taskTypes: [],
    Icon: UserCheck,
    accentBg: 'bg-teal-500',
    accentRing: 'shadow-teal-500/20',
    detailHref: '/tasks/group/maintenance',
  },
};

// Per-type detail route, derived from each group's taskTypes → detailHref. Lets
// the mixed-type "my customers" table route each row to the right detail page.
const TASK_TYPE_DETAIL_HREF: Record<string, string> = Object.values(GROUP_CONFIG)
  .reduce((acc, cfg) => {
    for (const t of cfg.taskTypes) acc[t] = cfg.detailHref;
    return acc;
  }, {} as Record<string, string>);

// ============================================================
// Display helpers for the unified task table.
// ============================================================

const PRIORITY_LABELS: Record<string, string> = {
  high: 'عالية',
  medium: 'متوسطة',
  low: 'منخفضة',
};

const PRIORITY_COLORS: Record<string, string> = {
  high: 'bg-rose-50 text-rose-700 border-rose-200',
  medium: 'bg-amber-50 text-amber-700 border-amber-200',
  low: 'bg-slate-100 text-slate-600 border-slate-200',
};

const TASK_STATUS_COLORS: Record<string, string> = {
  open: 'bg-sky-50 text-sky-700 border border-sky-200',
  needs_follow_up: 'bg-amber-50 text-amber-700 border border-amber-200',
  assigned: 'bg-violet-50 text-violet-700 border border-violet-200',
  in_scheduling: 'bg-blue-50 text-blue-700 border border-blue-200',
  scheduled: 'bg-emerald-50 text-emerald-700 border border-emerald-100',
  waiting_execution: 'bg-teal-50 text-teal-700 border border-teal-200',
  in_execution: 'bg-indigo-50 text-indigo-700 border border-indigo-200',
  ended: 'bg-cyan-50 text-cyan-700 border border-cyan-200',
  completed: 'bg-green-50 text-green-700 border border-green-100',
  closed: 'bg-slate-100 text-slate-700 border border-slate-200',
  cancelled: 'bg-slate-200 text-slate-600 border border-slate-300',
};

const VISIT_STATUS_LABELS: Record<string, string> = {
  scheduled: 'مجدول',
  in_progress: 'جارٍ',
  completed: 'مكتمل',
  not_completed: 'لم يكتمل',
  postponed_by_company: 'مؤجل (شركة)',
  postponed_by_customer: 'مؤجل (زبون)',
  cancelled: 'ملغى',
  needs_reschedule: 'يحتاج إعادة جدولة',
};

const VISIT_STATUS_COLORS: Record<string, string> = {
  scheduled: 'bg-emerald-50 text-emerald-700 border border-emerald-100',
  in_progress: 'bg-indigo-50 text-indigo-700 border border-indigo-200',
  completed: 'bg-green-50 text-green-700 border border-green-100',
  not_completed: 'bg-rose-50 text-rose-700 border border-rose-200',
  postponed_by_company: 'bg-amber-50 text-amber-700 border border-amber-200',
  postponed_by_customer: 'bg-amber-50 text-amber-700 border border-amber-200',
  cancelled: 'bg-slate-200 text-slate-600 border border-slate-300',
  needs_reschedule: 'bg-orange-50 text-orange-700 border border-orange-200',
};

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—';
  try {
    // Arabic month names with Western (latin) digits per operator preference.
    return new Date(dateStr).toLocaleDateString('ar', {
      year: 'numeric', month: 'short', day: 'numeric',
      numberingSystem: 'latn',
    } as Intl.DateTimeFormatOptions);
  } catch {
    return dateStr;
  }
}

// Client lifecycle classification — LEAD / FOP / OP.
// Mirrors the vocabulary used in ClientInfoCard and the candidate flows.
//   LEAD = اسم مرشح بلا نشاط فعلي بعد
//   FOP  = زبون محتمل (له زيارات لكن بلا عقد)
//   OP   = زبون فعلي (له عقد واحد على الأقل)
const CLIENT_CLASSIFICATION_LABELS: Record<string, { label: string; color: string }> = {
  LEAD: { label: 'LEAD', color: 'bg-sky-50 text-sky-700 border border-sky-200' },
  FOP:  { label: 'FOP',  color: 'bg-rose-50 text-rose-700 border border-rose-200' },
  OP:   { label: 'OP',   color: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
};

function ClientClassificationCell({ value }: { value?: string | null }) {
  const key = value && CLIENT_CLASSIFICATION_LABELS[value] ? value : 'LEAD';
  const entry = CLIENT_CLASSIFICATION_LABELS[key];
  return (
    <span className={`inline-flex w-fit items-center rounded-full px-2 py-0.5 text-xs font-bold ${entry.color}`}>
      {entry.label}
    </span>
  );
}

function compactText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
}

function parseGeoId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function buildCompactGeoAddress(geoUnitId: number | null, geoMap: Map<number, GeoUnit>): string {
  if (!geoUnitId) return '';
  const unit = geoMap.get(geoUnitId);
  if (!unit) return '';
  const parent = unit.parentId ? geoMap.get(unit.parentId) : null;
  if (parent) return `${parent.name} ← ${unit.name}`;
  return unit.name;
}

function buildGeoPathFromMap(geoUnitId: number | null, geoMap: Map<number, GeoUnit>): GeoUnit[] {
  if (!geoUnitId) return [];
  const path: GeoUnit[] = [];
  const visited = new Set<number>();
  let cursor = geoMap.get(geoUnitId);
  for (let i = 0; cursor && i < 10; i++) {
    if (visited.has(cursor.id)) break;
    visited.add(cursor.id);
    path.unshift(cursor);
    cursor = cursor.parentId ? geoMap.get(cursor.parentId) : undefined;
  }
  return path;
}

function resolveGeoDisplayPart(value: unknown, geoMap: Map<number, GeoUnit>): string {
  const geoId = parseGeoId(value);
  if (geoId) return geoMap.get(geoId)?.name ?? '';
  return compactText(value);
}

function buildCompactCustomerLocation(hierarchy: unknown[], geoMap: Map<number, GeoUnit>): string {
  let leafGeoId: number | null = null;
  for (let i = hierarchy.length - 1; i >= 0; i--) {
    const candidate = parseGeoId(hierarchy[i]);
    if (candidate && geoMap.has(candidate)) {
      leafGeoId = candidate;
      break;
    }
  }

  if (leafGeoId) {
    const pathNames = buildGeoPathFromMap(leafGeoId, geoMap).map((unit) => unit.name).filter(Boolean).slice(-2);
    if (pathNames.length > 0) return pathNames.join(' ← ');
  }

  return hierarchy
    .map((part) => resolveGeoDisplayPart(part, geoMap))
    .filter(Boolean)
    .slice(-2)
    .join(' ← ');
}

function getFullCustomerName(row: any): string {
  const structured = [row.clientFirstName, row.clientFatherName, row.clientLastName]
    .map(compactText)
    .filter(Boolean)
    .join(' ');
  return structured || row.clientSnapshot?.name || row.clientName || row.customerName || '—';
}

function getPrimaryMobile(row: any): string {
  return row.clientMobile || row.clientSnapshot?.mobile || row.customerMobile || '—';
}

function getLocation(row: any, geoMap: Map<number, GeoUnit>): string {
  const currentDeviceGeoId = parseGeoId(row.currentDeviceGeoUnitId);
  const currentDeviceGeoLabel = buildCompactGeoAddress(currentDeviceGeoId, geoMap);
  if (row.taskType === 'device_delivery') {
    return currentDeviceGeoLabel || '—';
  }
  if (row.taskType === 'device_installation') {
    return currentDeviceGeoLabel || '—';
  }
  if (row.taskType === 'device_activation') {
    return currentDeviceGeoLabel || '—';
  }
  if (row.taskType === 'device_disconnection') {
    return currentDeviceGeoLabel || '—';
  }
  const snap = row.clientSnapshot?.address;
  const hierarchy = snap
    ? [snap.governorate, snap.district, snap.subArea, snap.neighborhood]
    : [row.clientGovernorate, row.clientDistrict, row.clientNeighborhood];
  const location = buildCompactCustomerLocation(hierarchy, geoMap);
  // Most migrated clients carry no structured geo, only the legacy free-text
  // address — fall back to it like the clients list does.
  return location || compactDetailedAddress(row.clientDetailedAddress) || '—';
}

/** First segment of a free-text address, without the migration's "LEGACY:" tag. */
function compactDetailedAddress(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/^\s*LEGACY:\s*/i, '').split('|')[0].trim();
}

function fullDetailedAddress(row: any): string | undefined {
  const text = typeof row.clientDetailedAddress === 'string'
    ? row.clientDetailedAddress.replace(/^\s*LEGACY:\s*/i, '').trim()
    : '';
  return text || undefined;
}

function getTaskTypeLabel(taskType: string): string {
  const sharedLabel = (OPEN_TASK_TYPE_LABELS as Record<string, string>)[taskType];
  if (sharedLabel) return sharedLabel;
  switch (taskType) {
    case 'device_demo':
      return 'عرض جهاز';
    case 'device_delivery':
      return 'تسليم جهاز';
    case 'device_installation':
      return 'تركيب جهاز';
    case 'device_activation':
      return 'تشغيل جهاز';
    case 'device_disconnection':
      return 'فك جهاز';
    case 'emergency_maintenance':
      return 'صيانة طارئة';
    case 'periodic_maintenance':
      return 'صيانة دورية';
    case 'collection':
      return 'تحصيل';
    case 'gift_delivery':
      return 'تسليم هدية';
    case 'golden_warranty_offer':
      return 'عرض كفالة ذهبية';
    case 'golden_warranty_card_delivery':
      return 'تسليم كرت كفالة ذهبية';
    default:
      return taskType;
  }
}

function OwnershipCell({ ownership }: { ownership?: CustomerOwnership | null }) {
  const label = ownership?.ownerLabel || 'الشركة العامة';
  const isPersonal = (ownership?.ownerType ?? '').startsWith('personal');
  return (
    <span className={`inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-xs font-bold ${
      isPersonal
        ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
        : 'border-slate-200 bg-slate-50 text-slate-600'
    }`}>
      {label}
    </span>
  );
}

function getBranchLabel(row: any): string {
  return compactText(row.displayBranchName) || compactText(row.branchName) || compactText(row.clientBranchName) || compactText(row.taskBranchName) || '—';
}

function getCreatorLabel(row: any): string {
  return compactText(row.displayCreatedByName) || compactText(row.createdByName) || compactText(row.createdBy?.name) || compactText(row.createdBy?.username) || '—';
}

function getDateCounterReference(row: any): string | null {
  return row.taskStatus === 'completed' ? (row.completedAt ?? row.updatedAt ?? null) : null;
}

function getPeriodicSupersessionLabel(row: any): string | null {
  const reason = row.periodicSupersession?.reason;
  if (reason === 'superseded_within_emergency') return 'مُكتفى عنها بطارئة';
  if (reason === 'superseded_within_periodic') return 'مُكتفى عنها بدورية';
  return null;
}

// ============================================================
// Page component
// ============================================================

export default function TaskGroupPage() {
  const navigate = useNavigate();
  const { group = '' } = useParams<{ group: string }>();
  const config = GROUP_CONFIG[group as GroupKey];
  const { effectiveBranchId, needsBranchSelection } = useBranchListScope();

  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [visitStatusFilter, setVisitStatusFilter] = useState('');
  const [scheduledFilter, setScheduledFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [hideSnoozed, setHideSnoozed] = useState(false);
  const [hideFutureTasks, setHideFutureTasks] = useState(false);
  const [clientPopupId, setClientPopupId] = useState<number | null>(null);
  const [savingPriorityId, setSavingPriorityId] = useState<number | null>(null);
  const [geoUnits, setGeoUnits] = useState<GeoUnit[]>([]);

  useEffect(() => {
    getGeoUnits().then(setGeoUnits).catch(() => setGeoUnits([]));
  }, []);

  const handlePriorityChange = useCallback(async (rowId: number, newPriority: string) => {
    setSavingPriorityId(rowId);
    try {
      await api.openTasks.update(rowId, { priority: newPriority || null });
      setRows(prev => prev.map(r => r.id === rowId ? { ...r, priority: newPriority || null } : r));
    } catch {
      // silent — row stays unchanged on failure
    } finally {
      setSavingPriorityId(null);
    }
  }, []);

  const load = useCallback(async () => {
    if (!config) return;
    // Super-admins must pick a branch first; branch-scoped users load directly.
    if (needsBranchSelection) return;
    setLoading(true);
    setError(null);
    try {
      const params: {
        branchId?: number;
        status?: string;
        visitStatus?: string;
        scheduledDate?: string;
        scheduled?: 'yes' | 'no';
        hideSnoozed?: 'true';
        hideFutureTasks?: 'true';
      } = {
        ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(visitStatusFilter ? { visitStatus: visitStatusFilter } : {}),
        ...(dateFilter ? { scheduledDate: dateFilter } : {}),
        ...(scheduledFilter === 'yes' || scheduledFilter === 'no'
          ? { scheduled: scheduledFilter as 'yes' | 'no' }
          : {}),
        ...(hideSnoozed ? { hideSnoozed: 'true' } : {}),
        ...(hideFutureTasks ? { hideFutureTasks: 'true' } : {}),
      };
      if (group === 'my-customers') {
        setRows(await api.openTasks.listMyCustomers(params));
      } else if (group === 'device-demo') {
        setRows(await api.openTasks.listDeviceDemo(params));
      } else {
        // All other groups are served by the unified group endpoint, each gated
        // by its own table-view permission (migration 288).
        setRows(await api.openTasks.listByGroup(group, params));
      }
    } catch (err) {
      console.error('Failed to load task group rows:', err);
      const detail = err instanceof Error ? err.message : '';
      setError(detail ? `تعذر تحميل بيانات المهام: ${detail}` : 'تعذر تحميل بيانات المهام');
    } finally {
      setLoading(false);
    }
  }, [effectiveBranchId, needsBranchSelection, group, config, statusFilter, visitStatusFilter, dateFilter, scheduledFilter, hideSnoozed, hideFutureTasks]);

  useEffect(() => { load(); }, [load]);

  if (!config) {
    return (
      <div className="p-6" dir="rtl">
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">
          القسم <code className="font-mono">{group}</code> غير معرَّف.
        </div>
      </div>
    );
  }

  if (needsBranchSelection) {
    const Icon = config.Icon;
    return (
      <div className="p-8 text-center text-slate-500">
        <Icon className="w-12 h-12 mx-auto mb-4 text-slate-300" />
        <p className="text-lg">يرجى اختيار فرع لعرض {config.label}</p>
      </div>
    );
  }

  const Icon = config.Icon;
  // All groups are now served by the backend group endpoint (migration 288).
  const notWiredYet = false;
  const geoMap = new Map(geoUnits.map((unit) => [unit.id, unit]));

  // Columns mirror the original raw table 1:1 (design-only migration to <SmartTable>).
  const columns: ColumnDef<any>[] = [
    {
      key: 'id', label: 'معرف المهمة',
      render: (row) => <span className="text-slate-700 font-mono text-xs">#{row.id}</span>,
    },
    {
      key: 'taskType', label: 'نوع المهمة',
      render: (row) => (
        <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-bold text-slate-700">
          {getTaskTypeLabel(row.taskType)}
        </span>
      ),
    },
    // «مهام تسديد الذمم»: which currency the collected installment was fixed in (migr 493/497).
    ...(group === 'collection' ? [{
      key: 'installmentCurrency', label: 'عملة القسط',
      render: (row: any) => <InstallmentCurrencyBadge currency={row.installmentCurrency} compact />,
    } as ColumnDef<any>] : []),
    { key: 'branch', label: 'الفرع', render: (row) => <span className="text-slate-600">{getBranchLabel(row)}</span> },
    {
      key: 'name', label: 'اسم الزبون الكامل',
      render: (row) => {
        const name = getFullCustomerName(row);
        return row.clientId ? (
          <button
            onClick={(e) => { e.stopPropagation(); setClientPopupId(row.clientId); }}
            className="font-medium text-slate-800 hover:text-indigo-700 hover:underline transition-colors"
          >
            {name}
          </button>
        ) : (
          <span className="font-medium text-slate-800">{name}</span>
        );
      },
    },
    { key: 'classification', label: 'تصنيف الزبون', render: (row) => <ClientClassificationCell value={row.clientClassification} /> },
    { key: 'location', label: 'العنوان', render: (row) => <span className="text-slate-600 whitespace-nowrap" title={fullDetailedAddress(row)}>{getLocation(row, geoMap)}</span> },
    { key: 'mobile', label: 'رقم الموبايل الأساسي', render: (row) => <span className="text-slate-600" dir="ltr">{getPrimaryMobile(row)}</span> },
    { key: 'ownership', label: 'الملكية', render: (row) => <OwnershipCell ownership={row.ownership} /> },
    {
      key: 'phase', label: 'المرحلة',
      render: (row) => {
        const phase = (row.phase ?? getTaskPhase(row.taskStatus as OpenTaskStatus)) as keyof typeof OPEN_TASK_PHASE_LABELS;
        return (
          <span className={`inline-flex items-center px-2 py-0.5 rounded-lg text-xs font-bold border ${OPEN_TASK_PHASE_COLORS[phase]}`}>
            {OPEN_TASK_PHASE_LABELS[phase]}
          </span>
        );
      },
    },
    {
      key: 'status', label: 'الحالة',
      render: (row) => {
        const supersessionLabel = getPeriodicSupersessionLabel(row);
        return (
          <div className="flex flex-col items-start gap-1">
            <span className={`inline-flex items-center px-2 py-0.5 rounded-lg text-xs font-medium ${TASK_STATUS_COLORS[row.taskStatus] || 'bg-slate-100 text-slate-600'}`}>
              {(OPEN_TASK_STATUS_LABELS as Record<string, string>)[row.taskStatus] || row.taskStatus}
            </span>
            {supersessionLabel && (
              <span className="inline-flex items-center rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-bold text-emerald-700">
                {supersessionLabel}
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: 'priority', label: 'الأولوية',
      render: (row) => (
        <div onClick={(e) => e.stopPropagation()}>
          <Select
            value={row.priority || ''}
            onChange={(v) => handlePriorityChange(row.id, v)}
            disabled={savingPriorityId === row.id}
            size="sm"
            ariaLabel="الأولوية"
            options={[
              { value: '', label: '—' },
              { value: 'high', label: PRIORITY_LABELS.high },
              { value: 'medium', label: PRIORITY_LABELS.medium },
              { value: 'low', label: PRIORITY_LABELS.low },
            ]}
          />
        </div>
      ),
    },
    {
      key: 'dueDate', label: 'التاريخ المطلوب',
      render: (row) => {
        const s = getDueDateStatus(row.dueDate, getDateCounterReference(row));
        if (!s) return <span className="text-slate-300">—</span>;
        return (
          <div className="flex flex-col gap-1 items-start text-xs">
            <span className={s.textClass}>{formatDate(row.dueDate)}</span>
            <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-xs font-bold ${s.badgeClass}`}>{s.shortLabel}</span>
          </div>
        );
      },
    },
    {
      key: 'expectedDate', label: 'التاريخ المتوقع',
      render: (row) => {
        if (!row.expectedDate) return <span className="text-slate-300">—</span>;
        const s = getExpectedDateStatus(row.expectedDate, getDateCounterReference(row));
        if (!s) return <span className="text-slate-600 text-xs">{formatDate(row.expectedDate)}</span>;
        return (
          <div className="flex flex-col gap-1 items-start text-xs">
            <span className={s.textClass}>{formatDate(row.expectedDate)}</span>
            <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-xs font-bold ${s.badgeClass}`}>{s.shortLabel}</span>
          </div>
        );
      },
    },
    { key: 'scheduledDate', label: 'تاريخ الزيارة', render: (row) => <span className="text-slate-600">{formatDate(row.scheduledDate)}</span> },
    {
      key: 'visitStatus', label: 'حالة الزيارة',
      render: (row) => row.visitStatus ? (
        <span className={`inline-flex items-center px-2 py-0.5 rounded-lg text-xs font-medium ${VISIT_STATUS_COLORS[row.visitStatus] || 'bg-slate-100 text-slate-600'}`}>
          {VISIT_STATUS_LABELS[row.visitStatus] || row.visitStatus}
        </span>
      ) : (
        <span className="text-slate-400 text-xs">—</span>
      ),
    },
    {
      key: 'latestResult', label: 'نتيجة الزيارة',
      render: (row) => row.latestResult
        ? <span className="font-mono text-slate-600 text-xs">{row.latestResult}</span>
        : <span className="text-slate-400 text-xs">—</span>,
    },
    { key: 'creator', label: 'منشئ المهمة', render: (row) => <span className="text-slate-600">{getCreatorLabel(row)}</span> },
    { key: 'createdAt', label: 'تاريخ الإنشاء', render: (row) => <span className="text-slate-500 text-xs">{formatDate(row.createdAt)}</span> },
  ];

  // Every task group (incl. warranty-services: offers + VIP-card delivery) renders
  // as a single unified table.
  const tableGroups: Array<{ key: string; heading: string | null; rows: any[] }> =
    [{ key: 'all', heading: null, rows }];

  return (
    <div className="p-6 space-y-6" dir="rtl">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-4">
        <PageHeader
          title={config.label}
          subtitle={config.subtitle}
          icon={
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shadow-lg ${config.accentBg} ${config.accentRing}`}>
              <Icon className="w-5 h-5 text-white" />
            </div>
          }
        >
          <BranchScopeIndicator />
        </PageHeader>

        {/* Filters */}
        <div className="flex items-center gap-2 flex-wrap">
          <Filter className="w-4 h-4 text-slate-400 flex-shrink-0" />

          <Select
            value={statusFilter}
            onChange={(v) => setStatusFilter(v)}
            ariaLabel="حالة المهمة"
            options={[
              { value: '', label: 'كل حالات المهمة' },
              ...Object.entries(OPEN_TASK_STATUS_LABELS).map(([key, label]) => ({ value: key, label: String(label) })),
            ]}
          />

          <Select
            value={visitStatusFilter}
            onChange={(v) => setVisitStatusFilter(v)}
            ariaLabel="حالة الزيارة"
            options={[
              { value: '', label: 'كل حالات الزيارة' },
              ...Object.entries(VISIT_STATUS_LABELS).map(([key, label]) => ({ value: key, label })),
            ]}
          />

          <Select
            value={scheduledFilter}
            onChange={(v) => setScheduledFilter(v)}
            ariaLabel="مجدول / غير مجدول"
            options={[
              { value: '', label: 'مجدول / غير مجدول' },
              { value: 'yes', label: 'مجدول فقط' },
              { value: 'no', label: 'غير مجدول' },
            ]}
          />

          <DateField
            value={dateFilter}
            onChange={setDateFilter}
            className="h-[39px] w-40 border border-slate-200 rounded-lg pl-3 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-300"
          />

          <label className="inline-flex items-center gap-2 px-3 h-[39px] bg-white border border-slate-200 rounded-lg cursor-pointer text-sm text-slate-700">
            <input
              type="checkbox"
              checked={hideSnoozed}
              onChange={(e) => setHideSnoozed(e.target.checked)}
              className="accent-indigo-600"
            />
            <span title="المهام التي حدد لها التلمارك موعداً متوقعاً في المستقبل">إخفاء المؤجلة</span>
          </label>

          <label className="inline-flex items-center gap-2 px-3 h-[39px] bg-white border border-slate-200 rounded-lg cursor-pointer text-sm text-slate-700">
            <input
              type="checkbox"
              checked={hideFutureTasks}
              onChange={(e) => setHideFutureTasks(e.target.checked)}
              className="accent-indigo-600"
            />
            <span title="استثناء المهام اللاحقة من حساب الحمل — D13">إخفاء اللاحقة</span>
          </label>
        </div>
      </div>

      {/* Banner for groups still pending unification */}
      {notWiredYet && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          هذا القسم يستخدم نفس هيكل جدول مهام عرض الجهاز كأساس. مصدر البيانات لهذه الأنواع
          (<span className="font-mono">{config.taskTypes.join(', ')}</span>) سيُوحَّد في الخطوة التالية بعد الاتفاق على الأعمدة والفلاتر.
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {/* Loading */}
      {loading && (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-500" />
          <span className="mr-3 text-slate-600">جارٍ التحميل...</span>
        </div>
      )}

      {/* Empty */}
      {!loading && !error && rows.length === 0 && (
        <div className="text-center py-16 text-slate-400">
          <Icon className="w-16 h-16 mx-auto mb-4 opacity-30" />
          <p className="text-lg">لا توجد مهام</p>
          {!notWiredYet && (
            <p className="text-sm">سيتم إنشاء المهام تلقائيًا عند حجز موعد تسويقي من نوع عرض الجهاز</p>
          )}
        </div>
      )}

      {/* Single unified table per group (warranty-services offers + card-delivery combined) */}
      {!loading && rows.length > 0 && tableGroups.map((g) => (
        <SmartTable<any>
          key={g.key}
          title={g.heading ?? 'قائمة المهام'}
          icon={Icon}
          data={g.rows}
          columns={columns}
          getId={(row) => row.id}
          hideFilterBar
          tableMinWidth={2200}
          emptyIcon={Icon}
          emptyMessage="لا توجد مهام"
          onRowClick={(row) => navigate(`${(group === 'my-customers' ? (TASK_TYPE_DETAIL_HREF[row.taskType] ?? config.detailHref) : config.detailHref)}/${row.id}`)}
        />
      ))}

      {clientPopupId !== null && (
        <ClientCardPopup
          clientId={clientPopupId}
          onClose={() => setClientPopupId(null)}
        />
      )}
    </div>
  );
}
