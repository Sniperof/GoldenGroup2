import assert from 'node:assert/strict';
import test from 'node:test';
import pool from '../db.js';
import { findUpcomingSchedulePlacements } from './employeeScheduleGuard.js';

// F7: a branch transfer looks for the employee in the schedules of today and
// later days. Runs inside one transaction that is rolled back.

test('F7: placements come from the given day onwards, labelled by their lead', async (t) => {
  const { rows } = await pool.query<{ id: number; name: string }>(
    "SELECT id, name FROM employees WHERE coalesce(trim(name), '') <> '' ORDER BY id LIMIT 3",
  );
  if (rows.length < 3) {
    t.skip('Needs three named employees');
    return;
  }
  const [mover, leadA, leadB] = rows.map(r => Number(r.id));
  const leadAName = rows[1]!.name.trim();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const put = (date: string, teams: unknown[]) => db.query(
      `INSERT INTO day_schedules (date, teams, solos) VALUES ($1, $2::jsonb, '[]'::jsonb)
       ON CONFLICT (date) DO UPDATE SET teams = EXCLUDED.teams, solos = EXCLUDED.solos`,
      [date, JSON.stringify(teams)],
    );
    await put('2099-02-27', [{ key: 'team_0', teamType: 'standard', members: { supervisor: [leadA], technician: [mover] } }]);
    await put('2099-03-01', [
      { key: 'team_0', teamType: 'standard', members: { supervisor: [leadA], technician: [mover] } },
      { key: 'team_1', teamType: 'standard', members: { supervisor: [leadB] } },
    ]);
    await put('2099-03-02', [{ key: 'team_3', teamType: 'standard', members: { supervisor: [leadB], telemarketers: [mover] } }]);

    const placements = await findUpcomingSchedulePlacements(db, mover!, '2099-03-01');
    assert.deepEqual(placements.map(p => `${p.date}/${p.teamKey}`), ['2099-03-01/team_0', '2099-03-02/team_3']);
    assert.equal(placements[0]!.teamLabel, `فريق ${leadAName}`);

    assert.deepEqual((await findUpcomingSchedulePlacements(db, mover!, '2099-03-03')), []);
    assert.deepEqual((await findUpcomingSchedulePlacements(db, leadA!, '2099-03-02')), []);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
