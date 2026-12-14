import { lockMaintenanceDevice } from '../services/maintenanceDevice.js';
import { Router } from 'express';
import pool from '../db.js';
import { persistOpenTaskSnapshots } from './openTasks.js';
import { requirePermission } from '../middleware/permission.js';
import { authorize } from '../services/authorizationService.js';
import { EMERGENCY_TICKET_CREATE_PERMISSION, taskCreatePermissionKey } from '@golden-crm/shared';

const EMERGENCY_TASK_CREATE_PERMISSION = taskCreatePermissionKey('emergency_maintenance');

const router = Router();

/**
 * @swagger
 * components:
 *   schemas:
 *     EmergencyTicket:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         clientId:
 *           type: integer
 *         clientName:
 *           type: string
 *         clientAddress:
 *           type: string
 *         clientRating:
 *           type: string
 *         contractId:
 *           type: integer
 *         deviceModelName:
 *           type: string
 *         problemDescription:
 *           type: string
 *         callNotes:
 *           type: string
 *         attachments:
 *           type: array
 *           items:
 *             type: string
 *         callReceiver:
 *           type: string
 *         priority:
 *           type: string
 *         ticketStatus:
 *           type: string
 *         status:
 *           type: string
 *         assignedTechnicianId:
 *           type: integer
 *         openTaskId:
 *           type: integer
 *         actionTypeId:
 *           type: integer
 *         actionTypeLabel:
 *           type: string
 *         dueWithinHours:
 *           type: integer
 *         createdAt:
 *           type: string
 *           format: date-time
 *         openTaskStatus:
 *           type: string
 */

const SELECT_FIELDS = `
  et.id,
  et.client_id AS "clientId",
  et.client_name AS "clientName",
  et.client_address AS "clientAddress",
  et.client_rating AS "clientRating",
  et.contract_id AS "contractId",
  et.device_model_name AS "deviceModelName",
  et.problem_description AS "problemDescription",
  et.call_notes AS "callNotes",
  et.attachments,
  et.call_receiver AS "callReceiver",
  et.priority,
  et.status AS "ticketStatus",
  et.assigned_technician_id AS "assignedTechnicianId",
  et.open_task_id AS "openTaskId",
  et.action_type_id AS "actionTypeId",
  eat.arabic_label AS "actionTypeLabel",
  et.due_within_hours AS "dueWithinHours",
  et.created_at AS "createdAt",
  ot.status AS "openTaskStatus"
`;

type Queryable = {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
};

async function loadTicketById(db: Queryable, ticketId: number) {
  const { rows } = await db.query(
    `SELECT ${SELECT_FIELDS}
     FROM emergency_tickets et
     LEFT JOIN open_tasks ot ON ot.id = et.open_task_id
     LEFT JOIN emergency_action_types eat ON eat.id = et.action_type_id
     WHERE et.id = $1`,
    [ticketId],
  );
  return rows[0] ? mapTicketRow(rows[0]) : null;
}

function mapTicketRow(row: any) {
  return {
    ...row,
    status: row.openTaskStatus || row.ticketStatus || 'New',
  };
}

