// Header card (task-detail-page.md §2): type and number, client, branch,
// creation date, «derived from»; then the primary action, status, priority and
// the execution channels the type allows (DEC-027 D2).
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { LucideIcon } from '../../ui/icons';
import { Building2, CalendarDays, Footprints, Link2, Store, UserRound, Smartphone } from '../../ui/icons';
import { OPEN_TASK_STATUS_LABELS, OPEN_TASK_TYPE_LABELS, type OpenTaskStatus } from '@golden-crm/shared';
import { formatDate } from '../shared';
import { Chip } from './primitives';

export const TASK_STATUS_TONES: Record<string, string> = {
  open: 'bg-sky-50 text-sky-700 border-sky-200',
  needs_follow_up: 'bg-amber-50 text-amber-700 border-amber-200',
  assigned: 'bg-violet-50 text-violet-700 border-violet-200',
  in_scheduling: 'bg-blue-50 text-blue-700 border-blue-200',
  scheduled: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  waiting_execution: 'bg-teal-50 text-teal-700 border-teal-200',
  in_execution: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  ended: 'bg-cyan-50 text-cyan-700 border-cyan-200',
  completed: 'bg-green-50 text-green-700 border-green-200',
  closed: 'bg-slate-100 text-slate-700 border-slate-200',
  cancelled: 'bg-slate-200 text-slate-600 border-slate-300',
};

const PRIORITY: Record<string, { label: string; tone: string }> = {
  high: { label: 'أولوية عالية', tone: 'bg-rose-50 text-rose-700 border-rose-200' },
  medium: { label: 'أولوية متوسطة', tone: 'bg-amber-50 text-amber-700 border-amber-200' },
  low: { label: 'أولوية منخفضة', tone: 'bg-slate-100 text-slate-600 border-slate-200' },
};

// DEC-027 D2 — which types may also be done without a visit, and through which channel.
const OFFICE_TYPES = new Set([
  'installment_collection', 'device_delivery', 'gift_delivery', 'golden_warranty_card_delivery',
  'device_demo', 'golden_warranty_offer',
]);
const CUSTOMER_SELF_TYPES = new Set(['device_activation']);
// Types whose office path is built. The rest show the channel as coming soon.
const OFFICE_BUILT = new Set(['installment_collection', 'device_delivery', 'gift_delivery', 'golden_warranty_card_delivery', 'golden_warranty_offer', 'device_demo']);

export function allowedChannels(taskType: string): Array<{ key: string; label: string; icon: LucideIcon; soon?: boolean }> {
  const channels: Array<{ key: string; label: string; icon: LucideIcon; soon?: boolean }> = [{ key: 'field_visit', label: 'زيارة', icon: Footprints }];
  if (OFFICE_TYPES.has(taskType)) channels.push({ key: 'office', label: 'المكتب', icon: Store, soon: !OFFICE_BUILT.has(taskType) });
  // DEC-027 D8: built (activation confirmed from the customer).
  if (CUSTOMER_SELF_TYPES.has(taskType)) channels.push({ key: 'customer_self', label: 'الزبون نفسه', icon: Smartphone });
  return channels;
}

export default function TaskHeaderCard({ task, typeIcon: TypeIcon, typeIconColor = 'text-indigo-500', actions }: {
  task: any;
  typeIcon: LucideIcon;
  typeIconColor?: string;
  actions?: ReactNode;
}) {
  const taskType = task.taskType ?? task.task_type;
  const typeLabel = OPEN_TASK_TYPE_LABELS[taskType as keyof typeof OPEN_TASK_TYPE_LABELS] ?? taskType;
  const statusLabel = OPEN_TASK_STATUS_LABELS[task.status as OpenTaskStatus] ?? task.status;
  const priority = task.priority ? PRIORITY[task.priority] : null;
  const clientName = task.clientSnapshot?.name ?? task.clientName;

  return (
    <header className="rounded-2xl border border-slate-100 bg-white p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-slate-50 ring-1 ring-slate-100">
            <TypeIcon className={`h-6 w-6 ${typeIconColor}`} />
          </span>
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-slate-800">
              {typeLabel} <span className="font-mono text-slate-400">#{task.id}</span>
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
              {clientName && (
                task.clientId ? (
                  <Link to={`/clients/${task.clientId}`} className="inline-flex items-center gap-1 font-bold text-slate-700 hover:text-sky-600">
                    <UserRound className="h-3.5 w-3.5" /> {clientName}
                  </Link>
                ) : (
                  <span className="inline-flex items-center gap-1 font-bold text-slate-700"><UserRound className="h-3.5 w-3.5" /> {clientName}</span>
                )
              )}
              {task.branchName && <span className="inline-flex items-center gap-1"><Building2 className="h-3.5 w-3.5" /> فرع {task.branchName}</span>}
              <span className="inline-flex items-center gap-1"><CalendarDays className="h-3.5 w-3.5" /> أُنشئت {formatDate(task.createdAt)}</span>
              {task.originRefId && (
                <span className="inline-flex items-center gap-1 text-purple-700"><Link2 className="h-3.5 w-3.5" /> مشتقّة من #{task.originRefId}</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-col items-end gap-2.5">
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Chip tone={TASK_STATUS_TONES[task.status] ?? 'bg-slate-100 text-slate-600 border-slate-200'}>{statusLabel}</Chip>
            {priority ? <Chip tone={priority.tone}>{priority.label}</Chip> : <Chip>بلا أولوية</Chip>}
            {allowedChannels(taskType).map(c => (
              <Chip key={c.key} icon={c.icon} tone={c.soon ? 'bg-white text-slate-300 border-dashed border-slate-200' : 'bg-white text-slate-500 border-slate-200'}>
                {c.label}{c.soon ? ' · قريباً' : ''}
              </Chip>
            ))}
          </div>
        </div>
      </div>
    </header>
  );
}
