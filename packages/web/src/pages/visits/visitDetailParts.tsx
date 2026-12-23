// Presentational pieces of the visit details page. No data loading and no rules
// here: VisitDetailPage decides what is allowed and passes it down.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { labelOf } from '@golden-crm/shared';
import {
    AlertTriangle, ArrowLeftRight, Banknote, Check, ChevronDown, ClipboardList, Gift, MapPin, Monitor,
    Package, Power, RotateCcw, ShieldCheck, Truck, User, UserCheck, Wrench, X, Zap,
    type LucideIcon,
} from '../../components/ui/icons';
import { travellingSlots, typedTeam } from '../../components/teams/TeamView';
import { buildMapsEmbedUrl, buildMapsUrl } from '../../utils/addressUtils';

export type Tone = 'blue' | 'green' | 'amber' | 'red' | 'gray';

const TAG_TONES: Record<Tone, string> = {
    blue: 'bg-sky-100 text-sky-700',
    green: 'bg-emerald-50 text-emerald-700',
    amber: 'bg-amber-50 text-amber-800',
    red: 'bg-rose-50 text-rose-700',
    gray: 'bg-slate-100 text-slate-600',
};

const TILE_TONES: Record<Tone, string> = {
    blue: 'bg-sky-500 text-white',
    green: 'bg-emerald-50 text-emerald-700',
    amber: 'bg-amber-50 text-amber-700',
    red: 'bg-rose-50 text-rose-600',
    gray: 'bg-slate-100 text-slate-500',
};

const TASK_ICONS: Record<string, LucideIcon> = {
    device_demo: Monitor,
    device_delivery: Truck,
    device_installation: Wrench,
    device_activation: Power,
    device_disconnection: Power,
    device_retrieval: Package,
    device_return: RotateCcw,
    device_transfer: ArrowLeftRight,
    device_checkup: ClipboardList,
    emergency_maintenance: Zap,
    periodic_maintenance: Wrench,
    installment_collection: Banknote,
    golden_warranty_offer: ShieldCheck,
    golden_warranty_card_delivery: ShieldCheck,
    gift_delivery: Gift,
};

export const taskIcon = (taskType: string): LucideIcon => TASK_ICONS[taskType] ?? ClipboardList;

// ── wording ───────────────────────────────────────────────────────────────────

/** Arabic counted noun: 1, 2, 3–10, 11+. */
export function counted(n: number, one: string, two: string, few: string, many: string) {
    if (n === 1) return one;
    if (n === 2) return two;
    const lastTwo = n % 100;
    return `${n} ${n === 0 || (lastTwo >= 3 && lastTwo <= 10) ? few : many}`;
}

const daysText = (n: number) => counted(n, 'يوم واحد', 'يومين', 'أيام', 'يوماً');

export function durationText(minutes: number) {
    if (minutes < 60) return counted(minutes, 'دقيقة واحدة', 'دقيقتان', 'دقائق', 'دقيقة');
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        const rest = minutes % 60;
        const text = counted(hours, 'ساعة واحدة', 'ساعتان', 'ساعات', 'ساعة');
        return rest ? `${text} و${counted(rest, 'دقيقة', 'دقيقتان', 'دقائق', 'دقيقة')}` : text;
    }
    return counted(Math.round(minutes / 1440), 'يوم واحد', 'يومان', 'أيام', 'يوماً');
}

/** A date-only value is a calendar day, never a moment in UTC. */
const toDate = (value: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value);
const dayNumber = (d: Date) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
export const dayDiff = (a: string | Date, b: string) =>
    dayNumber(typeof a === 'string' ? toDate(a) : a) - dayNumber(toDate(b));

