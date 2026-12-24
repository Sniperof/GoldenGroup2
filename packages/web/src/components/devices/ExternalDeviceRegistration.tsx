import { createUiId } from '../../lib/uiId';
import { useEffect, useRef, useState } from 'react';
import { Loader2, Save, MapPin } from '../ui/icons';
import Modal from '../ui/Modal';
import { api } from '../../lib/api';
import GeoSmartSearch, { buildPath, pathToSelection, type GeoSelection, deepestGeoId, isInstallationGeoSelected } from '../GeoSmartSearch';
import MapPicker from '../MapPicker';
import Select from '../ui/Select';
import Checkbox from '../ui/Checkbox';
import ServiceAgreementForm, { emptyServiceAgreementDraft, serviceAgreementDraftError, serviceAgreementPayloadFromDraft } from './ServiceAgreementForm';
import { alertDialog } from '../../lib/dialogs';
import { firstPeriodicNotice } from '../../lib/serviceAgreement';

const EXTERNAL_DEVICE_STATUS_OPTIONS = [
  { value: 'delivered', label: 'موجود وغير مركب' },
  { value: 'installed', label: 'مركب وغير مشغل' },
  { value: 'active', label: 'مركب ومشغل' },
  { value: 'faulty', label: 'معطل/بحاجة صيانة' },
];

type RegistrationOptions = Awaited<ReturnType<typeof api.installedDevices.externalOptions>>;
interface RegistrationProps {
  customerId: number;
  devices: { id: number; deviceModelId?: number | null; serialNumber?: string | null }[];
  complete?: { id: number; branchId?: number; modelId?: number; address?: string; geoId?: number };
  request?: {
    id: number;
    serviceAddress?: Record<string, any> | null;
    reportedDeviceSnapshot?: Record<string, any> | null;
    externalDeviceName?: string | null;
    externalDeviceSerial?: string | null;
    reportedDeviceModelId?: number | null;
  };
  onClose: () => void;
  onSaved: () => void;
}

