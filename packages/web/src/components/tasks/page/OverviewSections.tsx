// «نظرة عامة» sections (task-detail-page.md §2.2, §2.3, §4): task details,
// appointment and team, and creation data. The type's own section sits
// between the team and the creation data.
import { Link } from 'react-router-dom';
import { CalendarClock, Quote, Store, UserRound } from '../../ui/icons';
import { labelOf, OPEN_TASK_STATUS_LABELS, type OpenTaskStatus } from '@golden-crm/shared';
import Select from '../../ui/Select';
import { formatDate, formatDateTime } from '../shared';
import { getExpectedDateStatus } from '../../../lib/taskDateStatus';
import { Avatar, CalendarTile, Chip, Field, FieldGrid, SectionShell, officeResultOf } from './primitives';
import { travellingSlots, typedTeam } from '../../teams/TeamView';

const FAMILY_LABELS: Record<string, string> = {
  marketing: 'تسويق', sales: 'مبيعات', delivery: 'تسليم', maintenance: 'صيانة',
  emergency: 'طوارئ', collection: 'تحصيل', service: 'خدمة', warranty: 'كفالة',
};

const PRIORITY_LABELS: Record<string, string> = { high: 'عالية', medium: 'متوسطة', low: 'منخفضة' };

const SOURCE_CONTEXT_LABELS: Record<string, string> = {
  contract: 'عقد', contracts: 'عقد', open_task: 'مهمة', open_tasks: 'مهمة', gift_records: 'سجل هدية',
  service_request: 'طلب خدمة', service_requests: 'طلب خدمة', complaint: 'شكوى', complaints: 'شكوى',
  field_visit: 'زيارة', field_visits: 'زيارة', installed_device: 'جهاز', installed_devices: 'جهاز',
  contract_installment: 'قسط عقد', emergency_ticket: 'طلب طوارئ', emergency_maintenance: 'صيانة طارئة',
  periodic_result: 'نتيجة صيانة دورية', collection_result: 'نتيجة تحصيل',
  device_delivery: 'تسليم جهاز', device_installation: 'تركيب جهاز',
};

// Mirror of DEC-004 D13 — the 7 canonical creation_origin values.
const CREATION_ORIGIN_LABELS: Record<string, string> = {
  branch_plan: 'خطة الفرع',
  service_request_call: 'طلب خدمة (مكالمة)',
  telemarketing_inline_booking: 'حجز من التيليماركتر',
  cascading_during_visit: 'مضافة أثناء الزيارة',
  manual_creation: 'إنشاء يدوي',
  emergency_request: 'طلب طوارئ',
  system_trigger: 'تلقائي (نظام)',
};
const LEGACY_SOURCE_LABELS: Record<string, string> = {
  manual: 'يدوي', system: 'تلقائي', system_auto: 'تلقائي', telemarketing: 'تيليماركتر',
  follow_up_task: 'مهمة متابعة', emergency_ticket: 'طلب طوارئ',
};

function creationOrigin(task: any): string | null {
  if (task?.creationOrigin) return labelOf(CREATION_ORIGIN_LABELS, task.creationOrigin);
  if (task?.source) return labelOf(LEGACY_SOURCE_LABELS, task.source);
  return null;
}

const status = (code?: string | null) => (code ? labelOf(OPEN_TASK_STATUS_LABELS, code): null);

export type PriorityValue = '' | 'high' | 'medium' | 'low';