const format = (value: string | null | undefined, options: Intl.DateTimeFormatOptions) => {
    if (!value) return null;
    const date = toDate(value);
    return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('ar-SY-u-nu-latn', options).format(date);
};
export const longDate = (value?: string | null) =>
    format(value, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
export const clock = (value?: string | null) => format(value, { hour: 'numeric', minute: '2-digit' });
export const moment = (value?: string | null) => {
    if (!value) return null;
    const sameYear = toDate(value).getFullYear() === new Date().getFullYear();
    return `${format(value, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })}، ${clock(value)}`;
};
/** «16:00» → «4:00 م». */
export function slotTime(value?: string | null) {
    const match = /^(\d{1,2}):(\d{2})/.exec(value ?? '');
    return match ? clock(new Date(2026, 0, 1, Number(match[1]), Number(match[2])).toISOString()) : value ?? null;
}

export const money = (amount: number, currency?: string | null) =>
    `${Math.round(amount).toLocaleString('en-US')} ${currency === 'USD' ? '$' : 'ل.س'}`;

/** Migrated addresses carry a source marker that means nothing to the reader. */
export const cleanAddress = (value?: string | null) =>
    (value ?? '').replace(/^\s*LEGACY:\s*/, '').replace(/^\s*\|\s*/, '').trim() || null;

// ── primitives ────────────────────────────────────────────────────────────────

export function Tag({ tone = 'gray', children }: { tone?: Tone; children: ReactNode }) {
    return (
        <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${TAG_TONES[tone]}`}>
            {children}
        </span>
    );
}

export function Panel({ icon: Icon, title, hint, action, children, id, flush }: {
    icon: LucideIcon; title: string; hint?: ReactNode; action?: ReactNode; children: ReactNode; id?: string; flush?: boolean;
}) {
    return (
        <section id={id} className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <header className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-5 py-3">
                <Icon className="h-4 w-4 text-sky-500" />
                <h2 className="text-base font-bold text-slate-800">{title}</h2>
                {hint != null && <span className="text-xs text-slate-500">{hint}</span>}
                {action && <div className="ms-auto">{action}</div>}
            </header>
            <div className={flush ? '' : 'px-5 py-4'}>{children}</div>
        </section>
    );
}

export function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" onClick={onClick} className="text-xs font-bold text-sky-600 hover:underline">{children}</button>
    );
}

export function Fold({ icon: Icon, title, children, defaultOpen }: {
    icon?: LucideIcon; title: ReactNode; children: ReactNode; defaultOpen?: boolean;
}) {
    return (
        <details open={defaultOpen} className="group rounded-xl border border-slate-200 px-3.5 py-2.5">
            <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-bold text-slate-600 [&::-webkit-details-marker]:hidden">
                {Icon && <Icon className="h-4 w-4 shrink-0" />}
                <span>{title}</span>
                <ChevronDown className="ms-auto h-4 w-4 shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
            </summary>
            <div className="pt-2">{children}</div>
        </details>
    );
}

export function Notice({ children }: { children: ReactNode }) {
    return (
        <div className="flex items-start gap-2 rounded-xl bg-amber-50 px-3.5 py-2.5 text-xs leading-6 text-amber-800">
            <AlertTriangle className="mt-1 h-4 w-4 shrink-0" />
            <div>{children}</div>
        </div>
    );
}

/** Label and value rows; what has no value is listed once at the end. */
export function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
    const empty = rows.filter(([, value]) => value == null || value === '').map(([label]) => label);
    return (
        <>
            <dl className="space-y-2">
                {rows.filter(([, value]) => value != null && value !== '').map(([label, value]) => (
                    <div key={label} className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-2 text-sm">
                        <dt className="text-xs leading-5 text-slate-500">{label}</dt>
                        <dd className="font-semibold text-slate-800 [overflow-wrap:anywhere]">{value}</dd>
                    </div>
                ))}
            </dl>
            {empty.length > 0 && <p className="mt-3 border-t border-dashed border-slate-200 pt-2.5 text-xs text-slate-500">غير مسجّل: {empty.join('، ')}</p>}
        </>
    );
}

// ── stage track ───────────────────────────────────────────────────────────────

export type Stage = { key: string; label: string; hint?: string | null; state: 'done' | 'current' | 'next' | 'stopped' };

export function StageTrack({ stages }: { stages: Stage[] }) {
    return (
        <ol aria-label="مراحل الزيارة" className="flex border-t border-slate-100 px-2 py-4 sm:px-5">
            {stages.map((stage, index) => {
                const reached = stage.state === 'done' || stage.state === 'current';
                const stopped = stage.state === 'stopped';
                return (
                    <li key={stage.key} aria-current={stage.state === 'current' ? 'step' : undefined}
                        className="relative flex-1 text-center">
                        {index > 0 && (
                            <span aria-hidden className={`absolute top-3 h-0.5 w-full start-[-50%] ${stopped ? 'bg-rose-200' : reached ? 'bg-sky-500' : 'bg-slate-200'}`} />
                        )}
                        <span className={`relative z-[1] mx-auto flex h-6 w-6 items-center justify-center rounded-full border-2 text-xs font-bold ${
                            stopped ? 'border-rose-600 bg-rose-600 text-white'
                                : stage.state === 'done' ? 'border-sky-500 bg-sky-500 text-white'
                                    : stage.state === 'current' ? 'border-sky-500 bg-white text-sky-600 ring-4 ring-sky-100'
                                        : 'border-slate-300 bg-white text-slate-400'}`}>
                            {stopped ? <X className="h-3.5 w-3.5" /> : stage.state === 'done' ? <Check className="h-3.5 w-3.5" /> : index + 1}
                        </span>
                        <span className={`mt-1.5 block text-xs ${stopped ? 'font-bold text-rose-700' : stage.state === 'current' ? 'font-bold text-sky-700' : stage.state === 'done' ? 'text-slate-700' : 'text-slate-500'}`}>
                            {stage.label}
                        </span>
                        {stage.hint && <span className="hidden text-xs text-slate-500 sm:block">{stage.hint}</span>}
                    </li>
                );
            })}
        </ol>
    );
}

// ── next step ─────────────────────────────────────────────────────────────────

const NEXT_TONES = {
    blue: ['border-sky-200 bg-white shadow-md', 'text-sky-600'],
    amber: ['border-amber-200 bg-amber-50', 'text-amber-800'],
    red: ['border-rose-200 bg-rose-50', 'text-rose-700'],
    quiet: ['border-slate-200 bg-white', 'text-slate-500'],
} as const;

export type NextStepView = {
    tone: keyof typeof NEXT_TONES;
    kicker: string;
    title: ReactNode;
    text?: ReactNode;
    checks?: Array<{ label: string; done: boolean }>;
    actions?: ReactNode;
};

export function NextStep({ tone, kicker, title, text, checks, actions }: NextStepView) {
    const [box, accent] = NEXT_TONES[tone];
    return (
        <section aria-label={kicker} className={`flex flex-wrap items-center gap-4 rounded-2xl border px-5 py-4 ${box}`}>
            <div className="min-w-[15rem] flex-1">
                <p className={`text-xs font-bold ${accent}`}>{kicker}</p>
                <h2 className="mt-0.5 text-lg font-bold text-slate-800">{title}</h2>
                {text && <p className="mt-0.5 text-sm text-slate-600">{text}</p>}
                {!!checks?.length && (
                    <ul className="mt-2.5 flex flex-wrap gap-2">
                        {checks.map(check => (
                            <li key={check.label} className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-0.5 text-xs ${
                                check.done ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-dashed border-slate-300 bg-white text-slate-600'}`}>
                                {check.done ? <Check className="h-3.5 w-3.5" /> : <ClipboardList className="h-3.5 w-3.5" />}
                                {check.label}
                                <span className="sr-only">{check.done ? '(تم)' : '(باقٍ)'}</span>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </section>
    );
}

