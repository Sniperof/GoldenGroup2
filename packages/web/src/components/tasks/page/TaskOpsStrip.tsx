// Operational strip (task-detail-page.md §2.1): the task's path through the
// four phases with their dates and a side flag, then four indicators — the
// fourth comes from the task type.
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { LucideIcon } from '../../ui/icons';
import {
  AlertTriangle, CalendarClock, CalendarDays, Check, ClipboardList, Flag, Hourglass, PlayCircle, Repeat2,
} from '../../ui/icons';
import { OPEN_TASK_PHASE_LABELS, STATUS_TO_PHASE, type OpenTaskPhase, type OpenTaskStatus } from '@golden-crm/shared';
import { getDueDateStatus, getExpectedDateStatus } from '../../../lib/taskDateStatus';
import { officeResultOf } from './primitives';
import { taskDecisionLabel } from '../../../lib/taskDecisionLabels';

const LATN = 'ar-SY-u-nu-latn';
const TERMINAL = new Set(['completed', 'closed', 'cancelled']);

export function shortDate(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new Date(value.length === 10 ? `${value}T12:00:00` : value).toLocaleDateString(LATN, { day: 'numeric', month: 'short' });
  } catch { return value; }
}

const PHASES: Array<{ key: OpenTaskPhase; icon: LucideIcon }> = [
  { key: 'waiting', icon: Hourglass },
  { key: 'planning', icon: ClipboardList },
  { key: 'execution', icon: PlayCircle },
  { key: 'closure', icon: Flag },
];
const PHASE_INDEX: Record<OpenTaskPhase, number> = { waiting: 0, planning: 1, execution: 2, closure: 3 };

/** First time the task entered each phase, read from the task log. */
function phaseDates(task: any, activity: any[]): Partial<Record<OpenTaskPhase, string>> {
  const dates: Partial<Record<OpenTaskPhase, string>> = { waiting: task.createdAt };
  const ordered = [...activity].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const e of ordered) {
    if (e.eventType !== 'status_change' && e.eventType !== 'created') continue;
    const phase = STATUS_TO_PHASE[e.newValue as OpenTaskStatus];
    if (phase && !dates[phase]) dates[phase] = e.createdAt;
  }
  if (TERMINAL.has(task.status) && !dates.closure) dates.closure = task.lastAttempt?.closedAt ?? task.updatedAt;
  return dates;
}

function sideFlag(task: any): { label: string; tone: string } | null {
  if (task.status === 'cancelled') return { label: 'ملغاة', tone: 'bg-slate-100 text-slate-600 border-slate-200' };
  if (task.activeVisit?.status === 'in_progress') return { label: 'الفريق عند الزبون الآن', tone: 'bg-indigo-50 text-indigo-700 border-indigo-200' };
  const office = officeResultOf(task);
  if (task.lastAttempt?.channel && task.lastAttempt.channel !== 'field_visit' && office && !office.reversedAt) {
    const from = task.lastAttempt.channel === 'customer_self' ? 'نتيجة من الزبون نفسه' : 'نتيجة من المكتب';
    return {
      label: office.canReverse ? `${from} · ضمن مهلة التعديل` : from,
      tone: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    };
  }
  const attempts = Number(task.attemptsCount ?? 0);
  if (attempts >= 1 && !TERMINAL.has(task.status)) {
    return { label: `المحاولة ${attempts + 1}`, tone: 'bg-amber-50 text-amber-700 border-amber-200' };
  }
  return null;
}

