import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import pool from '../db.js';
import clientsRouter from './clients.js';
import { requireAuth } from '../middleware/auth.js';
import { loadSessionUserFromToken } from '../services/sessionUserService.js';

// Creates one customer, edits its notes through the real route, then removes it.
test('client notes are cleaned, kept when absent, and cleared only on confirmation', async (t) => {
  const { rows: [admin] } = await pool.query(
    `SELECT id FROM hr_users WHERE is_super_admin = TRUE AND is_active = TRUE ORDER BY id LIMIT 1`,
  );
  const { rows: [branch] } = await pool.query(`SELECT id FROM branches WHERE status = 'active' ORDER BY id LIMIT 1`);
  if (!admin || !branch) { t.skip('needs an active super admin and a branch'); return; }
  const user = await loadSessionUserFromToken({ id: Number(admin.id) });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  // The test supplies the user itself, so the token check is the only layer left out.
  const router = clientsRouter as unknown as { stack: Array<{ handle: unknown }> };
  router.stack = router.stack.filter((layer) => layer.handle !== requireAuth);
  app.use('/clients', clientsRouter);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/clients`;
  const mobile = `0999${String(Date.now()).slice(-6)}`;
  const { rows: [client] } = await pool.query(
    `INSERT INTO clients (name, first_name, last_name, mobile, branch_id, notes) VALUES ('اختبار ملاحظات', 'اختبار', 'ملاحظات', $1, $2, 'ملاحظة قديمة') RETURNING id`,
    [mobile, branch.id],
  );
  const save = async (extra: Record<string, unknown>) => {
    const response = await fetch(`${base}/${client.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-branch-id': String(branch.id) },
      body: JSON.stringify({ name: 'اختبار ملاحظات', firstName: 'اختبار', lastName: 'ملاحظات', mobile, ...extra }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const stored = async () => (await pool.query('SELECT notes FROM clients WHERE id = $1', [client.id])).rows[0].notes;

  try {
    let result = await save({});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(await stored(), 'ملاحظة قديمة');

    for (const blank of ['<p><br></p>', '', null]) {
      result = await save({ notes: blank });
      assert.equal(result.status, 409, String(blank));
      assert.equal(result.body.code, 'CLIENT_NOTES_CLEAR_NOT_CONFIRMED');
    }
    assert.equal(await stored(), 'ملاحظة قديمة');

    result = await save({ notes: '<p onclick="x()">موعد <strong>مهم</strong></p><img src=x onerror=alert(1)><script>alert(1)</script>' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(await stored(), '<p>موعد <strong>مهم</strong></p>');

    result = await save({ notes: '<p><br></p>', clearNotes: true });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(await stored(), null);

    result = await save({ notes: '<p><br></p>' });
    assert.equal(result.status, 200, 'nothing to lose, nothing to confirm');
    assert.equal(await stored(), null);
  } finally {
    server.close();
    await pool.query('DELETE FROM client_audit_log WHERE client_id = $1', [client.id]);
    await pool.query('DELETE FROM client_activity_log WHERE client_id = $1', [client.id]);
    await pool.query('DELETE FROM clients WHERE id = $1', [client.id]);
    await pool.end();
  }
});
