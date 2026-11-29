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

function isOfficeBranch(context: AuthContext, taskBranchId: number): boolean {
  return context.allowedBranchIds.includes(taskBranchId)
    && defaultWriteBranchId(context) === taskBranchId;
}
