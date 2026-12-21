import { useContactRead } from '../../lib/contactRead';
// Plan §1: clean table of every device belonging to a customer.
// Each row is a link to /installed-devices/:id (the standalone device page).
//
// The status filter (chips) defaults to "all except discarded" so deactivated
// drafts don't pollute the operational view (DEC-CT-01).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, Cpu, ExternalLink, Plus } from '../../components/ui/icons';

import { api } from '../../lib/api';
import SmartTable, { type ColumnDef } from '../../components/SmartTable';
import { DeviceStatusBadge } from '../../components/devices/DeviceStatusBadge';
import { WarrantyStatusBadge } from '../../components/devices/WarrantyStatusBadge';
import { PossessionHolderChip } from '../../components/devices/PossessionHolderChip';
import { PeriodicCommitmentCell } from '../../components/devices/PeriodicCommitmentBadge';
import ExternalDeviceRegistration from '../../components/devices/ExternalDeviceRegistration';
import { usePermissions } from '../../hooks/usePermissions';
import type { DevicePossessionEntry } from '@golden-crm/shared';

interface Props {
  client: { id: number; branchId?: number | null; name?: string | null; customerName?: string | null; fullName?: string | null };
}

interface Filter {
  key: string;
  label: string;
  test: (status: string) => boolean;
}

const FILTERS: Filter[] = [
  { key: 'all',         label: 'الكل',         test: () => true },
  { key: 'active',      label: 'نشطة',         test: s => s === 'active' },
  { key: 'delivery_suspended', label: 'معلّقة', test: s => s === 'delivery_suspended' },
  { key: 'in_workshop', label: 'في الورشة',    test: s => s === 'in_workshop' },
  { key: 'retrieved',   label: 'مستردة',       test: s => s === 'retrieved' },
  { key: 'out_of_service', label: 'خارج الخدمة', test: s => s === 'out_of_service' },
];

function fmt(d?: string | null) {
  if (!d) return '—';
  try { return new Date(d).toLocaleDateString('ar-SY'); } catch { return d; }
}

interface DeviceRow {
  device: any;
  current: DevicePossessionEntry | null;
  warranty: any | null;
}

