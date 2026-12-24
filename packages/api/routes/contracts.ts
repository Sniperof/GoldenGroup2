import { savedContractDiscount } from '../services/deviceOfferPricing.js';
import { contractStatusLabel } from '@golden-crm/shared';
import { Router } from 'express';
import pool from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission, resolveTargetBranchId, getOrBuildAuthContext } from '../middleware/permission.js';
import { authorize, resolveListAccessScope } from '../services/authorizationService.js';
import { authorizeContract, contractSaleOwnerSql } from '../policies/contractPolicy.js';
import { assertGeoUnitInScope } from '../services/geoScopeService.js';
import { resolveBranchForServiceGeoUnit } from '../services/serviceRequests/branchResolutionService.js';
import { assertDeviceModelInScope } from '../services/deviceScopeService.js';
import { promoteClientToLifecycleStatus } from '../services/clientLifecycleService.js';
import { annotateDuplicateLinkReferrers } from '../services/candidateReferrer.js';
import { freezeContractDocument, freezeContractSettlementAmendment } from './contractDocuments.js'; // DEC-CT-15
import { persistOpenTaskSnapshots } from './openTasks.js';
import { isDeviceAtCustomer, openContractCancelReturnRetrieval } from '../services/contractCancelReturn.js';
import { createInstallmentCollectionTasksForContract } from '../services/installmentCollectionTasks.js';
import { syncContractMovements, recordMovement } from '../services/financialMovements.js';
import { materializeContractGiftPromises } from '../services/giftPromises.js';
import {
  catalogUnavailablePayload,
  findUnavailableDeviceModelsForNewCommercialUse,
  findUnavailableSparePartsForNewCommercialUse,
} from '../services/catalogActiveStateService.js';
import {
  assertDeviceSerialAvailable,
  deviceSerialConflictPayload,
} from '../services/deviceSerialIntegrity.js';
import { deriveContractWriteStatus } from '../services/contractLifecycle.js';
import { normalizeContractTradeinDetails } from '../services/contractTradein.js';
import {
  bindContractInputToExistingProvenance,
  bindContractInputToVisitContext,
  contractSourceUniquenessConflictPayload,
  ContractCreationContextError,
  contractCreationContextErrorBody,
  loadContractCreationContext,
} from '../services/contractCreationContextService.js';
import {
  assertContractMatchesOffer,
  assertDraftPaymentsKeepOffer,
  assertDraftScheduleKeepsOffer,
  assertSigningTotal,
  bindDraftToOfferTerms,
  insertLineItems,
  loadLineItems,
  loadOfferTerms,
  normalizeLineItems,
  offerSigningTotal,
  replaceDraftLineItems,
  type OfferTerms,
} from '../services/contractOfferLock.js';
import {
  ContractCustomerLookupError,
  loadContractCustomerContext,
  searchContractCustomers,
} from '../services/contractCustomerLookupService.js';
import {
  cancelUpcomingPeriodicMaintenanceForContractCancel,
  PeriodicMaintenanceTransferError,
} from '../services/periodicMaintenanceTasks.js';
import { checkContractWarranty } from '../lib/contractWarrantyPolicy.js';
import { labelDeviceChange } from '../services/deviceActivityContext.js';
import {
  FxRateMissingError,
  attachUsdDues,
  ScheduleUnconfirmError,
  confirmContractScheduleUsd,
  getContractFxInfo,
  snapshotContractUsdRate,
  unconfirmContractSchedule,
  fxReferenceDeleteMessage,
  isUsdCashEntry,
  priceContractSigningEntry,
  resolveContractSigningRate,
} from '../services/fxRates.js';
import {
  isInstallationGeoLevel,
  readInstallationGeoUnitId,
  INSTALLATION_GEO_LEVEL_ERROR,
  INSTALLATION_GEO_LEVEL_ERROR_CODE,
} from '../lib/installationGeoLevel.js';

// «فرع الخدمة»: either the contract's own branch, or an active branch covering the
// installation location. Returns the branch to store, or an Arabic error.
async function resolveContractServiceBranch(
  requested: unknown,
  contractBranchId: number,
  installationGeoUnitId: number | null,
): Promise<{ ok: boolean; branchId: number; error: string }> {
  if (requested === undefined || requested === null || requested === '') {
    return { ok: true, branchId: contractBranchId, error: '' };
  }
  const wanted = Number(requested);
  if (!Number.isInteger(wanted) || wanted <= 0) {
    return { ok: false, branchId: contractBranchId, error: 'فرع الخدمة غير صالح' };
  }
  if (wanted === Number(contractBranchId)) return { ok: true, branchId: wanted, error: '' };
  if (!installationGeoUnitId) {
    return { ok: false, branchId: contractBranchId, error: 'لا يمكن اختيار فرع خدمة مختلف قبل تحديد موقع التركيب' };
  }
  const { candidates } = await resolveBranchForServiceGeoUnit(installationGeoUnitId);
  if (!candidates.some(b => Number(b.branchId) === wanted)) {
    return { ok: false, branchId: contractBranchId, error: 'فرع الخدمة المختار لا يغطي موقع تركيب الجهاز' };
  }
  return { ok: true, branchId: wanted, error: '' };
}

const router = Router();
router.use(requireAuth);

// Phase 2C: physical device fields are read AND written via installed_devices only.
// Financial / legal fields remain on contracts.
// Draft planning values are projected separately through the contract query,
// but installedDeviceId/hasInstalledDevice remains the operational truth.
// All queries using contractSelect must add:
//   LEFT JOIN installed_devices d ON d.contract_id = c.id
const contractSelect = `
  c.id, c.contract_number AS "contractNumber", c.customer_id AS "customerId",
  c.customer_name AS "customerName", c.contract_date AS "contractDate",
  c.source_visit AS "sourceVisit", c.source_visit_id AS "sourceVisitId",
  c.device_model_id AS "deviceModelId",
  c.device_model_name AS "deviceModelName",
  c.maintenance_plan AS "maintenancePlan", c.base_price AS "basePrice",
  c.final_price AS "finalPrice", c.payment_type AS "paymentType",
  c.down_payment AS "downPayment", c.installments_count AS "installmentsCount",
  c.status, c.created_at AS "createdAt", c.branch_id AS "branchId",
  c.service_branch_id AS "serviceBranchId",
  c.sale_type AS "saleType", c.sale_source AS "saleSource",
  c.old_contract_number AS "oldContractNumber",
  c.old_device_condition AS "oldDeviceCondition",
  c.discount_id AS "discountId",
  c.closing_employee_id AS "closingEmployeeId",
  c.closing_date AS "closingDate",
  c.invoice_notes AS "invoiceNotes",
  c.applied_device_discount_id AS "appliedDeviceDiscountId",
  c.buyer_mother_name AS "buyerMotherName",
  c.buyer_national_id_registry AS "buyerNationalIdRegistry",
  c.buyer_national_id_issued_by AS "buyerNationalIdIssuedBy",
  c.buyer_national_id_issue_date AS "buyerNationalIdIssueDate",
  c.buyer_national_id_box AS "buyerNationalIdBox",
  c.buyer_birth_date AS "buyerBirthDate",
  c.buyer_gender AS "buyerGender",
  c.source_open_task_id AS "sourceOpenTaskId",
  c.source_task_offer_id AS "sourceTaskOfferId",
  c.sale_reference_number AS "saleReferenceNumber",
  c.contract_type AS "contractType",
  c.no_closing_reason_id AS "noClosingReasonId",
  c.sale_subtype AS "saleSubtype",
  -- قلب النوع الفرعي عند التسوية يمحو أثر كون العقد بدأ تجربة، فنعرضه صراحةً.
  c.started_as_temporary AS "startedAsTemporary",
  c.temporary_settled_at AS "temporarySettledAt",
  c.receipt_number AS "receiptNumber",
  c.code AS "code",
  c.installed_device_id AS "installedDeviceId",
  (d.id IS NOT NULL) AS "hasInstalledDevice",
  CASE
    WHEN d.id IS NOT NULL THEN 'installed'
    WHEN c.draft_device_payload IS NOT NULL THEN 'draft_plan'
    ELSE 'none'
  END AS "deviceRecordState",
  c.created_by AS "createdById",
  c.sale_owner_id AS "saleOwnerId",
  c.offer_team_snapshot AS "offerTeamSnapshot",
  c.contract_referrers AS "contractReferrers",
  c.draft_device_payload AS "draftDevicePayload",
  c.draft_gift_promises AS "draftGiftPromises",
  -- Presentation fields may fall back to the draft plan so ContractForm can
  -- restore a draft. Consumers must use hasInstalledDevice/deviceRecordState
  -- rather than treating these values as proof of an operational device row.
  COALESCE(d.serial_number, c.draft_device_payload->>'serialNumber') AS "serialNumber",
  COALESCE(d.status, c.draft_device_payload->>'deviceStatus') AS "deviceStatus",
  COALESCE(d.delivery_date, NULLIF(c.draft_device_payload->>'deliveryDate', '')::date) AS "deliveryDate",
  COALESCE(d.installation_date, NULLIF(c.draft_device_payload->>'installationDate', '')::date) AS "installationDate",
  COALESCE(d.installation_geo_unit_id, NULLIF(c.draft_device_payload->>'installationGeoUnitId', '')::int) AS "installationGeoUnitId",
  COALESCE(d.installation_address_text, c.draft_device_payload->>'installationAddressText') AS "installationAddressText",
  COALESCE(d.installation_lat, NULLIF(c.draft_device_payload->>'installationLat', '')::numeric) AS "installationLat",
  COALESCE(d.installation_lng, NULLIF(c.draft_device_payload->>'installationLng', '')::numeric) AS "installationLng",
  d.is_golden_warranty         AS "isGoldenWarranty",
  d.golden_warranty_end_date   AS "goldenWarrantyEndDate",
  d.contract_warranty_end_date AS "contractWarrantyEndDate",
  COALESCE(d.warranty_months, NULLIF(c.draft_device_payload->>'warrantyMonths', '')::int) AS "warrantyMonths",
  COALESCE(d.warranty_visits, NULLIF(c.draft_device_payload->>'warrantyVisits', '')::int) AS "warrantyVisits",
  (SELECT name FROM hr_users WHERE id = c.closing_employee_id LIMIT 1) AS "closingEmployeeName",
  (SELECT value FROM system_lists WHERE id = c.no_closing_reason_id LIMIT 1) AS "noClosingReasonName",
  (SELECT name FROM branches WHERE id = c.branch_id LIMIT 1) AS "branchName",
  (SELECT name FROM branches WHERE id = c.service_branch_id LIMIT 1) AS "serviceBranchName",
  (SELECT name FROM hr_users WHERE id = c.created_by LIMIT 1) AS "createdByName",
  (SELECT name FROM employees WHERE id = c.sale_owner_id LIMIT 1) AS "saleOwnerName",
  -- Installment currency (migr 493/497): USD when the schedule was fixed in USD,
  -- SYP when confirmed without the link, NULL when there is no confirmed schedule yet.
  CASE
    WHEN c.payment_type IS DISTINCT FROM 'installment' THEN NULL
    WHEN EXISTS (SELECT 1 FROM contract_installments ci WHERE ci.contract_id = c.id AND ci.amount_usd IS NOT NULL) THEN 'USD'
    WHEN EXISTS (SELECT 1 FROM contract_installments ci WHERE ci.contract_id = c.id AND ci.confirmed) THEN 'SYP'
  END AS "installmentCurrency"
`

function mapContract(c: any) {
  return {
    ...c,
    basePrice:   Number(c.basePrice),
    finalPrice:  Number(c.finalPrice),
    downPayment: Number(c.downPayment),
  };
}
function mapDue(d: any) {
  return { ...d, originalAmount: Number(d.originalAmount), remainingBalance: Number(d.remainingBalance) };
}

function collectContractSparePartIds(lineItems: any) {
  if (!Array.isArray(lineItems)) return [];
  return lineItems
    .map((item: any) => item?.sparePartId ?? item?.spare_part_id)
    .filter((id: any) => Number.isInteger(Number(id)) && Number(id) > 0);
}

