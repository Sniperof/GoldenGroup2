import type { ComponentType } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, CheckCircle2, ChevronLeft, Clock, Footprints } from '../../ui/icons';
import { OPEN_TASK_STATUS_LABELS, type OpenTaskStatus } from '@golden-crm/shared';
import { Card, InfoLine, TabAlert, formatDate, formatDateTime } from '../shared';
import type { TaskResultRendererProps } from '../types';
import { taskDecisionLabel } from '../../../lib/taskDecisionLabels';

const TERMINAL_STATUSES = new Set(['completed', 'closed', 'cancelled']);

const FINAL_DECISION_STYLES: Record<string, string> = {
  offer_presented: 'bg-sky-50 text-sky-700 border-sky-200',
  device_sold: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  rescheduled: 'bg-amber-50 text-amber-700 border-amber-200',
  cancelled: 'bg-rose-50 text-rose-700 border-rose-200',
  accepted: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  rejected: 'bg-rose-50 text-rose-700 border-rose-200',
  needs_followup: 'bg-amber-50 text-amber-700 border-amber-200',
  delivered_successfully: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  refused_gift: 'bg-rose-50 text-rose-700 border-rose-200',
  customer_not_available: 'bg-amber-50 text-amber-700 border-amber-200',
  wrong_address: 'bg-orange-50 text-orange-700 border-orange-200',
  refused_delivery: 'bg-rose-50 text-rose-700 border-rose-200',
  installed_successfully: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  installation_incomplete: 'bg-amber-50 text-amber-700 border-amber-200',
  refused_installation: 'bg-rose-50 text-rose-700 border-rose-200',
  resolved: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  unresolved: 'bg-rose-50 text-rose-700 border-rose-200',
  needs_follow_up: 'bg-amber-50 text-amber-700 border-amber-200',
};

const VISIT_STATUS_LABELS: Record<string, { label: string; cls: string }> = {
  scheduled: { label: 'مجدولة', cls: 'bg-slate-100 text-slate-600' },
  in_progress: { label: 'جارية', cls: 'bg-blue-50 text-blue-700' },
  ended: { label: 'انتهت ميدانياً', cls: 'bg-amber-50 text-amber-700' },
  completed: { label: 'مكتملة', cls: 'bg-emerald-50 text-emerald-700' },
  not_completed: { label: 'لم تتم', cls: 'bg-rose-50 text-rose-700' },
  cancelled: { label: 'ملغاة', cls: 'bg-slate-100 text-slate-500' },
  closed: { label: 'مقفلة', cls: 'bg-slate-200 text-slate-700' },
};