function Journey({ task, activity }: { task: any; activity: any[] }) {
  const phase = (task.phase ?? STATUS_TO_PHASE[task.status as OpenTaskStatus] ?? 'waiting') as OpenTaskPhase;
  const reached = PHASE_INDEX[phase];
  const done = (i: number) => i < reached || (i === reached && TERMINAL.has(task.status));
  const dates = phaseDates(task, activity);
  const flag = sideFlag(task);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
      <ol className="flex min-w-0 flex-1 items-center">
        {PHASES.map((step, i) => {
          const isDone = done(i);
          const current = i === reached && !isDone;
          const Icon = isDone ? Check : step.icon;
          const date = i <= reached ? shortDate(dates[step.key]) : null;
          return (
            <li key={step.key} className="flex min-w-0 flex-1 items-center last:flex-none">
              <div className="flex flex-col items-center gap-1 text-center">
                <span className={`flex h-8 w-8 items-center justify-center rounded-full border-2 ${
                  isDone ? 'border-emerald-500 bg-emerald-500 text-white'
                    : current ? 'border-sky-500 bg-sky-50 text-sky-600'
                      : 'border-slate-200 bg-white text-slate-300'
                }`}>
                  <Icon className="h-4 w-4" />
                </span>
                <span className={`max-w-16 text-[10px] font-bold leading-tight sm:max-w-none sm:whitespace-nowrap sm:text-[11px] ${isDone || current ? 'text-slate-700' : 'text-slate-400'}`}>
                  {OPEN_TASK_PHASE_LABELS[step.key]}
                </span>
                <span className="h-3 text-[10px] text-slate-400">{date ?? ''}</span>
              </div>
              {i < PHASES.length - 1 && <span className={`mx-1 mb-6 h-0.5 min-w-4 flex-1 ${i < reached ? 'bg-emerald-400' : 'bg-slate-200'}`} />}
            </li>
          );
        })}
      </ol>
      {flag && (
        <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold ${flag.tone}`}>
          <AlertTriangle className="h-3.5 w-3.5" /> {flag.label}
        </span>
      )}
    </div>
  );
}

export function Indicator({ icon: Icon, label, tone, main, mainTone = 'text-slate-800', sub, to, action }: {
  icon: LucideIcon; label: string; tone: string; main: ReactNode; mainTone?: string; sub?: ReactNode; to?: string; action?: ReactNode;
}) {
  const body = (
    <div className={`flex min-w-0 gap-3 rounded-xl border border-slate-100 bg-slate-50/60 p-3 ${to ? 'transition-colors hover:border-sky-200 hover:bg-sky-50/40' : ''}`}>
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${tone}`}><Icon className="h-4 w-4" /></span>
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-semibold text-slate-500">{label}</div>
        <div className={`truncate text-sm font-black ${mainTone}`}>{main}</div>
        {sub && <div className="mt-0.5 truncate text-[11px] text-slate-500">{sub}</div>}
      </div>
      {action}
    </div>
  );
  return to ? <Link to={to}>{body}</Link> : body;
}

function DueIndicator({ task }: { task: any }) {
  const ref = TERMINAL.has(task.status) ? (task.lastAttempt?.closedAt ?? task.updatedAt ?? null) : null;
  const status = task.dueDate ? getDueDateStatus(task.dueDate, ref) : null;
  return (
    <Indicator
      icon={CalendarDays} label="التاريخ المطلوب" tone="bg-indigo-100 text-indigo-700"
      main={shortDate(task.dueDate) ?? 'غير محدد'}
      mainTone={task.dueDate ? (status?.tone === 'overdue' && !TERMINAL.has(task.status) ? 'text-rose-600' : 'text-slate-800') : 'text-slate-400'}
      sub={status ? status.label : undefined}
    />
  );
}

/** A task waiting for follow-up is planned by its follow-up date (DEC-006 D36), so that date leads. */
function FollowUpIndicator({ task, onEdit }: { task: any; onEdit?: () => void }) {
  const status = getExpectedDateStatus(task.expectedDate);
  const reached = status && status.daysOffset <= 0 ? status : null;
  const required = shortDate(task.dueDate);
  return (
    <Indicator
      icon={CalendarDays} label="موعد المتابعة" tone="bg-indigo-100 text-indigo-700"
      main={shortDate(task.expectedDate) ?? 'لم يُحدَّد موعد متابعة'}
      mainTone={!task.expectedDate ? 'text-slate-400' : reached ? reached.textClass : 'text-slate-800'}
      sub={[reached?.shortLabel, required && `المطلوب أصلاً: ${required}`].filter(Boolean).join(' · ') || undefined}
      action={onEdit && (
        <button type="button" onClick={onEdit}
          className="shrink-0 self-start rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-bold text-sky-700 transition-colors hover:border-sky-300 hover:bg-sky-50">
          {task.expectedDate ? 'تغيير الموعد' : 'تحديد الموعد'}
        </button>
      )}
    />
  );
}

