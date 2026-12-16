// DEC-023 D8: the window for correcting a recorded result is set by the admin
// (system_settings.task_result_edit_window_hours, default 48 = two days).
// For an office result it starts when the result is recorded (DEC-027 §3).
import { getSystemSettingNumber } from './systemSettings.js';

export const TASK_RESULT_EDIT_WINDOW_KEY = 'task_result_edit_window_hours';
export const DEFAULT_TASK_RESULT_EDIT_WINDOW_HOURS = 48;

export async function getTaskResultEditWindowHours(): Promise<number> {
  const hours = await getSystemSettingNumber(TASK_RESULT_EDIT_WINDOW_KEY, DEFAULT_TASK_RESULT_EDIT_WINDOW_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_TASK_RESULT_EDIT_WINDOW_HOURS;
}

export function isWithinEditWindow(recordedAt: string | Date, windowHours: number, now = Date.now()): boolean {
  return now - new Date(recordedAt).getTime() < windowHours * 60 * 60 * 1000;
}
