import { isScopeSupported, type ScopeType } from '@golden-crm/shared';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { clearAuthorizationCache } from './authorizationService.js';

const VALID_SCOPE_TYPES = new Set<ScopeType>(['GLOBAL', 'BRANCH', 'ASSIGNED']);

const SCOPE_NAMES: Record<ScopeType, string> = {
  GLOBAL: 'كل الفروع',
  BRANCH: 'فرعه',
  ASSIGNED: 'المسند إليه',
};

export interface RolePermissionGrantInput {
  permissionId: number;
  scopeType: ScopeType;
}

export interface PermissionCatalogRow {
  id: number;
  key: string;
  module: string;
  sub_module: string;
  action: string;
  display_name: string;
  display_order: number;
  allowed_scopes: ScopeType[];
}

export interface RolePermissionGrantRow extends PermissionCatalogRow {
  scope_type: ScopeType;
}

export type RolePermissionServiceErrorCode =
  | 'ROLE_NOT_FOUND'
  | 'ROLE_PROTECTED'
  | 'INVALID_GRANTS'
  | 'PERMISSION_NOT_FOUND'
  | 'SCOPE_NOT_ALLOWED'
  | 'SCOPE_NOT_SUPPORTED'
  | 'SCOPE_IN_USE';

export class RolePermissionServiceError extends Error {
  constructor(
    public readonly code: RolePermissionServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RolePermissionServiceError';
  }
}

export async function listPermissionCatalog(): Promise<PermissionCatalogRow[]> {
  const { rows } = await pool.query(
    'SELECT * FROM permissions ORDER BY display_order',
  );
  return rows.map(normalizePermissionRow);
}

export async function listRolePermissionGrants(roleId: number): Promise<RolePermissionGrantRow[]> {
  await requireRole(roleId);

  const { rows } = await pool.query(
    `SELECT p.*, rpg.scope_type
       FROM role_permission_grants rpg
       JOIN permissions p ON p.id = rpg.permission_id
      WHERE rpg.role_id = $1
      ORDER BY p.display_order`,
    [roleId],
  );

  return rows.map(normalizeGrantRow);
}

/**
 * Makes the role's grants exactly these, writing only what changed. Deleting and
 * inserting them all again logged every customer of the role's users as having
 * lost and regained an eligible owner (trigger trg_ownership_on_role_permission).
 */
export async function writeRoleGrants(
  db: Pick<PoolClient, 'query'>, roleId: number, grants: RolePermissionGrantInput[],
): Promise<void> {
  const permissionIds = grants.map(grant => grant.permissionId);
  await db.query(
    'DELETE FROM role_permission_grants WHERE role_id = $1 AND permission_id <> ALL($2::int[])', [roleId, permissionIds]);
  await db.query(
    `INSERT INTO role_permission_grants (role_id, permission_id, scope_type)
     SELECT $1, permission_id, scope_type FROM UNNEST($2::int[], $3::text[]) AS g(permission_id, scope_type)
     ON CONFLICT (role_id, permission_id) DO UPDATE
        SET scope_type = EXCLUDED.scope_type, updated_at = now()
      WHERE role_permission_grants.scope_type IS DISTINCT FROM EXCLUDED.scope_type`,
    [roleId, permissionIds, grants.map(grant => grant.scopeType)]);
}

