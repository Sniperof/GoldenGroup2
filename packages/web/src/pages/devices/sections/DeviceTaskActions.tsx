// «إضافة مهمة» on the device page, between the status strip and the tabs: the
// tasks that fit the device now, in three groups. Each button opens the form of
// its own type. A type that does not fit stays dimmed in its place and says why
// when pressed.
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import {
  AlertTriangle, CalendarClock, Gauge, PackageCheck, PlayCircle, Repeat, RotateCcw, Truck, Unplug, Wrench, Zap,
  type LucideIcon,
} from '../../../components/ui/icons';
import { taskCreatePermissionKey } from '@golden-crm/shared';
import Button from '../../../components/ui/Button';
import { DeviceTaskCreateModal } from '../../../components/devices/DeviceTaskCreateModal';
import { usePermissions } from '../../../hooks/usePermissions';
import { useCanCreateTask } from '../../../hooks/useCanCreateTask';
import { DEVICE_TASK_CONFIG, DEVICE_TASK_GROUPS, deviceTaskState, type DeviceTaskType } from '../../../lib/deviceTaskCreation';
import { getOpenTaskDetailPath } from '../../../lib/taskRoutes';

const ICONS: Record<DeviceTaskType, LucideIcon> = {
  emergency_maintenance: PlayCircle,
  periodic_maintenance: CalendarClock,
  device_checkup: Gauge,
  device_disconnection: Unplug,
  device_retrieval: PackageCheck,
  device_transfer: Repeat,
  device_return: RotateCcw,
  device_delivery: Truck,
  device_installation: Wrench,
  device_activation: Zap,
};

interface Props {
  device: any;
  tasks: any[];
  /** Why the device's tasks could not be loaded; open ones cannot be told then. */
  loadError?: string | null;
  onCreated: () => void;
}

export function DeviceTaskActions({ device, tasks, loadError, onCreated }: Props) {
  const navigate = useNavigate();
  const { hasPermission } = usePermissions();
  const canCreateGeneric = useCanCreateTask();
  const [creating, setCreating] = useState<DeviceTaskType | null>(null);
  const [explained, setExplained] = useState<DeviceTaskType | null>(null);

  // DEC-032: the generic path needs open_tasks.edit with the type's key; the
  // manual periodic path needs its type key alone (D3).
  const canCreate = (type: DeviceTaskType) => (
    type === 'periodic_maintenance' ? hasPermission(taskCreatePermissionKey(type)) : canCreateGeneric(type)
  );
  if (!DEVICE_TASK_GROUPS.some(group => group.types.some(canCreate))) return null;

  const groups = DEVICE_TASK_GROUPS.map(group => ({
    ...group,
    items: group.types.map(type => ({ type, state: deviceTaskState(type, device, tasks, canCreate(type)) })),
  }));
  const explainedState = explained && deviceTaskState(explained, device, tasks, canCreate(explained));

  function handleCreated(type: DeviceTaskType, taskId: number | null) {
    setCreating(null);
    const path = getOpenTaskDetailPath(type, taskId);
    toast.success(`أُنشئت مهمة ${DEVICE_TASK_CONFIG[type].name}${taskId ? ` #${taskId}` : ''}`, path
      ? { action: { label: 'فتح المهمة', onClick: () => navigate(path) } }
      : undefined);
    onCreated();
  }

  return (
    <section id="add-task" aria-labelledby="add-task-title" className="rounded-2xl border border-slate-100 bg-white px-4 py-3 shadow-sm">
      <h2 id="add-task-title" className="text-sm font-black text-slate-800">إضافة مهمة</h2>

      {loadError && (
        <p className="mt-2 flex items-center gap-1.5 text-xs font-bold text-amber-700">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> {loadError}
        </p>
      )}

      <div className="mt-2 space-y-2">
        {groups.map(group => (
          <div key={group.key} className="flex flex-wrap items-center gap-2">
            <span className="w-full text-xs font-bold text-slate-500 sm:w-32">{group.label}</span>
            {group.items.map(({ type, state }) => {
              if (state.kind === 'open') {
                return (
                  <Link
                    key={type}
                    to={getOpenTaskDetailPath(type, state.taskId) ?? '#'}
                    className="inline-flex h-8 items-center rounded-full border border-amber-200 bg-amber-50 px-4 text-xs font-bold text-amber-700 hover:bg-amber-100"
                  >
                    {DEVICE_TASK_CONFIG[type].label}: مفتوحة #{state.taskId}
                  </Link>
                );
              }
              if (state.kind === 'unavailable') {
                return (
                  <Button
                    key={type} size="sm" variant="ghost" icon={ICONS[type]}
                    className="opacity-60" aria-disabled title={state.reason}
                    onClick={() => setExplained(explained === type ? null : type)}
                  >
                    {DEVICE_TASK_CONFIG[type].label}
                  </Button>
                );
              }
              return (
                <Button
                  key={type} size="sm" variant="secondary" icon={ICONS[type]}
                  onClick={() => { setExplained(null); setCreating(type); }}
                >
                  {DEVICE_TASK_CONFIG[type].label}
                </Button>
              );
            })}
          </div>
        ))}
      </div>

      <p role="status" className={explainedState?.kind === 'unavailable' ? 'mt-2 text-xs font-bold text-slate-600' : 'sr-only'}>
        {explainedState?.kind === 'unavailable' ? explainedState.reason : ''}
      </p>

      {creating && (
        <DeviceTaskCreateModal
          key={creating}
          type={creating}
          device={device}
          onClose={() => setCreating(null)}
          onCreated={taskId => handleCreated(creating, taskId)}
        />
      )}
    </section>
  );
}

export default DeviceTaskActions;