function AttemptsIndicator({ task }: { task: any }) {
  const count = Number(task.attemptsCount ?? 0);
  const last = task.lastAttempt;
  const taskType = task.taskType ?? task.task_type;
  return (
    <Indicator
      icon={Repeat2} label="المحاولات" tone="bg-amber-100 text-amber-700"
      main={count === 0 ? 'لا محاولات بعد' : `${count} ${count === 1 ? 'محاولة' : 'محاولات'}`}
      mainTone={count === 0 ? 'text-slate-400' : 'text-slate-800'}
      sub={last ? `آخرها: ${taskDecisionLabel(last.finalDecision, taskType)}${last.channel === 'office' ? ' · من المكتب' : last.channel === 'customer_self' ? ' · من الزبون نفسه' : ''}` : undefined}
    />
  );
}

function VisitIndicator({ task }: { task: any }) {
  const active = task.activeVisit;
  if (active) {
    const live = active.status === 'in_progress';
    return (
      <Indicator
        icon={CalendarClock} label={live ? 'الزيارة الجارية' : 'الزيارة القادمة'} tone="bg-sky-100 text-sky-700"
        main={`${shortDate(active.scheduledDate) ?? '—'}${active.scheduledTime ? ` · ${String(active.scheduledTime).slice(0, 5)}` : ''}`}
        sub={`زيارة #${active.id}`} to={`/field-visits/${active.id}`}
      />
    );
  }
  if (TERMINAL.has(task.status) && task.lastAttempt?.closedAt) {
    return (
      <Indicator icon={Check} label="تاريخ الإتمام" tone="bg-emerald-100 text-emerald-700"
        main={shortDate(task.lastAttempt.closedAt)}
        sub={task.lastAttempt.visitId ? `زيارة #${task.lastAttempt.visitId}` : task.lastAttempt.channel === 'office' ? 'من المكتب' : task.lastAttempt.channel === 'customer_self' ? 'من الزبون نفسه' : undefined}
        to={task.lastAttempt.visitId ? `/field-visits/${task.lastAttempt.visitId}` : undefined}
      />
    );
  }
  return <Indicator icon={CalendarClock} label="الزيارة القادمة" tone="bg-slate-100 text-slate-500" main="غير مجدولة" mainTone="text-slate-400" />;
}

/** Default fourth indicator when the type has none: the expected follow-up date. */
export function ExpectedIndicator({ task }: { task: any }) {
  const ref = TERMINAL.has(task.status) ? (task.lastAttempt?.closedAt ?? task.updatedAt ?? null) : null;
  const status = task.expectedDate ? getExpectedDateStatus(task.expectedDate, ref) : null;
  return (
    <Indicator icon={Hourglass} label="المتابعة المتوقعة" tone="bg-violet-100 text-violet-700"
      main={shortDate(task.expectedDate) ?? 'غير محددة'}
      mainTone={task.expectedDate ? 'text-slate-800' : 'text-slate-400'}
      sub={status?.label}
    />
  );
}

export default function TaskOpsStrip({ task, activity, fourth, onEditFollowUp }: {
  task: any; activity: any[]; fourth?: ReactNode; onEditFollowUp?: () => void;
}) {
  const followUp = task.status === 'needs_follow_up';
  return (
    <section className="space-y-4 rounded-2xl border border-slate-100 bg-white p-5 shadow-sm">
      <Journey task={task} activity={activity} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {followUp ? <FollowUpIndicator task={task} onEdit={onEditFollowUp} /> : <DueIndicator task={task} />}
        <AttemptsIndicator task={task} />
        <VisitIndicator task={task} />
        {fourth ?? (followUp ? <DueIndicator task={task} /> : <ExpectedIndicator task={task} />)}
      </div>
    </section>
  );
}
