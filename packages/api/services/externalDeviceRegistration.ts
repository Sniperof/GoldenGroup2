import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthContext } from '@golden-crm/shared';
import { authorize, resolveListAccessScope } from './authorizationService.js';
import { resolveBranchForServiceGeoUnit } from './serviceRequests/branchResolutionService.js';
import { linkBeneficiary } from './serviceRequests/beneficiaryLinkService.js';
import { canLinkServiceRequestParty } from '../policies/serviceRequestPartyLinkPolicy.js';

export class RegistrationError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export function checkRegistrationScope(ctx: AuthContext, registrationBranch: number, serviceBranch: number, agreement: boolean) {
  // A standalone registration has no assigned reviewer. Never use an implicit self-check.
  for (const branchId of new Set([registrationBranch, serviceBranch])) {
    if (!authorize(ctx, { permission: 'installed_devices.create_external', branchId, assignedUserId: null }).allowed) {
      throw new RegistrationError(403, 'external_device_create_forbidden', 'لا تملك صلاحية تسجيل جهاز ضمن الفرع المحدد.');
    }
  }
  if (agreement && !authorize(ctx, { permission: 'contracts.edit', branchId: serviceBranch, assignedUserId: null }).allowed) {
    throw new RegistrationError(403, 'agreement_forbidden', 'إنشاء الاتفاق يحتاج صلاحية تعديل العقود في فرع الخدمة.');
  }
}

export async function beginRegistration(db: PoolClient, ctx: AuthContext, input: {
  customerId: number; registrationBranch: number; branchId: number; geoId: number;
  requestId: number | null; key: string | null; body: unknown;
}) {
  const { customerId, registrationBranch, branchId, geoId, requestId, key } = input;
  const hash = createHash('sha256').update(JSON.stringify(input.body)).digest('hex');
  if (key) {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) {
      throw new RegistrationError(400, 'invalid_submission_key', 'معرّف الحفظ غير صالح.');
    }
    await db.query('SELECT pg_advisory_xact_lock(533, hashtext(lower($1)))', [key]);
  }
  if (requestId !== null) {
    const { rows: [sr] } = await db.query(
      `SELECT request_type, status, beneficiary_client_id, installed_device_id,
              branch_id, reviewed_by_user_id, escalated_at
         FROM service_requests WHERE id = $1 FOR UPDATE`, [requestId],
    );
    if (!sr || !['emergency_maintenance', 'periodic_maintenance'].includes(sr.request_type)) {
      throw new RegistrationError(404, 'request_not_found', 'طلب الصيانة غير موجود.');
    }
    const permission = sr.request_type === 'periodic_maintenance' ? 'periodic_maintenance.review' : 'service_requests.review';
    if ((sr.branch_id == null && resolveListAccessScope(ctx, permission).scope !== 'GLOBAL')
      || !canLinkServiceRequestParty(ctx, {
        permission, branchId: sr.branch_id, reviewedByUserId: sr.reviewed_by_user_id,
      }).allowed) {
      throw new RegistrationError(403, 'review_forbidden', 'لا تملك صلاحية مراجعة الطلب.');
    }
    if (sr.status !== 'in_review' || !sr.reviewed_by_user_id || sr.escalated_at
      || Number(sr.beneficiary_client_id) !== customerId) {
      throw new RegistrationError(409, 'request_changed', 'تغيّرت حالة الطلب أو المستفيد. حدّث الصفحة.');
    }
    if (sr.installed_device_id != null) {
      if (key) {
        const { rowCount } = await db.query(
          'SELECT 1 FROM external_device_registration_keys WHERE submission_key=$1 AND actor_id=$2 AND payload_hash=$3 AND device_id=$4',
          [key, ctx.userId, hash, sr.installed_device_id],
        );
        if (rowCount) return { replay: Number(sr.installed_device_id), hash };
      }
      throw new RegistrationError(409, 'device_already_linked', 'ارتبط الطلب بجهاز بالفعل. حدّث الصفحة.');
    }
  }
  if (key) {
    const { rows: [receipt] } = await db.query(
      'SELECT actor_id, device_id, payload_hash FROM external_device_registration_keys WHERE submission_key=$1', [key],
    );
    if (receipt) {
      if (requestId !== null || Number(receipt.actor_id) !== ctx.userId || receipt.payload_hash !== hash) {
        throw new RegistrationError(409, 'submission_changed', 'استُخدم معرّف الحفظ سابقاً. راجع الجهاز المسجل.');
      }
      return { replay: Number(receipt.device_id), hash };
    }
  }
  const customer = await db.query(
    'SELECT 1 FROM clients WHERE id=$1 AND branch_id=$2 AND deleted_at IS NULL FOR SHARE', [customerId, registrationBranch],
  );
  if (!customer.rowCount) throw new RegistrationError(409, 'client_changed', 'تغيّر سجل الزبون. حدّث الصفحة.');
  const active = await db.query("SELECT 1 FROM branches WHERE id=$1 AND status='active' FOR SHARE", [branchId]);
  if (!active.rowCount) throw new RegistrationError(400, 'inactive_branch', 'فرع الخدمة غير فعّال.');
  if (branchId !== registrationBranch) {
    const coverage = await resolveBranchForServiceGeoUnit(geoId, db);
    if (!coverage.candidates.some(b => Number(b.branchId) === branchId)) {
      throw new RegistrationError(400, 'invalid_service_branch', 'فرع الخدمة لا يغطي موقع التركيب.');
    }
  }
  return { replay: null, hash };
}

export async function finishRegistration(db: PoolClient, ctx: AuthContext, deviceId: number,
  requestId: number | null, key: string | null, hash: string) {
  if (requestId !== null) {
    const result = await linkBeneficiary({
      serviceRequestId: requestId, installedDeviceId: deviceId, isChange: false,
      actorUserId: ctx.userId, actorRole: 'operator', authContext: ctx,
    }, db);
    if (result.ok === false) {
      throw new RegistrationError(result.code === 'forbidden' ? 403 : 409, result.code,
        result.message || 'تعذر ربط الجهاز بالطلب، لم يُحفظ التسجيل.');
    }
  }
  if (key) {
    await db.query(
      'INSERT INTO external_device_registration_keys (submission_key, actor_id, device_id, payload_hash) VALUES ($1,$2,$3,$4)',
      [key, ctx.userId, deviceId, hash],
    );
  }
}
