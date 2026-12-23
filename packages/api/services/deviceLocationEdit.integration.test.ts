import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import type { PoolClient } from 'pg';
import pool from '../db.js';
import { resolveGeoScopeForBranch } from './geoScopeService.js';
import { DeviceLocationEditError, editDeviceLocation } from './deviceLocationEdit.js';

// Installation-location edit on the live dev database. Every case runs in a
// transaction that is rolled back.

const authContext = { userId: 0, isSuperAdmin: true } as any;
after(() => pool.end());

async function inRollback(fn: (db: PoolClient) => Promise<void>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await fn(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

/** A contract device at the client's, no open tasks, its contract not frozen yet, and two covered areas. */
async function pick(db: PoolClient) {
  const { rows: [device] } = await db.query(
    `SELECT d.id, d.contract_id, d.branch_id, d.customer_id FROM installed_devices d JOIN contracts c ON c.id = d.contract_id
      WHERE d.status = 'active' AND c.status = 'active' AND d.branch_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM contract_documents x WHERE x.contract_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM open_tasks o WHERE (o.device_id = d.id OR o.contract_id = c.id)
                          AND o.status NOT IN ('completed', 'cancelled', 'closed'))
      ORDER BY d.id LIMIT 1`,
  );
  if (!device) return { device: null, geos: [] as number[] };
  const { rows: units } = await db.query("SELECT id FROM geo_units WHERE level IN (3, 4) AND status = 'active' ORDER BY id");
  const { serviceGeoIds } = await resolveGeoScopeForBranch(Number(device.branch_id));
  const geos = units.map(u => Number(u.id)).filter(id => serviceGeoIds.has(id)).slice(0, 2);
  return { device, geos };
}

const edit = (db: PoolClient, deviceId: number, geoUnitId: number, extra: object = {}) =>
  editDeviceLocation(db, {
    deviceId, geoUnitId, addressText: 'عنوان اختبار', reason: 'اختبار', authContext, employeeId: null, ...extra,
  });

const refuses = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (err: unknown) => err instanceof DeviceLocationEditError && err.code === code);

async function untouched(db: PoolClient, deviceId: number) {
  const { rows: [row] } = await db.query(
    `SELECT d.customer_id, d.branch_id, d.status,
            (SELECT string_agg(l::text, '|' ORDER BY l.id) FROM device_possession_log l WHERE l.device_id = d.id) AS ledger,
            (SELECT count(*) FROM device_possession_transfers t WHERE t.device_id = d.id) AS transfers
       FROM installed_devices d WHERE d.id = $1`,
    [deviceId],
  );
  return row;
}

test('the location changes alone, with its reason in the log; replacing it freezes the contract first', async (t) => {
  await inRollback(async (db) => {
    const { device, geos } = await pick(db);
    if (!device || geos.length < 2) { t.skip('No suitable device'); return; }
    await db.query(
      `UPDATE installed_devices SET installation_geo_unit_id = NULL, installation_address_text = NULL WHERE id = $1`,
      [device.id],
    );
    // Most migrated devices have no ledger row; give this one an open row to guard.
    await db.query(
      `INSERT INTO device_possession_log (device_id, holder_type, holder_id, start_at, reason)
       SELECT $1, 'customer', $2, NOW(), 'sale_delivery'
        WHERE NOT EXISTS (SELECT 1 FROM device_possession_log WHERE device_id = $1 AND end_at IS NULL)`,
      [device.id, device.customer_id],
    );
    const before = await untouched(db, device.id);
    assert.ok(before.ledger);

    // First entry: nothing recorded to preserve.
    const first = await edit(db, device.id, geos[0], { addressText: 'العنوان الأول', lat: 33.5, lng: 36.3 });
    assert.equal(first.contractFrozen, false);
    // Replacement: the original keeps the first address; coordinates not given are cleared.
    const second = await edit(db, device.id, geos[1], { addressText: 'العنوان الثاني' });
    assert.equal(second.contractFrozen, true);

    assert.deepEqual(await untouched(db, device.id), before);
    const { rows: [d] } = await db.query(
      `SELECT installation_geo_unit_id AS g, installation_address_text AS a, installation_lat AS lat
         FROM installed_devices WHERE id = $1`,
      [device.id],
    );
    assert.deepEqual([Number(d.g), d.a, d.lat], [geos[1], 'العنوان الثاني', null]);
    const { rows: [doc] } = await db.query('SELECT rendered_html AS h FROM contract_documents WHERE contract_id = $1', [device.contract_id]);
    assert.ok(doc.h.includes('العنوان الأول') && !doc.h.includes('العنوان الثاني'));
    const { rows: [log] } = await db.query(
      `SELECT change_context, reason, old_value, new_value FROM device_activity_log
        WHERE device_id = $1 AND field_key = 'installation_address_text' ORDER BY id DESC LIMIT 1`,
      [device.id],
    );
    assert.deepEqual({ ...log }, {
      change_context: 'device_location_edit', reason: 'اختبار', old_value: 'العنوان الأول', new_value: 'العنوان الثاني',
    });

    await refuses(edit(db, device.id, geos[1], { addressText: 'العنوان الثاني' }), 'location_unchanged');
    await refuses(edit(db, device.id, geos[0], { reason: ' ' }), 'reason_required');
    await refuses(edit(db, device.id, geos[0], { lat: 33 }), 'invalid_coordinates');
    const { rows: [region] } = await db.query('SELECT id FROM geo_units WHERE level = 2 LIMIT 1');
    await refuses(edit(db, device.id, Number(region.id)), 'installation_geo_level_invalid');
    await db.query(`UPDATE installed_devices SET status = 'in_workshop' WHERE id = $1`, [device.id]);
    await refuses(edit(db, device.id, geos[0]), 'device_status_not_editable');
  });
});

test('a waiting maintenance task allows the edit; planned tasks and location tasks block it', async (t) => {
  await inRollback(async (db) => {
    const { device, geos } = await pick(db);
    const { rows: [task] } = await db.query(
      `SELECT id FROM open_tasks WHERE task_type = 'periodic_maintenance' AND status = 'open' ORDER BY id LIMIT 1`,
    );
    const { rows: [move] } = await db.query(
      `SELECT id FROM open_tasks WHERE task_type IN ('device_disconnection', 'device_delivery') AND status = 'open' ORDER BY id LIMIT 1`,
    );
    if (!device || geos.length < 2 || !task || !move) { t.skip('No suitable device or tasks'); return; }
    const attach = (taskId: number) => db.query(
      'UPDATE open_tasks SET device_id = $2, contract_id = $3 WHERE id = $1',
      [taskId, device.id, device.contract_id],
    );

    await attach(task.id);
    await edit(db, device.id, geos[0]);
    await db.query(`UPDATE open_tasks SET status = 'in_scheduling' WHERE id = $1`, [task.id]);
    await refuses(edit(db, device.id, geos[1]), 'device_tasks_block_location');
    await db.query(`UPDATE open_tasks SET status = 'cancelled' WHERE id = $1`, [task.id]);
    await edit(db, device.id, geos[1]);
    await attach(move.id);
    await refuses(edit(db, device.id, geos[0]), 'device_tasks_block_location');
  });
});
