// «تعديل موقع التركيب» from the device page: same client, same possession, the
// device only changes place (constitution 01g «متى يتغير موقع التركيب»، BR-5).
// The possession ledger, holder, branch, debts, warranties and status stay as
// they are. The change and its reason live in the device activity log (498).
import type { PoolClient } from 'pg';
import type { AuthContext } from '@golden-crm/shared';
import { freezeContractDocument } from '../routes/contractDocuments.js';
import {
  isInstallationGeoLevel,
  INSTALLATION_GEO_LEVEL_ERROR,
  INSTALLATION_GEO_LEVEL_ERROR_CODE,
} from '../lib/installationGeoLevel.js';
import { labelDeviceChange } from './deviceActivityContext.js';
import { readableBlockingTasks, TRANSFERABLE_DEVICE_STATUSES } from './devicePossessionTransfer.js';
import { assertGeoUnitInScope } from './geoScopeService.js';

// Tasks that set or restore the device's location themselves: they block while
// not closed, even before planning. Any other device task blocks once planned.
const LOCATION_TASK_TYPES = [
  'device_delivery', 'device_installation', 'device_disconnection',
  'device_transfer', 'device_retrieval', 'device_return',
];
const CLOSED_TASK_STATUSES = ['completed', 'cancelled', 'closed'];
const WAITING_TASK_STATUSES = ['open', 'needs_follow_up'];

export class DeviceLocationEditError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
    this.name = 'DeviceLocationEditError';
  }
}

function fail(status: number, code: string, message: string, details?: unknown): never {
  throw new DeviceLocationEditError(status, code, message, details);
}

export interface DeviceLocationEditInput {
  deviceId: number;
  geoUnitId: number;
  addressText: string;
  /** Both or neither; omitted = the old coordinates are cleared. */
  lat?: number | null;
  lng?: number | null;
  reason: string;
  authContext: AuthContext;
  employeeId: number | null;
}

/** Runs inside the caller's transaction; the caller has checked the permission on the device's branch. */
export async function editDeviceLocation(
  db: PoolClient,
  input: DeviceLocationEditInput,
): Promise<{ contractFrozen: boolean }> {
  const reason = input.reason.trim();
  const addressText = input.addressText.trim();
  const lat = input.lat ?? null;
  const lng = input.lng ?? null;
  if (!reason) fail(400, 'reason_required', 'سبب التعديل مطلوب');
  if (!addressText) fail(400, 'address_required', 'العنوان التفصيلي مطلوب');
  if ((lat == null) !== (lng == null)
    || (lat != null && !(Math.abs(lat) <= 90))
    || (lng != null && !(Math.abs(lng) <= 180))) {
    fail(400, 'invalid_coordinates', 'إحداثيات الموقع غير صالحة');
  }

  const { rows: [device] } = await db.query(
    `SELECT id, status, branch_id, contract_id, installation_geo_unit_id,
            installation_address_text, installation_lat, installation_lng
       FROM installed_devices WHERE id = $1 FOR UPDATE`,
    [input.deviceId],
  );
  if (!device) fail(404, 'device_not_found', 'الجهاز غير موجود');
  if (!(TRANSFERABLE_DEVICE_STATUSES as readonly string[]).includes(device.status)) {
    fail(409, 'device_status_not_editable',
      'لا يُعدَّل موقع التركيب إلا لجهاز عند الزبون: مُسلَّم، أو مركّب، أو نشط، أو معطل، أو خارج الخدمة');
  }

  const sameNumber = (a: unknown, b: number | null) => (a == null ? b == null : b != null && Number(a) === b);
  const oldAddress = String(device.installation_address_text ?? '').trim();
  if (sameNumber(device.installation_geo_unit_id, input.geoUnitId) && oldAddress === addressText
    && sameNumber(device.installation_lat, lat) && sameNumber(device.installation_lng, lng)) {
    fail(400, 'location_unchanged', 'موقع التركيب لم يتغيّر');
  }

  const { rows: [geo] } = await db.query('SELECT level, status FROM geo_units WHERE id = $1', [input.geoUnitId]);
  if (!geo || !isInstallationGeoLevel(geo.level)) fail(400, INSTALLATION_GEO_LEVEL_ERROR_CODE, INSTALLATION_GEO_LEVEL_ERROR);
  if (geo.status === 'inactive') fail(400, 'geo_unit_inactive', 'لا يمكن اختيار موقع موقوف');
  const scope = await assertGeoUnitInScope(input.authContext, input.geoUnitId, 'geo_units.lookup', device.branch_id);
  if (!scope.allowed) fail(403, 'geo_unit_outside_branch_coverage', 'الموقع الجديد خارج تغطية فرع الجهاز');

  // Contract-level tasks without a device id still go to the device's address.
  const { rows: blocking } = await db.query(
    `SELECT id, task_type, branch_id FROM open_tasks
      WHERE (device_id = $1 OR ($2::int IS NOT NULL AND device_id IS NULL AND contract_id = $2))
        AND status <> ALL($3::text[])
        AND (task_type = ANY($4::text[]) OR status <> ALL($5::text[]))
      ORDER BY id`,
    [device.id, device.contract_id, CLOSED_TASK_STATUSES, LOCATION_TASK_TYPES, WAITING_TASK_STATUSES],
  );
  if (blocking.length > 0) {
    fail(409, 'device_tasks_block_location',
      'لا يمكن تعديل موقع التركيب الآن: على الجهاز مهمة تحدد موقعه أو مهمة دخلت الجدولة. أكمل المهمة أو ألغها أو أخرجها من الجدولة أولاً.',
      readableBlockingTasks(input.authContext, blocking));
  }

  // The legal copy prints the device's address and is frozen on first print.
  // Replacing a recorded address must not reach it, so freeze it first. With no
  // recorded address there is nothing to preserve: the copy is left as it is.
  let contractFrozen = false;
  if (device.contract_id != null && (device.installation_geo_unit_id != null || oldAddress)) {
    const { rows: [contract] } = await db.query(
      'SELECT status FROM contracts WHERE id = $1 FOR UPDATE',
      [device.contract_id],
    );
    if (['active', 'completed', 'cancelled'].includes(contract?.status)) {
      contractFrozen = (await freezeContractDocument(db, Number(device.contract_id), input.employeeId)).createdNow;
    }
  }

  await labelDeviceChange(db, 'device_location_edit', reason);
  await db.query(
    `UPDATE installed_devices
        SET installation_geo_unit_id = $2, installation_address_text = $3,
            installation_lat = $4, installation_lng = $5, updated_at = NOW()
      WHERE id = $1`,
    [device.id, input.geoUnitId, addressText, lat, lng],
  );
  return { contractFrozen };
}
