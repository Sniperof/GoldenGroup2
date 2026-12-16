import assert from 'node:assert/strict';
import test from 'node:test';
import pool from '../db.js';
import { findMoverBackIntoTeam, holdDayAgainstPlanChanges } from './closedTeamGuard.js';

// DEC-028 D6/D7: whoever moved away from a team does not go back to its
// visits. Runs inside one transaction that is rolled back.

test('a mover is refused on the team they left, and only there', async (t) => {
  const { rows } = await pool.query<{ id: number }>('SELECT id FROM employees ORDER BY id LIMIT 4');
  if (rows.length < 4) {
    t.skip('Needs four employees');
    return;
  }
  const [mover, leadA, leadB, other] = rows.map(r => Number(r.id));
  const date = '2099-02-02';
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      `INSERT INTO day_schedules (date, teams, solos) VALUES ($1, $2::jsonb, '[]'::jsonb)
       ON CONFLICT (date) DO UPDATE SET teams = EXCLUDED.teams`,
      [date, JSON.stringify([
        { key: 'team_0', teamType: 'standard', members: { supervisor: [leadA], technician: [mover] } },
        {
          key: 'team_4', teamType: 'standard', members: { supervisor: [leadB], technician: [mover] },
          joinedAt: { [String(mover)]: '2099-02-02T10:00:00.000Z' },
        },
      ])],
    );
    // Shared locks on the day are harmless inside the caller's transaction.
    await holdDayAgainstPlanChanges(db, date, 'team_0');

    assert.equal(await findMoverBackIntoTeam(db, { date, teamKey: 'team_0', employeeIds: [mover] }), mover);
    // The team they moved into, someone who never moved, and no team at all.
    assert.equal(await findMoverBackIntoTeam(db, { date, teamKey: 'team_4', employeeIds: [mover] }), null);
    assert.equal(await findMoverBackIntoTeam(db, { date, teamKey: 'team_0', employeeIds: [other] }), null);
    assert.equal(await findMoverBackIntoTeam(db, { date, teamKey: null, employeeIds: [mover] }), null);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