async function loadDraftContractForEdit(db: any, contractId: number | string, lock = false) {
  const { rows } = await db.query(
    `SELECT id, status, branch_id AS "branchId", sale_owner_id AS "saleOwnerId" FROM contracts WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [contractId],
  );
  return rows[0] ?? null;
}

// Plan 2026-06-10 §C — buyer national ID must be exactly 11 digits when present.
// Empty/null is allowed (the field itself is optional in draft + cash modes).
function normalizeNationalId(value: unknown): { ok: boolean; value: string | null } {
  if (value === undefined || value === null) return { ok: true, value: null };
  const str = String(value).trim();
  if (!str) return { ok: true, value: null };
  if (!/^\d{11}$/.test(str)) return { ok: false, value: str };
  return { ok: true, value: str };
}

async function syncClientLegalIdentity(
  dbClient: any,
  customerId: unknown,
  input: {
    fatherName?: unknown;
    nationalId?: unknown;
    motherName?: unknown;
    birthDate?: unknown;
    gender?: unknown;
    nationalIdRegistry?: unknown;
    nationalIdIssuedBy?: unknown;
    nationalIdIssueDate?: unknown;
    nationalIdBox?: unknown;
  },
) {
  const id = Number(customerId);
  if (!Number.isInteger(id) || id <= 0) return;

  const fatherName = typeof input.fatherName === 'string' ? input.fatherName.trim() : '';
  const nationalIdCheck = normalizeNationalId(input.nationalId);
  const nationalId = nationalIdCheck.ok ? nationalIdCheck.value : null;
  const motherName = typeof input.motherName === 'string' ? input.motherName.trim() : '';
  const birthDate = typeof input.birthDate === 'string' && input.birthDate.trim() ? input.birthDate.trim() : null;
  const gender = input.gender === 'male' || input.gender === 'female' ? input.gender : null;
  const nationalIdRegistry = typeof input.nationalIdRegistry === 'string' ? input.nationalIdRegistry.trim() : '';
  const nationalIdIssuedBy = typeof input.nationalIdIssuedBy === 'string' ? input.nationalIdIssuedBy.trim() : '';
  const nationalIdIssueDate = typeof input.nationalIdIssueDate === 'string' && input.nationalIdIssueDate.trim()
    ? input.nationalIdIssueDate.trim()
    : null;
  const nationalIdBox = typeof input.nationalIdBox === 'string' ? input.nationalIdBox.trim() : '';

  if (
    !fatherName && !nationalId && !motherName && !birthDate && !gender
    && !nationalIdRegistry && !nationalIdIssuedBy && !nationalIdIssueDate && !nationalIdBox
  ) return;

  await dbClient.query(
    `UPDATE clients
        SET father_name = COALESCE(NULLIF($2, ''), father_name),
            national_id = COALESCE(NULLIF($3, ''), national_id),
            mother_name = COALESCE(NULLIF($4, ''), mother_name),
            birth_date = COALESCE($5::date, birth_date),
            gender = COALESCE($6, gender),
            national_id_registry = COALESCE(NULLIF($7, ''), national_id_registry),
            national_id_issued_by = COALESCE(NULLIF($8, ''), national_id_issued_by),
            national_id_issue_date = COALESCE($9::date, national_id_issue_date),
            national_id_box = COALESCE(NULLIF($10, ''), national_id_box)
      WHERE id = $1`,
    [
      id,
      fatherName,
      nationalId,
      motherName,
      birthDate,
      gender,
      nationalIdRegistry,
      nationalIdIssuedBy,
      nationalIdIssueDate,
      nationalIdBox,
    ],
  );
}

// Plan 2026-06-10 §4 — sale_owner_id is the deal originator (an EMPLOYEE, with
// or without a system account — migration 298 repointed the FK to employees).
// Attributing the sale to anyone OTHER than the current user's own employee
// record requires the contracts.assign_sale_owner permission. The self-shortcut
// compares against the user's employee_id because both ids now live in the
// employees.id space.
function canAssignSaleOwner(
  authContext: any,
  branchId: number | null,
  currentUserEmployeeId: number | null,
  desiredOwnerEmployeeId: number | null,
): boolean {
  if (desiredOwnerEmployeeId == null) return true;
  if (currentUserEmployeeId != null && desiredOwnerEmployeeId === currentUserEmployeeId) return true;
  const check = authorize(authContext, { permission: 'contracts.assign_sale_owner', branchId });
  return check.allowed;
}

function computeContractWarrantySnapshot(
  activatedAt: unknown,
  warrantyMonths: number | null,
): {
  activatedAt: string | null;
  startDate: string | null;
  endDate: string | null;
  status: 'pending' | 'active';
} {
  const months = Number(warrantyMonths) || 0;
  if (!activatedAt || months <= 0) {
    return { activatedAt: null, startDate: null, endDate: null, status: 'pending' };
  }

  const activationMoment = new Date(String(activatedAt));
  if (Number.isNaN(activationMoment.getTime())) {
    return { activatedAt: null, startDate: null, endDate: null, status: 'pending' };
  }

  const endDate = new Date(activationMoment);
  endDate.setMonth(endDate.getMonth() + months);

  return {
    activatedAt: activationMoment.toISOString(),
    startDate: activationMoment.toISOString().slice(0, 10),
    endDate: endDate.toISOString().slice(0, 10),
    status: 'active',
  };
}

async function syncContractWarrantySnapshot(
  dbClient: any,
  contractId: number | string,
  warrantyMonthsStored: number | null,
  warrantyVisits: number | null,
) {
  const { rows } = await dbClient.query(
    `SELECT id, activated_at AS "activatedAt"
     FROM installed_devices
     WHERE contract_id = $1
     LIMIT 1`,
    [contractId],
  );

  const device = rows[0];
  if (!device) return;

  const snapshot = computeContractWarrantySnapshot(device.activatedAt, warrantyMonthsStored);

  await dbClient.query(
    `UPDATE installed_devices
        SET contract_warranty_end_date = $1
      WHERE id = $2`,
    [snapshot.endDate, device.id],
  );

  if (!warrantyMonthsStored) return;

  await dbClient.query(
    `INSERT INTO device_warranties
      (device_id, warranty_type, start_date, end_date, months, visits, status, activated_at)
     VALUES ($1, 'contract', $2, $3, $4, $5, $6, $7)
     ON CONFLICT (device_id) WHERE warranty_type = 'contract' DO UPDATE SET
       months = EXCLUDED.months,
       visits = EXCLUDED.visits,
       start_date = CASE
         WHEN device_warranties.status IN ('cancelled', 'expired') THEN device_warranties.start_date
         ELSE COALESCE(device_warranties.start_date, EXCLUDED.start_date)
       END,
       end_date = CASE
         WHEN device_warranties.status IN ('cancelled', 'expired') THEN device_warranties.end_date
         ELSE EXCLUDED.end_date
       END,
       status = CASE
         WHEN device_warranties.status IN ('cancelled', 'expired') THEN device_warranties.status
         ELSE EXCLUDED.status
       END,
       activated_at = CASE
         WHEN device_warranties.status IN ('cancelled', 'expired') THEN device_warranties.activated_at
         ELSE COALESCE(device_warranties.activated_at, EXCLUDED.activated_at)
       END`,
    [
      device.id,
      snapshot.startDate,
      snapshot.endDate,
      warrantyMonthsStored,
      warrantyVisits,
      snapshot.status,
      snapshot.activatedAt,
    ],
  );
}

const projectedDueSelect = `
  i.id,
  i.contract_id AS "contractId",
  'Installment'::varchar AS type,
  i.due_date AS "scheduledDate",
  i.due_date AS "adjustedDate",
  i.amount_syp AS "originalAmount",
  i.remaining_balance AS "remainingBalance",
  i.collection_owner_id AS "assignedTelemarketerId",
  CASE
    WHEN i.remaining_balance <= 0 THEN 'Paid'
    WHEN COALESCE(i.paid_amount, 0) > 0 THEN 'Partial'
    WHEN i.status = 'overdue' OR i.due_date < CURRENT_DATE THEN 'Overdue'
    ELSE 'Pending'
  END AS status,
  FALSE AS escalated
`;

async function fetchProjectedDuesByContractIds(dbClient: any, contractIds: number[]) {
  if (contractIds.length === 0) return [] as any[];
  const { rows } = await dbClient.query(
    `SELECT ${projectedDueSelect}
       FROM contract_installments i
      WHERE i.contract_id = ANY($1)
        AND i.remaining_balance > 0
      ORDER BY i.contract_id, i.installment_number`,
    [contractIds],
  );
  // USD-linked installments carry today's due (usdDue); legacy → null.
  return attachUsdDues(dbClient, rows.map(mapDue), 'id');
}

/**
 * @swagger
 * components:
 *   schemas:
 *     Contract:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         contractNumber:
 *           type: string
 *         customerId:
 *           type: integer
 *         customerName:
 *           type: string
 *         contractDate:
 *           type: string
 *         sourceVisit:
 *           type: integer
 *         deviceModelId:
 *           type: integer
 *         deviceModelName:
 *           type: string
 *         serialNumber:
 *           type: string
 *           nullable: true
 *         installedDeviceId:
 *           type: integer
 *           nullable: true
 *         hasInstalledDevice:
 *           type: boolean
 *         deviceRecordState:
 *           type: string
 *           enum: [none, draft_plan, installed]
 *         maintenancePlan:
 *           type: string
 *         basePrice:
 *           type: number
 *         finalPrice:
 *           type: number
 *         paymentType:
 *           type: string
 *         downPayment:
 *           type: number
 *         installmentsCount:
 *           type: integer
 *         deliveryDate:
 *           type: string
 *         installationDate:
 *           type: string
 *         status:
 *           type: string
 *         createdAt:
 *           type: string
 *         branchId:
 *           type: integer
 *         saleType:
 *           type: string
 *         oldContractNumber:
 *           type: string
 *           nullable: true
 *         oldDeviceCondition:
 *           type: string
 *           enum: [good, damaged]
 *           nullable: true
 *         saleSource:
 *           type: string
 *         discountId:
 *           type: integer
 *         closingEmployeeId:
 *           type: integer
 *         closingDate:
 *           type: string
 *         invoiceNotes:
 *           type: string
 *         installationGeoUnitId:
 *           type: integer
 *         installationAddressText:
 *           type: string
 *         installationLat:
 *           type: number
 *         installationLng:
 *           type: number
 *         appliedDeviceDiscountId:
 *           type: integer
 *         buyerMotherName:
 *           type: string
 *         buyerNationalIdRegistry:
 *           type: string
 *         buyerNationalIdIssuedBy:
 *           type: string
 *         buyerNationalIdIssueDate:
 *           type: string
 *         buyerNationalIdBox:
 *           type: string
 *         buyerBirthDate:
 *           type: string
 *         buyerGender:
 *           type: string
 *         sourceOpenTaskId:
 *           type: integer
 *         sourceTaskOfferId:
 *           type: integer
 *         saleReferenceNumber:
 *           type: string
 *         contractType:
 *           type: string
 *         noClosingReasonId:
 *           type: integer
 *         saleSubtype:
 *           type: string
 *         deviceStatus:
 *           type: string
 *         dues:
 *           type: array
 *           items:
 *             type: object
 *         client:
 *           type: object
 *         lineItems:
 *           type: array
 *           items:
 *             type: object
 *         paymentEntries:
 *           type: array
 *           items:
 *             type: object
 *         installments:
 *           type: array
 *           items:
 *             type: object
 *         discount:
 *           type: object
 */

/**
 * @swagger
 * /api/contracts:
 *   get:
 *     tags: [Contracts]
 *     summary: Retrieve list of contracts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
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
 *       - in: query
 *         name: customerId
 *         schema:
 *           type: integer
 *         required: false
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Contract'
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       500:
 *         description: Server error
 */
// Shared scope for the contract list endpoints: the branch, plus — under an
// ASSIGNED contracts.view_list grant — only contracts the actor is sale owner of
// (policies/contractPolicy.ts). Keeps GET '/' and GET '/paged' in sync (SH-1, no drift).
function appendContractListScope(authContext: any, req: any, params: any[]): string[] {
  const conditions: string[] = [];
  if (!authContext.isSuperAdmin) {
    conditions.push(`c.branch_id = $${params.push(authContext.actingBranchId)}`);
    if (resolveListAccessScope(authContext, 'contracts.view_list').scope === 'ASSIGNED') {
      conditions.push(contractSaleOwnerSql('c', `$${params.push(authContext.userId)}`));
    }
  } else {
    const hb = Number(req.header('x-branch-id'));
    if (Number.isFinite(hb) && hb > 0) conditions.push(`c.branch_id = $${params.push(hb)}`);
  }
  return conditions;
}

// Whitelist of sortable columns for GET '/paged' (never interpolate raw input).
const CONTRACT_SORT_COLUMNS: Record<string, string> = {
  id: 'c.id',
  contractNumber: 'c.contract_number',
  customerName: 'c.customer_name',
  finalPrice: 'c.final_price',
  contractDate: 'c.contract_date',
  status: 'c.status',
  deviceModelName: 'c.device_model_name',
};

router.get('/', requirePermission('contracts.view_list'), async (req, res) => {
  const authContext = req.authContext!;
  const params: any[] = [];
  const conditions = appendContractListScope(authContext, req, params);
  // Optional filter by customerId
  const cid = Number(req.query.customerId);
  if (cid > 0) conditions.push(`c.customer_id = $${params.push(cid)}`);

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows: contracts } = await pool.query(`SELECT ${contractSelect} FROM contracts c LEFT JOIN installed_devices d ON d.contract_id = c.id ${where} ORDER BY c.id DESC`, params);
  const ids = contracts.map((c: any) => c.id);
  const dues = await fetchProjectedDuesByContractIds(pool, ids);
  res.json(contracts.map((c: any) => ({ ...mapContract(c), dues: dues.filter((d: any) => d.contractId === c.id) })));
});

// Isolated companion to GET '/' — server pagination + search/filter/sort. Does
// NOT replace the list; ContractList (records page) is its only consumer.
router.get('/paged', requirePermission('contracts.view_list'), async (req, res) => {
  try {
    const authContext = req.authContext!;
    const params: any[] = [];
    const conditions = appendContractListScope(authContext, req, params);

    const cid = Number(req.query.customerId);
    if (cid > 0) conditions.push(`c.customer_id = $${params.push(cid)}`);

    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (search) {
      params.push(`%${search}%`);
      const ref = `$${params.length}`;
      conditions.push(
        `(c.contract_number ILIKE ${ref} OR c.customer_name ILIKE ${ref} OR c.device_model_name ILIKE ${ref}`
        + ` OR c.old_contract_number ILIKE ${ref}`
        + ` OR COALESCE(d.serial_number, c.draft_device_payload->>'serialNumber') ILIKE ${ref})`,
      );
    }

    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    if (['draft', 'active', 'completed', 'cancelled', 'discarded'].includes(status)) {
      params.push(status);
      conditions.push(`c.status = $${params.length}`);
    }

    const paymentType = typeof req.query.paymentType === 'string' ? req.query.paymentType.trim() : '';
    if (['cash', 'installment'].includes(paymentType)) {
      params.push(paymentType);
      conditions.push(`c.payment_type = $${params.length}`);
    }

    // ── Enriched filter catalog (docs/engineering/api/contracts-records-performance-filters-and-stats.md §3) ──
    const saleType = typeof req.query.saleType === 'string' ? req.query.saleType.trim() : '';
    if (['tradein', 'retention', 'direct'].includes(saleType)) {
      params.push(saleType);
      conditions.push(`c.sale_type = $${params.length}`);
    }
    const oldDeviceCondition = typeof req.query.oldDeviceCondition === 'string'
      ? req.query.oldDeviceCondition.trim()
      : '';
    if (['good', 'damaged'].includes(oldDeviceCondition)) {
      params.push(oldDeviceCondition);
      conditions.push(`c.sale_type = 'tradein' AND c.old_device_condition = $${params.length}`);
    }
    const saleSubtype = typeof req.query.saleSubtype === 'string' ? req.query.saleSubtype.trim() : '';
    if (['definitive', 'temporary', 'free'].includes(saleSubtype)) {
      params.push(saleSubtype);
      conditions.push(`c.sale_subtype = $${params.length}`);
    }

    const toId = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
    const saleOwner = toId(req.query.saleOwner);
    if (saleOwner != null) { params.push(saleOwner); conditions.push(`c.sale_owner_id = $${params.length}`); }
    const closingEmployee = toId(req.query.closingEmployee);
    if (closingEmployee != null) { params.push(closingEmployee); conditions.push(`c.closing_employee_id = $${params.length}`); }
    const deviceModel = toId(req.query.deviceModel);
    if (deviceModel != null) { params.push(deviceModel); conditions.push(`c.device_model_id = $${params.length}`); }

    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const dateFrom = typeof req.query.dateFrom === 'string' && dateRe.test(req.query.dateFrom) ? req.query.dateFrom : '';
    if (dateFrom) { params.push(dateFrom); conditions.push(`c.contract_date >= $${params.length}::date`); }
    const dateTo = typeof req.query.dateTo === 'string' && dateRe.test(req.query.dateTo) ? req.query.dateTo : '';
    if (dateTo) { params.push(dateTo); conditions.push(`c.contract_date < ($${params.length}::date + INTERVAL '1 day')`); }

    const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const priceMin = num(req.query.priceMin);
    if (priceMin != null) { params.push(priceMin); conditions.push(`c.final_price >= $${params.length}`); }
    const priceMax = num(req.query.priceMax);
    if (priceMax != null) { params.push(priceMax); conditions.push(`c.final_price <= $${params.length}`); }

    // Cross-entity boolean flags on the joined installed device (contract → 0/1 device).

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const pageRaw = Number(req.query.page);
    const page = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
    const limitRaw = Number(req.query.limit);
    const limit = Math.min(100, Math.max(1, Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 25));
    const offset = (page - 1) * limit;

    const sortKey = typeof req.query.sortKey === 'string' && CONTRACT_SORT_COLUMNS[req.query.sortKey]
      ? req.query.sortKey
      : 'id';
    const sortDir = req.query.sortDir === 'asc' ? 'ASC' : 'DESC';
    const orderBy = `${CONTRACT_SORT_COLUMNS[sortKey]} ${sortDir}, c.id ${sortDir}`;

    const pageParams = [...params, limit, offset];
    const limitRef = `$${params.length + 1}`;
    const offsetRef = `$${params.length + 2}`;

    const [pageResult, countResult] = await Promise.all([
      pool.query(
        `SELECT ${contractSelect} FROM contracts c LEFT JOIN installed_devices d ON d.contract_id = c.id ${where}`
        + ` ORDER BY ${orderBy} LIMIT ${limitRef} OFFSET ${offsetRef}`,
        pageParams,
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total FROM contracts c LEFT JOIN installed_devices d ON d.contract_id = c.id ${where}`,
        params,
      ),
    ]);

    const contracts = pageResult.rows;
    const ids = contracts.map((c: any) => c.id);
    const dues = await fetchProjectedDuesByContractIds(pool, ids);
    const items = contracts.map((c: any) => ({ ...mapContract(c), dues: dues.filter((dd: any) => dd.contractId === c.id) }));

    res.json({ items, total: countResult.rows[0]?.total ?? 0, page, limit });
  } catch (err: any) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Read-only context for the visit-driven contract flow. This route intentionally
// precedes '/:id' so Express never interprets "creation-context" as a contract id.
router.get('/creation-context/visit/:visitId', requirePermission('contracts.create'), async (req, res) => {
  const visitId = Number(req.params.visitId);
  if (!Number.isInteger(visitId) || visitId <= 0) {
    return res.status(400).json({
      error: 'معرف الزيارة غير صالح',
      code: 'INVALID_VISIT_ID',
    });
  }
  // DEF-050: optional — the device-demo task, when the visit holds several.
  const rawVisitTaskId = req.query.visitTaskId;
  const visitTaskId = rawVisitTaskId === undefined || rawVisitTaskId === '' ? null : Number(rawVisitTaskId);
  if (visitTaskId !== null && (!Number.isInteger(visitTaskId) || visitTaskId <= 0)) {
    return res.status(400).json({ error: 'معرف مهمة عرض الجهاز غير صالح', code: 'INVALID_VISIT_TASK_ID' });
  }

  try {
    const context = await loadContractCreationContext(
      pool,
      req.authContext!,
      Number.isInteger(req.user?.employeeId) && Number(req.user?.employeeId) > 0
        ? Number(req.user?.employeeId)
        : null,
      visitId,
      visitTaskId,
    );
    return res.json(context);
  } catch (error) {
    if (error instanceof ContractCreationContextError) {
      return res.status(error.status).json(contractCreationContextErrorBody(error));
    }
    console.error('[contracts] creation context error:', error);
    return res.status(500).json({ error: 'فشل في تجهيز سياق إنشاء العقد' });
  }
});

