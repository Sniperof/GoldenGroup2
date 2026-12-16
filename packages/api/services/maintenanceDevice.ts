import type { PoolClient } from 'pg';

// The legacy ticket route may identify a device by an unambiguous contract.
// Do not infer identity from customer, model, or a previous visit.
export async function lockMaintenanceDevice(db: PoolClient, customerId: number, deviceId: number | null,
  contractId: number | null, periodic = false) {
  if (!deviceId && !contractId) return null;
  const { rows } = await db.query(
    `SELECT d.id,d.branch_id,d.contract_id,d.status,d.device_source,
            d.device_model_id IS NOT NULL AND NULLIF(trim(d.installation_address_text),'') IS NOT NULL
              AND EXISTS(SELECT 1 FROM geo_units g WHERE g.id=d.installation_geo_unit_id AND g.level IN (3,4) AND g.status='active')
              AND NOT EXISTS(SELECT 1 FROM device_possession_log h WHERE h.device_id=d.id AND h.end_at IS NULL
                AND (h.holder_type <> 'customer' OR h.holder_id IS DISTINCT FROM d.customer_id)) AS ready
       FROM installed_devices d WHERE d.customer_id=$1 AND ($2::integer IS NULL OR d.id=$2)
         AND ($3::integer IS NULL OR d.contract_id=$3) ORDER BY d.id LIMIT 2 FOR UPDATE OF d`,
    [customerId, deviceId, contractId]);
  const device = rows[0];
  if (rows.length !== 1 || !device.branch_id || !device.ready) return null;
  if (!periodic) return ['active','faulty','installed'].includes(device.status) ? device : null;
  if (device.status !== 'active') return null;
  if (device.device_source !== 'external' && device.contract_id) return device;
  const agreement = await db.query(
    `SELECT id FROM service_agreements WHERE installed_device_id=$1 AND customer_id=$2 AND branch_id=$3
      AND status='active' AND (start_date IS NULL OR start_date<=CURRENT_DATE)
      AND (end_date IS NULL OR end_date>=CURRENT_DATE) LIMIT 1 FOR SHARE`, [device.id,customerId,device.branch_id]);
  return agreement.rowCount ? device : null;
}

// Record the explicit confirmation on the exact visit attempt. Never alter
// activation dates, rebuild warranties, or reverse a later device state.
export async function confirmRestoredOperation(db: PoolClient, taskId: number, visitTaskId: number,
  deviceId: number, userId: number) {
  const { rows: [device] } = await db.query(
    `SELECT d.id,d.status,d.activated_at FROM installed_devices d JOIN open_tasks ot ON ot.device_id=d.id
       JOIN visit_tasks vt ON vt.source_open_task_id=ot.id
      WHERE ot.id=$1 AND vt.id=$2 AND d.id=$3 AND ot.task_type='emergency_maintenance'
        AND EXISTS (SELECT 1 FROM visit_task_results vr WHERE vr.visit_task_id=vt.id
                    AND vr.reverted_at IS NULL AND vr.final_decision='resolved')
        AND ot.client_id=d.customer_id AND ot.branch_id=d.branch_id
        AND NOT EXISTS (SELECT 1 FROM visit_tasks newer WHERE newer.source_open_task_id=ot.id
          AND newer.id>vt.id AND newer.status<>'cancelled')
        AND NOT EXISTS (SELECT 1 FROM service_request_problems p WHERE p.open_task_id=ot.id
          AND p.deleted_at IS NULL AND p.status NOT IN ('cancelled','resolved','resolved_at_intake'))
      FOR UPDATE OF ot,d,vt`, [taskId,visitTaskId,deviceId]);
  if (!device || device.status !== 'faulty') return false;
  await db.query('SAVEPOINT restore_operation');
  await db.query("SELECT set_config('app.repaired_device_id',$1,true)", [String(deviceId)]);
  const changed = await db.query(
    "UPDATE installed_devices SET status='active', updated_at=NOW() WHERE id=$1 RETURNING activated_at",
    [deviceId]);
  if (String(changed.rows[0]?.activated_at) !== String(device.activated_at)) {
    // Older trigger still installed. Roll back its cascade, not the result.
    await db.query('ROLLBACK TO SAVEPOINT restore_operation');
    await db.query('RELEASE SAVEPOINT restore_operation');
    await db.query(
      `INSERT INTO task_activity_log(task_id,event_type,performed_by,reason)
       VALUES($1,'note_added',$2,$3)`,
      [taskId,userId,'تأكيد تشغيل يحتاج مراجعة لتجنب تغيير الكفالة. محاولة ' + visitTaskId]);
    return false;
  }
  await db.query("SELECT set_config('app.repaired_device_id','',true)");
  await db.query('RELEASE SAVEPOINT restore_operation');
  await db.query(
    `INSERT INTO task_activity_log(task_id,event_type,performed_by,old_value,new_value,reason)
     VALUES($1,'note_added',$2,'faulty','active',$3)`,
    [taskId,userId,'تشغيل مؤكد بعد الإصلاح للجهاز ' + deviceId + ' في محاولة الزيارة ' + visitTaskId]);
  return true;
}