export function TaskDetailsSection({ task, priority, onPriorityChange, prioritySaving, priorityError, canEdit }: {
  task: any;
  priority: PriorityValue;
  onPriorityChange: (next: PriorityValue) => void;
  prioritySaving: boolean;
  priorityError: string;
  canEdit: boolean;
}) {
  const source = task.sourceContextType
    ? `${labelOf(SOURCE_CONTEXT_LABELS, task.sourceContextType)}${task.sourceContextId ? ` #${task.sourceContextId}` : ''}`
    : null;
  const parentLink = task.originRefId ? (
    <span>مهمة #{task.originRefId}</span>
  ) : null;
  return (
    <SectionShell id="task-details" title="تفاصيل المهمة" subtitle="لماذا أُنشئت المهمة وأين وصلت">
      <div className="space-y-5">
        <div className="flex gap-3 rounded-xl border border-indigo-100 bg-indigo-50/50 p-4">
          <Quote className="h-5 w-5 shrink-0 text-indigo-300" />
          <div className="min-w-0">
            <div className="text-[11px] font-bold text-indigo-500">سبب الإنشاء</div>
            <p className="mt-0.5 whitespace-pre-wrap text-sm font-semibold leading-relaxed text-slate-800">
              {task.creationReason || <span className="text-slate-300">—</span>}
            </p>
          </div>
        </div>
        <FieldGrid>
          <Field label="سبب الانتظار" value={task.waitingReasonText} />
          <Field label="آخر حالة انتظار" value={task.lastWaitingStatus && task.lastWaitingStatus !== task.status ? status(task.lastWaitingStatus) : null} />
          <Field label="آخر تحديث على محاولة" value={task.lastAttempt?.closedAt ? formatDateTime(task.lastAttempt.closedAt) : null} />
          <Field label="سبب الإلغاء" value={task.cancellationReason ? <span className="text-rose-700">{task.cancellationReason}</span> : null} />
          <Field label="المصدر" value={source} />
          <Field label="المهمة الأم" value={parentLink} />
          <Field label="العائلة" value={task.taskFamily ? labelOf(FAMILY_LABELS, task.taskFamily): null} />
          <div className="min-w-0">
            <dt className="text-[11px] font-bold text-slate-400">الأولوية</dt>
            <dd className="mt-1">
              {canEdit ? (
                <div className="flex flex-col items-start gap-1">
                  <Select<PriorityValue>
                    value={priority}
                    onChange={onPriorityChange}
                    disabled={prioritySaving}
                    placeholder="غير محددة"
                    ariaLabel="الأولوية"
                    size="sm"
                    className="min-w-36"
                    options={[
                      { value: 'high', label: PRIORITY_LABELS.high },
                      { value: 'medium', label: PRIORITY_LABELS.medium },
                      { value: 'low', label: PRIORITY_LABELS.low },
                    ]}
                  />
                  {prioritySaving && <span className="text-xs text-slate-400">جارٍ الحفظ...</span>}
                  {priorityError && <span className="text-xs text-rose-600">{priorityError}</span>}
                </div>
              ) : (
                <span className="text-sm font-semibold text-slate-800">{task.priority ? PRIORITY_LABELS[task.priority] : 'غير محددة'}</span>
              )}
            </dd>
          </div>
        </FieldGrid>
      </div>
    </SectionShell>
  );
}

const ROLE_TONES: Record<string, { label: string; chip: string; avatar: string }> = {
  supervisor: { label: 'مشرف', chip: 'bg-indigo-50 text-indigo-700 border-indigo-200', avatar: 'bg-indigo-100 text-indigo-700' },
  technician: { label: 'فني', chip: 'bg-sky-50 text-sky-700 border-sky-200', avatar: 'bg-sky-100 text-sky-700' },
  trainee: { label: 'متدرب', chip: 'bg-amber-50 text-amber-700 border-amber-200', avatar: 'bg-amber-100 text-amber-700' },
  office: { label: 'من المكتب', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200', avatar: 'bg-emerald-100 text-emerald-700' },
};

function MemberCard({ role, name, label }: { role: keyof typeof ROLE_TONES; name?: string | null; label?: string }) {
  // DEC-026: a typed team names its own slots; the role picks only the colour.
  const tone = label ? { ...ROLE_TONES[role], label } : ROLE_TONES[role];
  if (!name) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-dashed border-slate-200 p-3 text-slate-400">
        <span className="flex h-10 w-10 items-center justify-center rounded-full border border-dashed border-slate-300"><UserRound className="h-4 w-4" /></span>
        <div>
          <div className="text-sm font-bold">غير محدد</div>
          <div className="text-[11px]">{tone.label}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 rounded-xl border border-slate-100 bg-white p-3 shadow-sm">
      <Avatar name={name} tone={tone.avatar} />
      <div className="min-w-0">
        <div className="truncate text-sm font-bold text-slate-800">{name}</div>
        <Chip tone={tone.chip}>{tone.label}</Chip>
      </div>
    </div>
  );
}

