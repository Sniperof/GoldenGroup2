// What is mounted on the device and every part event behind it. The only source
// is the device's own record, written by installation and maintenance results;
// what the customer bought and has not mounted belongs to the customer's stock.

import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Badge from '../../../components/ui/Badge';
import Tabs from '../../../components/ui/Tabs';
import { Wrench } from '../../../components/ui/icons';
import { currentDeviceParts, partEventDate, sortPartEvents, type DevicePartEvent } from '../../../lib/deviceParts';
import { getOpenTaskDetailPath } from '../../../lib/taskRoutes';
import { SectionShell } from './SectionShell';

const EVENT_LABELS: Record<string, string> = { installed: 'تركيب', replaced: 'تبديل', removed: 'إزالة' };
const TYPE_LABELS: Record<string, { label: string; variant: 'info' | 'error' | 'neutral' }> = {
  periodic: { label: 'دورية', variant: 'info' },
  emergency: { label: 'طارئة', variant: 'error' },
  accessory: { label: 'ملحق', variant: 'neutral' },
};
type TypeFilter = 'all' | 'periodic' | 'emergency' | 'accessory';

const typeKey = (event: DevicePartEvent) => event.maintenanceType?.toLowerCase() ?? '';
const partName = (event: DevicePartEvent) => event.partNameSnapshot || (event.sparePartId ? `قطعة #${event.sparePartId}` : 'قطعة بلا اسم');

function fmtDate(event: DevicePartEvent) {
  const value = partEventDate(event);
  return value ? new Date(value).toLocaleDateString('ar-SY', { numberingSystem: 'latn' }) : '—';
}

function TypeBadge({ event }: { event: DevicePartEvent }) {
  const type = TYPE_LABELS[typeKey(event)];
  return type ? <Badge size="sm" variant={type.variant}>{type.label}</Badge> : null;
}

function TaskLink({ event }: { event: DevicePartEvent }) {
  if (!event.openTaskId) return null;
  const path = getOpenTaskDetailPath(event.taskType, event.openTaskId);
  if (!path) return <span className="shrink-0 text-xs text-slate-500">المهمة #{event.openTaskId}</span>;
  return (
    <Link to={path} className="shrink-0 text-xs font-bold text-sky-600 hover:underline">
      المهمة #{event.openTaskId}
    </Link>
  );
}

interface Props {
  /** null = the record could not be loaded. */
  deviceParts: DevicePartEvent[] | null;
}

export function InstalledPartsSection({ deviceParts }: Props) {
  const [filter, setFilter] = useState<TypeFilter>('all');
  const events = useMemo(() => sortPartEvents(deviceParts ?? []), [deviceParts]);
  const current = useMemo(() => currentDeviceParts(events), [events]);
  const shown = filter === 'all' ? events : events.filter(event => typeKey(event) === filter);

  return (
    <SectionShell id="parts" title="القطع والملحقات" subtitle="المركّب على الجهاز وما طرأ عليه">
      {deviceParts === null ? (
        <p className="text-sm text-rose-600" role="alert">تعذّر تحميل قطع الجهاز. حدّث الصفحة وحاول مجدداً.</p>
      ) : events.length === 0 ? (
        <div className="py-6 text-center">
          <Wrench className="mx-auto h-6 w-6 text-slate-300" />
          <p className="mt-2 text-sm font-bold text-slate-600">لا قطع مسجّلة في النظام لهذا الجهاز</p>
          <p className="mt-1 text-xs text-slate-400">
            تظهر هنا القطع المركّبة في مهام التركيب والصيانة. قد تكون على الجهاز قطع رُكّبت قبل بدء التسجيل.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div>
            <h4 className="text-sm font-bold text-slate-700">القطع على الجهاز ({current.length})</h4>
            <p className="text-xs text-slate-400">بحسب آخر حدث مسجّل لكل قطعة</p>
            {current.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">كل القطع المسجّلة أُزيلت عن الجهاز.</p>
            ) : (
              <ul className="mt-2 divide-y divide-slate-100">
                {current.map(event => (
                  <li key={event.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-slate-800">{partName(event)}</span>
                        {event.partCodeSnapshot && <bdi className="font-mono text-xs text-slate-400">{event.partCodeSnapshot}</bdi>}
                        <TypeBadge event={event} />
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        آخر حدث: {EVENT_LABELS[event.eventType] ?? 'غير محدد'} بتاريخ {fmtDate(event)}، الكمية {event.quantity ?? 1}
                      </p>
                    </div>
                    <TaskLink event={event} />
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="border-t border-slate-100 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-bold text-slate-700">سجل القطع ({shown.length})</h4>
              <Tabs<TypeFilter>
                variant="pill"
                activeKey={filter}
                onChange={setFilter}
                tabs={[
                  { id: 'all', label: 'الكل' },
                  { id: 'periodic', label: 'دورية' },
                  { id: 'emergency', label: 'طارئة' },
                  { id: 'accessory', label: 'ملحق' },
                ]}
              />
            </div>
            {shown.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">لا قطع من هذا النوع في السجل.</p>
            ) : (
              <div className="mt-2 divide-y divide-slate-100">
                {shown.map(event => (
                  <details key={event.id} className="py-2.5">
                    <summary className="cursor-pointer text-sm text-slate-700">
                      <span className="text-xs text-slate-400">{fmtDate(event)}</span>
                      <span className="mx-2">{EVENT_LABELS[event.eventType] ?? 'حدث غير محدد'}: <strong>{partName(event)}</strong></span>
                      <TypeBadge event={event} />
                    </summary>
                    <div className="mt-2 flex items-start justify-between gap-3 ps-4 text-xs text-slate-500">
                      <div className="space-y-1">
                        <p>
                          الكمية {event.quantity ?? 1}، القيمة{' '}
                          {Number(event.lineTotal ?? 0).toLocaleString('ar-SY', { numberingSystem: 'latn' })} ل.س
                        </p>
                        {event.partCodeSnapshot && <p>الرمز: <bdi className="font-mono">{event.partCodeSnapshot}</bdi></p>}
                        {event.notes && <p>{event.notes}</p>}
                      </div>
                      <TaskLink event={event} />
                    </div>
                  </details>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </SectionShell>
  );
}

export default InstalledPartsSection;
