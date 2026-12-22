import type { AuthContext } from '@golden-crm/shared';
import { authorize } from '../services/authorizationService.js';

/** Either key opens the edit; each is held to its own scope. */
export const CALL_LOG_EDIT_PERMISSIONS = ['clients.call_log.edit', 'telemarketing.calls.create'] as const;

export interface CallLogOwnership {
  branchId: number | null;
  callerId: number | null;
}

/** BRANCH edits calls of the user's branches, ASSIGNED only the calls the user made. */
export function canEditCallLog(context: AuthContext, call: CallLogOwnership): boolean {
  return CALL_LOG_EDIT_PERMISSIONS.some(permission => {
    const access = authorize(context, { permission, branchId: call.branchId, assignedUserId: call.callerId });
    // A call without a branch cannot be placed in anyone's branch; authorize()
    // would fall back to the acting one.
    return access.allowed && (call.branchId != null || access.reason === 'SUPER_ADMIN' || access.reason === 'GRANTED_GLOBAL');
  });
}
