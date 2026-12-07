// DEC-031 — the commitment state of a device's current periodic: one look for
// the tracking page, the installed-devices table and the device page.
import { AlertTriangle, Ban, CircleDashed, Hourglass, MinusCircle, Wrench } from '../ui/icons';
import type { LucideIcon } from '../ui/icons';
import type { PeriodicCommitmentLabel, PeriodicTrackingState } from '../../lib/api';

export const PERIODIC_STATE_CONFIG: Record<PeriodicTrackingState, { label: string; hint: string; icon: LucideIcon; badge: string; card: string }> = {
    outside: {
        label: 'خارج الالتزام', hint: 'تجاوزت أيام السماح', icon: AlertTriangle,
        badge: 'bg-red-50 text-red-700 border-red-200', card: 'border-red-200 bg-red-50 text-red-700',
    },
    within: {
        label: 'ضمن الالتزام', hint: 'ضمن أيام السماح قبل الاستحقاق أو بعده', icon: Hourglass,
        badge: 'bg-amber-50 text-amber-700 border-amber-200', card: 'border-amber-200 bg-amber-50 text-amber-700',
    },
    neutral: {
        label: 'حيادي', hint: 'لم تبدأ فترة الالتزام بعد', icon: CircleDashed,
        badge: 'bg-slate-50 text-slate-600 border-slate-200', card: 'border-slate-200 bg-slate-50 text-slate-700',
    },
    no_periodic: {
        label: 'بلا دورية', hint: 'جهاز فعّال مؤهّل وليس عليه دورية', icon: Ban,
        badge: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200', card: 'border-fuchsia-200 bg-fuchsia-50 text-fuchsia-700',
    },
    not_covered: {
        label: 'غير مشمول', hint: 'غير فعّال أو خارجي بلا اتفاق خدمة', icon: MinusCircle,
        badge: 'bg-white text-slate-400 border-slate-200', card: 'border-slate-200 bg-white text-slate-500',
    },
};

/** The day count under the state: left before the window, place in it, or late. */
export function periodicStateDetail(state: PeriodicTrackingState, daysFromDue: number | null, graceDays: number): string | null {
    if (daysFromDue == null) return null;
    if (state === 'neutral') return `باقي ${-daysFromDue - graceDays} يوم لبدء فترة الالتزام`;
    if (state === 'within') {
        if (daysFromDue < 0) return `قبل الاستحقاق بـ ${-daysFromDue} يوم`;
        if (daysFromDue === 0) return 'يوم الاستحقاق';
        return `بعد الاستحقاق بـ ${daysFromDue} يوم — باقي ${graceDays - daysFromDue}`;
    }
    if (state === 'outside') return `متأخر ${daysFromDue} يوم عن الاستحقاق`;
    return null;
}

export function PeriodicStateBadge({ state, size = 'md' }: { state: PeriodicTrackingState; size?: 'sm' | 'md' }) {
    const cfg = PERIODIC_STATE_CONFIG[state];
    if (!cfg) return null;
    const Icon = cfg.icon;
    const pad = size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs';
    return (
        <span title={cfg.hint} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border font-bold ${pad} ${cfg.badge}`}>
            <Icon className="h-3 w-3" /> {cfg.label}
        </span>
    );
}

/** D11: the device is faulty — a hint for why the periodic waits; the state itself is unchanged. */
export function FaultyDeviceFlag() {
    return (
        <span title="الجهاز معطل حالياً، ولا تُسجَّل الدورية منفذة إلا لجهاز فعّال"
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-red-200 bg-white px-2 py-0.5 text-[11px] font-bold text-red-600">
            <Wrench className="h-3 w-3" /> الجهاز معطل
        </span>
    );
}

/** Badge + day count, for a table cell. */
export function PeriodicCommitmentCell({ label }: { label: PeriodicCommitmentLabel }) {
    const detail = periodicStateDetail(label.state, label.daysFromDue, label.graceDays);
    return (
        <div className="flex flex-col items-start gap-1">
            <div className="flex flex-wrap items-center gap-1">
                <PeriodicStateBadge state={label.state} size="sm" />
                {label.deviceFaulty && label.currentTaskId != null && <FaultyDeviceFlag />}
            </div>
            {detail && <span className="text-[11px] text-slate-500">{detail}</span>}
        </div>
    );
}
