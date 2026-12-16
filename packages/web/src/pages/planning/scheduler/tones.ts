import type { RoleTone } from '../teamSchedulerModel';

/** One color per kind of role, shared by the staff panel and the team cards. */
export const TONE: Record<RoleTone, { dot: string; head: string; avatar: string; chip: string; chipActive: string }> = {
    lead: {
        dot: 'bg-violet-500',
        head: 'text-violet-700',
        avatar: 'bg-violet-100 text-violet-700',
        chip: 'bg-violet-50 border-violet-200 text-violet-900',
        chipActive: 'bg-violet-100 border-violet-300 text-violet-900',
    },
    field: {
        dot: 'bg-teal-500',
        head: 'text-teal-700',
        avatar: 'bg-teal-100 text-teal-700',
        chip: 'bg-teal-50 border-teal-200 text-teal-900',
        chipActive: 'bg-teal-100 border-teal-300 text-teal-900',
    },
    caller: {
        dot: 'bg-amber-500',
        head: 'text-amber-700',
        avatar: 'bg-amber-100 text-amber-800',
        chip: 'bg-amber-50 border-amber-200 text-amber-900',
        chipActive: 'bg-amber-100 border-amber-300 text-amber-900',
    },
    other: {
        dot: 'bg-slate-400',
        head: 'text-slate-600',
        avatar: 'bg-slate-100 text-slate-600',
        chip: 'bg-slate-50 border-slate-200 text-slate-800',
        chipActive: 'bg-slate-100 border-slate-300 text-slate-900',
    },
};

/** Card accents per team type: the two seeded types, then any custom one. */
export function typeTheme(typeKey: string) {
    if (typeKey === 'emergency') return { icon: 'bg-orange-100 text-orange-600', button: 'border-orange-200 text-orange-700 hover:bg-orange-50' };
    if (typeKey === 'standard') return { icon: 'bg-sky-100 text-sky-600', button: 'border-sky-200 text-sky-700 hover:bg-sky-50' };
    return { icon: 'bg-violet-100 text-violet-600', button: 'border-violet-200 text-violet-700 hover:bg-violet-50' };
}