export default function ExternalDeviceRegistration({ customerId, devices, complete, request, onClose, onSaved }: RegistrationProps) {
  const snapshot = request?.reportedDeviceSnapshot ?? {};
  const initialAddress = request?.serviceAddress ?? {};
  const reportedName = request?.externalDeviceName || snapshot.deviceName || snapshot.modelName;
  const [submissionKey] = useState(() => createUiId());
  const savingRef = useRef(false);
  const [options, setOptions] = useState<RegistrationOptions>();
  const [branchChoice, setBranchChoice] = useState<number>();
  const [covering, setCovering] = useState<number[]>([]);
  const [checkingCoverage, setCheckingCoverage] = useState(false);
  const [coverageFailed, setCoverageFailed] = useState(false);
  const [deviceModelId, onDeviceModelChange] = useState(String(complete?.modelId ?? request?.reportedDeviceModelId ?? snapshot.modelId ?? ''));
  const [externalSerial, onSerialChange] = useState(String(request?.externalDeviceSerial ?? snapshot.serialNumber ?? ''));
  const [status, onStatusChange] = useState('');
  const [geoSelection, setGeo] = useState<GeoSelection>({ govId: '', regionId: '', subId: '', neighborhoodId: '' });
  const [address, onAddressChange] = useState(String(complete?.address?.trim() || (initialAddress.detailed_address ?? initialAddress.detailedAddress ?? initialAddress.address_text ?? initialAddress.text ?? '')));
  const [mapPosition, onMapPositionChange] = useState<[number, number] | null>(() => {
    const pos = initialAddress.mapLocation ?? initialAddress.location;
    if (pos?.lat == null || pos?.lng == null) return null;
    const lat = Number(pos.lat), lng = Number(pos.lng);
    return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng) ? [lat, lng] : null;
  });
  const [showMapPicker, setShowMap] = useState(false);
  const [notes, onNotesChange] = useState('');
  const [createServiceAgreement, onCreateServiceAgreementChange] = useState(false);
  const [serviceAgreement, onServiceAgreementChange] = useState(emptyServiceAgreementDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [deviceModels, setModels] = useState<any[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const geoId = Number(deepestGeoId(geoSelection));
  const geoUnits = options?.geoUnits ?? [];
  const registrationBranch = options?.registrationBranch;
  const branchId = complete?.branchId ?? branchChoice ?? registrationBranch;
  const branches = (options?.branches ?? []).filter(b => b.id === complete?.branchId || b.id === registrationBranch || covering.includes(b.id));
  const branch = branches.find(b => b.id === branchId);
  const canCreateServiceAgreement = !!branch?.canAddAgreement;
  const loadingOptions = !options || loadingModels || checkingCoverage;
  const matching = externalSerial.trim() || !deviceModelId ? [] : devices.filter(d => Number(d.deviceModelId) === Number(deviceModelId));
  const canSaveModel = deviceModels.some(m => Number(m.id) === Number(deviceModelId));
  const seedGeoId = Number(complete?.geoId ?? initialAddress.geo_unit_id ?? initialAddress.geoUnitId ?? initialAddress.neighborhoodId ?? initialAddress.subdistrictId ?? initialAddress.regionId ?? initialAddress.governorateId);
  useEffect(() => {
    let live = true;
    api.installedDevices.externalOptions(customerId, !!complete).then(result => {
      if (!live) return;
      setOptions(result);
      const unit = result.geoUnits.find(u => u.id === seedGeoId);
      if (unit) setGeo(pathToSelection(buildPath(unit, new Map(result.geoUnits.map(u => [u.id, u])))));
      if (!result.branches.length) setError('لا توجد فروع متاحة للتسجيل ضمن صلاحياتك.');
    }).catch(e => { if (live) setError(e.message || 'تعذر تحميل بيانات التسجيل.'); });
    return () => { live = false; };
  }, [customerId, seedGeoId, complete]);

  useEffect(() => {
    if (!branchId) return;
    let live = true;
    setLoadingModels(true);
    setModels([]);
    api.deviceModels.list({ branchId, includeInactive: true }).then(list => {
      if (live) setModels(list);
    }).catch(() => { if (live) setError('تعذر تحميل طرازات فرع الخدمة.'); })
      .finally(() => { if (live) setLoadingModels(false); });
    return () => { live = false; };
  }, [branchId]);

  useEffect(() => {
    let live = true;
    setCovering([]);
    setCoverageFailed(false);
    setCheckingCoverage(!!geoId);
    if (!geoId) return;
    api.geoUnits.coveringBranches(geoId).then(rows => {
      if (live) setCovering(rows.map(b => Number(b.branchId)));
    }).catch(() => { if (live) setCoverageFailed(true); })
      .finally(() => { if (live) setCheckingCoverage(false); });
    return () => { live = false; };
  }, [geoId]);

  function onGeoSelectionChange(next: GeoSelection) {
    setGeo(next);
    setBranchChoice(undefined);
    setCovering([]);
    setError('');
  }

  async function onSave() {
    if (savingRef.current || loadingOptions) return;
    if (!branch) return setError('اختر فرع الخدمة المتاح لك.');
    if (coverageFailed) return setError('تعذر التحقق من التغطية. أعد اختيار الموقع.');
    if (!isInstallationGeoSelected(geoSelection) || !geoSelection.govId || !geoSelection.regionId || !geoSelection.subId)
      return setError('اختر عنوان التركيب حتى الناحية أو الحي.');
    if (!address.trim()) return setError('العنوان التفصيلي للتركيب مطلوب.');
    if (!canSaveModel) return setError('اختر طرازاً معتمداً في فرع الخدمة.');
    if (!complete && !status) return setError('حدّد حالة الجهاز الحالية.');
    if (createServiceAgreement && !canCreateServiceAgreement) return setError('ألغِ الاتفاق أو اختر فرعاً يتيح إنشاءه.');
    const agreementError = createServiceAgreement && serviceAgreementDraftError(serviceAgreement);
    if (agreementError) return setError(agreementError);
    let notice = '';
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      if (complete) await api.installedDevices.completeServiceData(complete.id, {
        customerId, serviceBranchId: branch.id, deviceModelId: Number(deviceModelId),
        installationGeoUnitId: geoId, installationAddressText: address.trim(),
      });
      else notice = firstPeriodicNotice((await api.installedDevices.createExternal({
        customerId, serviceBranchId: branch.id, submissionKey, serviceRequestId: request?.id,
        deviceModelId: Number(deviceModelId), serialNumber: externalSerial.trim() || null, status,
        installationGeoUnitId: geoId, installationAddressText: address.trim(),
        installationLat: mapPosition?.[0] ?? null, installationLng: mapPosition?.[1] ?? null,
        externalDeviceNotes: notes.trim() || null,
        serviceAgreement: createServiceAgreement ? serviceAgreementPayloadFromDraft(serviceAgreement) : null,
      }))?.firstPeriodic);
    } catch (e: any) {
      savingRef.current = false;
      setSaving(false);
      setError(e.message || 'تعذر إضافة الجهاز الخارجي.');
      return;
    }
    if (notice) void alertDialog(notice);
    onSaved();
  }
  return (
    <Modal
      isOpen
      onClose={() => { if (!savingRef.current) onClose(); }}
      size="xl"
      title={complete ? "استكمال بيانات الجهاز" : request ? "تسجيل جهاز خارجي وربطه بالطلب" : "إضافة جهاز خارجي"}
      footer={
        <div className="w-full flex gap-3">
          <button type="button" onClick={onClose} disabled={saving} className="flex-1 rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">الغاء</button>
          <button type="button" onClick={onSave} disabled={saving || loadingOptions} className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-sm font-bold text-white hover:bg-sky-500 disabled:opacity-60">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {complete ? "حفظ النواقص" : request ? "حفظ وربط بالطلب" : "حفظ"}
          </button>
        </div>
      }
    >
        <fieldset disabled={saving} className="space-y-4 px-5 py-5">
          {error && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}
          {reportedName && <p className="text-sm text-slate-600">الجهاز المبلّغ عنه: {reportedName}</p>}
          <GeoSmartSearch
            geoUnits={geoUnits}
            value={geoSelection}
            onChange={onGeoSelectionChange}
            label="عنوان التركيب"
            required
            minSelectableLevel={3}
            placeholder="ابحث عن الناحية أو الحي..."
            disabled={!options || !!complete?.geoId}
          />
          <label className="block space-y-1.5">
            <span className="text-sm font-bold text-slate-700">فرع الخدمة</span>
            <Select
              ariaLabel="فرع الخدمة"
              value={branch ? String(branch.id) : ''}
              onChange={value => { setBranchChoice(Number(value)); setError(''); }}
              disabled={!!complete?.branchId || !geoId || checkingCoverage || !branches.some(b => b.id !== registrationBranch)}
              placeholder="اختر فرع الخدمة"
              options={branches.map(b => ({ value: String(b.id), label: b.name + (b.id === registrationBranch ? ' (فرع التسجيل)' : '') }))}
            />
            <span className="block text-xs text-slate-500">{coverageFailed ? 'تعذر التحقق من التغطية. أعد اختيار الموقع.' : 'بعد تحديد الموقع يمكنك اختيار فرع آخر يغطيه ضمن صلاحياتك.'}</span>
          </label>
          {deviceModelId && !loadingOptions && !canSaveModel && <p role="alert">الطراز غير متاح في هذا الفرع. اختر طرازاً متاحاً أو أضفه إلى الكتالوج أولاً.</p>}
          <label className="block space-y-1.5">
            <span className="text-sm font-bold text-slate-700">الجهاز</span>
            <Select
              value={deviceModelId}
              onChange={onDeviceModelChange}
              disabled={loadingOptions || !!complete?.modelId}
              placeholder={loadingOptions ? 'جاري تحميل اجهزة الفرع...' : 'اختر جهازا من اجهزة الفرع'}
              ariaLabel="جهاز الفرع"
              className="w-full"
              options={[{ value: '', label: loadingOptions ? 'جاري تحميل اجهزة الفرع...' : 'اختر جهازا من اجهزة الفرع' }, ...deviceModels.map(device => ({ value: String(device.id), label: device.nameAr || device.name || device.nameEn || `#${device.id}` }))]}
            />
          </label>
          {!complete && <>
          <label className="block space-y-1.5">
            <span className="text-sm font-bold text-slate-700">الرقم التسلسلي (اختياري)</span>
            <input value={externalSerial} onChange={e => onSerialChange(e.target.value)} placeholder="يمكن استكماله لاحقاً" className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sky-500" dir="ltr" />
          </label>
          {matching.length > 0 && <div role="status" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
            لدى الزبون جهاز من الطراز نفسه ({matching.map(d => d.serialNumber || '#' + d.id).join('، ')}).
            {request ? ' يمكنك إغلاق النموذج وربطه بالطلب.' : ''} تابع الحفظ فقط إذا كان جهازاً آخر.
          </div>}
          <label className="block space-y-1.5">
            <span className="text-sm font-bold text-slate-700">حالة الجهاز الحالية</span>
            <Select
              value={status}
              onChange={onStatusChange}
              placeholder="اختر حالة الجهاز"
              ariaLabel="حالة الجهاز الخارجي"
              className="w-full"
              options={[{ value: '', label: 'اختر حالة الجهاز' }, ...EXTERNAL_DEVICE_STATUS_OPTIONS]}
            />
          </label>
          </>}
          <label className="block space-y-1.5">
            <span className="text-sm font-bold text-slate-700">العنوان التفصيلي</span>
            <input disabled={!!complete?.address?.trim()} value={address} onChange={e => onAddressChange(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sky-500" />
          </label>
          {!complete && <>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                <MapPin className="h-3.5 w-3.5" />
                <span>تحديد الموقع GPS</span>
              </label>
              <div className="flex items-center gap-3">
                {mapPosition && (
                  <span className="font-mono text-xs text-slate-400" dir="ltr">
                    {mapPosition[0].toFixed(5)}, {mapPosition[1].toFixed(5)}
                  </span>
                )}
                <button type="button" onClick={() => setShowMap(v => !v)} className="text-xs font-semibold text-sky-600 hover:text-sky-500">
                  {showMapPicker ? 'اخفاء الخريطة' : 'اظهار الخريطة'}
                </button>
              </div>
            </div>
            {showMapPicker ? (
              <MapPicker
                position={mapPosition}
                onLocationSelect={(lat, lng) => {
                  if (lat === 0 && lng === 0) onMapPositionChange(null);
                  else onMapPositionChange([lat, lng]);
                }}
              />
            ) : (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500">
                الخريطة اختيارية، ويمكن فتحها لتثبيت موقع الجهاز بدقة.
              </div>
            )}
          </div>
          <label className="block space-y-1.5">
            <span className="text-sm font-bold text-slate-700">ملاحظات</span>
            <textarea value={notes} onChange={e => onNotesChange(e.target.value)} rows={3} className="w-full resize-none rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sky-500" />
          </label>

          {(canCreateServiceAgreement || createServiceAgreement) && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <Checkbox
                checked={createServiceAgreement}
                disabled={saving || loadingOptions}
                onCheckedChange={onCreateServiceAgreementChange}
                className="text-sm font-bold text-slate-700"
              >
                <span>إنشاء اتفاق خدمة لهذا الجهاز</span>
              </Checkbox>
              {createServiceAgreement && (
                <div className="mt-4">
                  <ServiceAgreementForm
                    value={serviceAgreement}
                    onChange={onServiceAgreementChange}
                    disabled={saving || loadingOptions}
                  />
                </div>
              )}
            </div>
          )}
        </>}
        </fieldset>
    </Modal>
  );
}
