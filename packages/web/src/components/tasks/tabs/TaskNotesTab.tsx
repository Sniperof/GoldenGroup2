// «الملاحظات والتواصل» (task-detail-page.md §5): the notes thread — its own
// section, apart from the log — and the telemarketer calls.
// A note is internal (never shown to the client) and cannot be edited once saved.
import { useState } from 'react';
import { Layers, Lock, MessageSquare, Phone, PhoneCall, PhoneMissed, Pin, Send } from '../../ui/icons';
import { labelOf, getOutcomeMeta } from '@golden-crm/shared';
import { formatDateTime } from '../shared';
import { historicalRoleLabel } from '../../../lib/historicalRoleLabels';
import { writeErrorMessage } from '../../../lib/uiErrors';
import Button from '../../ui/Button';
import { Avatar, Chip, SectionEmpty, SectionShell } from '../page/primitives';

const CHANNEL_LABELS: Record<string, string> = {
  cellular_call: 'مكالمة هاتفية', cellular_text: 'رسالة نصية', whatsapp_call: 'واتساب صوتي', whatsapp_text: 'واتساب نصي',
};

export interface TaskNotesTabProps {
  task: any;
  calls: any[];
  activity: any[];
  onSubmitNote: (text: string) => Promise<void>;
}

export default function TaskNotesTab({ task, calls, activity, onSubmitNote }: TaskNotesTabProps) {
  const [noteText, setNoteText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // The task's own `notes` field is the creator's opening note — pinned first.
  const creatorNote = task?.notes
    ? { id: 'creator-note', author: task.createdByName || 'منشئ المهمة', role: 'منشئ المهمة', createdAt: task.createdAt, text: task.notes, pinned: true }
    : null;
  const thread = activity
    .filter(a => a.eventType === 'note_added')
    .map(a => ({ id: a.id, author: a.performedByName || 'مستخدم', role: historicalRoleLabel(a.roleDisplayName || a.role), createdAt: a.createdAt, text: a.newValue, pinned: false }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const notes = [...(creatorNote ? [creatorNote] : []), ...thread];

  const handleSubmit = async () => {
    if (!noteText.trim()) return;
    setSubmitting(true);
    setError('');
    try {
      await onSubmitNote(noteText.trim());
      setNoteText('');
    } catch (err: any) {
      setError(writeErrorMessage(err, 'تعذّر إضافة الملاحظة.', 'تعذّر التأكد من حفظ الملاحظة. راجع سجل الملاحظات قبل إعادة المحاولة.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <SectionShell id="notes" title="الملاحظات" subtitle="ملاحظات داخلية لفريق العمل — لا تظهر للزبون ولا تُعدَّل بعد الحفظ">
        <div className="space-y-5">
          <div className="rounded-xl border border-slate-200 bg-white p-3 focus-within:border-sky-300 focus-within:ring-2 focus-within:ring-sky-100">
            <textarea
              value={noteText}
              onChange={e => setNoteText(e.target.value)}
              className="min-h-[84px] w-full resize-y border-0 p-1 text-sm outline-none focus:ring-0"
              placeholder="اكتب ملاحظة متابعة: ماذا حدث، ما المطلوب، ومن يتابع..."
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-400"><Lock className="h-3 w-3" /> داخلية · لا تُعدَّل بعد الحفظ</span>
              <Button icon={Send} size="sm" loading={submitting} disabled={submitting || !noteText.trim()} onClick={handleSubmit}>
                حفظ الملاحظة
              </Button>
            </div>
            {error && <div className="mt-2 rounded-lg border border-rose-100 bg-rose-50 px-3 py-2 text-xs text-rose-600">{error}</div>}
          </div>

          {notes.length > 0 ? (
            <ul className="space-y-3">
              {notes.map(n => (
                <li key={n.id} className={`flex gap-3 rounded-xl border p-4 ${n.pinned ? 'border-indigo-200 bg-indigo-50/40' : 'border-slate-100 bg-white'}`}>
                  <Avatar name={n.author} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-slate-800">{n.author}</span>
                      {n.role && <span className="text-xs text-slate-400">{n.role}</span>}
                      {n.pinned && <Chip icon={Pin} tone="bg-white text-indigo-600 border-indigo-200">ملاحظة الإنشاء</Chip>}
                      {n.createdAt && <span className="mr-auto text-[11px] text-slate-400" dir="ltr">{formatDateTime(n.createdAt)}</span>}
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">{n.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <SectionEmpty icon={MessageSquare} title="لا توجد ملاحظات بعد" description="تظهر هنا ملاحظة منشئ المهمة وأي ملاحظات متابعة لاحقة." />
          )}
        </div>
      </SectionShell>

      <SectionShell id="calls" title="اتصالات التيلماركتر" subtitle="المكالمات المسجلة من إدارة المواعيد على هذه المهمة">
        {calls.length > 0 ? (
          <ul className="space-y-3">
            {calls.map((call: any) => {
              const meta = getOutcomeMeta(call.outcome);
              const notReached = meta.group === 'not_reached';
              const booked = meta.group === 'booked';
              const siblings: any[] = Array.isArray(call.siblingTasks) ? call.siblingTasks : [];
              const tone = booked ? 'bg-emerald-100 text-emerald-700' : notReached ? 'bg-slate-100 text-slate-500' : 'bg-sky-100 text-sky-700';
              return (
                <li key={call.id} className="flex gap-3 rounded-xl border border-slate-100 bg-white p-4">
                  <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${tone}`}>
                    {notReached ? <PhoneMissed className="h-4 w-4" /> : <Phone className="h-4 w-4" />}
                  </span>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-slate-800">{meta.label}</span>
                      <span className="mr-auto text-[11px] text-slate-400" dir="ltr">{formatDateTime(call.callDate ?? call.createdAt)}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {call.contactLabel && <Chip tone="bg-sky-50 text-sky-700 border-sky-100">{call.contactLabel}</Chip>}
                      {call.communicationChannel && <Chip>{labelOf(CHANNEL_LABELS, call.communicationChannel)}</Chip>}
                      {call.telemarketerName && <Chip tone="bg-violet-50 text-violet-700 border-violet-100">{call.telemarketerName}</Chip>}
                    </div>
                    {siblings.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-1.5">
                        <span className="inline-flex items-center gap-1 text-xs font-bold text-violet-600"><Layers className="h-3 w-3" /> شملت أيضاً:</span>
                        {siblings.map((s: any) => <Chip key={s.taskId} tone="bg-violet-50 text-violet-700 border-violet-100">{s.arabicLabel}</Chip>)}
                      </div>
                    )}
                    {call.notes && <p className="border-t border-slate-100 pt-1.5 text-xs leading-relaxed text-slate-500">{call.notes}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <SectionEmpty icon={PhoneCall} title="لا توجد اتصالات تيلماركتر لهذه المهمة" description="تظهر هنا المكالمات المسجلة من قسم إدارة المواعيد." />
        )}
      </SectionShell>
    </>
  );
}