function renderFinalDecision(value?: string | null, taskType?: string | null) {
  if (!value) return 'غير مسجلة بعد';
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-bold border ${FINAL_DECISION_STYLES[value] ?? 'bg-slate-50 text-slate-700 border-slate-200'}`}>
      {taskDecisionLabel(value, taskType)}
    </span>
  );
}

function renderPeriodicSupersession(value: any) {
  if (!value?.reason) return null;
  const label = value.reason === 'superseded_within_emergency'
    ? 'مُكتفى عنها ضمن صيانة طارئة'
    : 'مُكتفى عنها ضمن صيانة دورية';
  return (
    <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-bold border bg-emerald-50 text-emerald-700 border-emerald-200">
      {label}
    </span>
  );
}

function renderDerivedOutcome(finalDecision: string | null, task: any, preOffers: any[] = []) {
  const offers = Array.isArray(task.offers) && task.offers.length > 0
    ? task.offers
    : preOffers;
  const count = (response: string) =>
    offers.filter((offer: any) => offer?.customerResponse === response).length;
  const accepted = count('accepted');
  const rejected = count('rejected');
  const extension = count('extension_requested');
  const total = offers.length;

  let label = 'غير مسجلة بعد';
  let cls = 'bg-slate-50 text-slate-600 border-slate-200';

  if (finalDecision === 'offer_presented') {
    if (accepted > 0) {
      label = accepted === 1 ? 'بيع عبر عرض مقبول' : `بيع عبر ${accepted} عروض مقبولة`;
      cls = 'bg-emerald-50 text-emerald-700 border-emerald-200';
    } else if (extension > 0) {
      label = extension === 1 ? 'بانتظار متابعة عرض عليه مهلة' : `بانتظار متابعة ${extension} عروض عليها مهلة`;
      cls = 'bg-amber-50 text-amber-700 border-amber-200';
    } else if (total > 0 && rejected === total) {
      label = 'لم يتم البيع - كل العروض مرفوضة';
      cls = 'bg-rose-50 text-rose-700 border-rose-200';
    } else if (total > 0) {
      label = 'تقديم عرض - بانتظار ردود مكتملة';
      cls = 'bg-sky-50 text-sky-700 border-sky-200';
    } else {
      label = 'تقديم عرض - لا توجد عروض مقروءة';
      cls = 'bg-sky-50 text-sky-700 border-sky-200';
    }
  } else if (finalDecision === 'device_sold') {
    label = 'بيع مباشر';
    cls = 'bg-emerald-50 text-emerald-700 border-emerald-200';
  } else if (finalDecision === 'delivered_successfully') {
    label = 'تم تسليم كامل الكمية المعتمدة';
    cls = 'bg-emerald-50 text-emerald-700 border-emerald-200';
  } else if (finalDecision === 'refused_gift') {
    label = 'رفض المستفيد كامل مجموعة الهدايا';
    cls = 'bg-rose-50 text-rose-700 border-rose-200';
  } else if (finalDecision === 'rescheduled') {
    label = 'مؤجلة / تحتاج متابعة';
    cls = 'bg-amber-50 text-amber-700 border-amber-200';
  } else if (finalDecision === 'cancelled') {
    label = 'ألغيت / لم تنجز';
    cls = 'bg-rose-50 text-rose-700 border-rose-200';
  } else if (finalDecision) {
    label = taskDecisionLabel(finalDecision, task.taskType ?? task.task_type);
  }

  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-bold border ${cls}`}>
      {label}
    </span>
  );
}

export interface TaskResultTabProps {
  task: any;
  hasResult: boolean;
  attempts?: any[];
  /** Custom result renderer provided by the task type (e.g. device demo pre-offers table). */
  ResultRenderer?: ComponentType<TaskResultRendererProps>;
  /** Extra data forwarded to the custom renderer */
  rendererProps?: Partial<TaskResultRendererProps>;
}

