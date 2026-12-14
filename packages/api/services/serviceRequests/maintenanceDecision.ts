import type { AuthContext } from '@golden-crm/shared';
import { authorize, resolveListAccessScope } from '../authorizationService.js';

export interface MaintenanceSubject {
  request_type: string;
  reviewed_by_user_id: number | null;
  branch_id: number | null;
  escalated_at: string | null;
}

// Scope is checked again after locking both records. Only the central
// decision grant replaces the independent task permission for creation.
export function canDecideMaintenance(ctx: AuthContext, request: MaintenanceSubject,
  deviceBranch: number, merging = false) {
  if (!deviceBranch || request.escalated_at || !request.reviewed_by_user_id) return false;
  const periodic = request.request_type === 'periodic_maintenance';
  if (!periodic && request.request_type !== 'emergency_maintenance') return false;
  const permission = periodic ? 'periodic_maintenance.decide' : 'service_requests.decide';
  const global = resolveListAccessScope(ctx, permission).scope === 'GLOBAL';
  if (!request.branch_id && !global) return false;
  for (const branchId of [request.branch_id, deviceBranch]) {
    if (!authorize(ctx, { permission, branchId, assignedUserId: request.reviewed_by_user_id }).allowed) return false;
  }
  return periodic || (global && !merging) ||
    authorize(ctx, { permission: 'open_tasks.edit', branchId: deviceBranch, assignedUserId: null }).allowed;
}