// ── notes ─────────────────────────────────────────────────────────────────────

/** The reopen reason is stored inside field_notes with a technical prefix. */
const readableNote = (value: string) =>
    value.replace(/\[reopen by[^\]]*\]\s*/g, 'سبب إعادة فتح الزيارة: ').trim();

/** Full-width text: a long note shows three lines and opens in place. */
export function NoteRow({ label, value, empty }: { label: ReactNode; value?: string | null; empty?: string }) {
    const ref = useRef<HTMLParagraphElement>(null);
    const [expanded, setExpanded] = useState(false);
    const [overflows, setOverflows] = useState(false);
    const text = value?.trim() ? readableNote(value) : null;

    useEffect(() => {
        const node = ref.current;
        if (!node || expanded) return;
        const measure = () => setOverflows(node.scrollHeight > node.clientHeight + 2);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
    }, [text, expanded]);

    if (!text && !empty) return null;
    return (
        <div className="border-t border-slate-100 py-2.5 first:border-t-0">
            <div className="text-xs text-slate-500">{label}</div>
            {text ? (
                <>
                    <p ref={ref} className={`mt-0.5 whitespace-pre-wrap text-sm leading-7 text-slate-800 [overflow-wrap:anywhere] ${expanded ? '' : 'line-clamp-3'}`}>{text}</p>
                    {(overflows || expanded) && (
                        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}
                            className="text-xs font-bold text-sky-600 hover:underline">
                            {expanded ? 'عرض أقل' : 'عرض الملاحظة كاملة'}
                        </button>
                    )}
                </>
            ) : <p className="mt-0.5 text-sm text-slate-500">{empty}</p>}
        </div>
    );
}

