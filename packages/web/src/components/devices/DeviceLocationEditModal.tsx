// «تعديل موقع التركيب»: the device changes place with the same client. The
// holder, possession ledger, branch and debts stay; the server refuses while a
// task that sets the location is open or any device task is already planned.
import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, MapPin } from '../ui/icons';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import { deepestGeoId, type GeoSelection } from '../GeoSmartSearch';
import { DeviceLocationFields } from './DeviceLocationFields';
import { api } from '../../lib/api';
import { writeErrorMessage } from '../../lib/uiErrors';
import BlockingRecordLinks from '../tasks/BlockingRecordLinks';

interface Props {
  device: any;
  onClose: () => void;
  onSaved: () => void;
}

export function DeviceLocationEditModal({ device, onClose, onSaved }: Props) {
  const [geoUnits, setGeoUnits] = useState<any[]>([]);
  const [geoSelection, setGeoSelection] = useState<GeoSelection>({ govId: '', regionId: '', subId: '', neighborhoodId: '' });
  const [addressText, setAddressText] = useState('');
  const [mapPosition, setMapPosition] = useState<[number, number] | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<unknown>(null);

  useEffect(() => {
    api.geoUnits.list(device.branchId ?? null)
      .then(rows => setGeoUnits(rows ?? []))
      .catch(() => setError('تعذّر تحميل المناطق. أغلق النافذة وحاول مجدداً.'));
  }, [device.branchId]);

  const activeGeoUnits = useMemo(() => geoUnits.filter(unit => unit?.status !== 'inactive'), [geoUnits]);
  const hadCoordinates = device.installationLat != null && device.installationLng != null;

  const save = async () => {
    setError(null);
    setBlockers(null);
    const geoUnitId = Number(deepestGeoId(geoSelection));
    if (!geoUnitId) { setError('اختر الناحية أو الحي'); return; }
    if (!addressText.trim()) { setError('العنوان التفصيلي مطلوب'); return; }
    if (!reason.trim()) { setError('سبب التعديل مطلوب'); return; }
    setBusy(true);
    try {
      await api.installedDevices.updateLocation(device.id, {
        geoUnitId,
        addressText: addressText.trim(),
        lat: mapPosition ? mapPosition[0] : null,
        lng: mapPosition ? mapPosition[1] : null,
        reason: reason.trim(),
      });
      onSaved();
    } catch (err: any) {
      if (err?.status === 409) setBlockers(err.payload?.details?.references);
      setError(writeErrorMessage(err, 'تعذّر حفظ موقع التركيب.', 'تعذّر التأكد من حفظ الموقع. راجع صفحة الجهاز قبل إعادة المحاولة.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="2xl"
      title={<span className="flex items-center gap-2"><MapPin className="h-5 w-5 text-sky-600" />موقع التركيب</span>}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>إلغاء</Button>
          <Button onClick={save} loading={busy}>حفظ الموقع</Button>
        </>
      )}
    >
      <div className="space-y-4 px-5 py-4">
        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-1" role="alert">
              <p>{error}</p>
              <BlockingRecordLinks references={blockers} />
            </div>
          </div>
        )}
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-600">
          يتغير مكان الجهاز فقط، ويبقى الزبون وسجل الحيازة والفرع كما هي.
          إذا كان فريق الشركة سينقل الجهاز، فاستخدم مهمة نقل الجهاز.
          {hadCoordinates && ' إذا لم تحدد نقطة على الخريطة، تُمسح الإحداثيات الحالية.'}
        </div>
        <DeviceLocationFields
          geoUnits={activeGeoUnits}
          geoSelection={geoSelection}
          onGeoSelection={setGeoSelection}
          addressText={addressText}
          onAddressText={setAddressText}
          mapPosition={mapPosition}
          onMapPosition={setMapPosition}
        />
        <label className="block space-y-1.5">
          <span className="text-xs font-bold text-slate-500">سبب التعديل *</span>
          <textarea
            value={reason}
            onChange={e => setReason(e.target.value)}
            rows={2}
            className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm"
            placeholder="مثلاً: نقل الزبون الجهاز إلى منزله الجديد"
          />
        </label>
        <p className="text-xs text-slate-400">يُحفظ الموقع القديم والجديد والسبب في سجل تغييرات الجهاز.</p>
      </div>
    </Modal>
  );
}

export default DeviceLocationEditModal;
