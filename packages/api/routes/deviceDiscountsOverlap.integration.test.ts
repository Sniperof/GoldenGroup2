import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { deviceDiscountPrice } from '@golden-crm/shared';
import pool from '../db.js';
import deviceModelsRouter from './deviceModels.js';
import { requireAuth } from '../middleware/auth.js';
import { loadSessionUserFromToken } from '../services/sessionUserService.js';
import { validateNewOfferPrice } from '../services/deviceOfferPricing.js';

// Creates one device with three discounts over the same dates through the real routes, then removes them.
test('a device can have several discounts at once, and each offer is priced by the one it names', async (t) => {
  const { rows: [admin] } = await pool.query(
    `SELECT id FROM hr_users WHERE is_super_admin = TRUE AND is_active = TRUE ORDER BY id LIMIT 1`,
  );
  if (!admin) { t.skip('needs an active super admin'); return; }
  const user = await loadSessionUserFromToken({ id: Number(admin.id) });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  // The test supplies the user itself, so the token check is the only layer left out.
  const router = deviceModelsRouter as unknown as { stack: Array<{ handle: unknown; route?: { stack: Array<{ handle: unknown }> } }> };
  router.stack = router.stack.filter((layer) => layer.handle !== requireAuth);
  for (const layer of router.stack) if (layer.route) layer.route.stack = layer.route.stack.filter((item) => item.handle !== requireAuth);
  app.use('/device-models', deviceModelsRouter);
  const { rows: [model] } = await pool.query(
    `INSERT INTO device_models (name, name_ar, name_en, brand, category, base_price) VALUES ('اختبار حسومات', 'اختبار حسومات', 'Discount test', 'اختبار', 'منزلي', 140000) RETURNING id`,
  );
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/device-models/${model.id}/discounts`;
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() as any };
  };
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const dates = { startDate: day(-2), endDate: day(2) };

  try {
    const wanted = [['حسم 10,000', 7.1429, 130_000], ['حسم 15,000', 10.7143, 125_000], ['حسم 20,000', 14.2857, 120_000]] as const;
    for (const [label, percentage] of wanted) {
      const created = await send('POST', '', { label, percentage, ...dates });
      assert.equal(created.status, 200, JSON.stringify(created.body));
    }
    assert.equal((await send('POST', '', { label: 'حسم 10,000', percentage: 5, ...dates })).status, 400, 'a repeated name is refused');

    const active = (await send('GET', '')).body as Array<{ id: number; label: string; percentage: string }>;
    assert.equal(active.length, 3);
    for (const [label, percentage, net] of wanted) {
      const discount = active.find((item) => item.label === label)!;
      assert.equal(deviceDiscountPrice(140_000, Number(discount.percentage)).netPrice, net);
      const offer = { deviceModelId: model.id, discountId: discount.id, discountPercentage: percentage, netPrice: net, offerType: 'cash' };
      assert.equal(await validateNewOfferPrice(pool as any, offer), null, label);
      assert.notEqual(await validateNewOfferPrice(pool as any, { ...offer, netPrice: net - 5_000 }), null, 'another price is refused');
    }

    const edited = await send('PUT', `/${active[0].id}`, { ...dates, isActive: true });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
  } finally {
    server.close();
    await pool.query('DELETE FROM device_discounts WHERE device_model_id = $1', [model.id]);
    await pool.query('DELETE FROM device_model_price_history WHERE device_model_id = $1', [model.id]);
    await pool.query('DELETE FROM device_models WHERE id = $1', [model.id]);
    await pool.end();
  }
});
