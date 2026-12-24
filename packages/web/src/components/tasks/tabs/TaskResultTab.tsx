// «التنفيذ والنتيجة» (task-detail-page.md §2.3, §3.5, §5): the effective
// result — decision, executor card, context notice, fields — then every
// attempt (visits and office results) as a vertical timeline.
// A visit result is read-only here and is edited from its visit (DEC-023 D1);
// only an office result carries its revert on this page (DEC-027 §3).
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { api } from '../../../lib/api';
import { publicErrorText } from '../../../lib/uiErrors';
import { Link } from 'react-router-dom';
import {
  Ban, CheckCircle2, ChevronLeft, CircleDashed, Clock, Footprints, Info, Link2, RotateCcw, Store, XCircle,
} from '../../ui/icons';
import { FIELD_VISIT_STATUS_LABELS, labelOf, OPEN_TASK_STATUS_LABELS, type OpenTaskStatus } from '@golden-crm/shared';
import { formatDate, formatDateTime } from '../shared';
import type { TaskResultRendererProps } from '../types';
import { taskDecisionLabel } from '../../../lib/taskDecisionLabels';
import { Avatar, Chip, Field, FieldGrid, SectionEmpty, SectionShell, officeResultOf } from '../page/primitives';

const TERMINAL_STATUSES = new Set(['completed', 'closed', 'cancelled']);

const POSITIVE = new Set([
  'device_sold', 'accepted', 'delivered_successfully', 'installed_successfully', 'resolved', 'paid_full',
  'activated', 'activated_successfully', 'performed', 'delivered', 'disconnected_successfully',
  'retrieved_successfully', 'returned_successfully', 'transferred_successfully',
]);
const NEGATIVE = new Set([
  'cancelled', 'rejected', 'refused_gift', 'refused_delivery', 'refused_installation', 'unresolved', 'refused_to_pay',
]);

function decisionTone(code?: string | null): { icon: typeof CheckCircle2; ring: string; text: string } {
  if (!code) return { icon: CircleDashed, ring: 'bg-slate-100 text-slate-400', text: 'text-slate-500' };
  if (POSITIVE.has(code)) return { icon: CheckCircle2, ring: 'bg-emerald-100 text-emerald-600', text: 'text-emerald-700' };
  if (NEGATIVE.has(code)) return { icon: XCircle, ring: 'bg-rose-100 text-rose-600', text: 'text-rose-700' };
  return { icon: Clock, ring: 'bg-amber-100 text-amber-600', text: 'text-amber-700' };
}