export function DevicesTab({ client }: Props) {
  const contact = useContactRead();
  const navigate = useNavigate();
  const { hasPermission } = usePermissions();
  const canRegister = !contact && hasPermission('installed_devices.create_external');
  const canViewPossession = !contact && hasPermission('installed_devices.possession.view');
  const canViewPeriodicTracking = hasPermission('installed_devices.periodic_tracking.view');
  const [rows, setRows] = useState<DeviceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeFilter, setActiveFilter] = useState<string>('all');
  const [externalModalOpen, setExternalModalOpen] = useState(false);
  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const devices: any[] = await api.installedDevices.list({ customerId: client.id }, contact);

      // For each device fan-out small detail fetches (current holder + primary
      // warranty). Bounded by the number of devices a single customer has —
      // typically 1-3 — so an N+1 here is acceptable for now. A bulk endpoint
      // is noted as out-of-scope in the plan.
      const enriched = await Promise.all(devices.map(async (d) => {
        const [currentR, warrantiesR] = await Promise.allSettled([
          canViewPossession ? api.devicePossession.current(d.id) : Promise.resolve(null),
          contact ? Promise.resolve([]) : api.deviceWarranties.list(d.id),
        ]);
        const current = currentR.status === 'fulfilled' ? currentR.value : null;
        const warrantyList = warrantiesR.status === 'fulfilled' ? warrantiesR.value : [];
        const warranty =
          warrantyList.find((w: any) => w.warrantyType === 'contract')
          ?? warrantyList.find((w: any) => w.status === 'active')
          ?? warrantyList[0]
          ?? null;
        return { device: d, current, warranty };
      }));
      setRows(enriched);
    } catch (err) {
      console.error('[DevicesTab] fetch failed:', err);
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [canViewPossession, client.id, contact]);

  useEffect(() => { fetchData(); }, [fetchData]);

  const registration = externalModalOpen && canRegister && (
    <ExternalDeviceRegistration
      key={client.id}
      customerId={client.id}
      devices={rows.map(row => row.device)}
      onClose={() => setExternalModalOpen(false)}
      onSaved={() => { setExternalModalOpen(false); void fetchData(); }}
    />
  );

  const filtered = useMemo(() => {
    const f = FILTERS.find(x => x.key === activeFilter) ?? FILTERS[0];
    return rows.filter(r => f.test(r.device.status));
  }, [rows, activeFilter]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-slate-500">
        <Loader2 className="w-8 h-8 animate-spin text-sky-500 mb-4" />
        <p className="text-sm font-bold">جاري تحميل الأجهزة...</p>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-100 p-16 text-center flex flex-col items-center justify-center shadow-sm">
        <Cpu className="w-12 h-12 text-slate-300 mb-4" />
        <h4 className="text-base text-slate-600 font-black mb-2">لا توجد أجهزة مسجلة</h4>
        <p className="text-xs text-slate-400 font-bold max-w-md">
          لم يقم هذا الزبون بشراء أي جهاز بعد، أو لم تُسلَّم الأجهزة الخاصة به.
        </p>
        {canRegister && (<button
          type="button"
          onClick={() => { setExternalModalOpen(true); }}
          className="mt-6 inline-flex items-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-sm font-bold text-white hover:bg-sky-500"
        >
          <Plus className="h-4 w-4" />
          إضافة جهاز خارجي
        </button>)}
        {registration}
      </div>
    );
  }

  // Columns mirror the original raw table 1:1 (design-only migration to <SmartTable>).
  const columns: ColumnDef<DeviceRow>[] = [
    { key: 'model', label: 'الموديل', render: ({ device }) => <span className="text-sm font-bold text-slate-800">{device.deviceModelName}</span> },
    { key: 'serial', label: 'الرقم التسلسلي', render: ({ device }) => <span className="font-mono text-sm text-slate-600">{device.serialNumber || '—'}</span> },
    { key: 'status', label: 'الحالة', render: ({ device }) => <DeviceStatusBadge status={device.status} /> },
    {
      key: 'warranty', label: 'الكفالة',
      render: ({ warranty }) => <WarrantyStatusBadge status={warranty?.status} cancellationReason={warranty?.cancellationReason} endDate={warranty?.endDate} />,
    },
    // DEC-031: the commitment state of the device's current periodic (same cell
    // as the installed-devices table); the server leaves it out where the user
    // may not see the tracking on the device's branch.
    ...(canViewPeriodicTracking ? [{
      key: 'periodicCommitment',
      label: 'حالة الدورية',
      render: ({ device }: DeviceRow) => device.periodicCommitment
        ? <PeriodicCommitmentCell label={device.periodicCommitment} />
        : <span className="text-sm text-slate-400">—</span>,
    } as ColumnDef<DeviceRow>] : []),
    ...(canViewPossession ? [{
      key: 'holder',
      label: 'الحائز الحالي',
      render: ({ current }: DeviceRow) => <PossessionHolderChip holderType={current?.holderType} holderName={current?.holderName} reason={current?.reason} />,
    } as ColumnDef<DeviceRow>] : []),
    {
      key: 'contract', label: 'رقم العقد',
      render: ({ device }) => (
        <div>
          <span className={`mb-1 inline-flex rounded-full px-2 py-0.5 text-xs font-bold ${device.deviceSource === 'external' ? 'bg-amber-50 text-amber-700' : 'bg-sky-50 text-sky-700'}`}>
            {device.deviceSource === 'external' ? 'خارجي' : 'من عقد'}
          </span>
          <br />
          {device.contractNumber ? (
            <a onClick={(e) => e.stopPropagation()} href={`/contracts/${device.contractId}`} className="font-mono text-sm text-sky-600 hover:underline">
              #{device.contractNumber}
            </a>
          ) : <span className="text-sm text-slate-500">—</span>}
        </div>
      ),
    },
    { key: 'installedAt', label: 'تاريخ التركيب', render: ({ device }) => <span className="text-sm text-slate-600">{fmt(device.installationDate || device.deliveryDate)}</span> },
    {
      key: 'action', label: 'الإجراء',
      render: () => <span className="inline-flex items-center gap-1 text-sm text-sky-600 font-bold">فتح <ExternalLink className="w-3 h-3" /></span>,
    },
  ];

  return (
    <div className="space-y-4 max-w-7xl">
      <div className="flex items-center justify-end gap-1 flex-wrap">
        {canRegister && (<button
          type="button"
          onClick={() => { setExternalModalOpen(true); }}
          className="ml-2 inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-sky-500"
        >
          <Plus className="h-3.5 w-3.5" />
          جهاز خارجي
        </button>)}
        {FILTERS.map(f => (
          <button
            key={f.key}
            onClick={() => setActiveFilter(f.key)}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors ${
              activeFilter === f.key
                ? 'bg-sky-600 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <SmartTable<DeviceRow>
        title="أجهزة الزبون"
        icon={Cpu}
        data={filtered}
        columns={columns}
        getId={({ device }) => device.id}
        onRowClick={({ device }) => navigate(`/installed-devices/${device.id}`)}
        hideFilterBar
        tableMinWidth={1100}
        emptyIcon={Cpu}
        emptyMessage="لا أجهزة تطابق الفلتر الحالي."
      />
      {registration}
    </div>
  );
}

export default DevicesTab;
