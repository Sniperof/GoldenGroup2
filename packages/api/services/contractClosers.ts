import type { PoolClient } from 'pg';
import { worksInBranchCondition } from './assigneeEligibility.js';

// The permission belongs to the selected employee's account.
export const contractCloserSource = `
      FROM hr_users u
      LEFT JOIN employees e ON e.id = u.employee_id
      JOIN roles r ON r.id = u.role_id
      JOIN role_permission_grants rpg ON rpg.role_id = r.id
      JOIN permissions p ON p.id = rpg.permission_id
      WHERE p.key = 'contracts.close'
        AND u.is_active = true
    `;

export async function maintenanceClosers(db: Pick<PoolClient, 'query'>, branchId: number, employeeId?: number) {
  if (!Number.isSafeInteger(branchId) || branchId <= 0) return [];
  const { rows } = await db.query<{ id: number; name: string }>(`
    SELECT DISTINCT e.id, e.name
    ${contractCloserSource}
      AND e.status = 'active'
      AND (${worksInBranchCondition('u', '= $1')} OR rpg.scope_type = 'GLOBAL')
      AND ($2::int IS NULL OR e.id = $2)
    ORDER BY e.name
  `, [branchId, employeeId ?? null]);
  return rows;
}
