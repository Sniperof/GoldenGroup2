import assert from 'node:assert/strict';
import test from 'node:test';
import pool from '../db.js';
import { assertTeamOfBranch, BookingError } from './visitBooking.js';

// A visit is booked only with a team of its own branch: the team's branch is
// its lead's branch. Runs inside one transaction that is rolled back.

test('booking refuses a team of another branch and an unknown team', async (t) => {
  const { rows: [ctx] } = await pool.query(
    `SELECT a.id AS lead_a, a.branch_id AS branch_a,
            (SELECT b.branch_id FROM employees b
              WHERE b.branch_id IS NOT NULL AND b.branch_id <> a.branch_id
              ORDER BY b.id LIMIT 1) AS branch_b
       FROM employees a
      WHERE a.branch_id IS NOT NULL AND a.status = 'active'
      ORDER BY a.id LIMIT 1`,
  );
  if (!ctx?.lead_a || !ctx?.branch_b) {
    t.skip('Needs active employees in two branches');
    return;
  }
  const date = '2099-02-01';
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      `INSERT INTO day_schedules (date, teams, solos) VALUES ($1, $2::jsonb, '[]'::jsonb)
       ON CONFLICT (date) DO UPDATE SET teams = EXCLUDED.teams`,
      [date, JSON.stringify([{ key: 'team_0', teamType: 'standard', members: { supervisor: [Number(ctx.lead_a)] } }])],
    );

    await assertTeamOfBranch(db, { scheduledDate: date, teamKey: 'team_0', branchId: Number(ctx.branch_a) });

    await assert.rejects(
      assertTeamOfBranch(db, { scheduledDate: date, teamKey: 'team_0', branchId: Number(ctx.branch_b) }),
      (err: unknown) => err instanceof BookingError && err.statusCode === 409,
    );
    await assert.rejects(
      assertTeamOfBranch(db, { scheduledDate: date, teamKey: 'team_9', branchId: Number(ctx.branch_a) }),
      (err: unknown) => err instanceof BookingError && err.statusCode === 409,
    );
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
