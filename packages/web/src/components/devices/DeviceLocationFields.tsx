// The device's place: sub-district or neighbourhood, detailed address and an
// optional map point. Shared by the possession transfer and the location edit.
import { MapPin } from '../ui/icons';
import GeoSmartSearch, { type GeoSelection } from '../GeoSmartSearch';
import MapPicker from '../MapPicker';

interface Props {
  /** Label of the place picker. */
  label?: string;
  geoUnits: any[];
  geoSelection: GeoSelection;
  onGeoSelection: (selection: GeoSelection) => void;
  addressText: string;
  onAddressText: (text: string) => void;
  mapPosition: [number, number] | null;
  onMapPosition: (position: [number, number] | null) => void;
}

export function DeviceLocationFields({
  label = 'موقع الجهاز الجديد', geoUnits, geoSelection, onGeoSelection, addressText, onAddressText, mapPosition, onMapPosition,
}: Props) {
  return (
    <>
      <GeoSmartSearch
        geoUnits={geoUnits}
        value={geoSelection}
        onChange={onGeoSelection}
        label={label}
        required
        minSelectableLevel={3}
        placeholder="ابحث عن الناحية أو الحي"
      />
      <label className="block space-y-1.5">
        <span className="text-xs font-bold text-slate-500">العنوان التفصيلي *</span>
        <textarea value={addressText} onChange={e => onAddressText(e.target.value)} rows={2} className="w-full resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm" />
      </label>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1 text-xs font-bold text-slate-500">
            <MapPin className="h-3.5 w-3.5" /> الموقع على الخريطة
          </span>
          {mapPosition ? (
            <span className="font-mono text-xs text-slate-500" dir="ltr">
              {mapPosition[0].toFixed(5)}, {mapPosition[1].toFixed(5)}
            </span>
          ) : (
            <span className="text-xs text-slate-400">انقر على الخريطة لتحديد الموقع</span>
          )}
        </div>
        <MapPicker
          position={mapPosition}
          onLocationSelect={(lat, lng) => onMapPosition(lat === 0 && lng === 0 ? null : [lat, lng])}
        />
      </div>
    </>
  );
}

export default DeviceLocationFields;
