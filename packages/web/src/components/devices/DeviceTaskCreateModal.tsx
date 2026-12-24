// The form that creates one task on a device. The type is already chosen on the
// device page; the form shows only the fields that type needs.
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle } from '../ui/icons';
import { api } from '../../lib/api';
import Button from '../ui/Button';
import DateField from '../ui/DateField';
import Modal from '../ui/Modal';
import Select from '../ui/Select';
import ClientSearchPicker, { type PickedClient } from '../ClientSearchPicker';
import { deepestGeoId, formatGeoUnitLastLevels, type GeoSelection } from '../GeoSmartSearch';
import { DeviceLocationFields } from './DeviceLocationFields';
import { deviceStatusLabel } from './DeviceStatusBadge';
import {
  DEVICE_TASK_CONFIG, creationOptionsFor, normalizeCreationReasons,
  type CreationReasonOption, type DeviceTaskType,
} from '../../lib/deviceTaskCreation';

type Priority = 'high' | 'medium' | 'low';
type RetrievalPurpose = 'maintenance' | 'replacement';
type TransferKind = 'same_customer_new_address' | 'another_customer';

const PRIORITIES: Array<{ value: Priority; label: string }> = [
  { value: 'high', label: 'عالية' },
  { value: 'medium', label: 'متوسطة' },
  { value: 'low', label: 'منخفضة' },
];

const INPUT = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm';
const NO_GEO: GeoSelection = { govId: '', regionId: '', subId: '', neighborhoodId: '' };

const isoDay = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().split('T')[0];

/** Reasons of one reference list; null while loading. */
function useCreationReasons(type: DeviceTaskType) {
  const { reasonList, fallbackReasons } = DEVICE_TASK_CONFIG[type];
  const [items, setItems] = useState<CreationReasonOption[] | null>(reasonList ? null : []);
  useEffect(() => {
    if (!reasonList) return;
    let active = true;
    api.systemLists.getItemsByCode(reasonList)
      .then((rows: any) => { if (active) setItems(normalizeCreationReasons(rows)); })
      .catch(() => { if (active) setItems(fallbackReasons); });
    return () => { active = false; };
  }, [reasonList, fallbackReasons]);
  return items;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-bold text-slate-500">{label}</span>
      {children}
    </label>
  );
}

interface Props {
  type: DeviceTaskType;
  device: any;
  onClose: () => void;
  onCreated: (taskId: number | null) => void;
}

