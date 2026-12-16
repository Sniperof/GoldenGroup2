import { Router } from 'express';

// Legacy `maintenance_requests` API — retired 2026-12-09.
//
// Its three routes (list / create / update) had no permission check, and the
// table has no branch column, so the list returned every branch's rows. The
// table was empty on staging and nothing in the web app wrote to it; maintenance
// now flows through emergency-maintenance tasks and service requests. The only
// reader (the telemarketing customer timeline) was removed in the same change.
//
// Every method now answers 410 Gone. The table itself is kept untouched (no
// migration, no data deleted) until the data owner decides its fate.

const router = Router();

/**
 * @swagger
 * /api/maintenance-requests:
 *   get:
 *     tags: [Maintenance]
 *     summary: Retired legacy endpoint — always 410
 *     deprecated: true
 *     responses:
 *       410:
 *         description: Gone. Use service requests / emergency-maintenance tasks.
 */
router.all(['/', '/:id'], (_req, res) => {
  res.status(410).json({
    error: 'طلبات الصيانة القديمة أُوقفت. استخدم طلبات الخدمة أو مهام الصيانة الطارئة.',
    code: 'MAINTENANCE_REQUESTS_RETIRED',
  });
});

export default router;
