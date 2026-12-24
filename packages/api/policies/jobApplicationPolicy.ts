import type { AuthContext } from '@golden-crm/shared';
import { authorize } from '../services/authorizationService.js';

export function canReachApplication(context: AuthContext, permission: string, branchId: number | null): boolean {
  // An application without a branch belongs to none, so only an all-branches grant reaches it
  // (authorize() would otherwise fall back to the acting branch).
  const access = authorize(context, { permission, branchId });
  return access.allowed && (branchId != null || access.reason === 'SUPER_ADMIN' || access.reason === 'GRANTED_GLOBAL');
}