const VISIT_STATUS_LABELS: Record<string, { label: string; cls: string }> = {
  scheduled: { label: FIELD_VISIT_STATUS_LABELS.scheduled, cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  in_progress: { label: FIELD_VISIT_STATUS_LABELS.in_progress, cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  ended: { label: FIELD_VISIT_STATUS_LABELS.ended, cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  completed: { label: FIELD_VISIT_STATUS_LABELS.completed, cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  not_completed: { label: FIELD_VISIT_STATUS_LABELS.not_completed, cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  cancelled: { label: FIELD_VISIT_STATUS_LABELS.cancelled, cls: 'bg-slate-100 text-slate-500 border-slate-200' },
  closed: { label: FIELD_VISIT_STATUS_LABELS.closed, cls: 'bg-slate-200 text-slate-700 border-slate-300' },
};

const CHANNEL_LABELS: Record<string, string> = { field_visit: 'زيارة ميدانية', office: 'من المكتب', customer_self: 'الزبون نفسه' };

function derivedOutcome(finalDecision: string | null, task: any, preOffers: any[] = []): string {
  const offers = Array.isArray(task.offers) && task.offers.length > 0 ? task.offers : preOffers;
  const count = (response: string) => offers.filter((offer: any) => offer?.customerResponse === response).length;
  const accepted = count('accepted');
  const rejected = count('rejected');
  const extension = count('extension_requested');
  const total = offers.length;
  if (finalDecision === 'offer_presented') {
    if (accepted > 0) return accepted === 1 ? 'بيع عبر عرض مقبول' : `بيع عبر ${accepted} عروض مقبولة`;
    if (extension > 0) return extension === 1 ? 'بانتظار متابعة عرض عليه مهلة' : `بانتظار متابعة ${extension} عروض عليها مهلة`;
    if (total > 0 && rejected === total) return 'لم يتم البيع - كل العروض مرفوضة';
    if (total > 0) return 'تقديم عرض - بانتظار ردود مكتملة';
    return 'تقديم عرض - لا توجد عروض مقروءة';
  }
  if (finalDecision === 'device_sold') return 'بيع مباشر';
  if (finalDecision === 'delivered_successfully') return 'تم تسليم كامل الكمية المعتمدة';
  if (finalDecision === 'refused_gift') return 'رفض المستفيد كامل مجموعة الهدايا';
  if (finalDecision === 'rescheduled') return 'مؤجلة / تحتاج متابعة';
  if (finalDecision === 'cancelled') return 'ألغيت / لم تنجز';
  if (finalDecision) return taskDecisionLabel(finalDecision, task.taskType ?? task.task_type);
  return 'غير مسجلة بعد';
}

const REASON_CATALOG: Record<string, Record<string, string>> = {
  emergency_maintenance: { rescheduled: 'emergency_maintenance_reschedule_reasons', cancelled: 'emergency_cancelled_reason' },
  periodic_maintenance: { rescheduled: 'periodic_maintenance_reschedule_reasons', cancelled: 'visit_cancellation_reasons' },
  device_activation: { activation_failed: 'device_activation_failure_reasons', device_issue: 'device_activation_reschedule_reasons' },
  device_delivery: { rescheduled: 'device_delivery_reschedule_reasons', delivery_failed: 'device_delivery_failure_reasons' },
  device_disconnection: { rescheduled: 'device_disconnection_reschedule_reasons', disconnection_failed: 'device_disconnection_failure_reasons' },
  device_installation: { installation_incomplete: 'installation_incomplete_reason', refused_installation: 'installation_refusal_reason' },
  device_checkup: { reschedule: 'device_checkup_reschedule_reasons', customer_refused_checkup: 'device_checkup_refusal_reasons' },
  device_retrieval: { reschedule: 'device_retrieval_reschedule_reasons', customer_refused_retrieval: 'device_retrieval_refusal_reasons' },
  device_return: { reschedule: 'device_return_reschedule_reasons', customer_refused_return: 'device_return_refusal_reasons' },
  device_transfer: { reschedule: 'device_transfer_reschedule_reasons', customer_refused_transfer: 'device_transfer_refusal_reasons' },
  installment_collection: { paid_partial: 'collection_partial_payment_reasons', rescheduled: 'collection_reschedule_reasons', refused_to_pay: 'collection_refusal_reasons' },
  golden_warranty_offer: { rescheduled: 'golden_offer_followup_reasons', cancelled: 'golden_offer_rejection_reasons' },
  golden_warranty_card_delivery: { rescheduled: 'golden_card_followup_reasons', cancelled: 'golden_card_rejection_reasons' },
};

function LastAttemptReason({ category, code, label }: { category?: string; code?: string; label?: string }) {
  const [lookup, setLookup] = useState<{ category: string; code: string; label?: string }>();
  useEffect(() => {
    if (!category || !code || label) return;
    let active = true;
    api.systemLists.getItemsByCode(category)
      .then(items => {
        if (!active) return;
        const reason = /^\d+$/.test(code)
          ? items.find(item => String(item.id) === code)
          : items.find(item => item.value === code);
        setLookup({ category, code, label: publicErrorText(reason?.metadata?.label) ?? publicErrorText(reason?.value) });
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [category, code, label]);

  const configuredLabel = lookup?.category === category && lookup?.code === code ? lookup?.label : null;
  return <span className="text-rose-700">{label ?? configuredLabel ?? publicErrorText(code) ?? 'سبب غير محدد'}</span>;
}

export interface TaskResultTabProps {
  task: any;
  hasResult: boolean;
  attempts?: any[];
  /** Custom result renderer provided by the task type (e.g. device demo pre-offers table). */
  ResultRenderer?: ComponentType<TaskResultRendererProps>;
  /** Extra data forwarded to the custom renderer */
  rendererProps?: Partial<TaskResultRendererProps>;
  /** Actions on the result from the task type — office revert only (§3.5). */
  resultActions?: ReactNode;
  /** The type's own sections, e.g. the faults of a maintenance. */
  resultSections?: ReactNode;
}

export default function TaskResultTab({ task, hasResult, attempts = [], ResultRenderer, rendererProps, resultActions, resultSections }: TaskResultTabProps) {
  const taskType = task.taskType ?? task.task_type;
  const statusLabel = labelOf(OPEN_TASK_STATUS_LABELS, task.status);
  const isTerminal = TERMINAL_STATUSES.has(task.status);
  const supersession = task.periodicSupersession ?? null;
  const lastAttempt = task.lastAttempt ?? null;
  const detail = task.lastAttemptDetail ?? null;
  const taskDecision: string | null = isTerminal ? (lastAttempt?.finalDecision ?? null) : null;
  const attemptDecision: string | null = lastAttempt?.finalDecision ?? null;
  const activeVisit = task.activeVisit ?? null;
  const cancelledBeforeScheduling = task.status === 'cancelled' && !attemptDecision;
  const effectiveHasResult = hasResult || Boolean(supersession) || cancelledBeforeScheduling || Boolean(attemptDecision);

  const officeResult = officeResultOf(task) && lastAttempt?.channel && lastAttempt.channel !== 'field_visit' ? officeResultOf(task) : null;
  // A reverted office result is shown but not numbered: it is not an execution
  // attempt (owner rule 2026-11-29, visit and office).
  let counted = 0;
  const attemptNumbers = attempts.map((at: any) => (at.revertedAt ? 0 : ++counted));
  const channel = lastAttempt?.channel ?? (lastAttempt ? 'field_visit' : null);
  const executor: string | null = officeResult?.recordedBy
    ?? detail?.closedByEmployeeName
    ?? task.teamSnapshot?.technician?.name
    ?? task.teamSnapshot?.supervisor?.name
    ?? null;

  const headline = supersession
    ? (supersession.reason === 'superseded_within_emergency' ? 'مُكتفى عنها ضمن صيانة طارئة' : 'مُكتفى عنها ضمن صيانة دورية')
    : cancelledBeforeScheduling
      ? 'ألغيت قبل الجدولة'
      : attemptDecision
        ? taskDecisionLabel(attemptDecision, taskType)
        : 'لا توجد نتيجة مسجلة بعد';
  const tone = supersession ? decisionTone('resolved') : cancelledBeforeScheduling ? decisionTone('cancelled') : decisionTone(attemptDecision);
  const DecisionIcon = cancelledBeforeScheduling ? Ban : supersession ? Link2 : tone.icon;

  const completedAt = supersession?.at
    ? formatDateTime(supersession.at)
    : cancelledBeforeScheduling && task.updatedAt
      ? formatDateTime(task.updatedAt)
      : isTerminal && lastAttempt?.closedAt ? formatDateTime(lastAttempt.closedAt) : null;

  return (
    <>
      <SectionShell
        id="result"
        title="النتيجة"
        subtitle={isTerminal ? 'النتيجة الفعّالة التي أغلقت المهمة' : 'آخر نتيجة مسجلة — المهمة ما زالت قيد المتابعة'}
        actions={lastAttempt?.visitId ? (
          <Link to={`/field-visits/${lastAttempt.visitId}`} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 hover:border-sky-200 hover:text-sky-700">
            فتح الزيارة #{lastAttempt.visitId} <ChevronLeft className="h-3.5 w-3.5" />
          </Link>
        ) : undefined}
      >
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-5">
            <div className="flex items-center gap-3">
              <span className={`flex h-14 w-14 items-center justify-center rounded-2xl ${tone.ring}`}><DecisionIcon className="h-7 w-7" /></span>
              <div>
                <div className={`text-xl font-black ${effectiveHasResult ? tone.text : 'text-slate-400'}`}>{headline}</div>
                <div className="mt-0.5 text-xs text-slate-500">حالة المهمة: {statusLabel}</div>
              </div>
            </div>
            {lastAttempt && (
              <div className="flex items-center gap-3 rounded-xl border border-slate-100 bg-slate-50/60 px-3 py-2 sm:mr-auto">
                <Avatar name={executor ?? '؟'} />
                <div className="min-w-0">
                  <div className="text-sm font-bold text-slate-800">{executor ?? 'المنفّذ غير معروف'}</div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                    <Chip tone={channel === 'office' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-sky-50 text-sky-700 border-sky-200'}
                      icon={channel === 'office' ? Store : Footprints}>
                      {CHANNEL_LABELS[channel ?? 'field_visit'] ?? channel}
                    </Chip>
                    {lastAttempt.closedAt && <span>{formatDateTime(lastAttempt.closedAt)}</span>}
                  </div>
                </div>
              </div>
            )}
          </div>

          {activeVisit && !isTerminal && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-100 bg-sky-50 px-4 py-3 text-sm text-sky-800">
              <span className="inline-flex items-center gap-2 font-semibold"><Info className="h-4 w-4" /> المهمة محجوزة في زيارة — تُسجَّل النتيجة من داخل الزيارة.</span>
              <Link to={`/field-visits/${activeVisit.id}`} className="inline-flex items-center gap-1 font-bold text-sky-700 hover:underline">
                فتح الزيارة #{activeVisit.id} <ChevronLeft className="h-4 w-4" />
              </Link>
            </div>
          )}
          {lastAttempt && !isTerminal && !activeVisit && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-100 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">
              <Info className="h-4 w-4" /> هذه نتيجة محاولة، والمهمة ما زالت مفتوحة بانتظار محاولة جديدة.
            </div>
          )}
          {lastAttempt?.visitId && !officeResult && (
            <div className="flex items-center gap-2 rounded-xl border border-slate-100 bg-slate-50 px-4 py-2.5 text-xs text-slate-600">
              <Info className="h-3.5 w-3.5 shrink-0" /> نتيجة الزيارة تُعدَّل من صفحة الزيارة، لأن التراجع يعمل على سلسلة الزيارة.
            </div>
          )}

          <FieldGrid framed>
            <Field label="نتيجة المهمة" value={supersession || cancelledBeforeScheduling ? headline : isTerminal ? (taskDecision ? taskDecisionLabel(taskDecision, taskType) : null) : 'قيد المتابعة'} />
            <Field label="المحصلة" value={supersession ? headline : cancelledBeforeScheduling ? (task.cancellationReason ?? 'ملغاة') : derivedOutcome(taskDecision, task, rendererProps?.preOffers ?? [])} />
            <Field label="تاريخ الإتمام" value={completedAt} />
            <Field label="قناة التنفيذ" value={channel ? labelOf(CHANNEL_LABELS, channel): null} />
            {lastAttempt && (
              <Field label="موعد آخر محاولة" value={`${formatDate(lastAttempt.scheduledDate ?? lastAttempt.closedAt)}${lastAttempt.scheduledTime ? ` · ${String(lastAttempt.scheduledTime).slice(0, 5)}` : ''}`} />
            )}
            {(detail?.reasonCode || detail?.reasonLabel || lastAttempt) && (
              <Field label="سبب آخر محاولة" value={detail?.reasonCode || detail?.reasonLabel ? (
                <LastAttemptReason
                  category={REASON_CATALOG[taskType]?.[detail.finalDecision]}
                  code={detail.reasonCode ?? undefined}
                  label={publicErrorText(detail.reasonLabel)}
                />
              ) : null} />
            )}
            {cancelledBeforeScheduling && <Field label="سبب الإلغاء" value={<span className="text-rose-700">{task.cancellationReason ?? '—'}</span>} />}
            {supersession?.byOpenTaskId && (
              <Field label="مهمة التغطية" value={
                <Link to={`/tasks/group/maintenance/${supersession.byOpenTaskId}`} className="font-bold text-emerald-700 hover:underline">#{supersession.byOpenTaskId}</Link>
              } />
            )}
            {detail?.closingNotes && <Field label="ملاحظات آخر محاولة" value={<span className="whitespace-pre-wrap">{detail.closingNotes}</span>} wide />}
          </FieldGrid>

          {resultActions}
        </div>
      </SectionShell>

      {resultSections}

      <SectionShell id="attempts" title="محاولات التنفيذ" subtitle="كل زيارة أو نتيجة من المكتب محاولة مستقلة؛ آخر نتيجة فعّالة تنعكس على المهمة">
        {attempts.length > 0 ? (
          <ol className="relative space-y-4 pr-2">
            <span className="absolute bottom-3 right-[1.4rem] top-3 w-px bg-slate-200" aria-hidden />
            {attempts.map((at: any, idx: number) => {
              const office = Boolean(at.channel && at.channel !== 'field_visit');
              const reverted = Boolean(at.revertedAt);
              const cancelled = !office && (at.visitStatus === 'cancelled' || at.visitTaskStatus === 'cancelled');
              const faded = reverted || cancelled;
              const vs = reverted
                ? { label: 'تم التراجع عنها', cls: 'bg-slate-100 text-slate-600 border-slate-200' }
                : office
                ? { label: at.channel === 'office' ? 'من المكتب' : 'من الزبون نفسه', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' }
                : VISIT_STATUS_LABELS[at.visitStatus] ?? { label: labelOf({}, at.visitStatus), cls: 'bg-slate-100 text-slate-600 border-slate-200' };
              const decision = at.finalDecision ? taskDecisionLabel(at.finalDecision, taskType) : null;
              const Icon = reverted ? RotateCcw : office ? Store : Footprints;
              const card = (
                <div className={`flex-1 rounded-xl border border-slate-100 bg-white p-3.5 shadow-sm transition-colors ${office ? '' : 'group-hover:border-sky-200 group-hover:bg-sky-50/30'}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-slate-800">
                      {reverted ? 'نتيجة متراجَع عنها' : `المحاولة ${attemptNumbers[idx]}`}
                    </span>
                    {at.arabicLabel && <span className="text-xs text-slate-400">· {at.arabicLabel}</span>}
                    <Chip tone={vs.cls}>{vs.label}</Chip>
                    {!office && at.visitId && <span className="text-xs text-slate-400">زيارة #{at.visitId}</span>}
                    {!office && <ChevronLeft className="mr-auto h-4 w-4 text-slate-300 group-hover:text-sky-500" />}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                    {(at.scheduledDate || at.closedAt) && (
                      <span>{formatDate(at.scheduledDate ?? at.closedAt)}{at.scheduledTime ? ` · ${String(at.scheduledTime).slice(0, 5)}` : ''}</span>
                    )}
                    {decision ? (
                      <span className={`font-semibold ${reverted ? 'text-slate-500 line-through' : 'text-emerald-700'}`}>النتيجة: {decision}</span>
                    ) : (
                      <span className="text-amber-600">بانتظار النتيجة</span>
                    )}
                    {office && at.recordedBy && <span>سجّلها: {at.recordedBy}</span>}
                  </div>
                  {at.closingNotes && <p className="mt-1.5 whitespace-pre-wrap text-xs text-slate-500">{at.closingNotes}</p>}
                </div>
              );
              return (
                <li key={office ? `result-${at.resultId}` : (at.visitTaskId ?? `${at.visitId}-${idx}`)} className={`relative flex gap-3 ${faded ? 'opacity-60' : ''}`}>
                  <span className={`relative z-10 mt-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-full ring-4 ring-white ${office ? 'bg-emerald-100 text-emerald-700' : 'bg-sky-100 text-sky-700'}`}>
                    <Icon className="h-4 w-4" />
                  </span>
                  {office ? card : <Link to={`/field-visits/${at.visitId}`} className="group flex flex-1">{card}</Link>}
                </li>
              );
            })}
          </ol>
        ) : (
          <SectionEmpty icon={Footprints} title="لا توجد محاولات تنفيذ بعد" description="عند حجز المهمة في زيارة أو تسجيل نتيجة من المكتب، تظهر هنا كل محاولة مع نتيجتها." />
        )}
      </SectionShell>

      {ResultRenderer && attemptDecision === 'offer_presented' && <ResultRenderer task={task} {...rendererProps} />}
    </>
  );
}