export async function replaceRolePermissionGrants(
  roleId: number,
  grants: RolePermissionGrantInput[],
): Promise<RolePermissionGrantRow[]> {
  const deduplicatedGrants = normalizeGrantInputs(grants);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: roleRows } = await client.query(
      `SELECT id, is_system, is_protected, protected_reason
         FROM roles
        WHERE id = $1
        FOR UPDATE`,
      [roleId],
    );
    const role = roleRows[0];
    if (!role) {
      throw new RolePermissionServiceError('ROLE_NOT_FOUND', 'الدور غير موجود');
    }
    if (role.is_system || role.is_protected) {
      const reason = typeof role.protected_reason === 'string' ? role.protected_reason.trim() : '';
      throw new RolePermissionServiceError(
        'ROLE_PROTECTED',
        reason
          ? `لا يمكن تعديل صلاحيات هذا الدور المحمي: ${reason}`
          : 'لا يمكن تعديل صلاحيات هذا الدور المحمي',
      );
    }

    if (deduplicatedGrants.length > 0) {
      const permissionIds = deduplicatedGrants.map(grant => grant.permissionId);
      const { rows: permissionRows } = await client.query(
        `SELECT p.id, p.key, p.display_name, p.allowed_scopes, rpg.scope_type AS current_scope
           FROM permissions p
           LEFT JOIN role_permission_grants rpg ON rpg.permission_id = p.id AND rpg.role_id = $2
          WHERE p.id = ANY($1)`,
        [permissionIds, roleId],
      );
      const permissionById = new Map(permissionRows.map(row => [Number(row.id), row]));
      const allowedScopesByPermission = new Map<number, ScopeType[]>(
        permissionRows.map(row => [
          Number(row.id),
          normalizeAllowedScopes(row.allowed_scopes),
        ]),
      );

      for (const grant of deduplicatedGrants) {
        const allowedScopes = allowedScopesByPermission.get(grant.permissionId);
        if (!allowedScopes) {
          throw new RolePermissionServiceError(
            'PERMISSION_NOT_FOUND',
            `الصلاحية رقم ${grant.permissionId} غير موجودة`,
          );
        }
        if (!allowedScopes.includes(grant.scopeType)) {
          throw new RolePermissionServiceError(
            'SCOPE_NOT_ALLOWED',
            `النطاق "${grant.scopeType}" غير مسموح لهذه الصلاحية. النطاقات المسموحة: ${allowedScopes.join(', ')}`,
          );
        }
        // A grant already stored with such a scope may stay: saving the rest of the
        // role must not fail because of it. Only giving it anew is refused.
        const permission = permissionById.get(grant.permissionId)!;
        if (permission.current_scope !== grant.scopeType && !isScopeSupported(permission.key, grant.scopeType)) {
          throw new RolePermissionServiceError(
            'SCOPE_NOT_SUPPORTED',
            `الصلاحية «${permission.display_name}» لا تدعم نطاق «${SCOPE_NAMES[grant.scopeType]}»`,
          );
        }
      }
    }

    await writeRoleGrants(client, roleId, deduplicatedGrants);

    const { rows } = await client.query(
      `SELECT p.*, rpg.scope_type
         FROM role_permission_grants rpg
         JOIN permissions p ON p.id = rpg.permission_id
        WHERE rpg.role_id = $1
        ORDER BY p.display_order`,
      [roleId],
    );

    await client.query('COMMIT');
    clearAuthorizationCache();
    return rows.map(normalizeGrantRow);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export interface PermissionScopeUsageRow {
  key: string;
  scope: ScopeType;
  roleId: number;
  roleName: string;
}

/** Which roles hold each permission, and with which scope. */
export async function listPermissionScopeUsage(): Promise<PermissionScopeUsageRow[]> {
  const { rows } = await pool.query(
    `SELECT p.key, rpg.scope_type AS scope, r.id AS "roleId", r.display_name AS "roleName"
       FROM role_permission_grants rpg
       JOIN permissions p ON p.id = rpg.permission_id
       JOIN roles r ON r.id = rpg.role_id
      ORDER BY r.display_name, r.id`,
  );
  return rows;
}

export interface AllowedScopesUpdate {
  id: number;
  allowedScopes: ScopeType[];
}

/**
 * Changes which scopes may be picked for each permission, all or nothing.
 *
 * A scope still held by a role cannot be withdrawn: loading a user's grants drops
 * any scope the permission no longer allows, so the holders would lose the
 * permission without a word and their role could not be saved again.
 */
