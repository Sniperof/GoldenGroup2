function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The user works in the branch: it is their primary branch or one of their
 * extra ones. `match` compares a branch id, e.g. `= $2` or `= ANY($2::int[])`.
 */
export function worksInBranchCondition(userAlias: string, match: string): string {
  return `(${userAlias}.branch_id ${match} OR EXISTS (
      SELECT 1
      FROM user_branch_assignments works_in
      WHERE works_in.user_id = ${userAlias}.id
        AND works_in.status = 'active'
        AND works_in.branch_id ${match}
    ))`;
}

/** Every branch the user works in, for pickers that filter by branch on screen. */
export function branchIdsColumn(userAlias: string): string {
  return `ARRAY(
      SELECT works_in.branch_id
      FROM user_branch_assignments works_in
      WHERE works_in.user_id = ${userAlias}.id AND works_in.status = 'active'
      ORDER BY works_in.is_primary DESC, works_in.branch_id
    ) AS branch_ids`;
}

export function eligibleHrUserWithPermissionCondition(
  userAlias: string,
  roleAlias: string,
  employeeAlias: string,
  permissionKey: string,
): string {
  return `
    ${userAlias}.is_active = TRUE
    AND ${userAlias}.employee_id IS NOT NULL
    AND ${employeeAlias}.status = 'active'
    AND EXISTS (
      SELECT 1
      FROM role_permission_grants eligibility_rpg
      JOIN permissions eligibility_p ON eligibility_p.id = eligibility_rpg.permission_id
      WHERE eligibility_rpg.role_id = ${roleAlias}.id
        AND eligibility_p.key = ${sqlStringLiteral(permissionKey)}
    )
  `;
}
