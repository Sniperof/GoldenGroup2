import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CalendarClock, CheckCircle2, Clock, Loader2, MapPin, PackageX, Store, Truck } from '../../components/ui/icons';
import Modal from '../../components/ui/Modal';
import Select from '../../components/ui/Select';
import DateField from '../../components/ui/DateField';
import Checkbox from '../../components/ui/Checkbox';
import { api } from '../../lib/api';
import { createUiId } from '../../lib/uiId';
import GeoSmartSearch, { formatGeoUnitLastLevels, type GeoSelection } from '../../components/GeoSmartSearch';
import MapPicker from '../../components/MapPicker';
import {
  CorrectionNotice, saveCorrection, savedPosition, type DetailCorrection, savedFollowUp,
} from '../../components/tasks/ResultCorrectionMode';

type DeliveryDecision =
  | 'delivered_successfully'
  | 'rescheduled'
  | 'delivery_failed';

type AddressDraft = {
  geoSelection: GeoSelection;
  detailedAddress: string;
  mapPosition: [number, number] | null;
  showMap: boolean;
};

const emptyGeoSelection: GeoSelection = { govId: '', regionId: '', subId: '', neighborhoodId: '' };

const DECISION_CARDS: Array<{ value: DeliveryDecision; title: string; desc: string; Icon: any; cls: string }> = [
  { value: 'delivered_successfully', title: 'تم التسليم', desc: 'الجهاز أصبح عند الزبون', Icon: CheckCircle2, cls: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  { value: 'rescheduled', title: 'إعادة جدولة', desc: 'لم يتم التسليم وتحتاج المهمة لموعد جديد', Icon: Clock, cls: 'border-amber-200 bg-amber-50 text-amber-700' },
  { value: 'delivery_failed', title: 'فشل التسليم', desc: 'تعذر إنهاء التسليم وإغلاق المهمة', Icon: PackageX, cls: 'border-rose-200 bg-rose-50 text-rose-700' },
];

function listLabel(item: any) {
  return item?.metadata?.label || item?.label || item?.value || `#${item?.id}`;
}

function deepestGeoId(selection: GeoSelection) {
  return selection.neighborhoodId || selection.subId || selection.regionId || selection.govId || '';
}

function makeAddress(initialGeoUnitId?: number | null, detailedAddress = '', mapPosition: [number, number] | null = null): AddressDraft {
  return {
    geoSelection: initialGeoUnitId ? { ...emptyGeoSelection, neighborhoodId: String(initialGeoUnitId) } : { ...emptyGeoSelection },
    detailedAddress,
    mapPosition,
    showMap: false,
  };
}

function formatAddress(geoUnits: any[], draft: AddressDraft) {
  const geoLabel = formatGeoUnitLastLevels(geoUnits, deepestGeoId(draft.geoSelection));
  return [geoLabel, draft.detailedAddress.trim()].filter(Boolean).join('، ');
}

function AddressFields({
  title,
  geoUnits,
  value,
  onChange,
  required,
}: {
  title: string;
  geoUnits: any[];
  value: AddressDraft;
  onChange: (next: AddressDraft) => void;
  required?: boolean;
}) {
  const setPatch = (patch: Partial<AddressDraft>) => onChange({ ...value, ...patch });
  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-3">
      <GeoSmartSearch
        geoUnits={geoUnits}
        value={value.geoSelection}
        onChange={(geoSelection) => setPatch({ geoSelection })}
        label={title}
        required={required}
        minSelectableLevel={3}
        placeholder="ابحث عن المحافظة، المنطقة، الناحية أو الحي"
      />
      <label className="block space-y-1.5">
        <span className="text-xs font-bold text-slate-500">العنوان التفصيلي{required ? ' *' : ''}</span>
        <textarea
          value={value.detailedAddress}
          onChange={(e) => setPatch({ detailedAddress: e.target.value })}
          rows={2}
          className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-sky-500 focus:outline-none"
          placeholder="رقم البناء، الطابق، أقرب نقطة دالة..."
        />
      </label>
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setPatch({ showMap: !value.showMap })}
          className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-bold text-sky-700 hover:bg-sky-100"
        >
          <MapPin className="h-3.5 w-3.5" />
          {value.showMap ? 'إخفاء الخريطة' : 'اختيار من الخريطة'}
        </button>
        {value.mapPosition && (
          <span className="mr-2 text-xs font-mono text-slate-500" dir="ltr">
            {value.mapPosition[0].toFixed(5)}, {value.mapPosition[1].toFixed(5)}
          </span>
        )}
        {value.showMap && (
          <MapPicker
            position={value.mapPosition}
            onLocationSelect={(lat, lng) => {
              setPatch({ mapPosition: lat === 0 && lng === 0 ? null : [lat, lng] });
            }}
          />
        )}
      </div>
    </div>
  );
}