// ── actual execution ──────────────────────────────────────────────────────────

const LONG_VISIT_MINUTES = 12 * 60;

const toPoint = (lat: unknown, lng: unknown) => lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
    ? { lat: Number(lat), lng: Number(lng) } : null;

function PointMap({ title, point }: { title: string; point: { lat: number; lng: number } }) {
    return (
        <figure>
            <figcaption className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1 font-bold text-slate-700"><MapPin className="h-3.5 w-3.5 text-sky-500" />{title}</span>
                <a href={buildMapsUrl(point) ?? undefined} target="_blank" rel="noreferrer" className="font-bold text-sky-600 hover:underline">تكبير الخريطة</a>
            </figcaption>
            <iframe title={title} loading="lazy" referrerPolicy="no-referrer" src={buildMapsEmbedUrl(point) ?? undefined}
                className="h-44 w-full rounded-xl border border-slate-200" />
        </figure>
    );
}

export function ExecutionPanel({ geo, scheduledDate }: { geo: any; scheduledDate?: string | null }) {
    const warnings: string[] = [];
    const shift = scheduledDate ? dayDiff(new Date(geo.actual_start_time), scheduledDate) : 0;
    if (shift !== 0) {
        const n = Math.abs(shift);
        warnings.push(`بدأت ${shift < 0 ? 'قبل' : 'بعد'} موعدها ${n === 1 ? 'بيوم' : n === 2 ? 'بيومين' : `بـ${daysText(n)}`}.`);
    }
    if (geo.duration_minutes > LONG_VISIT_MINUTES) {
        warnings.push(`المدة المسجّلة ${durationText(geo.duration_minutes)}، والأرجح أن إنهاء الزيارة سُجّل متأخراً.`);
    }
    const start = toPoint(geo.actual_start_lat, geo.actual_start_lng);
    const end = toPoint(geo.actual_end_lat, geo.actual_end_lng);
    const noPoint = <span className="text-xs text-slate-500">دون موقع</span>;
    const cells: Array<[string, ReactNode, ReactNode]> = [
        ['البدء', clock(geo.actual_start_time), start ? null : noPoint],
        ['الانتهاء', clock(geo.actual_end_time) ?? 'لم تنتهِ بعد',
            geo.actual_end_time && !end ? noPoint : null],
        ['المدة', geo.duration_minutes != null ? durationText(geo.duration_minutes) : '—', null],
        ['المسافة بين الموقعين', geo.distance_meters != null ? `${geo.distance_meters} م` : 'غير متاحة', null],
    ];
    return (
        <>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-4">
                {cells.map(([label, value, extra]) => (
                    <div key={label}>
                        <dt className="text-xs text-slate-500">{label}</dt>
                        <dd className="mt-0.5 text-sm font-bold text-slate-800">{value}</dd>
                        {extra && <dd>{extra}</dd>}
                    </div>
                ))}
            </dl>
            {(start || end) && (
                <div className={`mt-4 grid gap-4 ${start && end ? 'sm:grid-cols-2' : ''}`}>
                    {start && <PointMap title="موقع البدء" point={start} />}
                    {end && <PointMap title="موقع الانتهاء" point={end} />}
                </div>
            )}
            {(warnings.length > 0 || geo.location_missing) && (
                <div className="mt-4 space-y-2">
                    {geo.location_missing && (
                        <Notice>لم يُسجَّل موقع GPS كاملاً لهذه الزيارة{geo.location_missing_reason_label ? `: ${geo.location_missing_reason_label}` : ''}.</Notice>
                    )}
                    {warnings.length > 0 && <Notice>{warnings.join(' ')}</Notice>}
                </div>
            )}
        </>
    );
}