export function ScheduleTeamSection({ task }: { task: any }) {
  const active = task.activeVisit;
  const last = task.lastAttempt;
  const terminal = ['completed', 'closed', 'cancelled'].includes(task.status);
  const slot = active
    ? { label: active.status === 'in_progress' ? 'الزيارة الجارية' : 'الزيارة القادمة', date: active.scheduledDate, time: active.scheduledTime, visitId: active.id, tone: 'sky' as const }
    : last
      ? { label: terminal ? 'آخر محاولة · الإتمام' : 'آخر محاولة', date: last.scheduledDate ?? last.closedAt, time: last.scheduledTime, visitId: last.visitId, tone: (terminal ? 'emerald' : 'slate') as 'emerald' | 'slate', office: Boolean(last.channel && last.channel !== 'field_visit') }
      : null;
  const ref = terminal ? (last?.closedAt ?? task.updatedAt ?? null) : null;
  const expectedStatus = task.expectedDate ? getExpectedDateStatus(task.expectedDate, ref) : null;
  const team = task.teamSnapshot;
  // In a plan but not booked yet: the team is the plan's, nothing is frozen on the task.
  const planned = task.plannedTeam;
  const latestOffice = officeResultOf(task);
  const office = latestOffice && task.lastAttempt?.channel && task.lastAttempt.channel !== 'field_visit' && !latestOffice.reversedAt ? latestOffice : null;

  return (
    <SectionShell id="schedule-team" title="الموعد والفريق" subtitle="متى تُنفَّذ المهمة ومن ينفّذها">
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4">
          {slot?.date ? (
            <div className="flex items-center gap-4">
              <CalendarTile date={String(slot.date)} tone={slot.tone} />
              <div className="min-w-0 space-y-1">
                <div className="text-[11px] font-bold text-slate-400">{slot.label}</div>
                {slot.time && <div className="text-lg font-black text-slate-800" dir="ltr">{String(slot.time).slice(0, 5)}</div>}
                {slot.visitId ? (
                  <Link to={`/field-visits/${slot.visitId}`} className="text-xs font-bold text-sky-600 hover:underline">زيارة #{slot.visitId}</Link>
                ) : 'office' in slot && slot.office ? (
                  <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700"><Store className="h-3.5 w-3.5" /> من المكتب</span>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3 rounded-xl border border-dashed border-slate-200 p-4 text-slate-400">
              <CalendarClock className="h-6 w-6" />
              <div className="text-sm font-bold">لا موعد بعد — لم تُحجز المهمة في زيارة</div>
            </div>
          )}
          <FieldGrid>
            <Field label="التاريخ المتوقع" value={task.expectedDate ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {formatDate(task.expectedDate)}
                {expectedStatus && <span className={`rounded px-1.5 py-0.5 text-[11px] font-bold ${expectedStatus.badgeClass}`}>{expectedStatus.label}</span>}
              </span>
            ) : null} />
            <Field label="الفرع" value={task.branchName} />
          </FieldGrid>
        </div>

        <div>
          <div className="mb-2 text-[11px] font-bold text-slate-400">الفريق</div>
          {office ? (
            <div className="grid gap-2">
              <MemberCard role="office" name={office.recordedBy} />
            </div>
          ) : typedTeam(team) ? (
            <div className="space-y-2">
              {typedTeam(team)!.typeName && <Chip tone="bg-slate-50 text-slate-600 border-slate-200">{typedTeam(team)!.typeName}</Chip>}
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
                {travellingSlots(typedTeam(team)!).flatMap(slot => slot.members.map(member => (
                  <MemberCard key={`${slot.slotKey}-${member.id}`} role={slot.slotFunction === 'lead' ? 'supervisor' : 'technician'} name={member.name} label={slot.label} />
                )))}
              </div>
            </div>
          ) : team ? (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
              <MemberCard role="supervisor" name={team.supervisor?.name} />
              <MemberCard role="technician" name={team.technician?.name} />
              {team.trainee && <MemberCard role="trainee" name={team.trainee.name} />}
            </div>
          ) : planned ? (
            <div className="rounded-xl border border-sky-100 bg-sky-50/50 p-4">
              <div className="text-sm font-bold text-slate-800">
                {planned.label ? `ضمن خطة ${planned.label}` : 'ضمن خطة فريق غير موجود في جدول ذلك اليوم'}
              </div>
              <div className="mt-1 text-xs text-slate-500">يوم الخطة {formatDate(planned.date)}</div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-200 p-4 text-sm font-bold text-slate-400">لم يُعيَّن فريق بعد</div>
          )}
          {team?.assignedAt && !office && <div className="mt-2 text-[11px] text-slate-400">عُيّن {formatDateTime(team.assignedAt)}</div>}
        </div>
      </div>
    </SectionShell>
  );
}

export function CreationSection({ task }: { task: any }) {
  const origin = creationOrigin(task);
  return (
    <SectionShell id="creation" title="بيانات الإنشاء" subtitle="من أنشأ المهمة ومن أين">
      <div className="flex flex-wrap items-center gap-6">
        <div className="flex items-center gap-3">
          <Avatar name={task.createdByName ?? 'النظام'} size="md" />
          <div>
            <div className="text-sm font-bold text-slate-800">{task.createdByName || 'النظام'}</div>
            {origin ? <Chip tone="bg-violet-50 text-violet-700 border-violet-200">{origin}</Chip> : <span className="text-xs text-slate-300">—</span>}
          </div>
        </div>
        <dl className="grid flex-1 grid-cols-2 gap-4">
          <Field label="تاريخ الإنشاء" value={formatDateTime(task.createdAt)} />
          <Field label="آخر تحديث" value={formatDateTime(task.updatedAt)} />
        </dl>
      </div>
    </SectionShell>
  );
}