// Lightweight, use-case-specific lookup for manual contract creation. It
// deliberately avoids the full client projection, aggregate KPIs and COUNT(*)
// used by the clients records page.
router.get('/customer-lookup', requirePermission('contracts.create'), async (req, res) => {
  const targetBranchId = resolveTargetBranchId(req, res, undefined, 'contracts.create');
  if (targetBranchId == null) return;

  const query = typeof req.query.q === 'string' ? req.query.q : '';
  const requestedLimit = Number(req.query.limit ?? 20);
  const limit = Number.isInteger(requestedLimit) ? requestedLimit : 20;

  try {
    return res.json(await searchContractCustomers(
      pool,
      req.authContext!,
      targetBranchId,
      query,
      limit,
    ));
  } catch (error) {
    if (error instanceof ContractCustomerLookupError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    console.error('[contracts] customer lookup error:', error);
    return res.status(500).json({ error: 'فشل البحث عن الزبائن' });
  }
});

// Load only the selected customer's fields needed by the contract form. The
// same scope policy is re-applied instead of trusting an id returned by the UI.
router.get('/customer-context/:clientId', requirePermission('contracts.create'), async (req, res) => {
  const customerId = Number(req.params.clientId);
  if (!Number.isInteger(customerId) || customerId <= 0) {
    return res.status(400).json({ error: 'معرف الزبون غير صالح', code: 'INVALID_CUSTOMER_ID' });
  }

  const targetBranchId = resolveTargetBranchId(req, res, undefined, 'contracts.create');
  if (targetBranchId == null) return;

  try {
    return res.json(await loadContractCustomerContext(
      pool,
      req.authContext!,
      targetBranchId,
      customerId,
    ));
  } catch (error) {
    if (error instanceof ContractCustomerLookupError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    console.error('[contracts] customer context error:', error);
    return res.status(500).json({ error: 'فشل تحميل بيانات الزبون' });
  }
});

/**
 * @swagger
 * /api/contracts/{id}:
 *   get:
 *     tags: [Contracts]
 *     summary: Get contract details by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Contract'
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Not found
 *       500:
 *         description: Server error
 */
router.get('/:id', requirePermission('contracts.view_list'), async (req, res) => {
  const authContext = req.authContext!;
  const { rows } = await pool.query(`SELECT ${contractSelect} FROM contracts c LEFT JOIN installed_devices d ON d.contract_id = c.id WHERE c.id = $1`, [req.params.id]);
  if (!rows[0]) return res.status(404).json({ message: 'العقد غير موجود' });
  const access = await authorizeContract(authContext, 'contracts.view_list', rows[0]);
  if (!access.allowed) return res.status(403).json({ message: 'غير مسموح' });
  const contract = mapContract(rows[0]);
  // Linked open tasks (emergency, maintenance, collection, service, etc.)
  const { rows: tasks } = await pool.query(
    `SELECT ot.id, ot.task_type AS "taskType", ot.task_family AS "taskFamily",
            ot.status, ot.priority, ot.due_date AS "dueDate", ot.notes,
            ot.created_at AS "createdAt",
            ttc.arabic_label AS "taskLabel"
       FROM open_tasks ot
       LEFT JOIN task_type_config ttc ON ttc.task_type = ot.task_type
      WHERE ot.contract_id = $1
      ORDER BY ot.created_at DESC`,
    [contract.id],
  );
  // Client snapshot
  const { rows: clientRows } = await pool.query(
    `SELECT id, name, mobile, contacts, neighborhood, district, governorate,
            detailed_address AS "detailedAddress", rating, national_id AS "nationalId",
            occupation, spouse_occupation AS "spouseOccupation",
            data_quality AS "dataQuality", gender, father_name AS "fatherName",
            birth_date AS "birthDate", mother_name AS "motherName",
            national_id_registry AS "nationalIdRegistry",
            national_id_issued_by AS "nationalIdIssuedBy",
            national_id_issue_date AS "nationalIdIssueDate",
            national_id_box AS "nationalIdBox",
            nickname, first_name AS "firstName", last_name AS "lastName",
            referrers
       FROM clients WHERE id = $1`,
    [contract.customerId],
  );
  const client = clientRows[0] ?? null;
  if (client && Array.isArray(client.referrers)) {
    client.referrers = await annotateDuplicateLinkReferrers(pool, client.referrers, client.id);
  }

  // Client geo path (neighborhood → sub → district → governorate)
  let clientGeoPath: string[] = [];
  const clientGeoId = client?.neighborhood || client?.district;
  if (clientGeoId) {
    const { rows: cgRows } = await pool.query(
      `WITH RECURSIVE geo_path AS (
         SELECT id, name, parent_id, 1 AS depth FROM geo_units WHERE id = $1
         UNION ALL
         SELECT g.id, g.name, g.parent_id, gp.depth + 1
         FROM geo_units g JOIN geo_path gp ON g.id = gp.parent_id
       )
       SELECT name FROM geo_path ORDER BY depth DESC`,
      [clientGeoId],
    );
    clientGeoPath = cgRows.map((r: any) => r.name);
  }

  // Client ownership display
  const { rows: ownerRows } = await pool.query(
    `SELECT u.name, COUNT(*) OVER() AS total
       FROM client_assignments ca
       JOIN hr_users u ON u.id = ca.hr_user_id
      WHERE ca.client_id = $1
      ORDER BY ca.assigned_at ASC LIMIT 1`,
    [contract.customerId],
  );
  let ownershipDisplay: string | null = null;
  if (ownerRows[0]) {
    const extra = Number(ownerRows[0].total) - 1;
    ownershipDisplay = extra > 0 ? `${ownerRows[0].name} +${extra}` : ownerRows[0].name;
  }
  // Resolve installation geo path (governorate → region → sub-district → neighborhood)
  let installationGeoPath: string[] = [];
  if (contract.installationGeoUnitId) {
    const { rows: geoRows } = await pool.query(
      `WITH RECURSIVE geo_path AS (
         SELECT id, name, parent_id, 1 AS depth FROM geo_units WHERE id = $1
         UNION ALL
         SELECT g.id, g.name, g.parent_id, gp.depth + 1
         FROM geo_units g JOIN geo_path gp ON g.id = gp.parent_id
       )
       SELECT name FROM geo_path ORDER BY depth DESC`,
      [contract.installationGeoUnitId],
    );
    installationGeoPath = geoRows.map((r: any) => r.name);
  }

  const [lineItemResult, paymentEntriesResult, installmentsResult, discountResult] = await Promise.all([
    pool.query(
      `SELECT id, item_type AS "itemType", spare_part_id AS "sparePartId",
              description, quantity, unit_price AS "unitPrice", total_price AS "totalPrice",
              is_installed AS "isInstalled"
       FROM contract_line_items WHERE contract_id = $1 ORDER BY id`,
      [contract.id],
    ),
    pool.query(
      `SELECT p.id, p.method, p.currency, p.amount_value AS "amountValue", p.exchange_rate AS "exchangeRate",
              p.amount_syp AS "amountSyp", p.reference_number AS "referenceNumber",
              p.barter_name AS "barterName", p.barter_value_syp AS "barterValueSyp",
              p.received_by_employee_id AS "receivedByEmployeeId", p.received_at AS "receivedAt", p.notes,
              p.entry_type AS "entryType", p.installment_id AS "installmentId",
              p.reverses_entry_id AS "reversesEntryId",
              u.name AS "receivedByName",
              i.installment_number AS "installmentNumber"
         FROM contract_payment_entries p
         LEFT JOIN hr_users u ON u.id = p.received_by_employee_id
         LEFT JOIN contract_installments i ON i.id = p.installment_id
        WHERE p.contract_id = $1
        ORDER BY p.received_at, p.id`,
      [contract.id],
    ),
    pool.query(
      `SELECT id, installment_number AS "installmentNumber", due_date AS "dueDate",
              amount_syp AS "amountSyp", status, paid_amount AS "paidAmount",
              remaining_balance AS "remainingBalance", confirmed,
              collection_owner_id AS "collectionOwnerId",
              amount_usd::float AS "amountUsd"
       FROM contract_installments WHERE contract_id = $1 ORDER BY installment_number`,
      [contract.id],
    ),
    (contract.appliedDeviceDiscountId ?? contract.discountId)
      ? pool.query(`SELECT d.id, d.label, d.percentage,
                  (SELECT o.discount_percentage FROM open_task_pre_offers o
                    WHERE o.id = $2 AND o.applied_device_discount_id = d.id) AS "offerPercentage"
                  FROM device_discounts d WHERE d.id = $1`,
        [contract.appliedDeviceDiscountId ?? contract.discountId, contract.sourceTaskOfferId ?? null])
      : Promise.resolve({ rows: [] as any[] }),
  ]);
  // USD link (migr 493): today's due for USD-linked installments + contract rate info.
  const installmentsWithUsd = await attachUsdDues(pool, installmentsResult.rows, 'id');
  const fx = await getContractFxInfo(pool, Number(contract.id));
  const dues = installmentsResult.rows
    .filter((inst: any) => Number(inst.remainingBalance) > 0)
    .map((inst: any) => mapDue({
      id: inst.id,
      contractId: contract.id,
      type: 'Installment',
      scheduledDate: inst.dueDate,
      adjustedDate: inst.dueDate,
      originalAmount: inst.amountSyp,
      remainingBalance: inst.remainingBalance,
      assignedTelemarketerId: inst.collectionOwnerId ?? null,
      status:
        inst.status === 'paid' ? 'Paid'
          : inst.status === 'partial' ? 'Partial'
            : inst.status === 'overdue' ? 'Overdue'
              : (inst.dueDate && new Date(inst.dueDate) < new Date() ? 'Overdue' : 'Pending'),
      escalated: false,
    }));

  // USD-linked installments: the open-dues projection shows today's due.
  const usdByInstallment = new Map(installmentsWithUsd.map((i: any) => [Number(i.id), i.usdDue]));
  const duesWithUsd = dues.map((d: any) => ({ ...d, usdDue: usdByInstallment.get(Number(d.id)) ?? null }));

  // Detail-only context (kept out of contractSelect so list queries stay lean):
  // cancellation record, the device's warranties, and the source task's type.
  const [cancellationResult, warrantiesResult, sourceTaskResult] = await Promise.all([
    pool.query(
      `SELECT c.cancellation_reason AS "reasonCode",
              COALESCE(NULLIF(TRIM(sl.metadata->>'label'), ''), NULLIF(TRIM(c.cancellation_reason), '')) AS "reasonLabel",
              c.cancelled_at AS "cancelledAt",
              u.name AS "cancelledByName"
         FROM contracts c
         LEFT JOIN system_lists sl
           ON sl.category = 'contract_cancellation_reasons' AND sl.value = c.cancellation_reason
         LEFT JOIN hr_users u ON u.id = c.cancelled_by
        WHERE c.id = $1 AND c.status = 'cancelled'`,
      [contract.id],
    ),
    pool.query(
      `SELECT w.id, w.warranty_type AS "warrantyType", w.status,
              w.start_date AS "startDate", w.end_date AS "endDate", w.months,
              w.activated_at AS "activatedAt", w.cancellation_reason AS "cancellationReason",
              w.cancelled_at AS "cancelledAt"
         FROM device_warranties w
         JOIN installed_devices d ON d.id = w.device_id
        WHERE d.contract_id = $1
        ORDER BY (w.warranty_type = 'contract') DESC, w.start_date NULLS LAST, w.id`,
      [contract.id],
    ),
    contract.sourceOpenTaskId
      ? pool.query(`SELECT task_type AS "taskType" FROM open_tasks WHERE id = $1`, [contract.sourceOpenTaskId])
      : Promise.resolve({ rows: [] as any[] }),
  ]);

  res.json({
    ...contract,
    cancellation: cancellationResult.rows[0] ?? null,
    warranties: warrantiesResult.rows,
    sourceOpenTaskType: sourceTaskResult.rows[0]?.taskType ?? null,
    installationGeoPath,
    ownershipDisplay,
    dues: duesWithUsd,
    tasks,
    client: client ? {
      ...client,
      geoPath: clientGeoPath,
      referrersCount: Array.isArray(client.referrers) ? client.referrers.length : 0,
    } : null,
    lineItems: lineItemResult.rows,
    paymentEntries: paymentEntriesResult.rows,
    installments: installmentsWithUsd.map((inst) => ({
      ...inst,
      remainingUsd: inst.usdDue?.remainingUsd ?? null,
    })),
    fx,
    discount: discountResult.rows[0] ? {
      id: discountResult.rows[0].id,
      label: discountResult.rows[0].label,
      ...savedContractDiscount(contract.basePrice, lineItemResult.rows,
        contract.sourceTaskOfferId ? discountResult.rows[0].offerPercentage : discountResult.rows[0].percentage,
        Boolean(contract.sourceTaskOfferId)),
    } : null,
  });
});

/**
 * @swagger
 * /api/contracts:
 *   post:
 *     tags: [Contracts]
 *     summary: Create new contract
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customerId, customerName, basePrice, finalPrice]
 *             properties:
 *               customerId:
 *                 type: integer
 *               customerName:
 *                 type: string
 *               contractDate:
 *                 type: string
 *               sourceVisitId:
 *                 type: integer
 *                 description: زيارة موحدة مصدَرية؛ عند وجودها يثبت الخادم الزبون والفرع والمهمة وصاحب البيعة
 *               sourceTaskOfferId:
 *                 type: integer
 *                 description: عرض مقبول اختياري من سياق الزيارة
 *               deviceModelId:
 *                 type: integer
 *               deviceModelName:
 *                 type: string
 *               basePrice:
 *                 type: number
 *               finalPrice:
 *                 type: number
 *               paymentType:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Contract'
 *       400:
 *         description: Bad request
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       500:
 *         description: Server error
 */
// Owner decision 2026-11-17 (replaces D1 "signing payments SYP only"): a
// contract's down payment may be received in USD, converted at the contract's
// own rate (fxRates.resolveContractSigningRate). The server prices every USD
// entry itself; the client's typed rate and SYP equivalent are never trusted.
async function priceContractSigningEntries(db: any, contractId: number | null, entries: any[]): Promise<any[]> {
  const list = Array.isArray(entries) ? entries : [];
  const needsRate = list.some((e) => isUsdCashEntry(e?.currency, e?.method));
  const rate = needsRate ? await resolveContractSigningRate(db, contractId) : null;
  return list.map((e) => priceContractSigningEntry(e, rate));
}

async function insertContractSigningEntry(db: any, contractId: number, entry: any): Promise<void> {
  await db.query(
    `INSERT INTO contract_payment_entries
      (contract_id, method, currency, amount_value, exchange_rate, amount_syp,
       reference_number, barter_name, barter_value_syp, received_by_employee_id, notes,
       entry_type, installment_id, ref_rate, ref_usd)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [contractId, entry.method, entry.currency || 'SYP', entry.amountValue || 0,
     entry.exchangeRate || null, entry.amountSyp || 0,
     entry.referenceNumber || null, entry.barterName || null,
     entry.barterValueSyp || null, entry.receivedByEmployeeId || null,
     entry.notes || null,
     entry.entryType || 'collection',
     entry.installmentId || null,
     // null → the reference trigger (migr 494) stamps the day's central rate.
     entry.refRate ?? null,
     entry.refUsd ?? null],
  );
}
/** Content identity of a contract payment entry (draft re-save keeps unchanged rows). */
function paymentEntryContentKey(e: {
  method: any; currency: any; amountValue: any; amountSyp: any; referenceNumber: any; barterName: any;
  barterValueSyp: any; notes: any; entryType: any; installmentId: any;
}): string {
  const n = (v: any) => (v == null || v === '' ? '' : String(Number(v)));
  const t = (v: any) => (v == null ? '' : String(v).trim());
  // A USD down payment is identified by its USD amount: re-saving an unchanged
  // draft keeps the row and the rate it was saved at (its SYP is server-derived).
  const syp = isUsdCashEntry(e.currency, e.method) ? '' : n(e.amountSyp);
  return [t(e.method), t(e.currency).toUpperCase() || 'SYP', n(e.amountValue), syp, t(e.referenceNumber),
    t(e.barterName), n(e.barterValueSyp), t(e.notes), t(e.entryType) || 'collection', n(e.installmentId)].join('|');
}

router.post('/', requirePermission('contracts.create'), async (req, res) => {
  let c = { ...req.body };
  const rawSourceVisitId = c.sourceVisitId ?? c.source_visit_id ?? null;
  if (rawSourceVisitId !== null && rawSourceVisitId !== '') {
    const sourceVisitId = Number(rawSourceVisitId);
    if (!Number.isInteger(sourceVisitId) || sourceVisitId <= 0) {
      return res.status(400).json({ error: 'معرف الزيارة غير صالح', code: 'INVALID_VISIT_ID' });
    }
    // DEF-050: the device-demo task the contract comes from (visits with several demos).
    const rawSourceVisitTaskId = c.sourceVisitTaskId ?? c.source_visit_task_id ?? null;
    const sourceVisitTaskId = rawSourceVisitTaskId === null || rawSourceVisitTaskId === '' ? null : Number(rawSourceVisitTaskId);
    if (sourceVisitTaskId !== null && (!Number.isInteger(sourceVisitTaskId) || sourceVisitTaskId <= 0)) {
      return res.status(400).json({ error: 'معرف مهمة عرض الجهاز غير صالح', code: 'INVALID_VISIT_TASK_ID' });
    }

    try {
      const visitContext = await loadContractCreationContext(
        pool,
        req.authContext!,
        Number.isInteger(req.user?.employeeId) && Number(req.user?.employeeId) > 0
          ? Number(req.user?.employeeId)
          : null,
        sourceVisitId,
        sourceVisitTaskId,
      );
      c = bindContractInputToVisitContext(c, visitContext);
    } catch (error) {
      if (error instanceof ContractCreationContextError) {
        return res.status(error.status).json(contractCreationContextErrorBody(error));
      }
      console.error('[contracts] visit-bound create validation error:', error);
      return res.status(500).json({ error: 'فشل في التحقق من سياق الزيارة' });
    }
  }

  const tradeinDetails = normalizeContractTradeinDetails(
    c.saleType,
    c.oldContractNumber,
    c.oldDeviceCondition,
  );
  if (tradeinDetails.ok === false) {
    return res.status(400).json({ error: tradeinDetails.error, code: tradeinDetails.code });
  }
  const derivedStatus = deriveContractWriteStatus(c.status);
  const targetBranchId = resolveTargetBranchId(req, res, c.branchId, 'contracts.create');
  if (targetBranchId == null) return;

  // Manual creation must not trust a posted customer id/name. Resolve the
  // selected customer again through the same branch/assignment scope used by
  // the picker. Visit-bound creation has its own authoritative context policy.
  if (rawSourceVisitId === null || rawSourceVisitId === '') {
    const customerId = Number(c.customerId);
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'يجب اختيار زبون صالح', code: 'INVALID_CUSTOMER_ID' });
    }
    try {
      const customer = await loadContractCustomerContext(
        pool,
        req.authContext!,
        targetBranchId,
        customerId,
      );
      c.customerId = customer.id;
      c.customerName = customer.name;
    } catch (error) {
      if (error instanceof ContractCustomerLookupError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      console.error('[contracts] manual customer validation error:', error);
      return res.status(500).json({ error: 'فشل التحقق من الزبون المختار' });
    }
  }

  // DEC-CT-26: a contract linked to an offer carries that offer's terms.
  let offerTerms: OfferTerms | null = null;
  if (c.sourceTaskOfferId) {
    try {
      offerTerms = await loadOfferTerms(pool, Number(c.sourceTaskOfferId), Number(c.customerId), c.sourceOpenTaskId);
      assertContractMatchesOffer(c, offerTerms);
    } catch (error) {
      if (error instanceof ContractCreationContextError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      throw error;
    }
  }

  // Plan §3 — NID length guard (always, when provided).
  const nidCheck = normalizeNationalId(c.nationalId ?? c.buyerNationalId);
  if (!nidCheck.ok) {
    return res.status(400).json({ error: 'الرقم الوطني يجب أن يكون 11 رقماً.' });
  }

  // Plan §4 — sale_owner_id assignment requires contracts.assign_sale_owner
  // unless the value matches the authenticated user.
  const requestedSaleOwnerId = c.saleOwnerId ? Number(c.saleOwnerId) : null;
  const currentUserEmployeeId = (req as any).user?.employeeId ?? null;
  if (!canAssignSaleOwner((req as any).authContext, targetBranchId, currentUserEmployeeId, requestedSaleOwnerId)) {
    return res.status(403).json({ error: 'لا تملك صلاحية نسبة البيعة لموظف آخر' });
  }

  const { rows: branchStatus } = await pool.query(
    'SELECT status FROM branches WHERE id = $1',
    [targetBranchId],
  );
  if (branchStatus[0]?.status === 'inactive') {
    return res.status(400).json({ error: 'لا يمكن إنشاء عقد جديد — الفرع المحدد موقوف عن العمل' });
  }

  // Geo-coverage enforcement — installation_geo_unit_id must be inside the
  // target branch's coverage. Enforced against the target branch so that
  // cross-branch creates respect the recipient's coverage map.
  const installationGeoUnitForCheck = readInstallationGeoUnitId(c);
  if (installationGeoUnitForCheck && (req as any).authContext) {
    const geoCheck = await assertGeoUnitInScope(
      (req as any).authContext,
      installationGeoUnitForCheck,
      'geo_units.lookup',
      targetBranchId,
    );
    if (!geoCheck.allowed) {
      return res.status(403).json({
        error: 'موقع تَركيب الجهاز خارج نِطاق تَغطية الفَرع المُستهدف',
        code: geoCheck.reason,
      });
    }
  }

  const serviceBranchCheck = await resolveContractServiceBranch(
    c.serviceBranchId,
    targetBranchId,
    installationGeoUnitForCheck ? Number(installationGeoUnitForCheck) : null,
  );
  if (!serviceBranchCheck.ok) {
    return res.status(400).json({ error: serviceBranchCheck.error, code: 'invalid_service_branch' });
  }

  // Installation address must be a sub-district (ناحية) or a neighbourhood
  // (حي). A governorate or a region is not specific enough to install at.
  if (installationGeoUnitForCheck) {
    const { rows: lvl } = await pool.query('SELECT level FROM geo_units WHERE id = $1', [installationGeoUnitForCheck]);
    if (!lvl[0] || !isInstallationGeoLevel(lvl[0].level)) {
      return res.status(400).json({
        error: INSTALLATION_GEO_LEVEL_ERROR,
        code: INSTALLATION_GEO_LEVEL_ERROR_CODE,
      });
    }
  }

  // Device model must be authorized for the actor's branch/department scope —
  // UI filtering is not security (devices constitution §6.1).
  const deviceModelForCheck = c.deviceModelId ?? c.device_model_id ?? null;
  if (deviceModelForCheck && (req as any).authContext) {
    const devCheck = await assertDeviceModelInScope((req as any).authContext, deviceModelForCheck, targetBranchId);
    if (!devCheck.allowed) {
      return res.status(403).json({
        error: 'نموذج الجهاز غير مصرّح به ضمن نطاقك',
        code: devCheck.reason,
      });
    }
  }

  if ((c.contractType || 'sale_contract') === 'sale_contract') {
    const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(pool, [deviceModelForCheck]);
    if (unavailableDeviceModels.length > 0) {
      return res.status(400).json(catalogUnavailablePayload('device_model', unavailableDeviceModels));
    }

    const unavailableSpareParts = await findUnavailableSparePartsForNewCommercialUse(
      pool,
      collectContractSparePartIds(c.lineItems),
    );
    if (unavailableSpareParts.length > 0) {
      return res.status(400).json(catalogUnavailablePayload('spare_part', unavailableSpareParts));
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // SECURITY (anti double-sale): one accepted device-demo offer / sale
    // reference may back only ONE live contract. Reject if a non-discarded
    // contract already references the same source_task_offer_id OR
    // sale_reference_number. The open-tasks read filtering is UX only — this
    // server check is the real guard against converting an already-sold offer
    // into a second contract.
    const dupOfferId = c.sourceTaskOfferId ? Number(c.sourceTaskOfferId) : null;
    const dupSaleRef = typeof c.saleReferenceNumber === 'string' && c.saleReferenceNumber.trim()
      ? c.saleReferenceNumber.trim()
      : null;
    if (dupOfferId != null || dupSaleRef != null) {
      const { rows: dup } = await client.query(
        `SELECT id, contract_number FROM contracts
          WHERE COALESCE(status, 'draft') NOT IN ('discarded', 'cancelled')
            AND (
              ($1::bigint IS NOT NULL AND source_task_offer_id = $1)
              OR ($2::text IS NOT NULL AND BTRIM(sale_reference_number) = $2)
            )
          LIMIT 1`,
        [dupOfferId, dupSaleRef],
      );
      if (dup[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'هذا العرض مرتبط بعقد سابق — لا يمكن إنشاء عقد آخر على نفس البيعة',
          code: 'offer_already_contracted',
          existingContractId: dup[0].id,
          existingContractNumber: dup[0].contract_number,
        });
      }
    }

  
  // كفالة العقد خاصية للجهاز: تُقاس المدة على كتالوج الموديل وتُشتق الزيارات
  // من البند المطابق. الواجهة ليست الحارس — نداء مباشر يتجاوزها.
  {
    const { rows: wm } = await pool.query(
      'SELECT name_ar, warranty_periods FROM device_models WHERE id = $1',
      [Number(c.deviceModelId) || 0],
    );
    const verdict = checkContractWarranty(c.warrantyMonths, wm[0]?.warranty_periods, wm[0]?.name_ar);
    if (!verdict.ok) {
      return res.status(400).json({ error: verdict.error, code: 'contract_warranty_not_in_device_catalog' });
    }
    c.warrantyMonths = verdict.warrantyMonths;
    c.warrantyVisits = verdict.warrantyVisits;
  }
  const draftDevicePayload = buildDraftDevicePayload(c);
    await syncClientLegalIdentity(client, c.customerId, {
      fatherName: c.fatherName,
      nationalId: c.nationalId ?? c.buyerNationalId,
      motherName: c.buyerMotherName,
      birthDate: c.buyerBirthDate,
      gender: c.buyerGender,
      nationalIdRegistry: c.buyerNationalIdRegistry,
      nationalIdIssuedBy: c.buyerNationalIdIssuedBy,
      nationalIdIssueDate: c.buyerNationalIdIssueDate,
      nationalIdBox: c.buyerNationalIdBox,
    });

    // Draft contracts do not have installed_devices rows yet. Keep the entered
    // physical-device fields on the contract until approval materializes the row.
    const { rows } = await client.query(
      `INSERT INTO contracts (contract_number, customer_id, customer_name, contract_date,
        source_visit, source_visit_id, device_model_id, device_model_name, maintenance_plan,
        base_price, final_price, payment_type, down_payment, installments_count,
        status, branch_id, service_branch_id, sale_type,
        discount_id, sale_source, closing_employee_id, invoice_notes,
        applied_device_discount_id,
        buyer_mother_name, buyer_national_id_registry, buyer_national_id_issued_by,
        buyer_national_id_issue_date, buyer_national_id_box,
        buyer_birth_date, buyer_gender,
        contract_type, source_open_task_id, source_task_offer_id, sale_reference_number,
        no_closing_reason_id, sale_subtype, created_by,
        sale_owner_id, offer_team_snapshot, contract_referrers, draft_device_payload,
        old_contract_number, old_device_condition)
      VALUES (NULLIF($1::text, ''),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43)
      RETURNING id`,
      // contract_number is never taken from the client: trg_set_contract_number
      // issues it (C-YYYY-NNNNN) and /approve keeps it. A client value would let
      // a caller forge or collide with another contract's number.
      [null, c.customerId, c.customerName, c.contractDate,
       c.sourceVisit || null, c.sourceVisitId || null, c.deviceModelId, c.deviceModelName,
       null, c.basePrice || 0, c.finalPrice || 0, c.paymentType,
       c.downPayment || 0, c.installmentsCount || 0,
       derivedStatus, targetBranchId,
       // Service branch defaults to the sale branch (= client = entering employee
       // branch) until cross-branch service is wired up. Seeds the device branch.
       serviceBranchCheck.branchId,
       tradeinDetails.saleType,
       c.discountId || null, c.saleSource || null,
       c.closingEmployeeId || null, c.invoiceNotes || null,
       c.appliedDeviceDiscountId || null,
       c.buyerMotherName || null, c.buyerNationalIdRegistry || null, c.buyerNationalIdIssuedBy || null,
       c.buyerNationalIdIssueDate || null, c.buyerNationalIdBox || null,
       c.buyerBirthDate || null, c.buyerGender || null,
       c.contractType || 'sale_contract', c.sourceOpenTaskId || null, c.sourceTaskOfferId || null, c.saleReferenceNumber || null,
       c.noClosingReasonId || null, c.saleSubtype || 'definitive',
       (req as any).user?.id || null,
       // Plan 2026-06-10 §4 — sale_owner_id is editable while draft and frozen at approve.
       // Permission already enforced at the route entry via canAssignSaleOwner().
       requestedSaleOwnerId,
       c.offerTeamSnapshot ? JSON.stringify(c.offerTeamSnapshot) : null,
       // Single-mediator rule: a sale has exactly one referrer — store at most one
       // even if the client sends more (UI is not the guard).
       Array.isArray(c.selectedReferrers) ? JSON.stringify(c.selectedReferrers.slice(0, 1)) : '[]',
       derivedStatus === 'draft' ? JSON.stringify(draftDevicePayload) : null,
       tradeinDetails.oldContractNumber,
       tradeinDetails.oldDeviceCondition]
    );
    const contractId = rows[0].id;

    // وسم لزوم: يبقى صحيحاً بعد أن يقلب تثبيت البيعة النوع الفرعي إلى
    // definitive، فيظل معلوماً أن هذه البيعة جاءت من تجربة.
    if (isTrialContract(c.saleSubtype)) {
      await client.query('UPDATE contracts SET started_as_temporary = TRUE WHERE id = $1', [contractId]);
    }

    // Re-fetch with JOIN so installed_devices fields are included in the response
    const { rows: fetchRows } = await client.query(
      `SELECT ${contractSelect} FROM contracts c LEFT JOIN installed_devices d ON d.contract_id = c.id WHERE c.id = $1`,
      [contractId]
    );
    const contract = fetchRows[0];

    // A normal create is a draft write and must have no operational device.
    // Keep this runtime assertion in addition to the DB trigger so unexpected
    // trigger/schema drift aborts the whole transaction instead of leaking a
    // partially materialized customer device.
    if (derivedStatus === 'draft' && (contract.status !== 'draft' || contract.hasInstalledDevice)) {
      throw new Error(`draft_contract_device_invariant_failed:${contractId}`);
    }

    await insertLineItems(client, Number(contract.id), normalizeLineItems(c.lineItems));

    const signingEntries: any[] = Array.isArray(c.paymentEntries) ? c.paymentEntries : [];
    if (signingEntries.length > 0 || offerTerms) {
      // USD down payment → the contract's rate (a new contract has no snapshot
      // yet, so today's rate; the confirmation below snapshots that same rate
      // and re-prices these entries if it ever differs).
      const priced = await priceContractSigningEntries(client, null, signingEntries);
      if (offerTerms && (c.saleSubtype || 'definitive') === 'definitive') {
        assertSigningTotal(priced, offerSigningTotal(offerTerms));
      }
      for (const entry of priced) {
        await insertContractSigningEntry(client, Number(contract.id), entry);
      }
    }

    if (Array.isArray(c.installments) && c.installments.length > 0) {
      for (const inst of c.installments) {
        await client.query(
          `INSERT INTO contract_installments
            (contract_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
           VALUES ($1,$2,$3,$4,$4,$5)`,
          [contract.id, inst.installmentNumber, inst.dueDate, inst.amountSyp || 0, inst.confirmed === true],
        );
      }
      // USD link (migr 493): a schedule saved already confirmed is a confirmation.
      if (c.installments.some((inst: any) => inst?.confirmed === true)) {
        await snapshotContractUsdRate(client, Number(contract.id));
      }
    }

    // وعود الهدايا تُحفظ كمسودة على العقد، وتُحوَّل إلى gift_records عند الاعتماد.
    if (Array.isArray(c.giftPromises) && c.giftPromises.length > 0) {
      await client.query(
        `UPDATE contracts SET draft_gift_promises = $1::jsonb WHERE id = $2`,
        [JSON.stringify(c.giftPromises), contract.id],
      );
    }

    if (contract.status === 'active') {
      await createInstallmentCollectionTasksForContract(client, Number(contract.id));
    }

    // Financial constitution: `dues` are no longer stored independently.
    // Any legacy payload field is ignored; open receivables are projected from
    // contract_installments.remaining_balance instead.
    const duesResult = await fetchProjectedDuesByContractIds(client, [contract.id]);

    await client.query('COMMIT');
    res.json({ ...mapContract(contract), dues: duesResult });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ContractCreationContextError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err instanceof FxRateMissingError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    const conflict = deviceSerialConflictPayload(err);
    if (conflict) return res.status(409).json(conflict);
    const sourceConflict = contractSourceUniquenessConflictPayload(err);
    if (sourceConflict) return res.status(409).json(sourceConflict);
    throw err;
  } finally {
    client.release();
  }
});

/**
 * @swagger
 * /api/contracts/{id}:
 *   put:
 *     tags: [Contracts]
 *     summary: Update contract details by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               customerName:
 *                 type: string
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Contract'
 *       400:
 *         description: Bad request
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Not found
 *       500:
 *         description: Server error
 */
router.put('/:id', requirePermission('contracts.edit'), async (req, res) => {
  const authContext = req.authContext!;
  // Pre-read for validation only. The draft check is repeated under a row lock
  // inside the write transaction, so a concurrent /approve cannot be overwritten.
  const { rows: existing } = await pool.query(
    `SELECT c.branch_id, c.status AS "prevStatus", c.device_model_id AS "deviceModelId",
            c.customer_id AS "customerId", c.customer_name AS "customerName",
            c.source_visit AS "sourceVisit", c.source_visit_id AS "sourceVisitId",
            c.source_open_task_id AS "sourceOpenTaskId",
            c.source_task_offer_id AS "sourceTaskOfferId",
            c.sale_reference_number AS "saleReferenceNumber",
            c.sale_owner_id AS "saleOwnerId",
            c.service_branch_id AS "serviceBranchId",
            c.device_model_name AS "deviceModelName", c.discount_id AS "discountId",
            c.applied_device_discount_id AS "appliedDeviceDiscountId",
            c.sale_subtype AS "saleSubtype", c.payment_type AS "paymentType",
            c.base_price AS "basePrice", c.final_price AS "finalPrice",
            c.down_payment AS "downPayment", c.installments_count AS "installmentsCount",
            COALESCE(d.installation_geo_unit_id, NULLIF(c.draft_device_payload->>'installationGeoUnitId', '')::int) AS "installationGeoUnitId"
       FROM contracts c
       LEFT JOIN installed_devices d ON d.contract_id = c.id
      WHERE c.id = $1`,
    [req.params.id],
  );
  if (!existing[0]) return res.status(404).json({ message: 'العقد غير موجود' });
  const access = await authorizeContract(authContext, 'contracts.edit', {
    branchId: existing[0].branch_id,
    saleOwnerId: existing[0].saleOwnerId,
  });
  if (!access.allowed) return res.status(403).json({ message: 'غير مسموح' });
  const prevStatus: string = existing[0].prevStatus;
  if (prevStatus !== 'draft') {
    return res.status(409).json({
      error: 'لا يمكن تعديل عقد بعد اعتماده',
      code: 'contract_not_editable_after_approval',
      status: prevStatus,
    });
  }
  const storedLineItems = await loadLineItems(pool, Number(req.params.id));
  let c: Record<string, any>;
  try {
    c = bindContractInputToExistingProvenance(req.body, existing[0]);
    c = bindDraftToOfferTerms(c, existing[0], storedLineItems);
  } catch (error) {
    if (error instanceof ContractCreationContextError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    throw error;
  }

  // Manual drafts: the buyer is never taken on trust from the body, as in
  // POST /contracts. A changed customer is re-resolved through the same
  // branch/assignment scope as the picker; an unchanged one keeps the stored
  // name. (Visit-bound drafts are already frozen by the provenance binding.)
  if (existing[0].sourceVisitId == null) {
    const requestedCustomerId = Number(c.customerId);
    if (requestedCustomerId === Number(existing[0].customerId)) {
      c.customerId = existing[0].customerId;
      c.customerName = existing[0].customerName;
    } else {
      if (!Number.isInteger(requestedCustomerId) || requestedCustomerId <= 0) {
        return res.status(400).json({ error: 'يجب اختيار زبون صالح', code: 'INVALID_CUSTOMER_ID' });
      }
      try {
        const customer = await loadContractCustomerContext(
          pool,
          authContext,
          Number(existing[0].branch_id),
          requestedCustomerId,
        );
        c.customerId = customer.id;
        c.customerName = customer.name;
      } catch (error) {
        if (error instanceof ContractCustomerLookupError) {
          return res.status(error.status).json({ error: error.message, code: error.code });
        }
        throw error;
      }
    }
  }

  const tradeinDetails = normalizeContractTradeinDetails(
    c.saleType,
    c.oldContractNumber,
    c.oldDeviceCondition,
  );
  if (tradeinDetails.ok === false) {
    return res.status(400).json({ error: tradeinDetails.error, code: tradeinDetails.code });
  }
  const derivedStatus = deriveContractWriteStatus(c.status);

  // كفالة العقد خاصية للجهاز: تُقاس المدة على كتالوج الموديل وتُشتق الزيارات
  // من البند المطابق. الواجهة ليست الحارس — نداء مباشر يتجاوزها.
  {
    const { rows: wm } = await pool.query(
      'SELECT name_ar, warranty_periods FROM device_models WHERE id = $1',
      [Number(c.deviceModelId) || 0],
    );
    const verdict = checkContractWarranty(c.warrantyMonths, wm[0]?.warranty_periods, wm[0]?.name_ar);
    if (!verdict.ok) {
      return res.status(400).json({ error: verdict.error, code: 'contract_warranty_not_in_device_catalog' });
    }
    c.warrantyMonths = verdict.warrantyMonths;
    c.warrantyVisits = verdict.warrantyVisits;
  }
  const draftDevicePayload = buildDraftDevicePayload(c);

  // Plan §3 — NID length guard (always, when provided).
  const nidCheck = normalizeNationalId(c.nationalId ?? c.buyerNationalId);
  if (!nidCheck.ok) {
    return res.status(400).json({ error: 'الرقم الوطني يجب أن يكون 11 رقماً.' });
  }

  // Visit provenance fixes the sale owner at creation. Manual contracts retain
  // the established rule: editable in draft, frozen once they leave draft.
  const requestedSaleOwnerId = c.saleOwnerId ? Number(c.saleOwnerId) : null;
  const saleOwnerFrozen = existing[0].sourceVisitId != null;
  if (!saleOwnerFrozen) {
    const currentUserEmployeeId = (req as any).user?.employeeId ?? null;
    if (!canAssignSaleOwner(authContext, existing[0].branch_id, currentUserEmployeeId, requestedSaleOwnerId)) {
      return res.status(403).json({ error: 'لا تملك صلاحية نسبة البيعة لموظف آخر' });
    }
  }

  // Geo-coverage enforcement — see POST /contracts. Use the contract's own
  // owning branch (existing[0].branch_id) since edits don't move branches.
  const installationGeoUnitForCheck = readInstallationGeoUnitId(c);
  if (installationGeoUnitForCheck) {
    const geoCheck = await assertGeoUnitInScope(
      authContext,
      installationGeoUnitForCheck,
      'geo_units.lookup',
      existing[0].branch_id,
    );
    if (!geoCheck.allowed) {
      return res.status(403).json({
        error: 'موقع تَركيب الجهاز خارج نِطاق تَغطية فَرع العَقد',
        code: geoCheck.reason,
      });
    }
  }

  // «فرع الخدمة» (draft only — approved contracts returned 409 above). An explicit
  // value must be valid; when none is sent the stored one is kept, falling back to
  // the contract branch if the (possibly changed) location is no longer covered by it.
  const effectiveInstallGeo = installationGeoUnitForCheck
    ? Number(installationGeoUnitForCheck)
    : (existing[0].installationGeoUnitId ? Number(existing[0].installationGeoUnitId) : null);
  const serviceBranchExplicit = c.serviceBranchId !== undefined && c.serviceBranchId !== null && c.serviceBranchId !== '';
  let serviceBranchCheck = await resolveContractServiceBranch(
    serviceBranchExplicit ? c.serviceBranchId : existing[0].serviceBranchId,
    existing[0].branch_id,
    effectiveInstallGeo,
  );
  if (!serviceBranchCheck.ok) {
    if (serviceBranchExplicit) {
      return res.status(400).json({ error: serviceBranchCheck.error, code: 'invalid_service_branch' });
    }
    serviceBranchCheck = { ok: true, branchId: Number(existing[0].branch_id), error: '' };
  }
  const serviceBranchIdToStore = serviceBranchCheck.branchId;

  // Neighborhood-level requirement (الحي / level 4). Enforced only when the
  // installation address actually changes, so legacy contracts with a coarser
  // saved address are not blocked on an unrelated edit.
  if (
    installationGeoUnitForCheck &&
    Number(installationGeoUnitForCheck) !== Number(existing[0].installationGeoUnitId)
  ) {
    const { rows: lvl } = await pool.query('SELECT level FROM geo_units WHERE id = $1', [installationGeoUnitForCheck]);
    if (!lvl[0] || !isInstallationGeoLevel(lvl[0].level)) {
      return res.status(400).json({
        error: INSTALLATION_GEO_LEVEL_ERROR,
        code: INSTALLATION_GEO_LEVEL_ERROR_CODE,
      });
    }
  }

  // Device-model scope — enforced only when the device model actually changes,
  // so legacy contracts are not blocked on an unrelated edit.
  const deviceModelForCheck = c.deviceModelId ?? c.device_model_id ?? null;
  const deviceModelChanged = !!deviceModelForCheck && Number(deviceModelForCheck) !== Number(existing[0].deviceModelId);
  if (deviceModelChanged) {
    const devCheck = await assertDeviceModelInScope(authContext, deviceModelForCheck, existing[0].branch_id);
    if (!devCheck.allowed) {
      return res.status(403).json({
        error: 'نموذج الجهاز غير مصرّح به ضمن نطاقك',
        code: devCheck.reason,
      });
    }
  }

  if ((c.contractType || 'sale_contract') === 'sale_contract' && deviceModelForCheck && deviceModelChanged) {
    const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(pool, [deviceModelForCheck]);
    if (unavailableDeviceModels.length > 0) {
      return res.status(400).json(catalogUnavailablePayload('device_model', unavailableDeviceModels));
    }
  }

  // Parts added by this edit must be sellable; those already on the draft stay.
  const storedPartIds = new Set(storedLineItems.map(item => item.sparePartId));
  const unavailableSpareParts = await findUnavailableSparePartsForNewCommercialUse(
    pool,
    collectContractSparePartIds(c.lineItems).filter((id: any) => !storedPartIds.has(Number(id))),
  );
  if (unavailableSpareParts.length > 0) {
    return res.status(400).json(catalogUnavailablePayload('spare_part', unavailableSpareParts));
  }

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    // Same lock as /approve and /reject: re-check the draft state under it.
    const { rows: locked } = await pgClient.query(
      'SELECT status FROM contracts WHERE id = $1 FOR UPDATE',
      [req.params.id],
    );
    if (locked[0]?.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يمكن تعديل عقد بعد اعتماده',
        code: 'contract_not_editable_after_approval',
        status: locked[0]?.status ?? null,
      });
    }
    await syncClientLegalIdentity(pgClient, c.customerId, {
      fatherName: c.fatherName,
      nationalId: c.nationalId ?? c.buyerNationalId,
      motherName: c.buyerMotherName,
      birthDate: c.buyerBirthDate,
      gender: c.buyerGender,
      nationalIdRegistry: c.buyerNationalIdRegistry,
      nationalIdIssuedBy: c.buyerNationalIdIssuedBy,
      nationalIdIssueDate: c.buyerNationalIdIssueDate,
      nationalIdBox: c.buyerNationalIdBox,
    });

    // Phase 2C: contracts holds only financial/legal fields.
    await pgClient.query(
      `UPDATE contracts SET contract_number=COALESCE(NULLIF($1::text, ''), contract_number), customer_id=$2, customer_name=$3,
        contract_date=$4, source_visit=$5, device_model_id=$6, device_model_name=$7,
        maintenance_plan=$8, base_price=$9, final_price=$10,
        payment_type=$11, down_payment=$12, installments_count=$13,
        status=$14,
        discount_id=$15, sale_source=$16,
        closing_employee_id=$17, invoice_notes=$18,
        applied_device_discount_id=$19,
        buyer_mother_name=$20, buyer_national_id_registry=$21, buyer_national_id_issued_by=$22,
        buyer_national_id_issue_date=$23, buyer_national_id_box=$24,
        buyer_birth_date=$25, buyer_gender=$26,
        contract_type=$27, source_open_task_id=$28, source_task_offer_id=$29,
        sale_reference_number=$30, no_closing_reason_id=$31, sale_subtype=$32,
        sale_owner_id = CASE WHEN $33::boolean THEN sale_owner_id ELSE $34 END,
        contract_referrers=$35, draft_device_payload=$36,
        sale_type=$37, old_contract_number=$38, old_device_condition=$39,
        service_branch_id=$41
        -- offer_team_snapshot is deliberately NOT updated here: DEC-CT-13 freezes it at creation.
      WHERE id=$40`,
      // $1 stays null so contract_number is left as issued — an edit never renumbers.
      [null, c.customerId, c.customerName, c.contractDate,
       c.sourceVisit || null, c.deviceModelId, c.deviceModelName,
       c.maintenancePlan, c.basePrice, c.finalPrice, c.paymentType,
       c.downPayment || 0, c.installmentsCount || 0,
       derivedStatus,
       c.discountId || null, c.saleSource || null,
       c.closingEmployeeId || null, c.invoiceNotes || null,
       c.appliedDeviceDiscountId || null,
       c.buyerMotherName || null, c.buyerNationalIdRegistry || null, c.buyerNationalIdIssuedBy || null,
       c.buyerNationalIdIssueDate || null, c.buyerNationalIdBox || null,
       c.buyerBirthDate || null, c.buyerGender || null,
       c.contractType || 'sale_contract',
       c.sourceOpenTaskId || null,
       c.sourceTaskOfferId || null,
       c.saleReferenceNumber || null,
       c.noClosingReasonId || null,
       c.saleSubtype || 'definitive',
       saleOwnerFrozen,
       requestedSaleOwnerId,
       // Single-mediator rule: a sale has exactly one referrer — store at most one
       // even if the client sends more (UI is not the guard).
       Array.isArray(c.selectedReferrers) ? JSON.stringify(c.selectedReferrers.slice(0, 1)) : '[]',
       derivedStatus === 'draft' ? JSON.stringify(draftDevicePayload) : null,
       tradeinDetails.saleType,
       tradeinDetails.oldContractNumber,
       tradeinDetails.oldDeviceCondition,
       req.params.id,
       serviceBranchIdToStore]
    );

    await replaceDraftLineItems(pgClient, Number(req.params.id), c.lineItems);

    // وسم التجربة لزوم: التعديل قد يبدّل النوع الفرعي وهو ما زال مسودة.
    if (isTrialContract(c.saleSubtype)) {
      await pgClient.query('UPDATE contracts SET started_as_temporary = TRUE WHERE id = $1', [req.params.id]);
    }

    // تحديث وعود الهدايا المسودة (تُحوَّل إلى gift_records عند الاعتماد).
    if (Array.isArray(c.giftPromises)) {
      await pgClient.query(
        `UPDATE contracts SET draft_gift_promises = $1::jsonb WHERE id = $2`,
        [JSON.stringify(c.giftPromises), req.params.id],
      );
    }

    if (derivedStatus === 'draft') {
      const { rows: invariantRows } = await pgClient.query(
        `SELECT c.status, EXISTS (
           SELECT 1 FROM installed_devices d WHERE d.contract_id = c.id
         ) AS "hasInstalledDevice"
           FROM contracts c
          WHERE c.id = $1`,
        [req.params.id],
      );
      if (invariantRows[0]?.status !== 'draft' || invariantRows[0]?.hasInstalledDevice) {
        throw new Error(`draft_contract_device_invariant_failed:${req.params.id}`);
      }
    }

    await pgClient.query('COMMIT');
  } catch (err) {
    await pgClient.query('ROLLBACK');
    const conflict = deviceSerialConflictPayload(err);
    if (conflict) return res.status(409).json(conflict);
    const sourceConflict = contractSourceUniquenessConflictPayload(err);
    if (sourceConflict) return res.status(409).json(sourceConflict);
    throw err;
  } finally {
    pgClient.release();
  }

  const { rows: updatedRows } = await pool.query(
    `SELECT ${contractSelect} FROM contracts c LEFT JOIN installed_devices d ON d.contract_id = c.id WHERE c.id = $1`,
    [req.params.id]
  );
  res.json(updatedRows[0]);
});

/**
 * @swagger
 * /api/contracts/{id}/payment-entries:
 *   post:
 *     tags: [Contracts]
 *     summary: Replace payment entries for contract
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [entries]
 *             properties:
 *               entries:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     method:
 *                       type: string
 *                     amountValue:
 *                       type: number
 *                     amountSyp:
 *                       type: number
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       400:
 *         description: Bad request
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       500:
 *         description: Server error
 */
router.post('/:id/payment-entries', requirePermission('contracts.edit'), async (req, res) => {
  const contractId = Number(req.params.id);
  const { entries } = req.body;
  if (!Array.isArray(entries)) return res.status(400).json({ error: 'Invalid entries' });
  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    const contract = await loadDraftContractForEdit(pgClient, contractId, true);
    if (!contract) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const editAccess = await authorizeContract(req.authContext!, 'contracts.edit', contract);
    if (!editAccess.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }
    if (contract.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يمكن تعديل دفعات عقد بعد اعتماده',
        code: 'contract_not_editable_after_approval',
        status: contract.status,
      });
    }
    // USD down payment → priced server-side at the contract's rate (snapshot
    // if the schedule is already confirmed, otherwise today's rate).
    const pricedEntries = await priceContractSigningEntries(pgClient, contractId, entries);
    await assertDraftPaymentsKeepOffer(pgClient, contractId, pricedEntries);
    // D1: a draft re-save must not reset an unchanged entry (its received_at
    // and its reference rate). Existing rows whose content matches an incoming
    // entry are kept as they are; only the rest are deleted / inserted.
    const { rows: existingEntries } = await pgClient.query(
      `SELECT id, method, currency, amount_value, amount_syp, reference_number, barter_name,
              barter_value_syp, notes, entry_type, installment_id
         FROM contract_payment_entries WHERE contract_id = $1 ORDER BY id`,
      [contractId],
    );
    const keptIds = new Set<number>();
    const toInsert: any[] = [];
    for (const entry of pricedEntries) {
      const key = paymentEntryContentKey({
        method: entry.method, currency: entry.currency || 'SYP', amountValue: entry.amountValue || 0,
        amountSyp: entry.amountSyp || 0, referenceNumber: entry.referenceNumber, barterName: entry.barterName,
        barterValueSyp: entry.barterValueSyp, notes: entry.notes, entryType: entry.entryType || 'collection',
        installmentId: entry.installmentId,
      });
      const match = existingEntries.find((r: any) => !keptIds.has(Number(r.id)) && paymentEntryContentKey({
        method: r.method, currency: r.currency, amountValue: r.amount_value, amountSyp: r.amount_syp,
        referenceNumber: r.reference_number, barterName: r.barter_name, barterValueSyp: r.barter_value_syp,
        notes: r.notes, entryType: r.entry_type, installmentId: r.installment_id,
      }) === key);
      if (match) keptIds.add(Number(match.id));
      else toInsert.push(entry);
    }
    await pgClient.query(
      'DELETE FROM contract_payment_entries WHERE contract_id = $1 AND NOT (id = ANY($2::int[]))',
      [contractId, [...keptIds]],
    );
    for (const entry of toInsert) {
      await insertContractSigningEntry(pgClient, contractId, entry);
    }
    await pgClient.query('COMMIT');
    res.json({ success: true, kept: keptIds.size, inserted: toInsert.length });
  } catch (err) {
    await pgClient.query('ROLLBACK');
    if (err instanceof ContractCreationContextError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err instanceof FxRateMissingError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    throw err;
  } finally {
    pgClient.release();
  }
});

/**
 * @swagger
 * /api/contracts/{id}/installments:
 *   post:
 *     tags: [Contracts]
 *     summary: Replace unconfirmed installments for contract
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [installments]
 *             properties:
 *               installments:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     installmentNumber:
 *                       type: integer
 *                     dueDate:
 *                       type: string
 *                     amountSyp:
 *                       type: number
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       400:
 *         description: Bad request
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       500:
 *         description: Server error
 */
router.post('/:id/installments', requirePermission('contracts.edit'), async (req, res) => {
  const contractId = Number(req.params.id);
  const { installments } = req.body;
  if (!Array.isArray(installments)) return res.status(400).json({ error: 'Invalid installments' });
  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    const contract = await loadDraftContractForEdit(pgClient, contractId, true);
    if (!contract) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const editAccess = await authorizeContract(req.authContext!, 'contracts.edit', contract);
    if (!editAccess.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }
    if (contract.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يمكن تعديل أقساط عقد بعد اعتماده',
        code: 'contract_not_editable_after_approval',
        status: contract.status,
      });
    }
    await assertDraftScheduleKeepsOffer(pgClient, contractId, installments);
    // Confirmed installments are locked: we never delete or re-insert them.
    // We only replace the unconfirmed ones. Re-inserting a payload row whose
    // installment_number matches a surviving confirmed row would otherwise hit
    // contract_installments_contract_id_installment_number_key. So skip any
    // incoming row whose number is already confirmed in the DB.
    const { rows: confirmedRows } = await pgClient.query(
      'SELECT installment_number FROM contract_installments WHERE contract_id = $1 AND confirmed = TRUE',
      [contractId],
    );
    const lockedNumbers = new Set(confirmedRows.map((r: any) => Number(r.installment_number)));
    await pgClient.query('DELETE FROM contract_installments WHERE contract_id = $1 AND confirmed = FALSE', [contractId]);
    let insertedConfirmed = false;
    for (const inst of installments) {
      if (lockedNumbers.has(Number(inst.installmentNumber))) continue;
      await pgClient.query(
        `INSERT INTO contract_installments
          (contract_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
         VALUES ($1,$2,$3,$4,$4,$5)`,
        [contractId, inst.installmentNumber, inst.dueDate, inst.amountSyp || 0, inst.confirmed === true],
      );
      if (inst.confirmed === true) insertedConfirmed = true;
    }
    // USD link (migr 493, D2): confirming rows here is a confirmation. An
    // existing snapshot is reused, never retaken. With no confirmed row left
    // the snapshot is dropped; it is taken again at the next confirmation.
    if (insertedConfirmed) {
      await confirmContractScheduleUsd(pgClient, contractId, 1);
    } else if (lockedNumbers.size === 0) {
      await pgClient.query(
        'UPDATE contracts SET usd_rate_snapshot = NULL, usd_rate_snapshot_at = NULL WHERE id = $1 AND usd_rate_snapshot IS NOT NULL',
        [contractId],
      );
    }
    await pgClient.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await pgClient.query('ROLLBACK');
    if (err instanceof ContractCreationContextError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err instanceof FxRateMissingError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    throw err;
  } finally {
    pgClient.release();
  }
});

/**
 * @swagger
 * /api/contracts/{id}/installments/confirm:
 *   post:
 *     tags: [Contracts]
 *     summary: Confirm all installments for contract
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       500:
 *         description: Server error
 */
router.post('/:id/installments/confirm', requirePermission('contracts.edit'), async (req, res) => {
  const contractId = Number(req.params.id);
  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    const contract = await loadDraftContractForEdit(pgClient, contractId, true);
    if (!contract) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const editAccess = await authorizeContract(req.authContext!, 'contracts.edit', contract);
    if (!editAccess.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }
    if (contract.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يمكن تأكيد أقساط عقد بعد اعتماده',
        code: 'contract_not_editable_after_approval',
        status: contract.status,
      });
    }
    const newly = await pgClient.query(
      'UPDATE contract_installments SET confirmed = TRUE WHERE contract_id = $1 AND confirmed = FALSE',
      [contractId],
    );
    // USD link (migr 493, D2/D4): a fresh confirmation snapshots today's rate and
    // fixes amount_usd server-side (no rate → refused). Confirming an already
    // confirmed schedule is a no-op — never a silent re-snapshot, and a draft
    // confirmed before the USD link stays legacy until unconfirmed + reconfirmed.
    const usdRateSnapshot = await confirmContractScheduleUsd(pgClient, contractId, newly.rowCount ?? 0);
    await pgClient.query('COMMIT');
    res.json({ success: true, usdRateSnapshot });
  } catch (err) {
    await pgClient.query('ROLLBACK');
    if (err instanceof FxRateMissingError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    throw err;
  } finally {
    pgClient.release();
  }
});

// POST /api/contracts/:id/installments/unconfirm — «إلغاء تأكيد الجدول» (D2).
// Draft only, contracts.edit. Unlocks the schedule for editing: every row back
// to unconfirmed, amount_usd and the contract snapshot cleared. Refused when an
// installment already carries a payment. The next confirmation takes today's rate.
router.post('/:id/installments/unconfirm', requirePermission('contracts.edit'), async (req, res) => {
  const contractId = Number(req.params.id);
  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    const contract = await loadDraftContractForEdit(pgClient, contractId, true);
    if (!contract) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const editAccess = await authorizeContract(req.authContext!, 'contracts.edit', contract);
    if (!editAccess.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }
    if (contract.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'لا يمكن إلغاء تأكيد جدول أقساط عقد بعد اعتماده',
        code: 'contract_not_editable_after_approval',
        status: contract.status,
      });
    }
    const unconfirmed = await unconfirmContractSchedule(pgClient, contractId);
    await pgClient.query('COMMIT');
    res.json({ success: true, unconfirmed });
  } catch (err) {
    await pgClient.query('ROLLBACK');
    if (err instanceof ScheduleUnconfirmError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    throw err;
  } finally {
    pgClient.release();
  }
});

/**
 * @swagger
 * /api/contracts/{id}:
 *   delete:
 *     tags: [Contracts]
 *     summary: Delete contract by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Not found
 *       500:
 *         description: Server error
 */
router.delete('/:id', requirePermission('contracts.delete'), async (req, res) => {
  const authContext = req.authContext!;
  const { rows: existing } = await pool.query('SELECT branch_id FROM contracts WHERE id = $1', [req.params.id]);
  if (!existing[0]) return res.status(404).json({ message: 'العقد غير موجود' });
  const access = authorize(authContext, { permission: 'contracts.delete', branchId: existing[0].branch_id });
  if (!access.allowed) return res.status(403).json({ message: 'غير مسموح' });
  try {
    await pool.query('DELETE FROM contracts WHERE id = $1', [req.params.id]);
  } catch (err: any) {
    // D7: rows referenced by the FX ledger / reversal links are RESTRICTed (migr 496).
    const msg = fxReferenceDeleteMessage(err, 'contract');
    if (msg) return res.status(409).json({ error: msg, message: msg, code: 'fx_reference_restrict' });
    throw err;
  }
  res.json({ success: true });
});

/**
 * @swagger
 * /api/contracts/{id}/line-items/{itemId}/installation:
 *   put:
 *     tags: [Contracts]
 *     summary: Update contract line item installation status
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *         description: Branch context
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Contract ID
 *       - in: path
 *         name: itemId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Line Item ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [isInstalled]
 *             properties:
 *               isInstalled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 isInstalled:
 *                   type: boolean
 *       400:
 *         description: Bad request
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Not found
 *       500:
 *         description: Server error
 */
router.put('/:id/line-items/:itemId/installation', requirePermission('contracts.edit'), async (req, res) => {
  const contractId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const { isInstalled } = req.body;
  
  if (typeof isInstalled !== 'boolean') {
    return res.status(400).json({ error: 'isInstalled must be a boolean' });
  }

  const authContext = req.authContext!;
  const { rows: existing } = await pool.query('SELECT branch_id, sale_owner_id FROM contracts WHERE id = $1', [contractId]);
  if (!existing[0]) return res.status(404).json({ message: 'العقد غير موجود' });

  const access = await authorizeContract(authContext, 'contracts.edit', {
    branchId: existing[0].branch_id,
    saleOwnerId: existing[0].sale_owner_id,
  });
  if (!access.allowed) return res.status(403).json({ message: 'غير مسموح' });

  await pool.query(
    `UPDATE contract_line_items 
     SET is_installed = $1 
     WHERE id = $2 AND contract_id = $3`,
    [isInstalled, itemId, contractId]
  );

  res.json({ success: true, isInstalled });
});

// ──────────────────────────────────────────────────────────────────────────
// Draft → active / discarded workflow (DEC-CT-01 follow-up).
//
// A contract created with status='draft' has zero side effects (see
// migration 211). Two terminal moves are possible from draft:
//
//   POST /api/contracts/:id/approve   draft → active
//   POST /api/contracts/:id/reject    draft → discarded
//
// Both are gated by the dedicated `contracts.close` permission (التسكير) so not
// every editor can flip the legal state of a contract. (The original split also
// defined contracts.approve; it was a duplicate and retired in migration 299.)
//
// On approve the route:
//   • sets closing_employee_id (from body, falling back to current user)
//   • flips status='active'  → DB triggers materialize installed_devices,
//                              the warranty cascade, and replay installment
//                              recompute (so payments saved during draft
//                              now take effect).
//   • creates the device_delivery open_task (app-side, mirroring the POST
//     path so behavior is identical to "born active" contracts).
//   • freezes the legal contract document (DEC-CT-15).
// ──────────────────────────────────────────────────────────────────────────

async function createDeliveryTaskForContract(db: any, contract: any) {
  const dueDate = contract.deliveryDate
    || new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const { rows: devIdRows } = await db.query(
    'SELECT id, branch_id AS "branchId", installation_address_text AS "installationAddressText" FROM installed_devices WHERE contract_id = $1 LIMIT 1',
    [contract.id],
  );
  const deliveryDeviceId = devIdRows[0]?.id ?? null;
  // Device branch is authoritative once materialized; otherwise fall back to the
  // contract's planned service branch, then the sale branch.
  const deliveryBranchId = devIdRows[0]?.branchId ?? contract.serviceBranchId ?? contract.branchId;
  const { rows: insertedRows } = await db.query(
    `INSERT INTO open_tasks (
       client_id, branch_id, task_type, task_family, reason, status, due_date,
       source, origin, contract_id, device_id, delivery_address, creation_origin
     ) VALUES ($1, $2, 'device_delivery', 'delivery', 'sale_delivery', 'open', $3,
               'system', 'system_trigger', $4, $5, $6, 'system_trigger')
     RETURNING id`,
    [contract.customerId, deliveryBranchId, dueDate, contract.id, deliveryDeviceId, devIdRows[0]?.installationAddressText ?? null],
  );
  // Freeze the client/contract/device snapshots at creation so the task's
  // "العقد والجهاز" tab is populated. Constitution:
  // docs/constitution/components/{contract,device}-snapshot.md §7/§5.2.
  await persistOpenTaskSnapshots(db, insertedRows[0].id, contract.customerId, contract.id, deliveryDeviceId);
}

/** عقد تجربة: حيازة مؤقتة خرج فيها الجهاز بلا بيع ولا أثر مالي. */
function isTrialContract(saleSubtype: unknown): boolean {
  return saleSubtype === 'temporary';
}

/**
 * حالات الجهاز قبل خروجه من الفرع. ما دام الجهاز لم يُسلَّم فلا شيء يُسحب،
 * ومخرج العقد حينها إلغاء مباشر لا مهمة سحب.
 */
const DEVICE_PRE_DELIVERY_STATUSES = ['registered', 'pending_delivery', 'delivery_suspended'];

function isDeviceAwaitingDelivery(status: unknown): boolean {
  return typeof status === 'string' && DEVICE_PRE_DELIVERY_STATUSES.includes(status);
}

/**
 * آثار إغلاق البيعة التي لا يجوز وقوعها قبل قرار الشراء الفعلي:
 * تجسيد وعود الهدايا، وترقية دورة حياة الزبون إلى OP.
 *
 * تقع عند الاعتماد للبيع العادي، وعند التسوية لعقد التجربة.
 */
async function materializeSaleClosureEffects(
  db: any,
  contractId: number,
  customerId: number | null | undefined,
  actorUserId: number | null,
): Promise<void> {
  await materializeContractGiftPromises(db, contractId, actorUserId);
  if (customerId) {
    await promoteClientToLifecycleStatus(db, Number(customerId), 'OP');
  }
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function buildDraftDevicePayload(c: any) {
  // null = warranty not chosen yet (blocks approval); 0 = «بدون كفالة» chosen.
  const warrantyChosen = c.warrantyMonths !== null && c.warrantyMonths !== undefined && c.warrantyMonths !== '';
  const warrantyMonths = warrantyChosen ? Math.max(0, Number(c.warrantyMonths) || 0) : null;
  const warrantyVisits = Number(c.warrantyVisits) > 0 ? Number(c.warrantyVisits) : null;
  // أعمق وحدة مختارة: اختيار ناحية يملأ `subId` ويترك `neighborhoodId` فارغاً،
  // فقراءة الخانة الرابعة وحدها كانت ستُسقط عنوان التركيب بصمت.
  const installationGeoUnitId =
    c.geoSelection?.neighborhoodId
    || c.geoSelection?.subId
    || c.installationGeoUnitId
    || null;

  return {
    serialNumber: c.serialNumber?.trim?.() || null,
    deviceStatus: c.deviceStatus || 'pending_delivery',
    deliveryDate: c.deliveryDate || null,
    installationDate: c.installationDate || null,
    installationGeoUnitId: toNullableNumber(installationGeoUnitId),
    installationAddressText: c.detailedAddress?.trim?.() || c.installationAddressText || null,
    installationLat: toNullableNumber(c.mapPosition?.[0] ?? c.installationLat),
    installationLng: toNullableNumber(c.mapPosition?.[1] ?? c.installationLng),
    warrantyMonths,
    warrantyVisits: warrantyMonths ? warrantyVisits : null,
  };
}

function hasDevicePayloadValue(payload: any): boolean {
  return Boolean(payload && Object.values(payload).some(v => v !== null && v !== undefined && v !== ''));
}

async function applyDevicePayloadToInstalledDevice(dbClient: any, contractId: number | string, payload: any) {
  if (!hasDevicePayloadValue(payload)) return;

  const serialNumber = await assertDeviceSerialAvailable(
    dbClient,
    payload.serialNumber,
    { contractId },
  );

  const result = await dbClient.query(
    `UPDATE installed_devices SET
       serial_number              = $1,
       status                     = $2,
       delivery_date              = $3,
       installation_date          = $4,
       installation_geo_unit_id   = $5,
       installation_address_text  = $6,
       installation_lat           = $7,
       installation_lng           = $8,
       warranty_months            = $9,
       warranty_visits            = $10,
       contract_warranty_end_date = $11
     WHERE contract_id = $12
     RETURNING id`,
    [
      serialNumber,
      payload.deviceStatus || 'pending_delivery',
      payload.deliveryDate || null,
      payload.installationDate || null,
      payload.installationGeoUnitId || null,
      payload.installationAddressText || null,
      payload.installationLat ?? null,
      payload.installationLng ?? null,
      // 0 is kept: «بدون كفالة» chosen explicitly (null = legacy / unknown).
      payload.warrantyMonths ?? null,
      payload.warrantyVisits || null,
      null,
      contractId,
    ],
  );
  if (result.rowCount === 0) {
    throw new Error(`installed_devices row was not materialized for contract ${contractId}`);
  }
}

// Plan 2026-06-10 (revised) — server-side mirror of the form's "active-required"
// validation. Approval flips status draft→active so we must guarantee here, in
// the transaction, that every field that ContractForm enforces for active is
// actually populated. This protects against drafts saved before the financial
// rule was tightened, or against clients that bypass the form entirely.
async function collectApprovalIssues(
  pgClient: any,
  contractId: number,
): Promise<string[]> {
  const issues: string[] = [];
  const { rows } = await pgClient.query(
    `SELECT c.id, c.payment_type, c.sale_subtype, c.sale_source,
            c.final_price, c.source_open_task_id,
            c.buyer_mother_name, c.buyer_gender, c.buyer_birth_date,
            c.buyer_national_id_registry, c.buyer_national_id_issued_by,
            c.buyer_national_id_issue_date, c.buyer_national_id_box,
            COALESCE(d.installation_geo_unit_id,
                     NULLIF(c.draft_device_payload->>'installationGeoUnitId', '')::int) AS geo_unit_id,
            -- Warranty must be an explicit choice (a period or «بدون كفالة» = 0).
            (d.id IS NULL AND c.draft_device_payload IS NOT NULL
               AND NULLIF(c.draft_device_payload->>'warrantyMonths', '') IS NULL) AS warranty_not_chosen,
            (SELECT cu.father_name FROM clients cu WHERE cu.id = c.customer_id) AS father_name,
            (SELECT cu.national_id  FROM clients cu WHERE cu.id = c.customer_id) AS national_id
       FROM contracts c
       LEFT JOIN installed_devices d ON d.contract_id = c.id
      WHERE c.id = $1`,
    [contractId],
  );
  const c = rows[0];
  if (!c) return ['العقد غير موجود'];

  if (!c.geo_unit_id) issues.push('عنوان التركيب مطلوب (الناحية أو الحي)');
  if (c.warranty_not_chosen) issues.push('مدة كفالة العقد غير محددة — اختر مدة من كفالات الجهاز أو «بدون كفالة» صراحةً');

  const finalPrice = Number(c.final_price) || 0;
  const subtypeWaives = c.sale_subtype === 'temporary' || c.sale_subtype === 'free';

  if (!subtypeWaives) {
    if (c.sale_source === 'device_demo_task' && !c.source_open_task_id) {
      issues.push('زيارة عرض الجهاز المرتبطة غير محددة');
    }

    // contract_payment_entries has no `confirmed` column — an entry's mere
    // existence in the table is the confirmation (the frontend "confirm"
    // step is what persists the row). So we only need the sum and presence.
    const { rows: pe } = await pgClient.query(
      `SELECT amount_syp FROM contract_payment_entries WHERE contract_id = $1`,
      [contractId],
    );
    const sumPayments = pe.reduce((s: number, r: any) => s + Number(r.amount_syp || 0), 0);

    const { rows: ins } = await pgClient.query(
      `SELECT amount_syp, confirmed FROM contract_installments WHERE contract_id = $1`,
      [contractId],
    );
    const sumInstallments = ins.reduce((s: number, r: any) => s + Number(r.amount_syp || 0), 0);
    const installmentsConfirmed = ins.length > 0 && ins.some((r: any) => r.confirmed === true);

    if (c.payment_type === 'cash') {
      if (pe.length === 0) issues.push('عقد كاش — لا توجد دفعات');
      else if (Math.abs(sumPayments - finalPrice) > 1) {
        issues.push(`عقد كاش — مجموع الدفعات (${sumPayments}) لا يساوي الإجمالي (${finalPrice})`);
      }
    } else if (c.payment_type === 'installment') {
      if (ins.length === 0) issues.push('عقد تقسيط — لا يوجد جدول أقساط');
      else if (!installmentsConfirmed) issues.push('عقد تقسيط — جدول الأقساط غير مؤكَّد');
      if (Math.abs(sumPayments + sumInstallments - finalPrice) > 1) {
        issues.push(`عقد تقسيط — مجموع الأقساط + المقدم (${sumPayments + sumInstallments}) لا يساوي الإجمالي (${finalPrice})`);
      }
    }

    if (c.payment_type === 'installment') {
      const legalMissing: string[] = [];
      if (!c.father_name || !String(c.father_name).trim()) legalMissing.push('اسم الأب');
      if (!c.national_id || !/^\d{11}$/.test(String(c.national_id).trim())) legalMissing.push('الرقم الوطني (11 رقم)');
      if (!c.buyer_mother_name || !String(c.buyer_mother_name).trim()) legalMissing.push('اسم الأم');
      if (!c.buyer_gender) legalMissing.push('الجنس');
      if (!c.buyer_birth_date) legalMissing.push('تاريخ الميلاد');
      if (!c.buyer_national_id_registry || !String(c.buyer_national_id_registry).trim()) legalMissing.push('القيد');
      if (!c.buyer_national_id_issued_by || !String(c.buyer_national_id_issued_by).trim()) legalMissing.push('أمانة السجل');
      if (!c.buyer_national_id_issue_date) legalMissing.push('تاريخ منح الهوية');
      if (!c.buyer_national_id_box || !String(c.buyer_national_id_box).trim()) legalMissing.push('الخانة');
      if (legalMissing.length > 0) {
        issues.push(`عقد تقسيط — البيانات القانونية الناقصة: ${legalMissing.join('، ')}`);
      }
    }
  }

  return issues;
}

// NOTE: /approve uses requireAuth only (no requirePermission middleware) so the
// auth context can be built lazily; the contracts.close check happens below
// against the contract's own branch. (contracts.approve was retired in
// migration 299 — التسكير is now a single capability: contracts.close.)
router.post('/:id/approve', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'غير مصرح' });
  // requirePermission is skipped so req.authContext is not pre-populated; build
  // it here so authorize() below has a real context to read.
  const authContext = await getOrBuildAuthContext(req as any);
  const contractId = Number(req.params.id);
  if (!Number.isInteger(contractId) || contractId <= 0) {
    return res.status(400).json({ error: 'id غير صالح' });
  }

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    // Labels the device created and filled by this approval (device log, 498).
    await labelDeviceChange(pgClient, 'contract_approved');

    // Pessimistic lock so two approvers can't race.
    const { rows: cur } = await pgClient.query(
      `SELECT id, status, contract_type, customer_id, branch_id, closing_employee_id,
              sale_subtype AS "saleSubtype",
              sale_owner_id AS "saleOwnerId",
              draft_device_payload AS "draftDevicePayload",
              NULL::date AS delivery_date
         FROM contracts WHERE id = $1 FOR UPDATE`,
      [contractId],
    );
    if (!cur[0]) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const c = cur[0];

    // التسكير is gated by the single contracts.close capability (migration 299).
    const closeAccess = authorize(authContext, { permission: 'contracts.close', branchId: c.branch_id });
    if (!closeAccess.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }

    if (c.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: `لا يمكن الموافقة على عقد بحالة «${contractStatusLabel(c.status)}». الموافقة متاحة فقط للعقود بحالة «${contractStatusLabel('draft')}».`,
      });
    }

    const incomingCloser = req.body?.closingEmployeeId
      ? Number(req.body.closingEmployeeId)
      : null;
    const closerId =
      incomingCloser
      ?? c.closing_employee_id
      ?? (authContext as any).userId
      ?? null;

    if (!closerId) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({ error: 'closingEmployeeId مطلوب للموافقة على العقد' });
    }

    // Plan 2026-06-10 (revised) — re-validate the contract against the
    // active-required rules before flipping status. If anything is missing,
    // return 400 with the per-field issue list so the UI can guide the user
    // back to the form to complete what's needed.
    const issues = await collectApprovalIssues(pgClient, contractId);
    if (issues.length > 0) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({
        error: 'لا يمكن اعتماد العقد — البيانات المطلوبة غير مكتملة',
        issues,
      });
    }

    // USD link (migr 493): no recomputation at approval, and (D4) no snapshot
    // either — a draft confirmed before the USD link stays legacy. A changed rate
    // since confirmation is only a warning (UI before approving + response).
    const fxAtApproval = await getContractFxInfo(pgClient, contractId);

    // Plan §4 — Approve is the freeze point for sale_owner_id. The approver may
    // pass a final saleOwnerId in the body; that requires contracts.assign_sale_owner.
    // Otherwise we keep whatever was last saved on the draft.
    const incomingSaleOwner = req.body?.saleOwnerId ? Number(req.body.saleOwnerId) : null;
    let finalSaleOwnerId: number | null = c.saleOwnerId ?? null;
    if (incomingSaleOwner != null && incomingSaleOwner !== finalSaleOwnerId) {
      if (!canAssignSaleOwner(authContext, c.branch_id, (req as any).user?.employeeId ?? null, incomingSaleOwner)) {
        await pgClient.query('ROLLBACK');
        return res.status(403).json({ error: 'لا تملك صلاحية نسبة البيعة لموظف آخر' });
      }
      finalSaleOwnerId = incomingSaleOwner;
    }

    // Flip status — this fires the DB triggers (211/204/etc.) that
    // materialize the installed_devices row, cascade warranties, and replay
    // installment balance recompute.
    await pgClient.query(
      `UPDATE contracts
         SET contract_number = COALESCE(NULLIF(contract_number, ''), 'C-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(nextval('contract_number_seq')::text, 5, '0')),
             status = 'active',
             closing_employee_id = $1,
             closing_date = NOW(),
             sale_owner_id = $2
       WHERE id = $3`,
      [closerId, finalSaleOwnerId, contractId],
    );

    if (c.draftDevicePayload) {
      await applyDevicePayloadToInstalledDevice(pgClient, contractId, c.draftDevicePayload);
      await syncContractWarrantySnapshot(
        pgClient,
        contractId,
        toNullableNumber(c.draftDevicePayload.warrantyMonths),
        toNullableNumber(c.draftDevicePayload.warrantyVisits),
      );
      await pgClient.query(
        'UPDATE contracts SET draft_device_payload = NULL WHERE id = $1',
        [contractId],
      );
    }

    // Refresh after triggers settle.
    const { rows: after } = await pgClient.query(
      `SELECT c.id, c.contract_type AS "contractType", c.customer_id AS "customerId",
              c.branch_id AS "branchId", d.delivery_date AS "deliveryDate",
              c.status
         FROM contracts c
         LEFT JOIN installed_devices d ON d.contract_id = c.id
        WHERE c.id = $1`,
      [contractId],
    );
    const refreshed = after[0];

    // App-side side effects: delivery task (mirrors the POST path).
    if (refreshed.contractType === 'sale_contract') {
      await createDeliveryTaskForContract(pgClient, refreshed);
    }

    await createInstallmentCollectionTasksForContract(pgClient, contractId);

    // سجل الحركات المالية: استحقاق التوقيع + الأقساط + الدفعات (idempotent).
    await syncContractMovements(pgClient, contractId);

    // عقد التجربة يخرج الجهاز إلى الزبون لكنه ليس بيعاً بعد: لا هدايا ولا
    // ترقية دورة حياة قبل الشراء. الأثران يقعان عند التسوية (/settle)، وهذا
    // مهم لأن الترقية تحذف client_assignments بلا رجعة — أي تسحب الزبون من
    // الموظف في اللحظة التي يفترض أن يغلق فيها البيعة.
    if (!isTrialContract(c.saleSubtype)) {
      await materializeSaleClosureEffects(
        pgClient,
        contractId,
        refreshed.customerId,
        authContext.userId ?? null,
      );
    }

    // Freeze the legal copy (DEC-CT-15). Wrap in a SAVEPOINT so a freeze
    // failure (e.g. missing template) can be rolled back in isolation WITHOUT
    // aborting the whole approval transaction — a plain try/catch is not
    // enough, because any error marks the surrounding transaction as aborted
    // and the subsequent COMMIT silently becomes a ROLLBACK.
    // frozen_by FK → employees.id, so pass employeeId (not the hr_users.id).
    await pgClient.query('SAVEPOINT freeze_doc');
    try {
      await freezeContractDocument(pgClient, contractId, (req as any).user?.employeeId ?? null);
      await pgClient.query('RELEASE SAVEPOINT freeze_doc');
    } catch (freezeErr: any) {
      await pgClient.query('ROLLBACK TO SAVEPOINT freeze_doc');
      console.warn('[contracts] auto-freeze on approve skipped for', contractId, ':', freezeErr?.message);
    }

    await pgClient.query('COMMIT');
    res.json({
      success: true,
      contractId,
      status: 'active',
      closingEmployeeId: closerId,
      fxWarning: fxAtApproval.snapshotRate != null && fxAtApproval.currentRate != null
        && fxAtApproval.snapshotRate !== fxAtApproval.currentRate
        ? fxAtApproval
        : null,
    });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    if (err instanceof FxRateMissingError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    const conflict = deviceSerialConflictPayload(err);
    if (conflict) return res.status(409).json(conflict);
    console.error('[contracts] approve failed:', err);
    res.status(500).json({ error: 'فشل اعتماد العقد', detail: err?.message });
  } finally {
    pgClient.release();
  }
});

// ──────────────────────────────────────────────────────────────────────────
//   POST /api/contracts/:id/settle   تسوية عقد التجربة → بيع قطعي
// ──────────────────────────────────────────────────────────────────────────
// عقد التجربة يُعتمد فوراً ليخرج الجهاز إلى الزبون، لكن بلا سعر ولا ذمة. عند
// قرار الشراء تُثبَّت المالية على العقد نفسه — عقد واحد ورقم واحد — فينقلب
// النوع الفرعي إلى definitive ويُجمَّد ملحق تثبيت البيعة الحامل للبنود
// المالية، بينما يبقى الأصل (عقد الحيازة المؤقتة) بلا مساس كما تشترط مادته
// العاشرة.
//
// المسار مخصص بدل فتح حُرّاس PUT/payment-entries/installments أمام عقد معتمد،
// لسببين: أولهما أن PUT يعيد كتابة أربعين حقلاً، وثانيهما أن المسار القديم في
// الواجهة كان أربعة نداءات متتابعة — فشل أحدها يترك العقد نصف محوَّل. هنا كل
// شيء في معاملة واحدة.
router.post('/:id/settle', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'غير مصرح' });
  const authContext = await getOrBuildAuthContext(req as any);
  const contractId = Number(req.params.id);
  if (!Number.isInteger(contractId) || contractId <= 0) {
    return res.status(400).json({ error: 'id غير صالح' });
  }

  const paymentType = req.body?.paymentType === 'installment' ? 'installment' : 'cash';
  const finalPrice = Math.round(Number(req.body?.finalPrice) || 0);
  const downPayment = Math.round(Number(req.body?.downPayment) || 0);
  const incomingInstallments: any[] = Array.isArray(req.body?.installments) ? req.body.installments : [];

  if (finalPrice <= 0) {
    return res.status(400).json({ error: 'السعر النهائي مطلوب لتثبيت البيعة' });
  }
  if (downPayment < 0 || downPayment > finalPrice) {
    return res.status(400).json({ error: 'الدفعة الأولى يجب أن تكون بين صفر والسعر النهائي' });
  }
  if (paymentType === 'installment') {
    if (downPayment >= finalPrice) {
      return res.status(400).json({ error: 'الدفعة الأولى يجب أن تكون أقل من السعر النهائي في البيع بالتقسيط' });
    }
    if (incomingInstallments.length === 0) {
      return res.status(400).json({ error: 'جدول الأقساط مطلوب في البيع بالتقسيط' });
    }
    const sum = incomingInstallments.reduce((s, i) => s + Math.round(Number(i?.amountSyp) || 0), 0);
    if (Math.abs(sum + downPayment - finalPrice) > 1) {
      return res.status(400).json({
        error: `مجموع الأقساط والدفعة الأولى (${sum + downPayment}) لا يساوي السعر النهائي (${finalPrice})`,
      });
    }
    if (incomingInstallments.some((i) => !i?.dueDate)) {
      return res.status(400).json({ error: 'تاريخ الاستحقاق مطلوب لكل قسط' });
    }
  }

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');

    const { rows: cur } = await pgClient.query(
      `SELECT id, status, branch_id, customer_id, sale_subtype AS "saleSubtype",
              contract_type AS "contractType"
         FROM contracts WHERE id = $1 FOR UPDATE`,
      [contractId],
    );
    if (!cur[0]) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const c = cur[0];

    // التسوية تثبيت للبيعة، فتخضع لبوابة التسكير نفسها.
    const access = authorize(authContext, { permission: 'contracts.close', branchId: c.branch_id });
    if (!access.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }

    if (!isTrialContract(c.saleSubtype)) {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'تثبيت البيعة متاح لعقود التجربة فقط',
        code: 'contract_not_trial',
      });
    }
    if (c.status !== 'active') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: `لا يمكن تثبيت بيعة عقد بحالة «${contractStatusLabel(c.status)}». التثبيت متاح للعقود الفعّالة فقط.`,
      });
    }

    // 0) البيانات القانونية للمشتري. العقد غير قابل للتعديل بعد اعتماده،
    //    فلو لم تُستوفَ هذه الحقول وقت التجربة لتعذّر تثبيت البيعة بالتقسيط
    //    إلى الأبد. لذلك يقبلها هذا المسار ويكتبها قبل التحقق.
    const legal = req.body?.legal ?? {};
    await syncClientLegalIdentity(pgClient, c.customer_id, {
      fatherName: legal.fatherName,
      nationalId: legal.nationalId,
      motherName: legal.buyerMotherName,
      birthDate: legal.buyerBirthDate,
      gender: legal.buyerGender,
      nationalIdRegistry: legal.buyerNationalIdRegistry,
      nationalIdIssuedBy: legal.buyerNationalIdIssuedBy,
      nationalIdIssueDate: legal.buyerNationalIdIssueDate,
      nationalIdBox: legal.buyerNationalIdBox,
    });
    await pgClient.query(
      `UPDATE contracts SET
         buyer_mother_name             = COALESCE(NULLIF($2, ''), buyer_mother_name),
         buyer_gender                  = COALESCE(NULLIF($3, ''), buyer_gender),
         buyer_birth_date              = COALESCE($4::date, buyer_birth_date),
         buyer_national_id_registry    = COALESCE(NULLIF($5, ''), buyer_national_id_registry),
         buyer_national_id_issued_by   = COALESCE(NULLIF($6, ''), buyer_national_id_issued_by),
         buyer_national_id_issue_date  = COALESCE($7::date, buyer_national_id_issue_date),
         buyer_national_id_box         = COALESCE(NULLIF($8, ''), buyer_national_id_box)
       WHERE id = $1`,
      [
        contractId,
        typeof legal.buyerMotherName === 'string' ? legal.buyerMotherName.trim() : '',
        legal.buyerGender === 'male' || legal.buyerGender === 'female' ? legal.buyerGender : '',
        typeof legal.buyerBirthDate === 'string' && legal.buyerBirthDate.trim() ? legal.buyerBirthDate.trim() : null,
        typeof legal.buyerNationalIdRegistry === 'string' ? legal.buyerNationalIdRegistry.trim() : '',
        typeof legal.buyerNationalIdIssuedBy === 'string' ? legal.buyerNationalIdIssuedBy.trim() : '',
        typeof legal.buyerNationalIdIssueDate === 'string' && legal.buyerNationalIdIssueDate.trim()
          ? legal.buyerNationalIdIssueDate.trim() : null,
        typeof legal.buyerNationalIdBox === 'string' ? legal.buyerNationalIdBox.trim() : '',
      ],
    );

    // 1) المالية على العقد نفسه. السعر المتفق عليه عند الشراء هو الأساس
    //    والنهائي معاً (base = final) فلا ينشأ حسم وهمي؛ بنود العقد تبقى
    //    سجلاً وصفياً لما سُلّم فعلاً وقالب الملحق يعرضها بلا أسعار.
    await pgClient.query(
      `UPDATE contracts
          SET sale_subtype         = 'definitive',
              payment_type         = $2,
              base_price           = $3,
              final_price          = $3,
              down_payment         = $4,
              installments_count   = $5,
              temporary_settled_at = NOW()
        WHERE id = $1`,
      [contractId, paymentType, finalPrice, downPayment,
       paymentType === 'installment' ? incomingInstallments.length : 0],
    );

    // 2) الدفعات: الكاش يُقبض كاملاً، والتقسيط يقبض المقدّم إن وُجد.
    await pgClient.query(
      'DELETE FROM contract_payment_entries WHERE contract_id = $1 AND installment_id IS NULL',
      [contractId],
    );
    const signingAmount = paymentType === 'cash' ? finalPrice : downPayment;
    if (signingAmount > 0) {
      await pgClient.query(
        `INSERT INTO contract_payment_entries
           (contract_id, method, currency, amount_value, amount_syp, notes, entry_type)
         VALUES ($1, 'cash', 'SYP', $2, $2, $3, 'collection')`,
        [contractId, signingAmount,
         paymentType === 'cash' ? 'دفعة كاملة عند تثبيت البيعة' : 'الدفعة الأولى عند تثبيت البيعة'],
      );
    }

    // 3) جدول الأقساط مؤكَّد من لحظة التثبيت — لا معنى لجدول غير مؤكد بعد
    //    توقيع الملحق.
    await pgClient.query('DELETE FROM contract_installments WHERE contract_id = $1', [contractId]);
    if (paymentType === 'installment') {
      for (const [index, inst] of incomingInstallments.entries()) {
        const amount = Math.round(Number(inst?.amountSyp) || 0);
        await pgClient.query(
          `INSERT INTO contract_installments
             (contract_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
           VALUES ($1, $2, $3, $4, $4, TRUE)`,
          [contractId, Number(inst?.installmentNumber) || index + 1, inst.dueDate, amount],
        );
      }
      // USD link (migr 493): a trial settled into installments counts as a new
      // schedule confirmed today → snapshot the settle-day rate.
      await snapshotContractUsdRate(pgClient, contractId);
    } else {
      await pgClient.query(
        'UPDATE contracts SET usd_rate_snapshot = NULL, usd_rate_snapshot_at = NULL WHERE id = $1',
        [contractId],
      );
    }

    // 4) البوابة نفسها التي تحرس الاعتماد: العقد المُسوّى يجب أن يستوفي ما
    //    يستوفيه أي بيع قطعي وُلد قطعياً — لا استثناء لأنه بدأ تجربة.
    const issues = await collectApprovalIssues(pgClient, contractId);
    if (issues.length > 0) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({
        error: 'لا يمكن تثبيت البيعة — البيانات المطلوبة غير مكتملة',
        issues,
      });
    }

    // 5) إلغاء أي مهمة سحب مفتوحة: التجربة انتهت بالشراء، فلا يجوز أن يصل
    //    فنّي لاسترداد جهاز صار ملكاً للزبون.
    const { rows: droppedRetrievals } = await pgClient.query(
      `UPDATE open_tasks
          SET status = 'cancelled',
              cancellation_reason = COALESCE(cancellation_reason, 'trial_settled'),
              updated_at = NOW()
        WHERE task_type = 'device_retrieval'
          AND contract_id = $1
          AND retrieval_purpose = 'trial_return'
          AND status NOT IN ('completed', 'closed', 'cancelled')
        RETURNING id`,
      [contractId],
    );
    for (const row of droppedRetrievals) {
      await pgClient.query(
        `UPDATE visit_tasks SET status = 'cancelled', updated_at = NOW()
          WHERE source_open_task_id = $1 AND status NOT IN ('completed', 'cancelled')`,
        [Number(row.id)],
      );
      await pgClient.query(
        `INSERT INTO task_activity_log
           (task_id, event_type, performed_by, old_value, new_value, reason, created_at)
         VALUES ($1, 'status_change', $2, NULL, 'cancelled', 'trial_settled', NOW())`,
        [Number(row.id), authContext.userId ?? null],
      );
    }

    // 6) الأثر المالي والتشغيلي يبدأ الآن لا عند اعتماد التجربة.
    await syncContractMovements(pgClient, contractId);
    await createInstallmentCollectionTasksForContract(pgClient, contractId);
    await materializeSaleClosureEffects(
      pgClient,
      contractId,
      c.customer_id,
      authContext.userId ?? null,
    );

    // 7) ملحق تثبيت البيعة. على خلاف تجميد الأصل عند الاعتماد، الفشل هنا
    //    يُسقط التسوية كلها: بيعة بلا سند موقّع على قيمتها هي بالضبط الثغرة
    //    التي وُجد هذا المسار لسدّها.
    const amendment = await freezeContractSettlementAmendment(
      pgClient,
      contractId,
      (req as any).user?.employeeId ?? null,
    );

    await pgClient.query('COMMIT');
    res.json({
      success: true,
      contractId,
      saleSubtype: 'definitive',
      paymentType,
      finalPrice,
      amendmentDocumentId: amendment.id,
    });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    if (err instanceof FxRateMissingError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    console.error('[contracts] settle failed:', err);
    res.status(500).json({ error: 'فشل تثبيت البيعة', detail: err?.message });
  } finally {
    pgClient.release();
  }
});

// ──────────────────────────────────────────────────────────────────────────
//   POST /api/contracts/:id/trial-retrieval   إنهاء التجربة بسحب الجهاز
// ──────────────────────────────────────────────────────────────────────────
// التجربة التي لا تنتهي بشراء تنتهي بعودة الجهاز. لا يُلغى العقد هنا: يُنشأ
// مهمة سحب بغرض trial_return، والإلغاء يقع لاحقاً عند نجاح السحب فعلياً
// (visitTaskResultReflection) — فالعقد لا يُغلق وجهاز الشركة ما يزال عند
// الزبون.
router.post('/:id/trial-retrieval', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'غير مصرح' });
  const authContext = await getOrBuildAuthContext(req as any);
  const contractId = Number(req.params.id);
  if (!Number.isInteger(contractId) || contractId <= 0) {
    return res.status(400).json({ error: 'id غير صالح' });
  }

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');

    const { rows: cur } = await pgClient.query(
      `SELECT c.id, c.status, c.branch_id, c.customer_id, c.service_branch_id,
              c.sale_subtype AS "saleSubtype",
              d.id AS "deviceId", d.branch_id AS "deviceBranchId", d.status AS "deviceStatus"
         FROM contracts c
         LEFT JOIN installed_devices d ON d.contract_id = c.id
        WHERE c.id = $1
        FOR UPDATE OF c`,
      [contractId],
    );
    if (!cur[0]) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const c = cur[0];

    const access = authorize(authContext, { permission: 'contracts.close', branchId: c.branch_id });
    if (!access.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح' });
    }
    if (!isTrialContract(c.saleSubtype) || c.status !== 'active') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'سحب جهاز التجربة متاح لعقد تجربة فعّال فقط',
        code: 'contract_not_active_trial',
      });
    }
    if (!c.deviceId) {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({ error: 'لا يوجد جهاز مرتبط بهذا العقد' });
    }
    if (c.deviceStatus === 'retrieved') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({ error: 'الجهاز مسحوب أصلاً' });
    }
    // لا يُسحب جهاز لم يخرج إلى الزبون بعد. مخرج التجربة قبل التسليم هو
    // إلغاء العقد مباشرةً، وهو ما يُلغي معه مهمة التسليم المفتوحة.
    if (isDeviceAwaitingDelivery(c.deviceStatus)) {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'الجهاز لم يُسلَّم للزبون بعد، فلا شيء يُسحب. أنهِ التجربة بإلغاء العقد.',
        code: 'device_not_delivered',
        deviceStatus: c.deviceStatus,
      });
    }

    const { rows: openRetrieval } = await pgClient.query(
      `SELECT id FROM open_tasks
        WHERE task_type = 'device_retrieval' AND contract_id = $1
          AND status NOT IN ('completed', 'closed', 'cancelled')
        LIMIT 1`,
      [contractId],
    );
    if (openRetrieval[0]) {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: 'توجد مهمة سحب مفتوحة لهذا العقد',
        taskId: Number(openRetrieval[0].id),
      });
    }

    // Retrieval always returns the device to its own branch.
    const serviceBranchId = c.deviceBranchId ?? c.service_branch_id ?? c.branch_id;
    const dueDate = typeof req.body?.dueDate === 'string' && req.body.dueDate
      ? req.body.dueDate
      : new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const { rows: inserted } = await pgClient.query(
      `INSERT INTO open_tasks (
         client_id, branch_id, task_type, task_family, reason, status, due_date,
         source, origin, contract_id, device_id, creation_origin,
         retrieval_purpose, service_branch_id
       ) VALUES ($1, $2, 'device_retrieval', 'service', 'device_retrieval_trial_return',
                 'open', $3, 'system', 'system_trigger', $4, $5, 'system_trigger',
                 'trial_return', $6)
       RETURNING id`,
      [c.customer_id, c.deviceBranchId ?? c.branch_id, dueDate, contractId, c.deviceId, serviceBranchId],
    );
    const taskId = Number(inserted[0].id);
    await persistOpenTaskSnapshots(pgClient, taskId, c.customer_id, contractId, c.deviceId);

    await pgClient.query('COMMIT');
    res.json({ success: true, contractId, taskId, dueDate });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    console.error('[contracts] trial retrieval failed:', err);
    res.status(500).json({ error: 'فشل إنشاء مهمة سحب جهاز التجربة', detail: err?.message });
  } finally {
    pgClient.release();
  }
});

// POST /api/contracts/:id/cancel — إلغاء عقد نشِط غير مستوفى المبالغ.
// عملية صريحة لأن PUT يرفض تعديل غير المسوّدة. الأثر: إبطال الذمم/الأقساط +
// ضبط أجهزة العقد إلى contract_cancelled (تُسقطها من الصيانة الدورية) + إلغاء
// مهامها الدورية المفتوحة. كفالة العقد تُلغى بلا شرط عبر trigger على الجدول.
// والجهاز الموجود لدى الزبون تُفتح له مهمة سحب تعيده إلى الشركة.
router.post('/:id/cancel', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'غير مصرح' });
  const authContext = await getOrBuildAuthContext(req as any);
  const contractId = Number(req.params.id);
  if (!Number.isInteger(contractId) || contractId <= 0) {
    return res.status(400).json({ error: 'id غير صالح' });
  }
  // reasonCode: قيمة من قائمة contract_cancellation_reasons (المصدر المفضّل)؛
  // reason نصّ حرّ للتوافق الخلفي. المخزَّن في cancellation_reason = الكود إن وُجد.
  const reasonCode = typeof req.body?.reasonCode === 'string' ? req.body.reasonCode.trim() : '';
  const reasonText = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  const reason = reasonCode || reasonText;

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');
    // Labels the move to contract_cancelled in the device log (498).
    await labelDeviceChange(pgClient, 'contract_cancelled', reasonText || reasonCode);
    const { rows: cur } = await pgClient.query(
      `SELECT id, status, branch_id, customer_id, final_price, created_at,
              -- The remainder is voided on whoever pays it now (possession transfer, 500).
              COALESCE(payer_client_id, customer_id) AS payer_id,
              sale_subtype AS "saleSubtype",
              COALESCE((SELECT SUM(amount_syp) FROM contract_installments WHERE contract_id = contracts.id), 0) AS installments_total,
              COALESCE((SELECT SUM(remaining_balance) FROM contract_installments WHERE contract_id = contracts.id AND remaining_balance > 0), 0) AS installments_remaining,
              COALESCE((SELECT SUM(CASE WHEN entry_type = 'refund' THEN -amount_syp ELSE amount_syp END)
                          FROM contract_payment_entries
                         WHERE contract_id = contracts.id AND installment_id IS NULL), 0) AS signing_paid
         FROM contracts WHERE id = $1 FOR UPDATE`,
      [contractId],
    );
    if (!cur[0]) { await pgClient.query('ROLLBACK'); return res.status(404).json({ error: 'العقد غير موجود' }); }
    const c = cur[0];

    const access = authorize(authContext, { permission: 'contracts.close', branchId: c.branch_id });
    if (!access.allowed) { await pgClient.query('ROLLBACK'); return res.status(403).json({ error: 'غير مسموح' }); }

    if (c.status !== 'active') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({ error: `لا يمكن إلغاء عقد بحالة «${contractStatusLabel(c.status)}». الإلغاء متاح للعقود النشطة فقط.` });
    }

    // بوّابة: الإلغاء متاح فقط لعقد لم تُستوفَ مبالغه بالكامل. المتبقّي =
    // متبقّي دفعة التوقيع + متبقّي الأقساط. المستوفى كلياً لا يُلغى من هنا.
    //
    // عقد التجربة مستثنى: قيمته صفر بحكم النموذج، فالبوّابة كانت تقرأه
    // "مستوفى بالكامل" وتحبسه بلا مخرج — وهي النهاية الطبيعية والمتوقعة له.
    const isTrial = isTrialContract(c.saleSubtype);
    const outstanding =
      (Number(c.final_price) - Number(c.installments_total) - Number(c.signing_paid))
      + Number(c.installments_remaining);
    if (!isTrial && outstanding <= 0) {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({ error: 'لا يمكن إلغاء عقد مستوفى المبالغ بالكامل.' });
    }

    const userId = (authContext as any).userId ?? null;

    // 1) status → cancelled.
    await pgClient.query(
      `UPDATE contracts
          SET status = 'cancelled', cancellation_reason = NULLIF($2, ''), cancelled_at = NOW(), cancelled_by = $3
        WHERE id = $1`,
      [contractId, reason, userId],
    );

    // 2) إلغاء مهام تسديد الذمم المفتوحة للعقد + زياراتها غير المنتهية.
    const { rows: cancelledTasks } = await pgClient.query(
      `UPDATE open_tasks
          SET status = 'cancelled',
              cancellation_reason = COALESCE(NULLIF($2, ''), cancellation_reason, 'إلغاء العقد'),
              updated_at = NOW()
        WHERE task_type = 'installment_collection' AND contract_id = $1
          AND status NOT IN ('completed', 'cancelled')
        RETURNING id`,
      [contractId, reason],
    );
    // 2ب) مهام مسار الجهاز المفتوحة (توصيل/تركيب/تشغيل) تُلغى أيضاً — لا
    //     يُسلَّم ولا يُركَّب ولا يُشغَّل جهاز على عقد ملغى. بقاء مهمة تركيب أو
    //     تشغيل مفتوحة كان يسمح لاحقاً بإعادة الجهاز إلى مسار الصيانة.
    const { rows: cancelledDelivery } = await pgClient.query(
      `UPDATE open_tasks
          SET status = 'cancelled',
              cancellation_reason = COALESCE(NULLIF($2, ''), cancellation_reason, 'إلغاء العقد'),
              updated_at = NOW()
        WHERE task_type IN ('device_delivery', 'device_installation', 'device_activation')
          AND (contract_id = $1
               OR device_id IN (SELECT id FROM installed_devices WHERE contract_id = $1))
          AND status NOT IN ('completed', 'closed', 'cancelled')
        RETURNING id`,
      [contractId, reason],
    );
    cancelledTasks.push(...cancelledDelivery);

    const cancelledTaskIds = cancelledTasks.map((r: any) => Number(r.id));
    if (cancelledTaskIds.length > 0) {
      await pgClient.query(
        `UPDATE visit_tasks SET status = 'cancelled', updated_at = NOW()
          WHERE source_open_task_id = ANY($1::int[]) AND status NOT IN ('completed', 'cancelled')`,
        [cancelledTaskIds],
      );
    }

    // 3) إبطال المتبقّي مالياً (discount) بتاريخ كل التزام حتى يصبح المستحق والقادم = 0.
    //    مشروط بكون العقد قد ولّد استحقاقاً أصلاً: سجل الحركات يقتصر على
    //    definitive، فخصمٌ على عقد تجربة كان ينشئ رصيداً دائناً وهمياً بقيمة
    //    العقد لزبون لم يدفع شيئاً (صُحّح أثره الماضي في هجرة 458).
    if (c.customer_id && !isTrial) {
      const signingRemaining = Number(c.final_price) - Number(c.installments_total) - Number(c.signing_paid);
      if (signingRemaining > 0) {
        await recordMovement(pgClient, {
          clientId: Number(c.payer_id), occurredAt: c.created_at, kind: 'discount', amountSyp: signingRemaining,
          sourceType: 'contract', sourceId: contractId, sourceRefId: contractId, contractId,
          description: 'إبطال متبقّي قيمة العقد عند الإلغاء', occurredBranchId: c.branch_id ?? null,
          recordedBy: userId, notes: reason || null,
        });
      }
      const { rows: openInstallments } = await pgClient.query(
        `SELECT id, due_date, remaining_balance FROM contract_installments
          WHERE contract_id = $1 AND remaining_balance > 0`,
        [contractId],
      );
      for (const inst of openInstallments) {
        await recordMovement(pgClient, {
          clientId: Number(c.payer_id), occurredAt: inst.due_date, kind: 'discount', amountSyp: Number(inst.remaining_balance),
          sourceType: 'contract_installment', sourceId: contractId, sourceRefId: Number(inst.id), contractId,
          description: 'إبطال قسط عند إلغاء العقد', occurredBranchId: c.branch_id ?? null,
          recordedBy: userId, notes: reason || null,
        });
      }
    }

    // 4) أثر الجهاز: لكل جهاز مرتبط بالعقد لم يصل حالة نهائية، ألغِ مهامه
    // الدورية المفتوحة (يرمي إن كانت مهمة قيد التنفيذ) ثم اضبط حالته إلى
    // contract_cancelled فيسقط من كل مسارات توليد/تسجيل الصيانة (تحرس على active).
    // trigger الكفالة على الجدول يُلغي كفالة العقد بلا شرط عند تحوّل الحالة.
    // `retrieved` حالة نهائية أيضاً ودالّة على أن الجهاز عاد فعلاً بالسحب؛
    // الكتابة فوقها بـ contract_cancelled تمحو هذا الدليل، وهو المسار الطبيعي
    // لعقد التجربة (سحب ثم إلغاء).
    //
    // 5) A device still at the customer goes back to the company: the cancel
    // opens a retrieval for it (04a cancellation matrix), like a trial's return.
    const { rows: contractDevices } = await pgClient.query(
      `SELECT id, status, branch_id, customer_id FROM installed_devices
        WHERE contract_id = $1 AND status NOT IN ('contract_cancelled', 'retrieved')
        FOR UPDATE`,
      [contractId],
    );
    let cancelledPeriodicTasks = 0;
    const returnRetrievalTaskIds: number[] = [];
    for (const dev of contractDevices) {
      const deviceId = Number(dev.id);
      const ids = await cancelUpcomingPeriodicMaintenanceForContractCancel(pgClient, {
        installedDeviceId: deviceId,
        performedByUserId: userId,
      });
      cancelledPeriodicTasks += ids.length;
      await pgClient.query(
        `UPDATE installed_devices SET status = 'contract_cancelled', updated_at = NOW() WHERE id = $1`,
        [deviceId],
      );
      const holderId = Number(dev.customer_id ?? c.customer_id);
      const branchId = Number(dev.branch_id ?? c.branch_id);
      if (isDeviceAtCustomer(dev.status) && holderId > 0 && branchId > 0) {
        const taskId = await openContractCancelReturnRetrieval(
          pgClient,
          { contractId, deviceId, clientId: holderId, branchId },
          persistOpenTaskSnapshots,
        );
        if (taskId != null) returnRetrievalTaskIds.push(taskId);
      }
    }

    await pgClient.query('COMMIT');
    res.json({
      success: true, contractId, status: 'cancelled',
      cancelledCollectionTasks: cancelledTaskIds.length - cancelledDelivery.length,
      // توصيل + تركيب + تشغيل (الاسم محفوظ للتوافق مع المستهلكين).
      cancelledDeliveryTasks: cancelledDelivery.length,
      cancelledPeriodicTasks, affectedDevices: contractDevices.length,
      // The retrieval tasks that return the customer's devices to the company.
      returnRetrievalTaskIds,
    });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    if (err instanceof PeriodicMaintenanceTransferError) {
      return res.status(409).json({ error: err.message });
    }
    console.error('[contracts] cancel failed:', err);
    res.status(500).json({ error: 'فشل إلغاء العقد', detail: err?.message });
  } finally {
    pgClient.release();
  }
});

// reject uses requireAuth only (no requirePermission middleware); the
// contracts.close check happens below against the contract's own branch,
// matching the approve route's gating (contracts.approve retired in migr 299).
router.post('/:id/reject', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'غير مصرح' });
  // Same as /approve: this route bypasses requirePermission, so build the
  // auth context manually before calling authorize().
  const authContext = await getOrBuildAuthContext(req as any);
  const contractId = Number(req.params.id);
  if (!Number.isInteger(contractId) || contractId <= 0) {
    return res.status(400).json({ error: 'id غير صالح' });
  }

  const pgClient = await pool.connect();
  try {
    await pgClient.query('BEGIN');

    const { rows: cur } = await pgClient.query(
      `SELECT id, status, branch_id FROM contracts WHERE id = $1 FOR UPDATE`,
      [contractId],
    );
    if (!cur[0]) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ error: 'العقد غير موجود' });
    }
    const c = cur[0];

    const closeAccess = authorize(authContext, { permission: 'contracts.close', branchId: c.branch_id });
    if (!closeAccess.allowed) {
      await pgClient.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مسموح — يتطلب contracts.close' });
    }

    if (c.status !== 'draft') {
      await pgClient.query('ROLLBACK');
      return res.status(409).json({
        error: `لا يمكن رفض عقد بحالة «${contractStatusLabel(c.status)}». الرفض متاح فقط للعقود بحالة «${contractStatusLabel('draft')}».`,
      });
    }

    const reason = (req.body?.reason ?? '').toString().trim() || null;

    await pgClient.query(
      `UPDATE contracts
         SET status = 'discarded',
             invoice_notes = COALESCE(invoice_notes, '') ||
               CASE WHEN $1::text IS NULL THEN '' ELSE E'\n[rejected] ' || $1::text END
       WHERE id = $2`,
      [reason, contractId],
    );

    await pgClient.query('COMMIT');
    res.json({ success: true, contractId, status: 'discarded' });
  } catch (err: any) {
    await pgClient.query('ROLLBACK');
    console.error('[contracts] reject failed:', err);
    res.status(500).json({ error: 'فشل رفض العقد', detail: err?.message });
  } finally {
    pgClient.release();
  }
});

export default router;
