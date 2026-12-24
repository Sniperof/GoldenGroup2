import ContextClientCard from '../../ContextClientCard';
import { ExternalLink, MapPin } from '../../ui/icons';
import { buildMapsEmbedUrl } from '../../../utils/addressUtils';
import { Field } from '../page/primitives';

export interface TaskClientTabProps {
  task: any;
  onClientClick: (clientId: number) => void;
}

export function AddressBlock({ path, detailed, lat, lng, mapTitle }: { path: string[]; detailed?: string | null; lat?: number | null; lng?: number | null; mapTitle: string }) {
  const hasCoords = lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
  const embed = hasCoords ? buildMapsEmbedUrl({ lat: Number(lat), lng: Number(lng) }) : null;
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="space-y-4">
        <div>
          <div className="mb-1.5 text-[11px] font-bold text-slate-400">الموقع</div>
          {path.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {path.map((name, i) => (
                <span key={`${name}-${i}`} className="inline-flex items-center gap-1.5">
                  <span className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-bold text-slate-700">{name}</span>
                  {i < path.length - 1 && <span className="text-slate-300">›</span>}
                </span>
              ))}
            </div>
          ) : <span className="text-slate-300">—</span>}
        </div>
        <Field label="العنوان التفصيلي" value={detailed} />
      </div>
      <div className="relative h-48 overflow-hidden rounded-xl border border-slate-200 bg-slate-100">
        {embed ? (
          <>
            <iframe src={embed} title={mapTitle} loading="lazy" className="h-full w-full border-0" />
            <a href={`https://www.google.com/maps?q=${lat},${lng}`} target="_blank" rel="noopener noreferrer"
              className="absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-lg bg-white/95 px-2.5 py-1.5 text-xs font-bold text-sky-700 shadow hover:bg-white">
              <ExternalLink className="h-3.5 w-3.5" /> فتح الخريطة
            </a>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-slate-400">
            <MapPin className="h-6 w-6" />
            <span className="text-xs font-bold">لا توجد إحداثيات</span>
          </div>
        )}
      </div>
    </div>
  );
}

export default function TaskClientTab({ task }: TaskClientTabProps) {
  return <ContextClientCard path={`/open-tasks/${task.id}`} />;
}
