// «طلب الصيانة» — the maintenance task's own section (task-detail-page.md §2.3):
// the complaint as a quote, the fault progress bar, the faults with their
// states, and the attachments as buttons. Its fourth indicator is the service
// deadline (SLA) with fault progress (§2.1).
// Source: the service request the task came from; legacy tasks read their
// emergency ticket instead.
import { labelOf } from '@golden-crm/shared';
import { useEffect, useState } from 'react';
import {
  AlertTriangle, Clock, Hash, Image as ImageIcon, Loader2, MessageSquare, Quote, Target, Video, Wrench,
} from '../../components/ui/icons';
import { api } from '../../lib/api';
import type { TaskDetailData } from '../../components/tasks/types';
import { Chip, SectionEmpty } from '../../components/tasks/page/primitives';
import { Indicator } from '../../components/tasks/page/TaskOpsStrip';
import { REQUEST_CHANNEL_LABELS } from '../../components/requests/RequestsListView';

const DEFAULT_SLA_HOURS = 48;

const PRIORITY_META: Record<string, { label: string; cls: string }> = {
  Critical: { label: 'حرجة', cls: 'bg-red-50 text-red-700 border-red-200' },
  High: { label: 'عالية', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  Normal: { label: 'عادية', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  Low: { label: 'منخفضة', cls: 'bg-slate-100 text-slate-500 border-slate-200' },
};

const PROBLEM_STATUS: Record<string, { label: string; cls: string; dot: string }> = {
  reported: { label: 'مُبلَّغ', cls: 'bg-slate-100 text-slate-700 border-slate-200', dot: 'bg-slate-400' },
  confirmed: { label: 'مُؤكَّد', cls: 'bg-blue-50 text-blue-700 border-blue-200', dot: 'bg-blue-500' },
  resolved_at_intake: { label: 'حُلَّ في الاستلام', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  resolved: { label: 'حُلَّ', cls: 'bg-green-50 text-green-700 border-green-200', dot: 'bg-green-500' },
  deferred: { label: 'مؤجَّل', cls: 'bg-amber-50 text-amber-700 border-amber-200', dot: 'bg-amber-500' },
  unresolvable_field: { label: 'غير قابل ميدانياً', cls: 'bg-red-50 text-red-700 border-red-200', dot: 'bg-red-500' },
  cancelled: { label: 'مُلغى', cls: 'bg-slate-200 text-slate-500 border-slate-300', dot: 'bg-slate-300' },
};

interface MaintenanceRequest {
  kind: 'service_request' | 'ticket';
  refNumber: string | null;
  channel: string | null;
  priority: string | null;
  createdAt: string | null;
  slaHours: number;
  complaint: string | null;
  callNote: string | null;
  problems: any[];
  attachments: any[];
}

// One load per task, shared by the section and the indicator.
const cache = new Map<number, Promise<MaintenanceRequest | null>>();

function loadRequest(task: any): Promise<MaintenanceRequest | null> {
  const id = Number(task.id);
  if (!cache.has(id)) {
    const srId: number | null = task.sourceServiceRequestId ?? null;
    const promise = srId
      ? api.serviceRequests.get(srId).then((res: any) => {
          const sr = res?.request;
          if (!sr) return null;
          const note = (res.auditLog ?? []).find((e: any) => e.eventType === 'internal_note_added' && e.note);
          return {
            kind: 'service_request' as const,
            refNumber: sr.publicRefNumber ?? null,
            channel: sr.channel ?? null,
            priority: sr.priority ?? null,
            createdAt: sr.createdAt ?? null,
            slaHours: DEFAULT_SLA_HOURS,
            complaint: sr.problemDescription ?? null,
            callNote: note?.note ?? null,
            problems: (res.problems ?? []).filter((p: any) => p.deletedAt == null),
            attachments: Array.isArray(sr.attachments) ? sr.attachments : [],
          };
        }).catch(() => null)
      : api.emergencyTickets.list({ openTaskId: id }).then((rows: any[]) => {
          const t = rows?.[0];
          if (!t) return null;
          return {
            kind: 'ticket' as const,
            refNumber: null,
            channel: null,
            priority: t.priority ?? null,
            createdAt: t.createdAt ?? null,
            slaHours: t.dueWithinHours ?? DEFAULT_SLA_HOURS,
            complaint: t.problemDescription ?? null,
            callNote: t.callNotes ?? null,
            problems: [],
            attachments: Array.isArray(t.attachments) ? t.attachments : [],
          };
        }).catch(() => null);
    cache.set(id, promise);
    // A reload of the page must read fresh data.
    promise.finally(() => setTimeout(() => cache.delete(id), 30_000));
  }
  return cache.get(id)!;
}

function useMaintenanceRequest(task: any) {
  const [state, setState] = useState<{ loading: boolean; req: MaintenanceRequest | null }>({ loading: true, req: null });
  useEffect(() => {
    let alive = true;
    loadRequest(task).then(req => { if (alive) setState({ loading: false, req }); });
    return () => { alive = false; };
  }, [task.id, task.sourceServiceRequestId]);
  return state;
}

function progress(problems: any[]) {
  const active = problems.filter(p => p.status !== 'cancelled');
  const resolved = active.filter(p => p.status === 'resolved' || p.status === 'resolved_at_intake').length;
  return {
    total: active.length,
    resolved,
    deferred: active.filter(p => p.status === 'deferred').length,
    unresolvable: active.filter(p => p.status === 'unresolvable_field').length,
    pct: active.length ? Math.round((resolved / active.length) * 100) : 0,
  };
}

function slaState(createdAt: string | null, hours: number, done: boolean) {
  if (!createdAt) return null;
  const diffMs = new Date(createdAt).getTime() + hours * 3_600_000 - Date.now();
  const h = Math.floor(Math.abs(diffMs) / 3_600_000);
  const m = Math.floor((Math.abs(diffMs) % 3_600_000) / 60_000);
  if (done) return { label: 'أُنجزت', tone: 'text-emerald-700' };
  if (diffMs <= 0) return { label: `تجاوزت المهلة بـ ${h >= 24 ? `${Math.floor(h / 24)} يوم` : `${h} س ${m} د`}`, tone: 'text-red-600' };
  return { label: h < 1 ? `${m} دقيقة متبقية` : `${h} ساعة متبقية`, tone: h < 4 ? 'text-amber-600' : 'text-slate-800' };
}

const TERMINAL = new Set(['completed', 'closed', 'cancelled']);

/** Fourth indicator for maintenance: service deadline (SLA) and fault progress. */
export function MaintenanceIndicator({ task }: { task: any }) {
  const { loading, req } = useMaintenanceRequest(task);
  if (loading) return <Indicator icon={Clock} label="مهلة الخدمة" tone="bg-rose-100 text-rose-700" main="…" />;
  if (!req) return <Indicator icon={Clock} label="مهلة الخدمة" tone="bg-slate-100 text-slate-500" main="لا طلب صيانة" mainTone="text-slate-400" />;
  const sla = task.status === 'cancelled'
    ? { label: 'المهمة ملغاة', tone: 'text-slate-500' }
    : slaState(req.createdAt, req.slaHours, TERMINAL.has(task.status));
  const p = progress(req.problems);
  return (
    <Indicator icon={Clock} label={`مهلة الخدمة · ${req.slaHours} ساعة`} tone="bg-rose-100 text-rose-700"
      main={sla?.label ?? '—'} mainTone={sla?.tone}
      sub={p.total ? `الأعطال: ${p.resolved} من ${p.total} محلولة` : 'لا أعطال مسجلة'} />
  );
}

function isVideo(a: any) {
  // App uploads store the kind as mediaType; older rows may use type.
  return a?.mediaType === 'video' || a?.type === 'video' || /\.(mp4|mov|avi|webm)$/i.test(String(a?.url ?? a));
}

export default function EmergencyDetailsTab({ data }: { data: TaskDetailData }) {
  const { task } = data;
  const { loading, req } = useMaintenanceRequest(task);

  if (loading) {
    return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-rose-500" /></div>;
  }
  if (!req) {
    return <SectionEmpty icon={AlertTriangle} title="لا يوجد طلب صيانة مرتبط بهذه المهمة" description="قد تكون المهمة أُنشئت يدوياً بدون طلب صيانة." />;
  }

  const p = progress(req.problems);
  const priority = req.priority ? PRIORITY_META[req.priority] ?? PRIORITY_META.Normal : null;
  const images = req.attachments.filter(a => !isVideo(a));
  const videos = req.attachments.filter(isVideo);
  const barColor = p.total && p.resolved === p.total ? 'bg-emerald-500' : p.pct >= 50 ? 'bg-sky-500' : 'bg-amber-500';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-1.5">
        {req.refNumber && <Chip icon={Hash} tone="bg-white text-slate-600 border-slate-200">{req.refNumber}</Chip>}
        <Chip>القناة: {req.channel ? labelOf(REQUEST_CHANNEL_LABELS, req.channel): '—'}</Chip>
        {priority ? <Chip tone={priority.cls}>أولوية {priority.label}</Chip> : <Chip>الأولوية —</Chip>}
      </div>

      <figure className="flex gap-3 rounded-xl border border-rose-100 bg-rose-50/40 p-4">
        <Quote className="h-6 w-6 shrink-0 text-rose-300" />
        <div className="min-w-0">
          <figcaption className="text-[11px] font-bold text-rose-500">شكوى الزبون</figcaption>
          <blockquote className="mt-1 whitespace-pre-wrap text-sm font-semibold leading-relaxed text-slate-800">
            {req.complaint || <span className="text-slate-300">—</span>}
          </blockquote>
        </div>
      </figure>

      {req.callNote && (
        <div className="flex gap-3 rounded-xl border border-slate-100 bg-slate-50 p-3">
          <MessageSquare className="h-4 w-4 shrink-0 text-slate-400" />
          <div className="min-w-0">
            <div className="text-[11px] font-bold text-slate-400">ملاحظات المكالمة</div>
            <p className="mt-0.5 whitespace-pre-wrap text-sm text-slate-600">{req.callNote}</p>
          </div>
        </div>
      )}

      {req.kind === 'service_request' && (
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-700"><Target className="h-4 w-4 text-rose-500" /> إنجاز الأعطال</span>
            <span className="text-xs font-black text-slate-600">{p.resolved} / {p.total} محلولة{p.total ? ` (${p.pct}%)` : ''}</span>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
            <div className={`h-full ${barColor}`} style={{ width: `${p.pct}%` }} />
          </div>
          {(p.deferred > 0 || p.unresolvable > 0) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {p.deferred > 0 && <Chip tone="bg-amber-50 text-amber-700 border-amber-200">مؤجَّلة: {p.deferred}</Chip>}
              {p.unresolvable > 0 && <Chip tone="bg-red-50 text-red-700 border-red-200">غير قابلة: {p.unresolvable}</Chip>}
            </div>
          )}

          {req.problems.length > 0 ? (
            <ul className="mt-4 space-y-2">
              {req.problems.map((prob: any) => {
                const meta = PROBLEM_STATUS[prob.status] ?? PROBLEM_STATUS.reported;
                return (
                  <li key={prob.id} className={`flex items-start gap-3 rounded-xl border border-slate-100 p-3 ${prob.status === 'cancelled' ? 'opacity-60' : ''}`}>
                    <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${meta.dot}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1 text-sm font-bold text-slate-800"><Wrench className="h-3.5 w-3.5 text-slate-400" /> {prob.problemTypeLabel ?? `نوع #${prob.problemTypeId}`}</span>
                        <Chip tone={meta.cls}>{meta.label}</Chip>
                        {prob.addedDuringPhase === 'field_discovery' && <Chip tone="bg-violet-50 text-violet-700 border-violet-200">مُكتشَف ميدانياً</Chip>}
                        <span className="mr-auto text-[11px] text-slate-400">#{prob.id}</span>
                      </div>
                      {prob.details && <p className="mt-1 whitespace-pre-wrap text-sm text-slate-600">{prob.details}</p>}
                      {prob.resolutionNotes && <p className="mt-1 text-xs text-emerald-700">الحل: {prob.resolutionNotes}</p>}
                      {prob.noResolveReason && <p className="mt-1 text-xs text-rose-700">سبب عدم الحل: {prob.noResolveReason}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 rounded-xl border border-dashed border-slate-200 p-3 text-sm font-bold text-slate-400">لا أعطال مسجلة — تُضاف من شاشة طلب الصيانة.</p>
          )}
        </div>
      )}

      <div>
        <div className="mb-2 text-[11px] font-bold text-slate-400">المرفقات</div>
        {images.length + videos.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {images.map((img: any, i: number) => (
              <a key={`img-${i}`} href={img.url ?? img} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:border-sky-200 hover:text-sky-700">
                <ImageIcon className="h-3.5 w-3.5" /> {img.name ?? `صورة ${i + 1}`}
              </a>
            ))}
            {videos.map((vid: any, i: number) => (
              <a key={`vid-${i}`} href={vid.url ?? vid} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:border-sky-200 hover:text-sky-700">
                <Video className="h-3.5 w-3.5" /> {vid.name ?? `فيديو ${i + 1}`}
              </a>
            ))}
          </div>
        ) : <span className="text-slate-300">—</span>}
      </div>
    </div>
  );
}