/**
 * @swagger
 * /api/emergency-tickets:
 *   get:
 *     tags: [Emergency]
 *     summary: List emergency tickets
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: query
 *         name: openTaskId
 *         schema:
 *           type: integer
 *         required: false
 *         description: Optional task ID to filter by
 *       - in: query
 *         name: branchId
 *         schema:
 *           type: integer
 *         required: false
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         required: false
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         required: false
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         required: false
 *     responses:
 *       200:
 *         description: A list of emergency tickets
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/EmergencyTicket'
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/', async (req, res) => {
  const openTaskId = req.query.openTaskId;
  let whereClause = '';
  const params: any[] = [];

  if (openTaskId) {
    whereClause = 'WHERE et.open_task_id = $1';
    params.push(Number(openTaskId));
  }

  const { rows } = await pool.query(
    `SELECT ${SELECT_FIELDS}
     FROM emergency_tickets et
     LEFT JOIN open_tasks ot ON ot.id = et.open_task_id
     LEFT JOIN emergency_action_types eat ON eat.id = et.action_type_id
     ${whereClause}
     ORDER BY et.id DESC`,
    params,
  );
  res.json(rows.map(mapTicketRow));
});

/**
 * @swagger
 * /api/emergency-tickets:
 *   post:
 *     tags: [Emergency]
 *     summary: Create an emergency ticket
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EmergencyTicket'
 *     responses:
 *       200:
 *         description: Created emergency ticket
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EmergencyTicket'
 *       400:
 *         description: Bad request / validation error
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
// DEC-032 D5: emergency_tickets.create, together with the emergency-maintenance
// type key, both checked again on the client's branch below.
router.post('/', requirePermission(EMERGENCY_TICKET_CREATE_PERMISSION), async (req, res) => {
  if (!authorize(req.authContext!, { permission: EMERGENCY_TASK_CREATE_PERMISSION }).allowed) {
    res.status(403).json({
      code: 'TASK_TYPE_CREATE_FORBIDDEN',
      message: 'ليس لديك صلاحية إنشاء مهمة صيانة طارئة',
      error: 'ليس لديك صلاحية إنشاء مهمة صيانة طارئة',
    });
    return;
  }
  const ticket = req.body;
  const db = await pool.connect();

  try {
    await db.query('BEGIN');

    const { rows } = await db.query(
      `INSERT INTO emergency_tickets (
        client_id, client_name, client_address, client_rating, contract_id,
        device_model_name, problem_description, call_notes, attachments,
        call_receiver, priority, status, action_type_id, due_within_hours
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14)
      RETURNING id`,
      [
        ticket.clientId,
        ticket.clientName,
        ticket.clientAddress || null,
        ticket.clientRating || 'Undefined',
        ticket.contractId || null,
        ticket.deviceModelName || null,
        ticket.problemDescription || null,
        ticket.callNotes || null,
        JSON.stringify(ticket.attachments || []),
        req.user?.name || (req.authContext as any)?.userId?.toString() || '—',
        ticket.priority || 'High',
        'New',
        ticket.actionTypeId || null,
        ticket.dueWithinHours || 48,
      ],
    );

    const createdTicketId = rows[0].id;
    const device = await lockMaintenanceDevice(db, Number(ticket.clientId),
      Number(ticket.installedDeviceId ?? ticket.deviceId) || null, Number(ticket.contractId) || null);
    const branchId = device?.branch_id;
    if (!branchId) {
      await db.query('ROLLBACK');
      res.status(400).json({ message: 'حدّد جهازاً مؤهلاً ومكتمل البيانات أو سجّل طلب صيانة للمراجعة' });
      return;
    }
    if (
      !authorize(req.authContext!, { permission: EMERGENCY_TICKET_CREATE_PERMISSION, branchId }).allowed
      || !authorize(req.authContext!, { permission: EMERGENCY_TASK_CREATE_PERMISSION, branchId }).allowed
    ) {
      await db.query('ROLLBACK');
      const message = 'ليس لديك صلاحية فتح بلاغ طوارئ ضمن فرع الجهاز';
      res.status(403).json({ code: 'TASK_TYPE_CREATE_FORBIDDEN', message, error: message });
      return;
    }

    const { rows: taskRows } = await db.query(
      `INSERT INTO open_tasks (
        client_id, branch_id, contract_id, task_type, task_family, reason, status, source, notes, created_by, device_id
      )
      VALUES ($1, $2, $3, 'emergency_maintenance', 'emergency', 'service_request', 'open', 'emergency_ticket', $4, $5, $6)
      RETURNING id`,
      [
        ticket.clientId,
        branchId,
        device.contract_id,
        ticket.problemDescription,
        req.user?.id ?? null, device.id,
      ],
    );

    await persistOpenTaskSnapshots(db, taskRows[0].id, ticket.clientId, device.contract_id, device.id);

    const { rows: updatedRows } = await db.query(
      `UPDATE emergency_tickets
       SET open_task_id = $1
       WHERE id = $2
       RETURNING id`,
      [taskRows[0].id, createdTicketId],
    );

    const hydratedTicket = await loadTicketById(db, updatedRows[0].id);
    await db.query('COMMIT');
    res.json(hydratedTicket);
  } catch (err) {
    await db.query('ROLLBACK');
    if ((err as any)?.constraint === 'open_tasks_unique_active_emergency_per_device') {
      return res.status(409).json({ error: 'توجد طارئة نشطة للجهاز. سجّل البلاغ عبر الطلبات.' });
    }
    throw err;
  } finally {
    db.release();
  }
});

/**
 * @swagger
 * /api/emergency-tickets/{id}:
 *   put:
 *     tags: [Emergency]
 *     summary: Update an emergency ticket
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Branch context ID
 *       - in: path
 *         name: id
 *         schema:
 *           type: integer
 *         required: true
 *         description: Emergency ticket ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EmergencyTicket'
 *     responses:
 *       200:
 *         description: Updated emergency ticket
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EmergencyTicket'
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Emergency ticket not found
 *       500:
 *         description: Server error
 */
router.put('/:id', async (req, res) => {
  const ticket = req.body;
  const { rows } = await pool.query(
    `UPDATE emergency_tickets SET
      client_id=$1,
      client_name=$2,
      client_address=$3,
      client_rating=$4,
      contract_id=$5,
      device_model_name=$6,
      problem_description=$7,
      call_notes=$8,
      attachments=$9::jsonb,
      call_receiver=$10,
      priority=$11,
      status=$12
    WHERE id=$13
    RETURNING id`,
    [
      ticket.clientId,
      ticket.clientName,
      ticket.clientAddress || null,
      ticket.clientRating || 'Undefined',
      ticket.contractId || null,
      ticket.deviceModelName || null,
      ticket.problemDescription,
      ticket.callNotes || null,
      JSON.stringify(ticket.attachments || []),
      ticket.callReceiver,
      ticket.priority || 'Normal',
      ticket.status || 'New',
      req.params.id,
    ],
  );

  if (!rows[0]) {
    res.status(404).json({ message: 'طلب الطوارئ غير موجود' });
    return;
  }

  const updatedTicket = await loadTicketById(pool, rows[0].id);
  res.json(updatedTicket);
});

export default router;
