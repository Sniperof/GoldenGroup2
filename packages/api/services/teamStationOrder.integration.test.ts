import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { resolveTeamStationOrder, resolveTeamZoneIds } from './planningMarketingTargets.js';

// DEC-035 D1 against the real route_assignments table; each test rolls back.
const DATE = '2099-05-06';
const TEAM = 'team_0';

/** Saves an assignment of three extra zones [a, b, c] with the order built from them. */
async function withAssignment(
  t: { skip: (message: string) => void },
  orderOf: (zones: number[]) => unknown[],
  run: (db: PoolClient, zones: number[]) => Promise<void>,
): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows } = await db.query(`SELECT id FROM geo_units ORDER BY id LIMIT 3`);
    if (rows.length < 3) {
      t.skip('Needs three geo units');
      return;
    }
    const zones = rows.map(r => Number(r.id));
    await db.query(
      `INSERT INTO route_assignments (key, routes, extra_zones, station_order)
       VALUES ($1, '[]'::jsonb, $2::jsonb, $3::jsonb)`,
      [`${DATE}_${TEAM}`, JSON.stringify(zones), JSON.stringify(orderOf(zones))],
    );
    await run(db, zones);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

test('the saved order is read and cleaned; the station set is unchanged', async (t) => {
  await withAssignment(t, ([a, , c]) => [c, 999999999, a], async (db, [a, b, c]) => {
    assert.deepEqual(await resolveTeamStationOrder(DATE, TEAM, db), [c, a, b]);
    assert.deepEqual(await resolveTeamZoneIds(DATE, TEAM, db), [a, b, c], 'the set keeps its composition');
  });
});

test('an assignment without a saved order keeps the composition order', async (t) => {
  await withAssignment(t, () => [], async (db, zones) => {
    assert.deepEqual(await resolveTeamStationOrder(DATE, TEAM, db), zones);
  });
});

test('no assignment for the day → no order', async () => {
  assert.deepEqual(await resolveTeamStationOrder('2099-05-07', TEAM), []);
});

test.after(async () => {
  await pool.end();
});