export default function TaskResultTab({ task, hasResult, attempts = [], ResultRenderer, rendererProps }: TaskResultTabProps) {
  const statusLabel = OPEN_TASK_STATUS_LABELS[task.status as OpenTaskStatus] ?? task.status;

  // The open_task has a final result only in terminal states. While the
  // story is alive, the result of an individual past attempt does NOT count
  // as the task's final result — that's the diagnostic fix this tab is built
  // around.
  const isTerminal = TERMINAL_STATUSES.has(task.status);
  const periodicSupersession = task.periodicSupersession ?? null;
  const lastAttempt = task.lastAttempt ?? null;
  const lastAttemptDetail = task.lastAttemptDetail ?? null;
  // Task-level decision: only the last attempt's decision counts as the task's
  // final result, and only after the open_task has actually closed out.
  const taskFinalDecision: string | null = isTerminal ? (lastAttempt?.finalDecision ?? null) : null;
  // Attempt-level decision: always the last attempt's recorded decision, if any.
  const attemptFinalDecision: string | null = lastAttempt?.finalDecision ?? null;

  const shouldShowResultDetails = attemptFinalDecision === 'offer_presented';
  const activeVisit = task.activeVisit ?? null;
  const wasCancelledBeforeScheduling = task.status === 'cancelled' && !attemptFinalDecision;
  const effectiveHasResult = hasResult || Boolean(periodicSupersession) || wasCancelledBeforeScheduling;

  return (
    <>
      <TabAlert title="ملاحظات على النتيجة" items={effectiveHasResult ? [] : ['لا توجد نتيجة مسجلة بعد']} />

      {activeVisit && !isTerminal && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-sky-100 bg-sky-50 px-4 py-3 text-sm text-sky-800">
          <span className="font-semibold">تُسجّل نتيجة التنفيذ من داخل الزيارة المرتبطة فقط.</span>
          <Link
            to={`/field-visits/${activeVisit.id}`}
            className="inline-flex items-center gap-1 font-bold text-sky-700 hover:text-sky-900 hover:underline"
          >
            فتح الزيارة <ChevronLeft className="h-4 w-4" />
          </Link>
        </div>
      )}

      <Card title="ملخص النتيجة" icon={CheckCircle2}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-1.5">
          <InfoLine
            label="نتيجة المهمة"
            value={periodicSupersession
              ? renderPeriodicSupersession(periodicSupersession)
              : wasCancelledBeforeScheduling
              ? <span className="inline-flex items-center rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-xs font-bold text-rose-700">ألغيت قبل الجدولة</span>
              : isTerminal
              ? renderFinalDecision(taskFinalDecision, task.taskType ?? task.task_type)
              : <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-bold border bg-slate-50 text-slate-600 border-slate-200">قيد المتابعة</span>}
          />
          <InfoLine
            label="المحصلة"
            value={periodicSupersession
              ? renderPeriodicSupersession(periodicSupersession)
              : wasCancelledBeforeScheduling
              ? (task.cancellationReason ?? 'ملغاة')
              : renderDerivedOutcome(taskFinalDecision, task, rendererProps?.preOffers ?? [])}
          />
          <InfoLine label="الحالة" value={statusLabel} />
          <InfoLine
            label="تاريخ الإتمام"
            value={periodicSupersession?.at
              ? formatDateTime(periodicSupersession.at)
              : wasCancelledBeforeScheduling && task.updatedAt
              ? formatDateTime(task.updatedAt)
              : isTerminal && lastAttempt?.closedAt ? formatDateTime(lastAttempt.closedAt) : '—'}
          />
          {wasCancelledBeforeScheduling && (
            <InfoLine
              label="سبب الإلغاء"
              value={<span className="font-semibold text-rose-700">{task.cancellationReason ?? '—'}</span>}
            />
          )}
          {periodicSupersession?.byOpenTaskId && (
            <InfoLine
              label="مهمة التغطية"
              value={
                <Link
                  to={`/tasks/group/maintenance/${periodicSupersession.byOpenTaskId}`}
                  className="text-emerald-700 font-bold hover:underline"
                >
                  #{periodicSupersession.byOpenTaskId}
                </Link>
              }
            />
          )}
          {lastAttempt && (
            <div className="md:col-span-2 mt-2 pt-2 border-t border-slate-100">
              <InfoLine
                label="نتيجة آخر محاولة"
                value={
                  <span className="inline-flex items-center gap-2 text-xs">
                    {renderFinalDecision(attemptFinalDecision, task.taskType ?? task.task_type)}
                    <span className="text-slate-400">
                      · {formatDate(lastAttempt.scheduledDate)}
                      {lastAttempt.scheduledTime ? ` · ${lastAttempt.scheduledTime}` : ''}
                    </span>
                  </span>
                }
              />
              {lastAttemptDetail?.reasonCode && (
                <InfoLine
                  label="سبب آخر محاولة"
                  value={<span className="text-rose-700">{lastAttemptDetail.reasonCode}</span>}
                />
              )}
              {lastAttemptDetail?.closingNotes && (
                <InfoLine label="ملاحظات آخر محاولة" value={lastAttemptDetail.closingNotes} />
              )}
            </div>
          )}
        </div>
      </Card>

      <Card title="محاولات التنفيذ" icon={Footprints}>
        {attempts.length > 0 ? (
          <div className="space-y-2.5">
            <p className="text-xs text-slate-400 mb-1">
              كل سطر هو محاولة تنفيذ لهذه المهمة الأم: زيارة مستقلة، أو نتيجة سُجّلت من المكتب. النتيجة هنا تخص المحاولة، ثم تنعكس آخر نتيجة فعالة على حالة المهمة.
            </p>
            {attempts.map((at: any, idx: number) => {
              // DEC-027: an office / customer-self result is its own attempt, with no visit.
              const office = Boolean(at.channel && at.channel !== 'field_visit');
              const reverted = Boolean(at.revertedAt);
              const vs = office
                ? (reverted
                    ? { label: 'تم التراجع عنها', cls: 'bg-slate-100 text-slate-600' }
                    : { label: at.channel === 'office' ? 'من المكتب' : 'من الزبون نفسه', cls: 'bg-emerald-50 text-emerald-700' })
                : VISIT_STATUS_LABELS[at.visitStatus] ?? { label: at.visitStatus, cls: 'bg-slate-100 text-slate-600' };
              const decision = at.finalDecision
                ? taskDecisionLabel(at.finalDecision, task.taskType ?? task.task_type)
                : null;
              const rowClass = `flex items-center gap-3 rounded-xl bg-white border border-slate-100 p-3 shadow-sm transition-colors group${office ? '' : ' hover:border-indigo-200 hover:bg-indigo-50/30'}${reverted ? ' opacity-70' : ''}`;
              const content = (
                <>
                  <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 text-xs font-black ${office ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-50 text-indigo-600'}`}>
                    {idx + 1}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-slate-800">المحاولة {idx + 1}</span>
                      {at.arabicLabel && <span className="text-xs text-slate-400">· {at.arabicLabel}</span>}
                      <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${vs.cls}`}>{vs.label}</span>
                    </div>
                    <div className="flex items-center gap-3 text-xs text-slate-500 mt-1 flex-wrap">
                      {at.scheduledDate && (
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock className="w-3 h-3" />
                          {String(at.scheduledDate).slice(0, 10)}{at.scheduledTime ? ` · ${at.scheduledTime}` : ''}
                        </span>
                      )}
                      {decision ? (
                        <span className={`inline-flex items-center gap-1 font-semibold ${reverted ? 'text-slate-500 line-through' : 'text-emerald-600'}`}>
                          <CheckCircle2 className="w-3 h-3" /> نتيجة المحاولة: {decision}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-amber-600">
                          <Clock className="w-3 h-3" /> بانتظار نتيجة المحاولة
                        </span>
                      )}
                    </div>
                    {office && at.recordedBy && <p className="text-xs text-slate-500 mt-1">سجّلها: {at.recordedBy}</p>}
                    {at.closingNotes && <p className="text-xs text-slate-400 mt-1 truncate">{at.closingNotes}</p>}
                  </div>
                  {!office && <ChevronLeft className="w-4 h-4 text-slate-300 group-hover:text-indigo-400 shrink-0" />}
                </>
              );
              return office ? (
                <div key={`result-${at.resultId}`} className={rowClass}>{content}</div>
              ) : (
                <Link key={at.visitTaskId ?? `${at.visitId}-${idx}`} to={`/field-visits/${at.visitId}`} className={rowClass}>
                  {content}
                </Link>
              );
            })}
          </div>
        ) : (
          <div className="rounded-xl border border-slate-100 bg-slate-50 px-4 py-6 text-center">
            <Footprints className="w-8 h-8 mx-auto mb-2 text-slate-300" />
            <p className="text-sm font-bold text-slate-500">لا توجد محاولات تنفيذ بعد</p>
            <p className="text-xs text-slate-400 mt-1">عند جدولة المهمة ضمن زيارة، ستظهر هنا كل محاولة مع نتيجتها.</p>
          </div>
        )}
      </Card>

      {ResultRenderer && shouldShowResultDetails && <ResultRenderer task={task} {...rendererProps} />}
    </>
  );
}