// DEC-027 D10: the same window serves the HQ delivery («تسليم من المقر») when no
// visit is given. The place, date and deliverer are the office's, so the
// delivery address is hidden and only a successful delivery can be recorded.
export default function DeviceDeliveryResultModal({
  visitId,
  taskId,
  task,
  confirmedVisitId = null,
  onClose,
  onSaved,
  correction,
}: {
  visitId: number | null;
  taskId: number;
  task: any;
  /** Office mode: the not-started visit the user agreed to detach the task from. */
  confirmedVisitId?: number | null;
  onClose: () => void;
  onSaved: () => void;
  /** DEC-023 D17 phase 2: show the recorded result locked; notes and condition stay open. */
  correction?: DetailCorrection;
}) {
  const correcting = correction != null;
  const saved = correction?.saved.detail ?? null;
  const office = correcting ? correction.channel !== 'field_visit' : visitId == null;
  const [submissionKey] = useState(() => (office ? createUiId() : null));
  const defaultAddress =
    task?.deliveryAddress ??
    task?.delivery_address ??
    task?.currentDeviceAddress ??
    task?.current_device_address ??
    task?.contractSnapshot?.installationAddress?.addressText ??
    task?.contract_snapshot?.installationAddress?.addressText ??
    '';
  const currentDeviceGeoUnitId = Number(task?.currentDeviceGeoUnitId ?? task?.current_device_geo_unit_id) || null;
  const isPostMaintenanceReturn = (task?.reason ?? '') === 'post_maintenance_return';

  const [decision, setDecision] = useState<DeliveryDecision>(
    () => (correction?.saved.decision as DeliveryDecision | undefined) ?? 'delivered_successfully');
  const [deliveryAddress, setDeliveryAddress] = useState<AddressDraft>(() => (saved
    ? makeAddress(saved.delivery_geo_unit_id, saved.delivery_address_text ?? saved.delivery_address ?? '',
      savedPosition(saved.delivery_lat, saved.delivery_lng))
    : makeAddress(currentDeviceGeoUnitId, defaultAddress)));
  const [deliveryCondition, setDeliveryCondition] = useState(() => (correcting ? correction.fields.delivery_condition ?? '' : 'perfect'));
  const [customerAcknowledged, setCustomerAcknowledged] = useState(saved ? saved.customer_acknowledged === true : true);
  const [afterDeliveryAction, setAfterDeliveryAction] = useState<'none' | 'create_installation_task'>(
    saved?.after_delivery_action === 'create_installation_task' ? 'create_installation_task' : 'none');
  const [installationSameAddress, setInstallationSameAddress] = useState(
    saved ? saved.installation_address_same_as_delivery === true : !office);
  const [installationAddress, setInstallationAddress] = useState<AddressDraft>(() => (saved
    ? makeAddress(saved.installation_geo_unit_id, saved.installation_address_text ?? '',
      savedPosition(saved.installation_lat, saved.installation_lng))
    : makeAddress(currentDeviceGeoUnitId, defaultAddress)));
  const [installationRequiredDate, setInstallationRequiredDate] = useState(saved?.installation_required_date ?? '');
  const [expectedDate, setExpectedDate] = useState(() => savedFollowUp(correction).date);
  const [expectedTime, setExpectedTime] = useState(() => savedFollowUp(correction).time);
  const [rescheduleReasonId, setRescheduleReasonId] = useState('');
  const [failureReasonId, setFailureReasonId] = useState('');
  const [rescheduleReasons, setRescheduleReasons] = useState<any[]>([]);
  const [failureReasons, setFailureReasons] = useState<any[]>([]);
  const [updateDeviceMainAddress, setUpdateDeviceMainAddress] = useState(saved?.update_device_main_address === true);
  const [geoUnits, setGeoUnits] = useState<any[]>([]);
  const [notes, setNotes] = useState(correction?.fields.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.geoUnits.list().then((rows) => setGeoUnits(Array.isArray(rows) ? rows : [])).catch(() => setGeoUnits([]));
  }, []);

  useEffect(() => {
    Promise.allSettled([
      api.systemLists.getItemsByCode('device_delivery_reschedule_reasons'),
      api.systemLists.getItemsByCode('device_delivery_failure_reasons'),
    ]).then(([reschedule, failure]) => {
      const rescheduleRows = reschedule.status === 'fulfilled' ? reschedule.value.filter((r: any) => r.isActive !== false) : [];
      const failureRows = failure.status === 'fulfilled' ? failure.value.filter((r: any) => r.isActive !== false) : [];
      setRescheduleReasons(rescheduleRows);
      setFailureReasons(failureRows);
      setRescheduleReasonId(rescheduleRows[0]?.id ? String(rescheduleRows[0].id) : '');
      setFailureReasonId(failureRows[0]?.id ? String(failureRows[0].id) : '');
    });
  }, []);

  useEffect(() => {
    if (installationSameAddress && !correcting) setInstallationAddress(deliveryAddress);
  }, [installationSameAddress, deliveryAddress, correcting]);

  const isDelivered = decision === 'delivered_successfully';
  const isRescheduled = decision === 'rescheduled';
  const isFailed = decision === 'delivery_failed';
  const canUpdateDeviceAddress = isDelivered && !office && (correcting ? saved?.update_device_main_address === true : isPostMaintenanceReturn);
  const decisionCards = correcting ? DECISION_CARDS.filter(card => card.value === decision)
    : office ? DECISION_CARDS.filter(card => card.value === 'delivered_successfully') : DECISION_CARDS;
  const activeGeoUnits = useMemo(() => geoUnits.filter((unit) => unit?.status !== 'inactive'), [geoUnits]);

  async function submit() {
    setError(null);
    if (correction) {
      setSaving(true);
      try {
        await saveCorrection(correction, { notes, ...(isDelivered ? { delivery_condition: deliveryCondition } : {}) });
        onSaved();
      } catch (err: any) {
        setError(err?.message ?? 'فشل حفظ التصحيح');
      } finally {
        setSaving(false);
      }
      return;
    }
    const deliveryGeoUnitId = deepestGeoId(deliveryAddress.geoSelection);
    const deliveryAddressText = deliveryAddress.detailedAddress.trim();
    const deliveryAddressLabel = formatAddress(activeGeoUnits, deliveryAddress);
    const installationDraft = installationSameAddress ? deliveryAddress : installationAddress;
    const installationGeoUnitId = deepestGeoId(installationDraft.geoSelection);
    const installationAddressText = installationDraft.detailedAddress.trim();
    const installationAddressLabel = formatAddress(activeGeoUnits, installationDraft);

    if (!office && (!deliveryGeoUnitId || !deliveryAddressText)) {
      setError('عنوان التسليم الفعلي يتطلب منطقة وعنوانا تفصيليا');
      return;
    }
    if (isRescheduled) {
      if (!rescheduleReasonId) {
        setError('سبب إعادة الجدولة مطلوب');
        return;
      }
      if (!expectedDate) {
        setError('تاريخ إعادة الجدولة مطلوب');
        return;
      }
    }
    if (isFailed && !failureReasonId) {
      setError('سبب فشل التسليم مطلوب');
      return;
    }
    if (isDelivered && afterDeliveryAction === 'create_installation_task' && !installationRequiredDate) {
      setError('تاريخ التركيب مطلوب عند إنشاء مهمة تركيب');
      return;
    }
    if (isDelivered && afterDeliveryAction === 'create_installation_task' && (!installationGeoUnitId || !installationAddressText)) {
      setError('عنوان التركيب يتطلب منطقة وعنوانا تفصيليا');
      return;
    }

    const withInstallation = isDelivered && afterDeliveryAction === 'create_installation_task';
    setSaving(true);
    try {
      if (office || visitId == null) {
        await api.openTasks.recordOfficeDelivery(taskId, {
          submissionKey,
          confirmedVisitId,
          final_decision: 'delivered_successfully',
          delivery_condition: deliveryCondition,
          customer_acknowledged: customerAcknowledged,
          notes: notes.trim() || null,
          closing_notes: notes.trim() || null,
          after_delivery_action: afterDeliveryAction,
          installation_address_same_as_delivery: withInstallation ? false : null,
          installation_address: withInstallation ? installationAddressLabel : null,
          installation_geo_unit_id: withInstallation ? Number(installationGeoUnitId) : null,
          installation_address_text: withInstallation ? installationAddressText : null,
          installation_lat: withInstallation ? installationDraft.mapPosition?.[0] ?? null : null,
          installation_lng: withInstallation ? installationDraft.mapPosition?.[1] ?? null : null,
          installation_required_date: withInstallation ? installationRequiredDate : null,
        });
        onSaved();
        return;
      }
      await api.fieldVisits.recordTaskResult(visitId, taskId, {
        final_decision: decision,
        delivery_address: deliveryAddressLabel,
        delivery_geo_unit_id: Number(deliveryGeoUnitId),
        delivery_address_text: deliveryAddressText,
        delivery_lat: deliveryAddress.mapPosition?.[0] ?? null,
        delivery_lng: deliveryAddress.mapPosition?.[1] ?? null,
        delivery_condition: isDelivered ? deliveryCondition : null,
        customer_acknowledged: isDelivered ? customerAcknowledged : false,
        reschedule_reason_id: isRescheduled ? Number(rescheduleReasonId) : null,
        failure_reason_id: isFailed ? Number(failureReasonId) : null,
        notes: notes.trim() || null,
        closing_notes: notes.trim() || null,
        after_delivery_action: isDelivered ? afterDeliveryAction : 'none',
        installation_address_same_as_delivery:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? installationSameAddress : null,
        installation_address:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? installationAddressLabel : null,
        installation_geo_unit_id:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? Number(installationGeoUnitId) : null,
        installation_address_text:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? installationAddressText : null,
        installation_lat:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? installationDraft.mapPosition?.[0] ?? null : null,
        installation_lng:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? installationDraft.mapPosition?.[1] ?? null : null,
        installation_required_date:
          isDelivered && afterDeliveryAction === 'create_installation_task' ? installationRequiredDate : null,
        expected_date: isRescheduled ? expectedDate : null,
        expected_time: isRescheduled && expectedTime ? expectedTime : null,
        update_device_main_address: canUpdateDeviceAddress ? updateDeviceMainAddress : false,
        new_installation_geo_unit_id:
          canUpdateDeviceAddress && updateDeviceMainAddress ? Number(deliveryGeoUnitId) : null,
        new_installation_address_text:
          canUpdateDeviceAddress && updateDeviceMainAddress ? deliveryAddressText : null,
        new_installation_lat:
          canUpdateDeviceAddress && updateDeviceMainAddress ? deliveryAddress.mapPosition?.[0] ?? null : null,
        new_installation_lng:
          canUpdateDeviceAddress && updateDeviceMainAddress ? deliveryAddress.mapPosition?.[1] ?? null : null,
      });
      onSaved();
    } catch (err: any) {
      setError(err?.message ?? 'فشل حفظ نتيجة التسليم');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="3xl"
      title={<span className="flex items-center gap-2"><Truck className="h-5 w-5 text-sky-600" />{correcting ? 'تصحيح نتيجة تسليم الجهاز' : office ? 'تسليم الجهاز من المقر' : 'تسجيل نتيجة تسليم الجهاز'}</span>}
      footer={
        <>
          <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">
            إلغاء
          </button>
          <button onClick={submit} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white hover:bg-sky-500 disabled:opacity-60">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {correcting ? 'حفظ التصحيح' : 'حفظ النتيجة'}
          </button>
        </>
      }
    >
        <div className="space-y-4 px-5 py-4">
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
              <AlertCircle className="h-4 w-4" />
              {error}
            </div>
          )}

          {correction && (
            <CorrectionNotice reasonLabel={correction.reasonLabel}
              open={isDelivered ? 'حالة الجهاز عند التسليم والملاحظات' : 'الملاحظات'} />
          )}

          {office && !correcting && (
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
              <Store className="mt-0.5 h-4 w-4 shrink-0" />
              <span>الزبون يستلم الجهاز في مقر الفرع. يُسجَّل التسليم باسمك وبتاريخ اليوم، ويمكن التراجع عنه خلال مهلة التصحيح.</span>
            </div>
          )}

          <fieldset disabled={correcting} className="space-y-4">
          <div className={`grid gap-3 ${office || correcting ? '' : 'md:grid-cols-3'}`}>
            {decisionCards.map(({ value, title, desc, Icon, cls }) => {
              const selected = decision === value;
              return (
                <button
                  key={value}
                  type="button"
                  onClick={() => setDecision(value)}
                  className={`min-h-[108px] rounded-lg border p-3 text-right transition ${
                    selected ? `${cls} shadow-sm ring-2 ring-offset-1 ring-current/20` : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <Icon className="mb-2 h-5 w-5" />
                  <div className="text-sm font-black">{title}</div>
                  <div className="mt-1 text-xs opacity-80">{desc}</div>
                </button>
              );
            })}
          </div>

          {!office && (
            <AddressFields
              title="عنوان التسليم الفعلي"
              geoUnits={activeGeoUnits}
              value={deliveryAddress}
              onChange={setDeliveryAddress}
              required
            />
          )}

          {isRescheduled && (
            <div className="grid gap-4 rounded-lg border border-amber-200 bg-amber-50/60 p-4 md:grid-cols-2">
              <label className="space-y-1.5 md:col-span-2">
                <span className="text-xs font-bold text-slate-500">سبب إعادة الجدولة</span>
                {correcting ? (
                  <input readOnly value={correction.saved.reasonLabel ?? '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                ) : (
                  <select value={rescheduleReasonId} onChange={(e) => setRescheduleReasonId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    {rescheduleReasons.map((reason) => <option key={reason.id ?? reason.value} value={String(reason.id)}>{listLabel(reason)}</option>)}
                  </select>
                )}
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-bold text-slate-500">تاريخ الموعد القادم</span>
                <DateField value={expectedDate} onChange={setExpectedDate} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-bold text-slate-500">وقت الموعد القادم</span>
                <input type="time" value={expectedTime} onChange={(e) => setExpectedTime(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
              </label>
            </div>
          )}

          {isFailed && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-4">
              <label className="space-y-1.5">
                <span className="text-xs font-bold text-slate-500">سبب فشل التسليم</span>
                {correcting ? (
                  <input readOnly value={correction.saved.reasonLabel ?? '—'} className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm" />
                ) : (
                  <select value={failureReasonId} onChange={(e) => setFailureReasonId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    {failureReasons.map((reason) => <option key={reason.id ?? reason.value} value={String(reason.id)}>{listLabel(reason)}</option>)}
                  </select>
                )}
              </label>
            </div>
          )}

          </fieldset>

          {isDelivered && (
            <div className="grid gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 md:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-xs font-bold text-slate-500">حالة الجهاز عند التسليم</span>
                <Select
                  value={deliveryCondition}
                  onChange={v => setDeliveryCondition(v)}
                  className="w-full"
                  options={[
                    ...(correcting ? [{ value: '', label: 'غير محدد' }] : []),
                    { value: 'perfect', label: 'سليم' },
                    { value: 'minor_damage', label: 'ضرر بسيط' },
                    { value: 'missing_accessories', label: 'نقص ملحقات' },
                  ]}
                />
              </label>
              <fieldset disabled={correcting} className="contents">
                <Checkbox checked={customerAcknowledged} onCheckedChange={setCustomerAcknowledged} className="pt-6 text-sm font-semibold text-slate-700">
                  إقرار الزبون بالاستلام
                </Checkbox>
              </fieldset>
            </div>
          )}

          <fieldset disabled={correcting} className="space-y-4">
          {isDelivered && (
            <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <div className="flex items-center gap-2">
                <CalendarClock className="h-4 w-4 text-slate-500" />
                <span className="text-xs font-bold text-slate-500">الإجراء بعد التسليم</span>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setAfterDeliveryAction('none')}
                  className={`rounded-lg border px-3 py-3 text-right text-sm font-bold ${afterDeliveryAction === 'none' ? 'border-slate-400 bg-white text-slate-800' : 'border-slate-200 bg-white text-slate-500'}`}
                >
                  لا شيء
                </button>
                <button
                  type="button"
                  onClick={() => setAfterDeliveryAction('create_installation_task')}
                  className={`rounded-lg border px-3 py-3 text-right text-sm font-bold ${afterDeliveryAction === 'create_installation_task' ? 'border-sky-300 bg-sky-50 text-sky-800' : 'border-slate-200 bg-white text-slate-500'}`}
                >
                  إنشاء مهمة تركيب
                </button>
              </div>

              {afterDeliveryAction === 'create_installation_task' && (
                <div className="space-y-4">
                  <label className="block space-y-1.5">
                    <span className="text-xs font-bold text-slate-500">تاريخ التركيب المطلوب</span>
                    <DateField value={installationRequiredDate} onChange={setInstallationRequiredDate} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
                  </label>
                  {!office && (
                    <Checkbox checked={installationSameAddress} onCheckedChange={setInstallationSameAddress} className="text-sm font-semibold text-slate-700">
                      عنوان التركيب هو عنوان التسليم
                    </Checkbox>
                  )}
                  {!installationSameAddress && (
                    <AddressFields
                      title="عنوان التركيب"
                      geoUnits={activeGeoUnits}
                      value={installationAddress}
                      onChange={setInstallationAddress}
                      required
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {canUpdateDeviceAddress && (
            <Checkbox checked={updateDeviceMainAddress} onCheckedChange={setUpdateDeviceMainAddress} className="rounded-lg border border-sky-200 bg-sky-50/60 p-4 text-sm font-semibold text-slate-700">
              اعتماد عنوان التسليم الحالي كعنوان رئيسي جديد للجهاز
            </Checkbox>
          )}
          </fieldset>

          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-slate-500">ملاحظات</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm" />
          </label>
        </div>
    </Modal>
  );
}