// ── team ──────────────────────────────────────────────────────────────────────

/** Who goes on the visit: the team's own slots, or the fixed roles of older snapshots. */
function teamRows(team: any): Array<{ key: string; label: string; names: string; lead: boolean }> {
    const typed = typedTeam(team);
    if (typed) {
        return travellingSlots(typed).map(slot => ({
            key: slot.slotKey, label: slot.label, lead: slot.slotFunction === 'lead',
            names: slot.members.map(member => member.name).join('، '),
        }));
    }
    return ([['supervisor', 'المشرف'], ['technician', 'الفني'], ['trainee', 'المتدرّب']] as const)
        .filter(([key]) => team?.[key]?.name)
        .map(([key, label]) => ({ key, label, names: team[key].name, lead: key === 'supervisor' }));
}

export const teamLeadName = (team: any): string | null => teamRows(team).find(row => row.lead)?.names || null;
const teamLine = (team: any) => teamRows(team).map(row => `${row.label}: ${row.names}`).join('، ') || 'غير محدد';

export function TeamPanel({ team, replaced, reassignedAt, changes }: {
    team: any; replaced: any; reassignedAt?: string | null; changes: any[];
}) {
    const rows = teamRows(team);
    return (
        <div className="space-y-3">
            {rows.length === 0 && <p className="text-sm text-slate-500">لم يُحدَّد فريق</p>}
            {rows.map(row => {
                const Icon = row.lead ? UserCheck : User;
                return (
                    <div key={row.key} className="flex items-center gap-3">
                        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${row.lead ? 'bg-sky-500 text-white' : 'bg-slate-100 text-slate-500'}`}>
                            <Icon className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                            <p className="text-xs text-slate-500">{row.label}</p>
                            <p className="text-sm font-bold text-slate-800">{row.names}</p>
                        </div>
                    </div>
                );
            })}
            {replaced && (
                <p className="text-xs leading-5 text-slate-500">
                    الفريق الأصلي: {teamLine(replaced)}{reassignedAt ? ` (تغيّر ${moment(reassignedAt)})` : ''}
                </p>
            )}
            {changes.length > 0 && (
                <Fold icon={ArrowLeftRight} title={`سجل تغيير الفريق (${changes.length})`}>
                    <ul className="space-y-2.5 text-xs leading-5 text-slate-600">
                        {changes.map(change => (
                            <li key={change.id} className="border-t border-slate-100 pt-2 first:border-t-0 first:pt-0">
                                <p className="text-slate-500">{moment(change.changedAt)}{change.changedByName ? `، ${change.changedByName}` : ''}</p>
                                <p>كان: {teamLine(change.from)}</p>
                                <p>صار: <b className="text-slate-800">{teamLine(change.to)}</b></p>
                                <p>السبب: {change.reasonLabel ?? 'غير مسجّل'}{change.note ? `، ${change.note}` : ''}</p>
                            </li>
                        ))}
                    </ul>
                </Fold>
            )}
        </div>
    );
}

// ── task card ─────────────────────────────────────────────────────────────────

const OFFER_RESPONSES: Record<string, { label: string; tone: Tone }> = {
    accepted: { label: 'مقبول', tone: 'green' },
    rejected: { label: 'مرفوض', tone: 'red' },
    extension_requested: { label: 'طلب مهلة', tone: 'amber' },
};

export function OfferRows({ offers }: { offers: any[] }) {
    return (
        <ul className="divide-y divide-slate-100 text-sm">
            {offers.map((offer, index) => {
                const response = offer.customerResponse ? OFFER_RESPONSES[offer.customerResponse] : null;
                return (
                    <li key={offer.id ?? index} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                        <b className="text-slate-800">{offer.deviceName ?? 'جهاز'}</b>
                        {offer.quantity > 1 && <span className="text-xs text-slate-500">الكمية {offer.quantity}</span>}
                        <span className="text-xs text-slate-600">
                            {offer.offerType === 'installment'
                                ? `تقسيط${offer.installmentMonths ? ` على ${counted(Number(offer.installmentMonths), 'شهر', 'شهرين', 'أشهر', 'شهراً')}` : ''}${offer.firstPaymentAmount ? `، أول دفعة ${money(Number(offer.firstPaymentAmount), offer.currency)}` : ''}`
                                : 'نقداً'}
                        </span>
                        {response ? <Tag tone={response.tone}>{response.label}</Tag>
                            : <Tag>{offer.customerResponse ? labelOf({}, offer.customerResponse) : 'بلا رد مسجّل'}</Tag>}
                        {offer.noClosingReason && offer.customerResponse !== 'accepted' && (
                            <span className="text-xs text-slate-500">{offer.noClosingReason}</span>
                        )}
                        {offer.totalAmount != null && <b className="ms-auto text-slate-800">{money(Number(offer.totalAmount), offer.currency)}</b>}
                    </li>
                );
            })}
        </ul>
    );
}

export function TaskCard({ icon: Icon, tone, title, badge, meta, side, children, highlighted }: {
    icon: LucideIcon; tone: Tone; title: ReactNode; badge?: ReactNode; meta: ReactNode; side: ReactNode;
    children?: ReactNode; highlighted?: boolean;
}) {
    return (
        <article className={`border-t border-slate-100 px-5 py-4 first:border-t-0 ${highlighted ? 'bg-gradient-to-l from-sky-50 to-white' : ''}`}>
            <div className="flex flex-wrap items-start gap-3">
                <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${TILE_TONES[tone]}`}><Icon className="h-5 w-5" /></span>
                <div className="min-w-[11rem] flex-1">
                    <h3 className="flex flex-wrap items-center gap-2 text-sm font-bold text-slate-800">{title}{badge}</h3>
                    <p className="mt-0.5 text-xs text-slate-500">{meta}</p>
                </div>
                <div className="sm:text-end">{side}</div>
            </div>
            <div className="mt-3 space-y-2.5 empty:hidden sm:ps-[3.25rem]">{children}</div>
        </article>
    );
}

function ResultPill({ tone, label }: { tone: Tone; label: string }) {
    return (
        <span className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-bold ${TAG_TONES[tone]}`}>
            {tone === 'green' && <Check className="h-4 w-4" />}
            {tone === 'red' && <X className="h-4 w-4" />}
            {label}
        </span>
    );
}

/** One line when the outcome says the same as the result, both with their names when they differ. */
export function ResultBadge({ tone, label, outcome, detail }: {
    tone: Tone; label: string; outcome?: { tone: Tone; label: string } | null; detail?: ReactNode;
}) {
    return (
        <>
            {outcome ? (
                <dl className="inline-grid grid-cols-[auto_auto] items-center gap-x-2.5 gap-y-1.5 text-start">
                    <dt className="text-xs text-slate-500">النتيجة</dt>
                    <dd><ResultPill tone={tone} label={label} /></dd>
                    <dt className="text-xs text-slate-500">المحصلة</dt>
                    <dd><ResultPill tone={outcome.tone} label={outcome.label} /></dd>
                </dl>
            ) : <ResultPill tone={tone} label={label} />}
            {detail && <span className="mt-1 block text-xs text-slate-500">{detail}</span>}
        </>
    );
}