export async function updateAllowedScopes(updates: AllowedScopesUpdate[]): Promise<PermissionCatalogRow[]> {
  const wanted = new Map<number, ScopeType[]>();
  for (const update of updates) {
    const scopes = update.allowedScopes;
    if (!Number.isInteger(update.id) || !Array.isArray(scopes) || !scopes.every(scope => VALID_SCOPE_TYPES.has(scope))) {
      throw new RolePermissionServiceError('INVALID_GRANTS', 'صلاحيات أو نطاقات غير صالحة');
    }
    // GLOBAL is always allowed.
    wanted.set(update.id, Array.from(new Set<ScopeType>(['GLOBAL', ...scopes])));
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id, key, display_name, allowed_scopes FROM permissions WHERE id = ANY($1) ORDER BY id FOR UPDATE',
      [Array.from(wanted.keys())],
    );
    if (rows.length !== wanted.size) {
      throw new RolePermissionServiceError('PERMISSION_NOT_FOUND', 'إحدى الصلاحيات غير موجودة');
    }

    for (const row of rows) {
      const before = normalizeAllowedScopes(row.allowed_scopes);
      const after = wanted.get(Number(row.id))!;
      const added = after.filter(scope => !before.includes(scope));
      const removed = before.filter(scope => !after.includes(scope));
      if (added.length === 0 && removed.length === 0) continue;

      const unsupported = added.find(scope => scope !== 'GLOBAL' && !isScopeSupported(row.key, scope));
      if (unsupported) {
        throw new RolePermissionServiceError(
          'SCOPE_NOT_SUPPORTED',
          `الصلاحية «${row.display_name}» لا تدعم نطاق «${SCOPE_NAMES[unsupported]}»`,
        );
      }

      if (removed.length > 0) {
        const { rows: holders } = await client.query(
          `SELECT DISTINCT r.display_name
             FROM role_permission_grants rpg
             JOIN roles r ON r.id = rpg.role_id
            WHERE rpg.permission_id = $1 AND rpg.scope_type = ANY($2)
            ORDER BY r.display_name`,
          [row.id, removed],
        );
        if (holders.length > 0) {
          throw new RolePermissionServiceError(
            'SCOPE_IN_USE',
            `لا يمكن إيقاف نطاق «${removed.map(scope => SCOPE_NAMES[scope]).join('، ')}» للصلاحية «${row.display_name}» لأن أدواراً تستخدمه: ${holders.map(h => h.display_name).join('، ')}`,
          );
        }
      }

      await client.query('UPDATE permissions SET allowed_scopes = $1 WHERE id = $2', [after, row.id]);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  clearAuthorizationCache();
  return listPermissionCatalog();
}

function normalizeGrantInputs(grants: RolePermissionGrantInput[]): RolePermissionGrantInput[] {
  if (!Array.isArray(grants)) {
    throw new RolePermissionServiceError('INVALID_GRANTS', 'قائمة الصلاحيات مطلوبة');
  }

  const deduplicated = new Map<number, RolePermissionGrantInput>();
  for (const grant of grants) {
    if (
      !Number.isInteger(grant.permissionId) ||
      grant.permissionId <= 0 ||
      !VALID_SCOPE_TYPES.has(grant.scopeType)
    ) {
      throw new RolePermissionServiceError(
        'INVALID_GRANTS',
        'صلاحيات أو نطاقات غير صالحة',
      );
    }
    deduplicated.set(grant.permissionId, grant);
  }
  return Array.from(deduplicated.values());
}

async function requireRole(roleId: number): Promise<void> {
  if (!Number.isInteger(roleId) || roleId <= 0) {
    throw new RolePermissionServiceError('ROLE_NOT_FOUND', 'الدور غير موجود');
  }

  const { rows } = await pool.query('SELECT id FROM roles WHERE id = $1', [roleId]);
  if (!rows[0]) {
    throw new RolePermissionServiceError('ROLE_NOT_FOUND', 'الدور غير موجود');
  }
}

function normalizePermissionRow(row: Record<string, unknown>): PermissionCatalogRow {
  return {
    id: Number(row.id),
    key: String(row.key),
    module: String(row.module),
    sub_module: String(row.sub_module),
    action: String(row.action),
    display_name: String(row.display_name),
    display_order: Number(row.display_order),
    allowed_scopes: normalizeAllowedScopes(row.allowed_scopes),
  };
}

function normalizeGrantRow(row: Record<string, unknown>): RolePermissionGrantRow {
  const permission = normalizePermissionRow(row);
  const scopeType = normalizeScope(row.scope_type);
  if (!scopeType) {
    throw new RolePermissionServiceError(
      'INVALID_GRANTS',
      `النطاق المخزن للصلاحية "${permission.key}" غير صالح`,
    );
  }

  return {
    ...permission,
    scope_type: scopeType,
  };
}

function normalizeAllowedScopes(value: unknown): ScopeType[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map(normalizeScope)
    .filter((scope): scope is ScopeType => scope != null);
}

function normalizeScope(value: unknown): ScopeType | null {
  return typeof value === 'string' && VALID_SCOPE_TYPES.has(value as ScopeType)
    ? value as ScopeType
    : null;
}
