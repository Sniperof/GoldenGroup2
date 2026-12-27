import assert from 'node:assert/strict';
import test from 'node:test';
import pool from '../db.js';
import { writeRoleGrants } from './rolePermissionService.js';
import { findPlanningTeamLabel } from './planningTaskCuration.js';

test.after(() => pool.end());

// Rolled back: nothing stays in the database.
test('saving a role writes only the changed grants and no false ownership events', async (t) => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [role] } = await db.query(
      `SELECT g.role_id AS id, p.id AS key_id
         FROM role_permission_grants g JOIN permissions p ON p.id = g.permission_id AND p.key = 'clients.can_be_assigned'
        WHERE EXISTS (SELECT 1 FROM hr_users u JOIN employees e ON e.id = u.employee_id AND e.status = 'active'
                        JOIN client_assignments a ON a.hr_user_id = u.id
                       WHERE u.role_id = g.role_id AND u.is_active)
        LIMIT 1`);
    if (!role) { t.skip('needs a role whose users own customers'); return; }

    const grants = async () => (await db.query(
      'SELECT id, permission_id AS "permissionId", scope_type AS "scopeType" FROM role_permission_grants WHERE role_id = $1 ORDER BY permission_id',
      [role.id])).rows;
    const events = async () => Number((await db.query(
      `SELECT COUNT(*) AS n FROM client_ownership_log WHERE event_type IN ('owner_active','owner_inactive')`)).rows[0].n);
    // Settle first, so that only the saves below can log anything.
    await db.query(`SELECT sync_client_owner_eligibility(ARRAY(SELECT id FROM hr_users WHERE role_id = $1), 'test')`, [role.id]);

    const before = await grants();
    const logged = await events();
    await writeRoleGrants(db, role.id, before);
    assert.deepEqual(await grants(), before, 'an unchanged save rewrites no row');
    assert.equal(await events(), logged);

    // One grant removed, one scope changed, and the removed one given back.
    const others = before.filter(g => g.permissionId !== role.key_id);
    assert.ok(others.length >= 2, 'the role has other grants');
    const [removed, changed] = others;
    const scope = changed.scopeType === 'GLOBAL' ? 'BRANCH' : 'GLOBAL';
    await writeRoleGrants(db, role.id, before.filter(g => g !== removed).map(g => (g === changed ? { ...g, scopeType: scope } : g)));
    const after = await grants();
    assert.equal(after.length, before.length - 1);
    assert.equal(after.find(g => g.permissionId === changed.permissionId).scopeType, scope);
    await writeRoleGrants(db, role.id, before);
    assert.deepEqual((await grants()).map(g => [g.permissionId, g.scopeType]), before.map(g => [g.permissionId, g.scopeType]));
    assert.equal(await events(), logged, 'other grants never touch ownership');

    // Really losing the ownership permission is still logged.
    await writeRoleGrants(db, role.id, before.filter(g => g.permissionId !== role.key_id));
    assert.ok(await events() > logged);

    await writeRoleGrants(db, role.id, []);
    assert.equal((await grants()).length, 0);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('a plan team that is not in the day schedule has no name', async () => {
  assert.equal(await findPlanningTeamLabel(pool, '2026-01-01', 'team_9999'), null);
});