export function DeviceTaskCreateModal({ type, device, onClose, onCreated }: Props) {
  const config = DEVICE_TASK_CONFIG[type];
  const isInstallation = type === 'device_installation';
  const isActivation = type === 'device_activation';
  const isTransfer = type === 'device_transfer';
  const isRetrieval = type === 'device_retrieval';
  const isPeriodic = type === 'periodic_maintenance';

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState(() => isoDay(isActivation ? 3 : 0));
  const [expectedDate, setExpectedDate] = useState(() => isoDay());
  const [priority, setPriority] = useState<Priority>('medium');
  const [notes, setNotes] = useState('');
  const [reasonValue, setReasonValue] = useState('');
  const [intervalMonths, setIntervalMonths] = useState('');
  const [retrievalPurpose, setRetrievalPurpose] = useState<RetrievalPurpose>('maintenance');
  const [transferKind, setTransferKind] = useState<TransferKind>('same_customer_new_address');
  const [targetClient, setTargetClient] = useState<PickedClient | null>(null);

  // Installation starts from the device's saved place; a transfer from an empty one.
  const savedAddress = String(device?.installationAddressText ?? '').trim();
  const hasSavedPlace = Number(device?.installationGeoUnitId) > 0 && savedAddress !== '';
  const [editPlace, setEditPlace] = useState(isTransfer || (isInstallation && !hasSavedPlace));
  const [geoUnits, setGeoUnits] = useState<any[]>([]);
  const [geoSelection, setGeoSelection] = useState<GeoSelection>(() => (
    isInstallation && device?.installationGeoUnitId
      ? { ...NO_GEO, neighborhoodId: String(device.installationGeoUnitId) }
      : NO_GEO
  ));
  const [addressText, setAddressText] = useState(isInstallation ? savedAddress : '');
  const [mapPosition, setMapPosition] = useState<[number, number] | null>(
    isInstallation && device?.installationLat && device?.installationLng
      ? [Number(device.installationLat), Number(device.installationLng)]
      : null,
  );
  const needsPlace = isInstallation || isTransfer;
  useEffect(() => {
    if (!needsPlace) return;
    let active = true;
    api.geoUnits.list()
      .then((rows: any) => { if (active) setGeoUnits(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (active) setGeoUnits([]); });
    return () => { active = false; };
  }, [needsPlace]);
  const activeGeoUnits = useMemo(() => geoUnits.filter(unit => unit?.status !== 'inactive'), [geoUnits]);

  const reasons = useCreationReasons(type);
  // The stored reason code the purpose implies; also narrows the reasons shown.
  const purposeCode = type === 'device_delivery' ? (device?.contractId ? 'sale_delivery' : 'manual_delivery')
    : isRetrieval ? (retrievalPurpose === 'maintenance' ? 'device_retrieval_maintenance' : 'device_retrieval_replacement')
      : isTransfer ? (transferKind === 'another_customer' ? 'device_transfer_another_customer' : 'device_transfer_same_customer_new_address')
        : null;
  const reasonOptions = creationOptionsFor(purposeCode, reasons ?? []);
  const selectedReason = reasonOptions.find(item => item.value === reasonValue) ?? reasonOptions[0] ?? null;

  function validate(): string | null {
    if (!dueDate) return isPeriodic ? 'تاريخ الاستحقاق مطلوب' : isActivation ? 'التاريخ المطلوب مطلوب' : 'تاريخ المهمة مطلوب';
    if (isActivation && !expectedDate) return 'موعد التنفيذ مطلوب';
    if (isActivation && !savedAddress) return 'لا يمكن إنشاء مهمة تشغيل قبل اكتمال عنوان تركيب الجهاز.';
    if (isRetrieval && !device?.branchId) return 'الجهاز غير مرتبط بفرع، فلا يمكن إنشاء مهمة سحب';
    if (isTransfer && transferKind === 'another_customer' && !targetClient) return 'اختر الزبون الجديد';
    if (needsPlace && !deepestGeoId(geoSelection)) return 'اختر الناحية أو الحي';
    if (needsPlace && !addressText.trim()) return 'العنوان التفصيلي مطلوب';
    if (config.reasonList && !selectedReason) {
      return reasons === null
        ? 'جارٍ تحميل أسباب الإنشاء، حاول بعد لحظة'
        : 'لا يوجد سبب فعّال لإنشاء هذه المهمة. فعّل سبباً واحداً على الأقل من القوائم المرجعية.';
    }
    return null;
  }

  function create(): Promise<any> {
    const cleanNotes = notes.trim() || null;
    if (isPeriodic) {
      return api.installedDevices.createPeriodicMaintenance(device.id, {
        dueDate,
        manualReason: selectedReason?.value ?? '',
        intervalMonths: intervalMonths ? Number(intervalMonths) : null,
        notes: cleanNotes,
      });
    }
    const systemReason = selectedReason?.systemReason;
    const base = {
      clientId: device.customerId,
      branchId: device.branchId,
      installedDeviceId: device.id,
      taskType: type,
      dueDate,
      priority,
      notes: cleanNotes,
      creationReason: selectedReason?.value,
    };
    const deliveryAddress = device?.installationAddressText || undefined;
    const geoUnitId = Number(deepestGeoId(geoSelection));
    const address = addressText.trim();
    const contractId = device.contractId;

    switch (type) {
      case 'device_delivery':
        return api.openTasks.create({ ...base, taskFamily: 'delivery', reason: systemReason || purposeCode, contractId, deliveryAddress });
      case 'device_installation':
        return api.openTasks.create({
          ...base, taskFamily: 'delivery', reason: systemReason || 'other', contractId,
          deliveryAddress: [formatGeoUnitLastLevels(activeGeoUnits, geoUnitId), address].filter(Boolean).join('، '),
          installationGeoUnitId: geoUnitId,
          installationAddressText: address,
          installationLat: mapPosition?.[0] ?? null,
          installationLng: mapPosition?.[1] ?? null,
        });
      case 'device_activation':
        return api.openTasks.create({ ...base, taskFamily: 'delivery', reason: 'other', contractId, deliveryAddress, expectedDate });
      case 'device_disconnection':
        return api.openTasks.create({ ...base, taskFamily: 'service', reason: systemReason || 'customer_request', contractId, deliveryAddress });
      case 'device_retrieval':
        // Service branch = the device's own branch (enforced by the server too).
        return api.openTasks.create({
          ...base, taskFamily: 'service', reason: purposeCode, contractId,
          serviceBranchId: Number(device.branchId), retrievalPurpose,
        });
      case 'device_return':
        return api.openTasks.create({ ...base, taskFamily: 'service', reason: systemReason || 'device_return_after_maintenance', contractId });
      case 'device_checkup':
        return api.openTasks.create({ ...base, taskFamily: 'service', reason: systemReason || 'device_checkup', contractId });
      case 'device_transfer':
        return api.openTasks.create({
          ...base, taskFamily: 'service', reason: systemReason || purposeCode,
          transferKind,
          targetClientId: transferKind === 'another_customer' ? targetClient?.id ?? null : null,
          plannedTransferGeoUnitId: geoUnitId,
          plannedTransferAddressText: address,
          plannedTransferLat: mapPosition?.[0] ?? null,
          plannedTransferLng: mapPosition?.[1] ?? null,
        });
      default:
        return api.openTasks.create({ ...base, taskFamily: 'service', reason: 'service_request', contractId });
    }
  }

  async function submit() {
    const problem = validate();
    setError(problem);
    if (problem) return;
    setBusy(true);
    try {
      const result = await create();
      onCreated(Number(result?.id ?? result?.taskId) || null);
    } catch (err: any) {
      setError(err?.message || `تعذر إنشاء مهمة ${config.name}`);
      setBusy(false);
    }
  }

  const close = () => { if (!busy) onClose(); };

  return (
    <Modal
      isOpen
      onClose={close}
      closeOnBackdrop={false}
      size={needsPlace ? '2xl' : 'xl'}
      title={`مهمة ${config.name} جديدة`}
      subtitle={[device?.deviceModelName || `جهاز #${device?.id}`, device?.serialNumber, deviceStatusLabel(device?.status)].filter(Boolean).join(' · ')}
      footer={(
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>إلغاء</Button>
          <Button onClick={submit} loading={busy}>إنشاء المهمة</Button>
        </>
      )}
    >
      <div className="space-y-4 px-5 py-4">
        {error && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
            <AlertTriangle className="h-4 w-4 shrink-0" /> {error}
          </div>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          {isRetrieval && (
            <Field label="غرض السحب">
              <Select<RetrievalPurpose>
                value={retrievalPurpose} onChange={setRetrievalPurpose} ariaLabel="غرض السحب" className="w-full"
                options={[
                  { value: 'maintenance', label: 'صيانة داخل فرع الشركة' },
                  { value: 'replacement', label: 'تبديل الجهاز بجهاز آخر' },
                ]}
              />
            </Field>
          )}
          {isTransfer && (
            <Field label="نوع النقل">
              <Select<TransferKind>
                value={transferKind} onChange={setTransferKind} ariaLabel="نوع النقل" className="w-full"
                options={[
                  { value: 'same_customer_new_address', label: 'إلى عنوان جديد لنفس الزبون' },
                  { value: 'another_customer', label: 'إلى زبون آخر' },
                ]}
              />
            </Field>
          )}
          {isTransfer && transferKind === 'another_customer' && (
            <div className="space-y-1.5">
              <span className="text-xs font-bold text-slate-500">الزبون الجديد</span>
              <ClientSearchPicker value={targetClient} onChange={setTargetClient} excludeIds={device?.customerId ? [Number(device.customerId)] : []} />
            </div>
          )}
          {config.reasonList && (
            <Field label="سبب الإنشاء">
              <Select<string>
                value={selectedReason?.value ?? ''} onChange={setReasonValue} ariaLabel="سبب الإنشاء" className="w-full"
                options={reasonOptions.map(item => ({ value: item.value, label: item.label }))}
              />
            </Field>
          )}
          {isActivation && (
            <Field label="موعد التنفيذ">
              <DateField value={expectedDate} onChange={setExpectedDate} className={INPUT} />
            </Field>
          )}
          <Field label={isPeriodic ? 'تاريخ الاستحقاق' : isActivation ? 'التاريخ المطلوب' : 'تاريخ المهمة'}>
            <DateField value={dueDate} onChange={setDueDate} className={INPUT} />
          </Field>
          {isPeriodic ? (
            <Field label="فترة مخصصة بالأشهر (اختياري)">
              <input
                type="number" min={1} value={intervalMonths} onChange={e => setIntervalMonths(e.target.value)}
                placeholder="حسب العقد أو اتفاق الخدمة" className={INPUT}
              />
            </Field>
          ) : (
            <Field label="الأولوية">
              <Select<Priority> value={priority} onChange={setPriority} ariaLabel="الأولوية" className="w-full" options={PRIORITIES} />
            </Field>
          )}
        </div>

        {isInstallation && !editPlace && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-500">موقع التركيب</div>
              <div className="mt-0.5 text-sm text-slate-800">{savedAddress}</div>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setEditPlace(true)}>تغيير</Button>
          </div>
        )}
        {needsPlace && editPlace && (
          <div className="space-y-3 rounded-lg border border-slate-200 p-3">
            <DeviceLocationFields
              label={isTransfer ? 'العنوان المبدئي الجديد' : 'موقع التركيب المخطط'}
              geoUnits={activeGeoUnits}
              geoSelection={geoSelection} onGeoSelection={setGeoSelection}
              addressText={addressText} onAddressText={setAddressText}
              mapPosition={mapPosition} onMapPosition={setMapPosition}
            />
          </div>
        )}

        <Field label="ملاحظات (اختياري)">
          <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3} className={`${INPUT} resize-none`} />
        </Field>
      </div>
    </Modal>
  );
}

export default DeviceTaskCreateModal;
