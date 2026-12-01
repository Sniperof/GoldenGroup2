// Building blocks of the task detail page (components/task-detail-page.md §2.3):
// every section is a SectionShell with a shape that expresses its content.
import type { ReactNode } from 'react';
import type { LucideIcon } from '../../ui/icons';

export { SectionShell } from '../../../pages/devices/sections/SectionShell';

const AVATAR_TONES = [
  'bg-sky-100 text-sky-700', 'bg-violet-100 text-violet-700', 'bg-emerald-100 text-emerald-700',
  'bg-amber-100 text-amber-700', 'bg-rose-100 text-rose-700', 'bg-indigo-100 text-indigo-700',
];

export function initials(name?: string | null): string {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '؟';
  return parts.slice(0, 2).map(p => p[0]).join(' ');
}

function toneFor(name?: string | null): string {
  const s = String(name ?? '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length];
}

export function Avatar({ name, size = 'md', tone }: { name?: string | null; size?: 'sm' | 'md' | 'lg'; tone?: string }) {
  const dims = size === 'lg' ? 'h-16 w-16 text-xl' : size === 'sm' ? 'h-7 w-7 text-[11px]' : 'h-10 w-10 text-sm';
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-full font-black ${dims} ${tone ?? toneFor(name)}`}>
      {initials(name)}
    </span>
  );
}

/** «—» for a missing value, never a silently dropped field (§3.2). */
export function Dash() {
  return <span className="text-slate-300">—</span>;
}

export function show(value: ReactNode): ReactNode {
  return value === null || value === undefined || value === '' ? <Dash /> : value;
}

export function Field({ label, value, mono, wide }: { label: string; value: ReactNode; mono?: boolean; wide?: boolean }) {
  return (
    <div className={`min-w-0 ${wide ? 'sm:col-span-2' : ''}`}>
      <dt className="text-[11px] font-bold text-slate-400">{label}</dt>
      <dd className={`mt-0.5 break-words text-sm font-semibold text-slate-800 ${mono ? 'font-mono' : ''}`} dir={mono ? 'ltr' : undefined}>
        {show(value)}
      </dd>
    </div>
  );
}

export function FieldGrid({ children, framed }: { children: ReactNode; framed?: boolean }) {
  return (
    <dl className={`grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2 ${framed ? 'rounded-xl border border-slate-100 bg-slate-50/50 p-4' : ''}`}>
      {children}
    </dl>
  );
}

export function Chip({ children, tone = 'bg-slate-100 text-slate-600 border-slate-200', icon: Icon }: { children: ReactNode; tone?: string; icon?: LucideIcon }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-bold ${tone}`}>
      {Icon && <Icon className="h-3 w-3" />}
      {children}
    </span>
  );
}

const LATN = 'ar-SY-u-nu-latn';

/** Calendar tile: month, day number, weekday. */
export function CalendarTile({ date, tone = 'sky' }: { date: string; tone?: 'sky' | 'slate' | 'emerald' }) {
  const d = new Date(date.length === 10 ? `${date}T12:00:00` : date);
  const top = tone === 'emerald' ? 'bg-emerald-600' : tone === 'slate' ? 'bg-slate-500' : 'bg-sky-600';
  return (
    <div className="w-20 shrink-0 overflow-hidden rounded-xl border border-slate-200 bg-white text-center shadow-sm">
      <div className={`py-1 text-[11px] font-bold text-white ${top}`}>{d.toLocaleDateString(LATN, { month: 'long' })}</div>
      <div className="pt-1 text-3xl font-black leading-none text-slate-800">{d.toLocaleDateString(LATN, { day: 'numeric' })}</div>
      <div className="pb-1.5 pt-1 text-[11px] font-bold text-slate-500">{d.toLocaleDateString(LATN, { weekday: 'long' })}</div>
    </div>
  );
}

export function SectionEmpty({ icon: Icon, title, description }: { icon: LucideIcon; title: string; description?: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-4 py-8 text-center">
      <Icon className="h-8 w-8 text-slate-300" />
      <p className="mt-3 text-sm font-bold text-slate-600">{title}</p>
      {description && <p className="mt-1 text-xs leading-5 text-slate-500">{description}</p>}
    </div>
  );
}

/** The latest office result of the task, whatever its type (DEC-027). */
export function officeResultOf(task: any): any | null {
  return task?.officeCollection?.result ?? task?.officeDelivery?.result ?? task?.officeGift?.result ?? task?.officeCard?.result ?? task?.officeOffer?.result ?? task?.officeDemo?.result ?? task?.officeActivation?.result ?? null;
}

/** Phone link + WhatsApp link for a number (§2.3 contacts). */
export function waUrl(number: string): string {
  let digits = number.replace(/\D+/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = `963${digits.slice(1)}`;
  return `https://wa.me/${digits}`;
}
