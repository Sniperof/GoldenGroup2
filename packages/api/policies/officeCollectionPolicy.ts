import type { AuthContext } from '@golden-crm/shared';
import { authorize, defaultWriteBranchId } from '../services/authorizationService.js';

export function canRecordOfficeCollection(context: AuthContext, taskBranchId: number): boolean {
  if (!isOfficeBranch(context, taskBranchId)) return false;
  const result = authorize(context, { permission: 'collections.record_office', branchId: taskBranchId });
  return result.allowed && (result.reason === 'GRANTED_BRANCH' || result.reason === 'SUPER_ADMIN');
}

export function canReverseOfficeCollection(context: AuthContext, taskBranchId: number): boolean {
  return isOfficeBranch(context, taskBranchId)
    && authorize(context, { permission: 'collections.reverse', branchId: taskBranchId }).allowed;
}

/**
 * DEC-027 D6: every office-allowed task except collection, in the selected
 * branch only. The same key reverts its own office result inside the edit
 * window: these results move no money, so there is no separate reverse key.
 */
export function canRecordOfficeTaskResult(context: AuthContext, taskBranchId: number): boolean {
  if (!isOfficeBranch(context, taskBranchId)) return false;
  const result = authorize(context, { permission: 'tasks.results.record_office', branchId: taskBranchId });
  return result.allowed && (result.reason === 'GRANTED_BRANCH' || result.reason === 'SUPER_ADMIN');
}

function isOfficeBranch(context: AuthContext, taskBranchId: number): boolean {
  return context.allowedBranchIds.includes(taskBranchId)
    && defaultWriteBranchId(context) === taskBranchId;
}
