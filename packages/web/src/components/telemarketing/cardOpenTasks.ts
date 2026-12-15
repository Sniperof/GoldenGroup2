import { OPEN_TASK_TYPE_LABELS, OPEN_TASK_PRE_SCHEDULE_CANCELLABLE_STATUSES } from '@golden-crm/shared';

/** DEC-033 D6: «أخرى» needs a written note. */
export const REFUSAL_OTHER_REASON_VALUE = 'أخرى';

export type RefusableTaskSource = {
    openTaskId?: number | null;
    openTaskType: string | null;
    openTaskStatus?: string | null;
};

export interface ReasonOption {
    id: number;
    value: string;
}

/**
 * The card's tasks a call can act on — linked and not yet booked: the refused
 * tasks of «غير مهتم» (DEC-033 D1) and the follow-up tasks (DEC-034 D2).
 */
export function getRefusableTasks(tasks: RefusableTaskSource[]): Array<{ id: number; label: string }> {
    const seen = new Set<number>();
    const result: Array<{ id: number; label: string }> = [];
    for (const task of tasks) {
        if (task.openTaskId == null || seen.has(task.openTaskId)) continue;
        if (task.openTaskStatus && !(OPEN_TASK_PRE_SCHEDULE_CANCELLABLE_STATUSES as readonly string[]).includes(task.openTaskStatus)) continue;
        seen.add(task.openTaskId);
        result.push({
            id: task.openTaskId,
            label: (OPEN_TASK_TYPE_LABELS as Record<string, string>)[task.openTaskType ?? ''] || task.openTaskType || 'مهمة',
        });
    }
    return result;
}
