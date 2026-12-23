import express from 'express';
import pool from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permission.js';
import { authorize } from '../services/authorizationService.js';

// The same readers as the device page.
const VIEW_PERMISSIONS = ['installed_devices.view', 'clients.devices.view', 'contracts.view_list'];

const router = express.Router();
router.use(requireAuth);

function mapPart(row: any) {
  return {
    id:               row.id,
    deviceId:         row.device_id,
    openTaskId:       row.open_task_id,
    sparePartId:      row.spare_part_id,
    partNameSnapshot: row.part_name_snapshot,
    partCodeSnapshot: row.part_code_snapshot,
    maintenanceType:  row.maintenance_type,
    unitPrice:        row.unit_price,
    quantity:         row.quantity,
    lineTotal:        row.line_total,
    eventType:        row.event_type,
    eventDate:        row.event_date,
    notes:            row.notes,
    createdAt:        row.created_at,
    taskType:         row.task_type ?? null,
  };
}

// GET /api/device-parts?deviceId=:id
router.get('/', requirePermission(...VIEW_PERMISSIONS), async (req, res) => {
  const deviceId = Number(req.query.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) return res.status(400).json({ error: 'deviceId مطلوب' });

  const { rows: [device] } = await pool.query('SELECT branch_id FROM installed_devices WHERE id = $1', [deviceId]);
  if (!device) return res.status(404).json({ error: 'الجهاز غير موجود' });
  if (!VIEW_PERMISSIONS.some(permission => authorize(req.authContext!, { permission, branchId: device.branch_id }).allowed)) {
    return res.status(403).json({ error: 'غير مسموح' });
  }

  const { rows } = await pool.query(
    `SELECT dip.*, ot.task_type
     FROM device_installed_parts dip
     LEFT JOIN open_tasks ot ON ot.id = dip.open_task_id
     WHERE dip.device_id = $1
     ORDER BY dip.created_at DESC`,
    [deviceId],
  );
  res.json(rows.map(mapPart));
});

export default router;
