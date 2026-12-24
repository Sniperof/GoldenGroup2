import { useState } from 'react';
import { MapPin, Pencil } from '../../../components/ui/icons';
import Button from '../../../components/ui/Button';
import { DeviceLocationEditModal } from '../../../components/devices/DeviceLocationEditModal';
import { PossessionHolderChip } from '../../../components/devices/PossessionHolderChip';
import { GeoPathDisplay } from '../../../components/geo/GeoPathDisplay';
import { SectionShell } from './SectionShell';
import type { DevicePossessionEntry } from '@golden-crm/shared';

interface Props {
  device: any;
  currentPossession: DevicePossessionEntry | null;
  /** installed_devices.edit_details */
  canEditLocation?: boolean;
  onChanged?: () => void;
}

// The device is at the client's; the server enforces the same list.
const LOCATION_EDITABLE_STATUSES = ['delivered', 'installed', 'active', 'faulty', 'out_of_service'];

function PossessionEmpty({ status }: { status?: string }) {
  const reason = status === 'delivery_suspended'
    ? 'تسليم الجهاز معلّق إدارياً، وما زال محجوزاً للعقد دون حيازة للزبون.'
    : status === 'pending_delivery'
    ? 'الجهاز بانتظار التسليم، لذلك لا يوجد سجل حيازة مفتوح بعد.'
    : 'لم يتم فتح سجل حيازة لهذا الجهاز بعد.';
  return (
    <div className="rounded-xl border border-amber-100 bg-amber-50 px-3 py-2">
      <div className="text-xs font-bold text-amber-700">لا يوجد حائز حالي</div>
      <div className="text-xs text-amber-700/80 mt-0.5">{reason}</div>
    </div>
  );
}

function LocationEmpty() {
  return (
    <div className="rounded-xl border border-amber-100 bg-amber-50 px-3 py-2">
      <div className="text-xs font-bold text-amber-700">موقع الجهاز غير مكتمل</div>
      <div className="text-xs text-amber-700/80 mt-0.5">
        لم تحفظ منطقة أو عنوان أو إحداثيات للجهاز. غالباً يجب تعبئة بيانات الجهاز من مسودة العقد عند الاعتماد أو من نتيجة مهمة التسليم.
      </div>
    </div>
  );
}

export function CurrentHolderSection({ device, currentPossession, canEditLocation = false, onChanged }: Props) {
  const [editingLocation, setEditingLocation] = useState(false);
  const hasLocation = Boolean(
    device?.installationGeoUnitId
    || device?.installationAddressText
    || (device?.installationLat && device?.installationLng)
  );

  return (
    <SectionShell
      id="current-holder"
      title="الحيازة والموقع الحالي"
      subtitle="من يحوز الجهاز الآن، وأين هو فيزيائياً"
    >
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div>
          <div className="text-xs text-slate-400 font-bold mb-2">الحائز الحالي</div>
          {currentPossession ? (
            <PossessionHolderChip
              holderType={currentPossession.holderType}
              holderName={currentPossession.holderName}
              reason={currentPossession.reason}
              showReason
            />
          ) : (
            <PossessionEmpty status={device?.status} />
          )}
          {currentPossession?.startAt && (
            <div className="mt-2 text-xs text-slate-500">
              منذ:{' '}
              <span className="font-semibold text-slate-700">
                {new Date(currentPossession.startAt).toLocaleString('ar-SY', { numberingSystem: 'latn' })}
              </span>
            </div>
          )}
        </div>

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-slate-400 font-bold flex items-center gap-1">
              <MapPin className="w-3.5 h-3.5" /> موقع التركيب المرجعي
            </div>
            {canEditLocation && LOCATION_EDITABLE_STATUSES.includes(device?.status) && (
              <Button size="sm" variant="secondary" icon={Pencil} onClick={() => setEditingLocation(true)}>
                {hasLocation ? 'تعديل موقع التركيب' : 'تسجيل موقع التركيب'}
              </Button>
            )}
          </div>
          {hasLocation ? (
            <GeoPathDisplay
              geoUnitId={device?.installationGeoUnitId ?? null}
              detailedText={device?.installationAddressText ?? null}
              lat={device?.installationLat ?? null}
              lng={device?.installationLng ?? null}
            />
          ) : (
            <LocationEmpty />
          )}
        </div>
      </div>
      {editingLocation && (
        <DeviceLocationEditModal
          device={device}
          onClose={() => setEditingLocation(false)}
          onSaved={() => { setEditingLocation(false); onChanged?.(); }}
        />
      )}
    </SectionShell>
  );
}

export default CurrentHolderSection;
