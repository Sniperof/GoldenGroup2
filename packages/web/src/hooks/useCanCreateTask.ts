import { taskCreatePermissionKey } from '@golden-crm/shared';
import { usePermissions } from './usePermissions';

/**
 * DEC-032 — a user creates a task of a type through the generic create path
 * (POST /open-tasks) only when holding open_tasks.edit AND the type's own key
 * tasks.create.<type>. The server checks the same pair on the task's branch.
 */
export function useCanCreateTask() {
  const { hasPermission } = usePermissions();
  return (taskType: string) =>
    hasPermission('open_tasks.edit') && hasPermission(taskCreatePermissionKey(taskType));
}
