import { offerPriceFromDbFields, sameStoredAcceptedTerms, validateStoredOrNewOfferPrice } from './deviceOfferPricing.js';
import { issueTaskResultReceipt } from './resultReceipts.js';
// ============================================================
// visitTaskResultReflection.ts
// ============================================================
// Unified service that writes a visit_task result and reflects its
// effect onto the parent open_task. Per the device-demo constitution:
//
//   docs/constitution/features/tasks/device-demo.md
//
// Public entry point for device_demo:
//   applyDeviceDemoResult(db, visitTaskId, body, performedByUserId)
//
// Responsibilities (in order, inside a single transaction):
//   1. Load and validate the visit_task / field_visit / open_task.
//   2. Write the visit_task_results row.
//   3. Write the visit_task_device_demo_results side table.
//   4. Write per-offer rows to customer_pre_offers (offer_presented only).
//   5. Update visit_tasks.status.
//   6. Reflect onto open_task.status + expected_date.
//   7. Call checkAndCompleteVisit() to advance the visit if guards pass.
//
// Contract creation + cascading delivery/installation/activation are
// flagged on the return value (`cascadeHints`) and handled by the
// caller in a follow-up pass — keeping this service focused on result
// reflection.
// ============================================================

import { captureDeviceStage, writeDeviceStageJournal } from './deviceStageJournal.js';
import { ensureMaintenanceSnapshot, writeMaintenanceJournal } from './maintenanceAttemptJournal.js';
import type { PoolClient } from 'pg';
import { recordFieldTransferFinances } from './devicePossessionTransfer.js';
import { evaluateMembraneEfficiency, membraneEfficiencyIssueMessage } from '@golden-crm/shared';
import pool from '../db.js';
import { getGoldenWarrantyDeliveryResultIssue } from './openTaskLinkagePolicy.js';
import { checkAndCompleteVisit } from './visitCompletion.js';
import {
  getRateOn,
  getRoundingUnit,
  getVisitCollectionDay,
  loadInstallmentUsdStates,
  planUsdCollection,
  recordFxDifference,
  type InstallmentUsdState,
  type UsdCollectionPlan,
} from './fxRates.js';
import {
  recordContractPaymentMovement,
  recordGoldenWarrantyPaymentMovement,
  recordMovement,
  syncGoldenWarrantyMovements,
} from './financialMovements.js';
import {
  createInstallmentCollectionTask,
  createInstallmentCollectionTasksForWarranty,
  type InstallmentKind,
} from './installmentCollectionTasks.js';
import { findUnavailableDeviceModelsForNewCommercialUse } from './catalogActiveStateService.js';
import {
  assertCanRecordSuccessfulDeviceTaskResult,
  deviceStatusLabel,
  DISCONNECTABLE_DEVICE_STATUSES,
  retrievableDeviceStatuses,
  TASK_FIXED_RETRIEVAL_PURPOSES,
} from './deviceTaskEligibilityGuard.js';
import { isInstallationGeoLevel, INSTALLATION_GEO_LEVEL_ERROR } from '../lib/installationGeoLevel.js';
import {
  assertActiveGoldenWarrantyCardLinks,
  cancelGoldenWarrantyCardLinks,
  deliverGoldenWarrantyCardLinks,
} from './goldenWarrantyCardDelivery.js';
import {
  cancelOpenPeriodicMaintenanceForDisconnection,
  cancelUpcomingPeriodicMaintenanceForTransfer,
  generateFirstPeriodicMaintenanceTask,
  recordIncompletePeriodicSource,
  PeriodicMaintenanceTransferError,
  type PeriodicMaintenanceGenerationResult,
} from './periodicMaintenanceTasks.js';

export type DeviceDemoFinalDecision =
  | 'offer_presented'
  | 'device_sold'
  | 'rescheduled'
  | 'cancelled';

export type DeviceDeliveryFinalDecision =
  | 'delivered_successfully'
  | 'rescheduled'
  | 'delivery_failed'
  // Legacy values accepted for backward compatibility.
  | 'customer_not_available'
  | 'wrong_address'
  | 'refused_delivery';

export type DeviceInstallationFinalDecision =
  | 'installed_successfully'
  | 'installation_incomplete'
  | 'refused_installation';

export type DeviceActivationFinalDecision =
  | 'activated_successfully'
  | 'activation_failed'
  | 'device_issue';

export type DeviceCheckupFinalDecision =
  | 'checked_successfully'
  | 'reschedule'
  | 'customer_refused_checkup';

export type DeviceRetrievalFinalDecision =
  | 'retrieved_successfully'
  | 'reschedule'
  | 'customer_refused_retrieval';

export type DeviceReturnFinalDecision =
  | 'returned_successfully'
  | 'reschedule'
  | 'customer_refused_return';

export type DeviceTransferFinalDecision =
  | 'transferred_successfully'
  | 'reschedule'
  | 'customer_refused_transfer';

export type GiftDeliveryFinalDecision =
  | 'delivered_successfully'
  | 'refused_gift'
  | 'rescheduled';

export function giftDeliveryDecisionTransition(decision: GiftDeliveryFinalDecision): {
  giftStatus: 'delivered' | 'refused' | 'delivery_task_created';
  openTaskStatus: 'completed' | 'cancelled' | 'needs_follow_up';
} {
  if (decision === 'delivered_successfully') {
    return { giftStatus: 'delivered', openTaskStatus: 'completed' };
  }
  if (decision === 'refused_gift') {
    return { giftStatus: 'refused', openTaskStatus: 'cancelled' };
  }
  return { giftStatus: 'delivery_task_created', openTaskStatus: 'needs_follow_up' };
}

export type DeviceDisconnectionFinalDecision =
  | 'disconnected_successfully'
  | 'rescheduled'
  | 'disconnection_failed'
  // Legacy values accepted for backward compatibility.
  | 'not_disconnected'
  | 'customer_refused_disconnection'
  | 'requires_retrieval'
  | 'unsafe_to_disconnect';

export type InstallmentCollectionFinalDecision =
  | 'paid_full'
  | 'paid_partial'
  | 'rescheduled'
  | 'refused_to_pay';

export type CustomerResponse = 'accepted' | 'rejected' | 'extension_requested';

export interface OfferInput {
  device_model_id: number;
  offer_type: 'cash' | 'installment';
  quantity: number;
  total_amount: number;
  currency: string;
  first_payment_amount?: number | null;
  installment_months?: number | null;
  discount_percentage?: number | null;
  applied_device_discount_id?: number | null;
  closed_by_employee_id?: number | null;
  customer_response: CustomerResponse;
  /** Free-text refusal reason. Required when customer_response='rejected'. */
  no_closing_reason?: string | null;
  /** device_demo_reschedule_reasons id, when customer_response='extension_requested'. */
  extension_reason_id?: number | null;
  sale_reference_number?: string | null;
  source_customer_pre_offer_id?: number | string | null;
  /**
   * Existing open_task_pre_offers.id when the offer was loaded from the task.
   * Used as the primary UPDATE key so result recording mutates the existing
   * row instead of inserting a duplicate when source_customer_pre_offer_id
   * is NULL (e.g. offers authored manually in DeviceOfferModal pre migration).
   */
  open_task_pre_offer_id?: number | string | null;
}

export interface DeviceDemoResultBody {
  final_decision: DeviceDemoFinalDecision;
  closing_notes?: string | null;
  closed_by_employee_id?: number | null;

  // offer_presented
  offers?: OfferInput[];

  // device_sold
  sold_device_model_id?: number;
  offer_type?: 'cash' | 'installment';
  offer_amount?: number;
  installment_months?: number | null;
  discount_percentage?: number | null;
  sale_reference_number?: string | null;

  // rescheduled
  expected_date?: string | null;
  expected_time?: string | null;

  // rescheduled + cancelled
  reason_code_id?: number | null;
}

export interface CascadeHints {
  /** Caller should create a contract for this accepted offer. */
  createContractFor?: {
    deviceModelId: number;
    offerType: 'cash' | 'installment';
    totalAmount: number;
    firstPaymentAmount?: number | null;
    installmentMonths?: number | null;
    discountPercentage?: number | null;
    closedByEmployeeId: number | null;
    saleReferenceNumber: string | null;
    /** customer_pre_offers.id when from offer_presented, NULL when from device_sold. */
    sourceCustomerPreOfferId: number | null;
  } | null;
}

export interface ReflectionResult {
  visitTaskResultId: number;
  deviceDemoResultId: number;
  openTaskNewStatus: string;
  openTaskExpectedDate: string | null;
  visitCompleted: boolean;
  cascadeHints: CascadeHints;
}

export interface DeviceDeliveryResultBody {
  final_decision: DeviceDeliveryFinalDecision;
  reason_code?: string | null;
  closing_notes?: string | null;
  serial_number?: string | null;
  device_model_id?: number | null;
  delivery_address?: string | null;
  delivery_geo_unit_id?: number | null;
  delivery_address_text?: string | null;
  actual_delivery_date?: string | null;
  delivered_by_employee_id?: number | null;
  customer_acknowledged?: boolean | null;
  delivery_condition?: 'perfect' | 'minor_damage' | 'missing_accessories' | null;
  delivery_photos?: unknown[] | null;
  delivery_lat?: number | null;
  delivery_lng?: number | null;
  notes?: string | null;
  expected_date?: string | null;
  expected_time?: string | null;
  reschedule_reason_id?: number | string | null;
  failure_reason_id?: number | string | null;
  after_delivery_action?: 'none' | 'create_installation_task' | null;
  installation_address_same_as_delivery?: boolean | null;
  installation_address?: string | null;
  installation_geo_unit_id?: number | null;
  installation_address_text?: string | null;
  installation_lat?: number | null;
  installation_lng?: number | null;
  installation_required_date?: string | null;
  update_device_main_address?: boolean | null;
  new_installation_geo_unit_id?: number | null;
  new_installation_address_text?: string | null;
  new_installation_lat?: number | null;
  new_installation_lng?: number | null;
}

export interface DeviceDeliveryReflectionResult {
  visitTaskResultId: number;
  deviceDeliveryResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'delivered' | 'pending_delivery';
  createdInstallationTaskId: number | null;
  visitCompleted: boolean;
}

export interface DeviceInstallationPartInput {
  source: 'customer_stock' | 'company_stock' | 'external_or_manual';
  placement_state: 'installed' | 'customer_stock';
  spare_part_id?: number | null;
  part_name?: string | null;
  part_code?: string | null;
  maintenance_type?: string | null;
  quantity?: number | null;
  unit_price?: number | null;
  customer_stock_origin?: string | null;
  notes?: string | null;
}

export interface DeviceInstallationResultBody {
  final_decision: DeviceInstallationFinalDecision;
  closing_notes?: string | null;
  notes?: string | null;
  installation_incomplete_reason_id?: number | null;
  installation_refusal_reason_id?: number | null;
  expected_date?: string | null;
  activation_due_date?: string | null;
  final_installation_geo_unit_id?: number | null;
  final_installation_address_text?: string | null;
  final_installation_lat?: number | null;
  final_installation_lng?: number | null;
  customer_acknowledged?: boolean | null;
  receiver_name?: string | null;
  receiver_signature?: string | null;
  parts?: DeviceInstallationPartInput[] | null;
  installation_payment?: unknown;
}

export interface DeviceInstallationReflectionResult {
  visitTaskResultId: number;
  deviceInstallationResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'installed' | 'delivered';
  createdActivationTaskId: number | null;
  visitCompleted: boolean;
}

export interface DeviceActivationResultBody {
  final_decision: DeviceActivationFinalDecision;
  closing_notes?: string | null;
  notes?: string | null;
  reason_code?: string | null;
  expected_date?: string | null;
  expected_time?: string | null;
  // Integrated technical health reading (constitution 01i) — replaces the old
  // ad-hoc tds/pump/membrane/uv fields. Written to device_technical_states.
  technical_state?: Record<string, unknown> | null;
  customer_trained?: boolean | null;
  training_notes?: string | null;
  activation_photos?: unknown[] | null;
  activated_by_employee_id?: number | null;
}

export interface DeviceActivationReflectionResult {
  visitTaskResultId: number;
  deviceActivationResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up';
  deviceNewStatus: 'active' | 'installed';
  firstPeriodicMaintenanceTask: PeriodicMaintenanceGenerationResult | null;
  visitCompleted: boolean;
}

export interface DeviceCheckupResultBody {
  final_decision: DeviceCheckupFinalDecision;
  technical_state?: Record<string, unknown> | null;
  technical_notes?: string | null;
  refusal_reason_id?: number | null;
  reschedule_reason_id?: number | null;
  expected_date?: string | null;
  expected_time?: string | null;
  closing_notes?: string | null;
  notes?: string | null;
}

export interface DeviceCheckupReflectionResult {
  visitTaskResultId: number;
  deviceCheckupResultId: number;
  technicalStateId: number | null;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  visitCompleted: boolean;
}

export interface DeviceRetrievalResultBody {
  final_decision: DeviceRetrievalFinalDecision;
  retrieval_purpose?: 'maintenance' | 'replacement' | 'trial_return' | 'contract_cancel_return' | null;
  service_branch_id?: number | null;
  refusal_reason_id?: number | null;
  reschedule_reason_id?: number | null;
  expected_date?: string | null;
  expected_time?: string | null;
  customer_acknowledged?: boolean | null;
  technical_notes?: string | null;
  closing_notes?: string | null;
  notes?: string | null;
}

export interface DeviceRetrievalReflectionResult {
  visitTaskResultId: number;
  deviceRetrievalResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'in_workshop' | 'retrieved' | 'unchanged';
  cancelledOpenTaskIds: number[];
  visitCompleted: boolean;
}

export interface DeviceReturnResultBody {
  final_decision: DeviceReturnFinalDecision;
  refusal_reason_id?: number | null;
  reschedule_reason_id?: number | null;
  expected_date?: string | null;
  expected_time?: string | null;
  actual_return_date?: string | null;
  customer_acknowledged?: boolean | null;
  technical_notes?: string | null;
  closing_notes?: string | null;
  notes?: string | null;
}

export interface DeviceReturnReflectionResult {
  visitTaskResultId: number;
  deviceReturnResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'delivered' | 'unchanged';
  visitCompleted: boolean;
}

export interface DeviceTransferResultBody {
  final_decision: DeviceTransferFinalDecision;
  transfer_kind?: 'same_customer_new_address' | 'another_customer' | null;
  target_client_id?: number | null;
  planned_geo_unit_id?: number | null;
  planned_address_text?: string | null;
  planned_lat?: number | null;
  planned_lng?: number | null;
  refusal_reason_id?: number | null;
  reschedule_reason_id?: number | null;
  expected_date?: string | null;
  expected_time?: string | null;
  customer_acknowledged?: boolean | null;
  target_customer_acknowledged?: boolean | null;
  technical_notes?: string | null;
  closing_notes?: string | null;
  notes?: string | null;
}

export interface DeviceTransferReflectionResult {
  visitTaskResultId: number;
  deviceTransferResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'delivered' | 'unchanged';
  ownershipTransferred: boolean;
  cancelledPeriodicTaskIds: number[];
  visitCompleted: boolean;
}

export interface DeviceDisconnectionResultBody {
  final_decision: DeviceDisconnectionFinalDecision;
  closing_notes?: string | null;
  notes?: string | null;
  reason_code?: string | null;
  expected_date?: string | null;
  expected_time?: string | null;
  reschedule_reason_id?: number | string | null;
  failure_reason_id?: number | string | null;
  device_left_on_site?: boolean | null;
  water_disconnected?: boolean | null;
  electricity_disconnected?: boolean | null;
  accessories_removed?: boolean | null;
  customer_acknowledged?: boolean | null;
  requires_retrieval_task?: boolean | null;
  retrieval_reason?: string | null;
  disconnected_by_employee_id?: number | null;
  technical_notes?: string | null;
}

export interface DeviceDisconnectionReflectionResult {
  visitTaskResultId: number;
  deviceDisconnectionResultId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'out_of_service' | 'unchanged';
  visitCompleted: boolean;
}

// جزء دفع واحد ضمن تسديد ذمة — يد/حوالة/مقايضة، بالليرة أو الدولار بسعر صرف.
// (نموذج العقد بدون تقسيط؛ نفس بنية PaymentEntriesList في الواجهة.)
export interface CollectionPaymentPart {
  paymentCategory?: 'hand' | 'transfer' | 'barter';
  method: 'hand' | 'transfer' | 'barter' | ContractCollectionPaymentMethod;
  amountValue: number | string;
  currency?: 'syp' | 'usd';
  exchangeRate?: number | string | null;
  transferCompanyId?: number | string | null;
  referenceNumber?: string | null;
  barterDescription?: string | null;
}

export type ContractCollectionPaymentMethod =
  | 'cash'
  | 'sham_cash'
  | 'syriatel_cash'
  | 'mtn_cash'
  | 'alharam'
  | 'bank_transfer'
  | 'barter';

export interface InstallmentCollectionResultBody {
  final_decision: InstallmentCollectionFinalDecision;
  closing_notes?: string | null;
  // دفعات متعددة (المسار الموحّد). إن وُجدت تُعتمد بدل paid_amount_syp المفرد.
  payment_parts?: CollectionPaymentPart[] | null;
  paid_amount_syp?: number | string | null;
  payment_method?: string | null;
  payment_reference?: string | null;
  received_by_employee_id?: number | null;
  partial_payment_reason_id?: number | null;
  reschedule_reason_id?: number | null;
  refusal_reason_id?: number | null;
  next_expected_date?: string | null;
  next_priority?: 'high' | 'medium' | 'low' | null;
}

export interface InstallmentCollectionReflectionResult {
  visitTaskResultId: number;
  installmentCollectionResultId: number;
  openTaskNewStatus: 'completed' | 'cancelled';
  paymentEntryId: number | null;
  createdFollowupTaskId: number | null;
  remainingAfterSyp: number;
  visitCompleted: boolean;
}

// قيمة جزء الدفع بالليرة: المقايضة = قيمتها مباشرة، الدولار = القيمة × سعر الصرف.
function collectionPartSyp(p: CollectionPaymentPart): number {
  const v = Number(p.amountValue) || 0;
  if (p.method === 'barter') return v;
  if (p.currency === 'usd') return v * (Number(p.exchangeRate) || 0);
  return v;
}

const transferCollectionPaymentMethods = new Set<ContractCollectionPaymentMethod>([
  'sham_cash',
  'syriatel_cash',
  'mtn_cash',
  'alharam',
  'bank_transfer',
]);

export function normalizeCollectionPaymentPart(part: CollectionPaymentPart): CollectionPaymentPart & {
  paymentCategory: 'hand' | 'transfer' | 'barter';
  method: ContractCollectionPaymentMethod;
} {
  const rawMethod = optionalText(part.method);
  const paymentCategory = part.paymentCategory
    ?? (rawMethod === 'hand' || rawMethod === 'transfer' || rawMethod === 'barter'
      ? rawMethod
      : rawMethod === 'cash'
        ? 'hand'
        : transferCollectionPaymentMethods.has(rawMethod as ContractCollectionPaymentMethod)
          ? 'transfer'
          : null);

  if (!paymentCategory) {
    throw new ResultValidationError('نوع جزء الدفع غير صالح');
  }

  let method: ContractCollectionPaymentMethod;
  if (paymentCategory === 'hand') {
    if (rawMethod !== 'hand' && rawMethod !== 'cash') {
      throw new ResultValidationError('أداة الدفع النقدي غير صالحة');
    }
    method = 'cash';
  } else if (paymentCategory === 'barter') {
    if (rawMethod !== 'barter') {
      throw new ResultValidationError('أداة المقايضة غير صالحة');
    }
    method = 'barter';
  } else {
    if (!transferCollectionPaymentMethods.has(rawMethod as ContractCollectionPaymentMethod)) {
      throw new ResultValidationError('أداة الحوالة مطلوبة ويجب اختيارها من القائمة المعتمدة');
    }
    method = rawMethod as ContractCollectionPaymentMethod;
  }

  return { ...part, paymentCategory, method };
}

function round2Ref(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

class ResultValidationError extends Error {
  constructor(msg: string, readonly status = 400) {
    super(msg);
    this.name = 'ResultValidationError';
  }
}

// ────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────

function isPositiveNumber(v: any): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isPositiveInteger(v: any): boolean {
  return Number.isInteger(Number(v)) && Number(v) > 0;
}

export function normalizePositiveDbId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (!/^[1-9]\d*$/.test(normalized)) return null;
    const parsed = Number(normalized);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export function normalizeDeviceDemoOfferLinkIds(
  offer: Pick<OfferInput, 'open_task_pre_offer_id' | 'source_customer_pre_offer_id'>,
): {
  openTaskPreOfferId: number | null;
  sourceCustomerPreOfferId: number | null;
} {
  const rawOpenTaskPreOfferId = offer.open_task_pre_offer_id;
  const rawSourceCustomerPreOfferId = offer.source_customer_pre_offer_id;
  const openTaskPreOfferId = normalizePositiveDbId(rawOpenTaskPreOfferId);
  const sourceCustomerPreOfferId = normalizePositiveDbId(rawSourceCustomerPreOfferId);

  if (rawOpenTaskPreOfferId != null && openTaskPreOfferId == null) {
    throw new ResultValidationError('open_task_pre_offer_id غير صالح');
  }
  if (rawSourceCustomerPreOfferId != null && sourceCustomerPreOfferId == null) {
    throw new ResultValidationError('source_customer_pre_offer_id غير صالح');
  }

  return { openTaskPreOfferId, sourceCustomerPreOfferId };
}

export function resolveStoredDeviceDemoOfferSourceId(
  storedSourceCustomerPreOfferId: unknown,
  suppliedSourceCustomerPreOfferId: number | null,
): number | null {
  const storedSourceId = normalizePositiveDbId(storedSourceCustomerPreOfferId);
  if (storedSourceCustomerPreOfferId != null && storedSourceId == null) {
    throw new ResultValidationError('معرف العرض المرتبط المستعاد غير صالح');
  }
  if (
    suppliedSourceCustomerPreOfferId != null
    && suppliedSourceCustomerPreOfferId !== storedSourceId
  ) {
    throw new ResultValidationError('هوية العرض المسبق لا تطابق رابط عرض الزبون المحفوظ');
  }
  return storedSourceId;
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalDate(value: unknown): string | null {
  const text = optionalText(value);
  return text ? text.slice(0, 10) : null;
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizePriority(value: unknown): 'high' | 'medium' | 'low' | null {
  return value === 'high' || value === 'medium' || value === 'low' ? value : null;
}

function hasAnyReading(reading: unknown): reading is Record<string, unknown> {
  if (!reading || typeof reading !== 'object') return false;
  return Object.values(reading).some((value) => value !== null && value !== undefined && value !== '');
}

async function assertSystemListCategory(
  db: Pick<PoolClient, 'query'>,
  id: unknown,
  category: string,
  label: string,
): Promise<number> {
  const parsed = Number(id);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ResultValidationError(`${label} مطلوب`);
  }
  const { rows } = await db.query(
    `SELECT id
       FROM system_lists
      WHERE id = $1
        AND category = $2
        AND is_active = TRUE
      LIMIT 1`,
    [parsed, category],
  );
  if (rows.length === 0) {
    throw new ResultValidationError(`${label} غير صالح`);
  }
  return parsed;
}

// camelCase reading key → device_technical_states column (constitution 01i).
async function assertSystemListValue(
  db: Pick<PoolClient, 'query'>,
  value: unknown,
  category: string,
  label: string,
): Promise<string> {
  const parsed = typeof value === 'string' ? value.trim() : '';
  if (!parsed) {
    throw new ResultValidationError(`${label} مطلوب`);
  }
  const { rows } = await db.query(
    `SELECT value
       FROM system_lists
      WHERE category = $1
        AND value = $2
        AND is_active = TRUE
      LIMIT 1`,
    [category, parsed],
  );
  if (rows.length === 0) {
    throw new ResultValidationError(`${label} غير صالح`);
  }
  return parsed;
}

export const TECH_STATE_COLUMN_MAP: Record<string, string> = {
  waterSourceType: 'water_source_type', waterSourceTds: 'water_source_tds',
  waterPressure: 'water_pressure', hasPressureRegulator: 'has_pressure_regulator',
  tapTdsBefore: 'tap_tds_before', pumpPressure: 'pump_pressure',
  membraneOutputTds: 'membrane_output_tds', membraneInputTds: 'membrane_input_tds',
  membraneFlow: 'membrane_flow', flowCupSize: 'flow_cup_size',
  sterilizationTransformer: 'sterilization_transformer', uvLamp: 'uv_lamp',
  sterilizationSleeve: 'sterilization_sleeve', highPressureTds: 'high_pressure_tds',
  lowPressureSwitch: 'low_pressure_switch', tankTds: 'tank_tds',
  valveType: 'valve_type', pumpTransformer: 'pump_transformer',
  hasFifthTap: 'has_fifth_tap', deviceConnection: 'device_connection',
  additionalNotes: 'additional_notes',
};

// Append a device-keyed technical health reading. No-op when no measurement was
// recorded. Enforces device + task linkage via the table's NOT VALID checks.
// Exported for reuse by other field-task result paths (e.g. golden warranty
// offer, constitution 01i §2 — any field task is a valid source task).
export async function insertTechnicalState(
  db: Pick<PoolClient, 'query'>,
  args: {
    installedDeviceId: number;
    openTaskId: number;
    contractId: number | null;
    taskTypeSnapshot: string;
    phase: 'pre' | 'post' | 'diagnostic' | 'baseline';
    recordedBy: number | null;
    reading: Record<string, unknown> | null;
  },
): Promise<number | null> {
  const reading = args.reading;
  if (!reading || typeof reading !== 'object') return null;
  const hasAny = Object.values(reading).some((v) => v !== null && v !== undefined && v !== '');
  if (!hasAny) return null;

  const membrane = evaluateMembraneEfficiency(reading.membraneInputTds, reading.membraneOutputTds);
  if (membrane.status === 'invalid') {
    throw new ResultValidationError(membraneEfficiencyIssueMessage(membrane.issue));
  }

  const cols = ['installed_device_id', 'open_task_id', 'contract_id', 'task_type_snapshot', 'phase', 'recorded_by'];
  const vals: unknown[] = [args.installedDeviceId, args.openTaskId, args.contractId, args.taskTypeSnapshot, args.phase, args.recordedBy];
  for (const [camel, col] of Object.entries(TECH_STATE_COLUMN_MAP)) {
    if (camel in reading) { cols.push(col); vals.push((reading as any)[camel] ?? null); }
  }
  const params = vals.map((_, i) => `$${i + 1}`);
  const { rows } = await db.query(
    `INSERT INTO device_technical_states (${cols.join(', ')}) VALUES (${params.join(', ')}) RETURNING id`,
    vals,
  );
  return Number(rows[0].id);
}

async function resolveEmployeeIdForUser(
  db: Pick<PoolClient, 'query'>,
  userId: number,
): Promise<number | null> {
  const { rows } = await db.query(
    'SELECT employee_id AS "employeeId" FROM hr_users WHERE id = $1',
    [userId],
  );
  const employeeId = Number(rows[0]?.employeeId);
  return Number.isInteger(employeeId) && employeeId > 0 ? employeeId : null;
}

function mapDeliveryReasonToPossessionReason(
  reason: string | null | undefined,
): 'sale_delivery' | 'temporary_swap' | 'transfer' {
  if (reason === 'sale_delivery') return 'sale_delivery';
  if (reason === 'temporary_swap_delivery') return 'temporary_swap';
  return 'transfer';
}

function assertDeliveryShape(body: DeviceDeliveryResultBody, openTask: any): {
  decision: DeviceDeliveryFinalDecision;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'delivered' | 'pending_delivery';
  deliveryAddress: string;
  afterDeliveryAction: 'none' | 'create_installation_task';
} {
  const decision = body.final_decision;
  if (![
    'delivered_successfully',
    'rescheduled',
    'delivery_failed',
    'customer_not_available',
    'wrong_address',
    'refused_delivery',
  ].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  const deliveryAddressText = optionalText(body.delivery_address_text);
  const deliveryAddress =
    optionalText(body.delivery_address)
    ?? deliveryAddressText
    ?? optionalText(openTask.delivery_address);
  if (!deliveryAddress) {
    throw new ResultValidationError('delivery_address مطلوب لمهمة تسليم الجهاز');
  }

  const afterDeliveryAction = body.after_delivery_action ?? 'none';
  if (!['none', 'create_installation_task'].includes(afterDeliveryAction)) {
    throw new ResultValidationError('after_delivery_action غير صالح');
  }
  if (decision !== 'delivered_successfully' && afterDeliveryAction !== 'none') {
    throw new ResultValidationError('after_delivery_action يسمح فقط عند delivered_successfully');
  }
  if (afterDeliveryAction === 'create_installation_task') {
    if (!optionalDate(body.installation_required_date)) {
      throw new ResultValidationError('installation_required_date مطلوب عند إنشاء مهمة تركيب');
    }
    const sameAddress = body.installation_address_same_as_delivery === true;
    if (!sameAddress && !optionalText(body.installation_address) && !optionalText(body.installation_address_text)) {
      throw new ResultValidationError('installation_address مطلوب إذا كان عنوان التركيب مختلفاً');
    }
  }

  if (body.update_device_main_address === true) {
    if (openTask.reason !== 'post_maintenance_return') {
      throw new ResultValidationError('update_device_main_address مسموح فقط لسبب post_maintenance_return');
    }
    if (decision !== 'delivered_successfully') {
      throw new ResultValidationError('update_device_main_address يتطلب تسليماً ناجحاً');
    }
    if (!isPositiveInteger(body.new_installation_geo_unit_id) || !optionalText(body.new_installation_address_text)) {
      throw new ResultValidationError('بيانات عنوان الجهاز الجديد إلزامية');
    }
  }

  if ((decision === 'rescheduled' || decision === 'customer_not_available' || decision === 'wrong_address') && !optionalDate(body.expected_date)) {
    throw new ResultValidationError('expected_date مطلوب عند إعادة المتابعة');
  }

  if (decision === 'rescheduled' && !isPositiveInteger(body.reschedule_reason_id)) {
    throw new ResultValidationError('سبب إعادة جدولة التسليم مطلوب');
  }
  if (decision === 'delivery_failed' && !isPositiveInteger(body.failure_reason_id)) {
    throw new ResultValidationError('سبب فشل التسليم مطلوب');
  }

  if (decision === 'delivered_successfully') {
    return {
      decision,
      openTaskNewStatus: 'completed',
      deviceNewStatus: 'delivered',
      deliveryAddress,
      afterDeliveryAction,
    };
  }
  if (decision === 'delivery_failed' || decision === 'refused_delivery') {
    return {
      decision,
      openTaskNewStatus: 'cancelled',
      deviceNewStatus: 'pending_delivery',
      deliveryAddress,
      afterDeliveryAction,
    };
  }
  return {
    decision,
    openTaskNewStatus: 'needs_follow_up',
    deviceNewStatus: 'pending_delivery',
    deliveryAddress,
    afterDeliveryAction,
  };
}

function assertInstallationShape(body: DeviceInstallationResultBody): {
  decision: DeviceInstallationFinalDecision;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'installed' | 'delivered';
} {
  const decision = body.final_decision;
  if (!['installed_successfully', 'installation_incomplete', 'refused_installation'].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  if (decision === 'installed_successfully') {
    if (!optionalDate(body.activation_due_date)) {
      throw new ResultValidationError('activation_due_date مطلوب عند نجاح التركيب');
    }
    if (!isPositiveInteger(body.final_installation_geo_unit_id) || !optionalText(body.final_installation_address_text)) {
      throw new ResultValidationError('موقع التركيب النهائي يتطلب منطقة وعنوانا تفصيليا');
    }
    if (body.customer_acknowledged !== true) {
      throw new ResultValidationError('إقرار الزبون مطلوب عند نجاح التركيب');
    }
    if (!optionalText(body.receiver_name)) {
      throw new ResultValidationError('اسم المستلم مطلوب عند نجاح التركيب');
    }
    if (!optionalText(body.receiver_signature)) {
      throw new ResultValidationError('توقيع المستلم مطلوب عند نجاح التركيب');
    }
    return { decision, openTaskNewStatus: 'completed', deviceNewStatus: 'installed' };
  }

  if (decision === 'installation_incomplete') {
    if (!isPositiveInteger(body.installation_incomplete_reason_id)) {
      throw new ResultValidationError('سبب عدم اكتمال التركيب مطلوب');
    }
    if (!optionalDate(body.expected_date)) {
      throw new ResultValidationError('expected_date مطلوب عند عدم اكتمال التركيب');
    }
    return { decision, openTaskNewStatus: 'needs_follow_up', deviceNewStatus: 'delivered' };
  }

  if (!isPositiveInteger(body.installation_refusal_reason_id)) {
    throw new ResultValidationError('سبب رفض التركيب مطلوب');
  }
  return { decision, openTaskNewStatus: 'cancelled', deviceNewStatus: 'delivered' };
}

function assertActivationShape(body: DeviceActivationResultBody): {
  decision: DeviceActivationFinalDecision;
  openTaskNewStatus: 'completed' | 'needs_follow_up';
  deviceNewStatus: 'active' | 'installed';
} {
  const decision = body.final_decision;
  if (!['activated_successfully', 'activation_failed', 'device_issue'].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  if (decision === 'activated_successfully') {
    if (body.customer_trained !== true) {
      throw new ResultValidationError('تأكيد تدريب الزبون مطلوب عند نجاح التشغيل');
    }
    return { decision, openTaskNewStatus: 'completed', deviceNewStatus: 'active' };
  }

  if (decision === 'activation_failed') {
    if (!optionalText(body.reason_code)) {
      throw new ResultValidationError('سبب فشل التشغيل مطلوب');
    }
    return { decision, openTaskNewStatus: 'completed', deviceNewStatus: 'installed' };
  }

  if (!optionalText(body.reason_code)) {
    throw new ResultValidationError('سبب إعادة جدولة التشغيل مطلوب');
  }
  if (!optionalDate(body.expected_date)) {
    throw new ResultValidationError('تاريخ المتابعة مطلوب عند وجود مشكلة بالجهاز');
  }
  return { decision, openTaskNewStatus: 'needs_follow_up', deviceNewStatus: 'installed' };
}

function assertDisconnectionShape(body: DeviceDisconnectionResultBody): {
  decision: DeviceDisconnectionFinalDecision;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'out_of_service' | 'unchanged';
} {
  const decision = body.final_decision;
  if (![
    'disconnected_successfully',
    'rescheduled',
    'disconnection_failed',
    'not_disconnected',
    'customer_refused_disconnection',
    'requires_retrieval',
    'unsafe_to_disconnect',
  ].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  if (!optionalText(body.reason_code) && decision !== 'disconnected_successfully' && decision !== 'rescheduled' && decision !== 'disconnection_failed') {
    throw new ResultValidationError('سبب نتيجة فك الجهاز مطلوب');
  }

  if (decision === 'disconnected_successfully') {
    if (body.water_disconnected !== true && body.electricity_disconnected !== true && body.accessories_removed !== true) {
      throw new ResultValidationError('يجب توثيق إجراء فني واحد على الأقل عند نجاح فك الجهاز');
    }
    if (body.requires_retrieval_task === true && !optionalText(body.retrieval_reason)) {
      throw new ResultValidationError('سبب السحب اللاحق مطلوب عند طلب سحب بعد الفك');
    }
    return { decision, openTaskNewStatus: 'completed', deviceNewStatus: 'out_of_service' };
  }

  if (decision === 'requires_retrieval') {
    if (!optionalText(body.retrieval_reason)) {
      throw new ResultValidationError('سبب السحب اللاحق مطلوب عند اختيار يتطلب سحباً');
    }
    return { decision, openTaskNewStatus: 'completed', deviceNewStatus: 'out_of_service' };
  }

  if (decision === 'disconnection_failed') {
    if (!isPositiveInteger(body.failure_reason_id)) {
      throw new ResultValidationError('سبب فشل فك الجهاز مطلوب');
    }
    return { decision, openTaskNewStatus: 'cancelled', deviceNewStatus: 'unchanged' };
  }

  if (decision === 'customer_refused_disconnection') {
    return { decision, openTaskNewStatus: 'cancelled', deviceNewStatus: 'unchanged' };
  }

  if (!optionalDate(body.expected_date)) {
    throw new ResultValidationError('تاريخ المتابعة مطلوب عند عدم تنفيذ فك الجهاز');
  }
  if (decision === 'rescheduled' && !isPositiveInteger(body.reschedule_reason_id)) {
    throw new ResultValidationError('سبب إعادة جدولة فك الجهاز مطلوب');
  }
  return { decision, openTaskNewStatus: 'needs_follow_up', deviceNewStatus: 'unchanged' };
}

function assertRetrievalShape(
  body: DeviceRetrievalResultBody,
  openTask: { retrieval_purpose?: string | null; service_branch_id?: number | null },
): {
  decision: DeviceRetrievalFinalDecision;
  retrievalPurpose: 'maintenance' | 'replacement' | 'trial_return' | 'contract_cancel_return';
  serviceBranchId: number;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'in_workshop' | 'retrieved' | 'unchanged';
} {
  const decision = body.final_decision;
  if (!['retrieved_successfully', 'reschedule', 'customer_refused_retrieval'].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  // trial_return: إرجاع جهاز تجربة لم تُحسم. على خلاف السحب للصيانة أو
  // التبديل (رحلة ذهاب وعودة)، هذا خروج نهائي من علاقة الزبون ويُنهي العقد.
  // trial_return is fixed by the task (created by the trial-cancellation flow)
  // and never taken from the result body: the web form only knew maintenance/
  // replacement and sent 'maintenance', so a completed trial return left the
  // contract active and parked the device in the workshop. Conversely a body
  // can't turn an ordinary retrieval into a trial return (that ends the contract).
  // contract_cancel_return (opened by the contract's cancel) is fixed the same way.
  const taskFixedPurpose = (TASK_FIXED_RETRIEVAL_PURPOSES as readonly string[]).includes(String(openTask.retrieval_purpose))
    ? openTask.retrieval_purpose as 'trial_return' | 'contract_cancel_return'
    : null;
  if (!taskFixedPurpose && (TASK_FIXED_RETRIEVAL_PURPOSES as readonly string[]).includes(String(body.retrieval_purpose))) {
    throw new ResultValidationError(body.retrieval_purpose === 'trial_return'
      ? 'غرض «إرجاع جهاز تجربة» يحدده نوع المهمة ولا يُختار عند تسجيل النتيجة'
      : 'غرض «إرجاع جهاز عقد ملغى» يحدده نوع المهمة ولا يُختار عند تسجيل النتيجة');
  }
  const purpose = taskFixedPurpose ?? (body.retrieval_purpose ?? openTask.retrieval_purpose);
  if (purpose !== 'maintenance' && purpose !== 'replacement' && purpose !== 'trial_return' && purpose !== 'contract_cancel_return') {
    throw new ResultValidationError('غرض السحب مطلوب ويجب أن يكون maintenance أو replacement');
  }

  // The task's stored service branch (= the device's branch at creation) wins;
  // the result body cannot redirect the device to another branch.
  const serviceBranchId = Number(openTask.service_branch_id ?? body.service_branch_id);
  if (!Number.isInteger(serviceBranchId) || serviceBranchId <= 0) {
    throw new ResultValidationError('فرع الخدمة مطلوب لمهمة سحب الجهاز');
  }

  if (decision === 'retrieved_successfully') {
    if (body.customer_acknowledged !== true) {
      throw new ResultValidationError('تأكيد الزبون مطلوب عند نجاح سحب الجهاز');
    }
    return {
      decision,
      retrievalPurpose: purpose,
      serviceBranchId,
      openTaskNewStatus: 'completed',
      deviceNewStatus: purpose === 'maintenance' ? 'in_workshop' : 'retrieved',
    };
  }


  if (decision === 'reschedule') {
    if (!optionalDate(body.expected_date)) {
      throw new ResultValidationError('تاريخ إعادة الجدولة مطلوب');
    }
    return {
      decision,
      retrievalPurpose: purpose,
      serviceBranchId,
      openTaskNewStatus: 'needs_follow_up',
      deviceNewStatus: 'unchanged',
    };
  }

  return {
    decision,
    retrievalPurpose: purpose,
    serviceBranchId,
    openTaskNewStatus: 'cancelled',
    deviceNewStatus: 'unchanged',
  };
}

function assertReturnShape(body: DeviceReturnResultBody): {
  decision: DeviceReturnFinalDecision;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'delivered' | 'unchanged';
} {
  const decision = body.final_decision;
  if (!['returned_successfully', 'reschedule', 'customer_refused_return'].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  if (decision === 'returned_successfully') {
    if (body.customer_acknowledged !== true) {
      throw new ResultValidationError('تأكيد الزبون مطلوب عند نجاح إرجاع الجهاز');
    }
    return { decision, openTaskNewStatus: 'completed', deviceNewStatus: 'delivered' };
  }

  if (decision === 'reschedule') {
    if (!optionalDate(body.expected_date)) {
      throw new ResultValidationError('تاريخ إعادة الجدولة مطلوب');
    }
    return { decision, openTaskNewStatus: 'needs_follow_up', deviceNewStatus: 'unchanged' };
  }

  return { decision, openTaskNewStatus: 'cancelled', deviceNewStatus: 'unchanged' };
}

function assertTransferShape(
  body: DeviceTransferResultBody,
  openTask: {
    transfer_kind?: string | null;
    target_client_id?: number | null;
    planned_transfer_geo_unit_id?: number | null;
    planned_transfer_address_text?: string | null;
    planned_transfer_lat?: number | null;
    planned_transfer_lng?: number | null;
  },
): {
  decision: DeviceTransferFinalDecision;
  transferKind: 'same_customer_new_address' | 'another_customer';
  targetClientId: number | null;
  plannedGeoUnitId: number;
  plannedAddressText: string;
  plannedLat: number | null;
  plannedLng: number | null;
  openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled';
  deviceNewStatus: 'delivered' | 'unchanged';
} {
  const decision = body.final_decision;
  if (!['transferred_successfully', 'reschedule', 'customer_refused_transfer'].includes(decision)) {
    throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
  }

  const transferKind = body.transfer_kind ?? openTask.transfer_kind;
  if (transferKind !== 'same_customer_new_address' && transferKind !== 'another_customer') {
    throw new ResultValidationError('نوع النقل مطلوب ويجب أن يكون same_customer_new_address أو another_customer');
  }

  const targetClientId = Number(body.target_client_id ?? openTask.target_client_id) || null;
  if (transferKind === 'another_customer' && (!targetClientId || !Number.isInteger(targetClientId))) {
    throw new ResultValidationError('الزبون الجديد مطلوب عند نقل الجهاز إلى زبون آخر');
  }

  const plannedGeoUnitId = Number(body.planned_geo_unit_id ?? openTask.planned_transfer_geo_unit_id);
  const plannedAddressText = optionalText(body.planned_address_text) ?? optionalText(openTask.planned_transfer_address_text);
  if (!Number.isInteger(plannedGeoUnitId) || plannedGeoUnitId <= 0 || !plannedAddressText) {
    throw new ResultValidationError('العنوان المبدئي الجديد يتطلب حيّاً وعنواناً تفصيلياً');
  }

  if (decision === 'transferred_successfully') {
    if (body.customer_acknowledged !== true) {
      throw new ResultValidationError('تأكيد الزبون مطلوب عند نجاح نقل الجهاز');
    }
    if (transferKind === 'another_customer' && body.target_customer_acknowledged !== true) {
      throw new ResultValidationError('تأكيد الزبون الجديد مطلوب عند نقل الجهاز إلى زبون آخر');
    }
    return {
      decision,
      transferKind,
      targetClientId,
      plannedGeoUnitId,
      plannedAddressText,
      plannedLat: optionalNumber(body.planned_lat) ?? optionalNumber(openTask.planned_transfer_lat),
      plannedLng: optionalNumber(body.planned_lng) ?? optionalNumber(openTask.planned_transfer_lng),
      openTaskNewStatus: 'completed',
      deviceNewStatus: 'delivered',
    };
  }

  if (decision === 'reschedule') {
    if (!optionalDate(body.expected_date)) {
      throw new ResultValidationError('تاريخ إعادة الجدولة مطلوب');
    }
    return {
      decision,
      transferKind,
      targetClientId,
      plannedGeoUnitId,
      plannedAddressText,
      plannedLat: optionalNumber(body.planned_lat) ?? optionalNumber(openTask.planned_transfer_lat),
      plannedLng: optionalNumber(body.planned_lng) ?? optionalNumber(openTask.planned_transfer_lng),
      openTaskNewStatus: 'needs_follow_up',
      deviceNewStatus: 'unchanged',
    };
  }

  return {
    decision,
    transferKind,
    targetClientId,
    plannedGeoUnitId,
    plannedAddressText,
    plannedLat: optionalNumber(body.planned_lat) ?? optionalNumber(openTask.planned_transfer_lat),
    plannedLng: optionalNumber(body.planned_lng) ?? optionalNumber(openTask.planned_transfer_lng),
    openTaskNewStatus: 'cancelled',
    deviceNewStatus: 'unchanged',
  };
}

function normalizeInstallationParts(parts: unknown): DeviceInstallationPartInput[] {
  if (!Array.isArray(parts)) return [];
  return parts
    .map((raw: any) => ({
      source: raw?.source,
      placement_state: raw?.placement_state ?? 'installed',
      spare_part_id: isPositiveInteger(raw?.spare_part_id) ? Number(raw.spare_part_id) : null,
      part_name: optionalText(raw?.part_name),
      part_code: optionalText(raw?.part_code),
      maintenance_type: optionalText(raw?.maintenance_type),
      quantity: Number(raw?.quantity) > 0 ? Number(raw.quantity) : 1,
      unit_price: optionalNumber(raw?.unit_price),
      customer_stock_origin: optionalText(raw?.customer_stock_origin),
      notes: optionalText(raw?.notes),
    }))
    .filter((part) => (
      ['customer_stock', 'company_stock', 'external_or_manual'].includes(String(part.source))
      && ['installed', 'customer_stock'].includes(String(part.placement_state))
      && (!!part.spare_part_id || !!part.part_name)
    )) as DeviceInstallationPartInput[];
}

function normalizeInstallationPayment(payment: unknown): Record<string, unknown> {
  if (!payment || typeof payment !== 'object') return {};
  const raw = payment as any;
  const entries = Array.isArray(raw.payment_entries) ? raw.payment_entries : [];
  const paymentEntries = entries
    .map((entry: any) => ({
      method: optionalText(entry?.method),
      amount_value: optionalNumber(entry?.amount_value),
      currency: optionalText(entry?.currency) || 'syp',
      exchange_rate: optionalNumber(entry?.exchange_rate),
      transfer_company_id: isPositiveInteger(entry?.transfer_company_id) ? Number(entry.transfer_company_id) : null,
      barter_description: optionalText(entry?.barter_description),
      amount_syp: optionalNumber(entry?.amount_syp),
    }))
    .filter((entry) => entry.method && (entry.amount_value ?? 0) > 0);

  return {
    payment_type: optionalText(raw.payment_type),
    invoice_notes: optionalText(raw.invoice_notes),
    total_parts_amount: optionalNumber(raw.total_parts_amount) ?? 0,
    total_paid_syp: optionalNumber(raw.total_paid_syp) ?? 0,
    payment_entries: paymentEntries,
  };
}

function assertOfferShape(o: OfferInput, idx: number): void {
  if (!isPositiveNumber(o.device_model_id)) throw new ResultValidationError(`العرض #${idx + 1}: device_model_id غير صالح`);
  if (o.offer_type !== 'cash' && o.offer_type !== 'installment') throw new ResultValidationError(`العرض #${idx + 1}: offer_type يجب أن يكون cash أو installment`);
  if (!isPositiveNumber(o.quantity)) throw new ResultValidationError(`العرض #${idx + 1}: quantity يجب أن يكون > 0`);
  if (!isPositiveNumber(o.total_amount)) throw new ResultValidationError(`العرض #${idx + 1}: total_amount يجب أن يكون > 0`);
  if (typeof o.currency !== 'string' || !o.currency.trim()) throw new ResultValidationError(`العرض #${idx + 1}: currency مطلوب`);
  if (!['accepted', 'rejected', 'extension_requested'].includes(o.customer_response)) {
    throw new ResultValidationError(`العرض #${idx + 1}: customer_response غير صالح`);
  }
  if (o.offer_type === 'installment') {
    if (!isPositiveNumber(o.installment_months)) throw new ResultValidationError(`العرض #${idx + 1}: installment_months مطلوب للتقسيط`);
  }
  if (o.customer_response === 'rejected' && !(typeof o.no_closing_reason === 'string' && o.no_closing_reason.trim())) {
    throw new ResultValidationError(`العرض #${idx + 1}: سبب الرفض مطلوب`);
  }
  if (
    !isPositiveNumber(o.closed_by_employee_id)
    && !(typeof o.no_closing_reason === 'string' && o.no_closing_reason.trim())
  ) {
    throw new ResultValidationError(`Offer #${idx + 1}: closed_by_employee_id or no_closing_reason is required`);
  }
}

function normalizeSaleReference(value: string | null | undefined): string | null {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized.length > 0 ? normalized.slice(0, 32) : null;
}

function generateSaleReferenceNumber(): string {
  const compact = new Date().toISOString().replace(/\D/g, '').slice(2, 14);
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `S${compact}${suffix}`;
}

function deriveReflectionForOfferPresented(offers: OfferInput[]): {
  openTaskNewStatus: 'completed' | 'needs_follow_up';
  acceptedCount: number;
  extensionCount: number;
} {
  const acceptedCount = offers.filter(o => o.customer_response === 'accepted').length;
  const extensionCount = offers.filter(o => o.customer_response === 'extension_requested').length;
  if (acceptedCount > 0) return { openTaskNewStatus: 'completed', acceptedCount, extensionCount };
  if (extensionCount > 0) return { openTaskNewStatus: 'needs_follow_up', acceptedCount, extensionCount };
  // All rejected → the task fulfilled its purpose (offer was made and refused).
  return { openTaskNewStatus: 'completed', acceptedCount, extensionCount };
}

type OpenTaskPreOfferWriteResult = 'updated_by_id' | 'updated_by_source' | 'inserted';

export async function persistOpenTaskPreOfferResult(
  db: Pick<PoolClient, 'query'>,
  input: {
    values: any[];
    openTaskPreOfferId: number | null;
    sourceCustomerPreOfferId: number | null;
  },
): Promise<OpenTaskPreOfferWriteResult> {
  const { values, openTaskPreOfferId, sourceCustomerPreOfferId } = input;

  if (openTaskPreOfferId != null) {
    const { rowCount } = await db.query(
      `UPDATE open_task_pre_offers
          SET device_model_id = $2,
              offer_type = $3,
              quantity = $4,
              total_amount = $5,
              first_payment_amount = $6,
              installment_months = $7,
              currency = $8,
              discount_percentage = $9,
              applied_device_discount_id = $10,
              closed_by_employee_id = $11,
              no_closing_reason = $12,
              source_customer_pre_offer_id = $13,
              sale_reference_number = $14,
              updated_at = NOW()
        WHERE id = $15
          AND open_task_id = $1`,
      [...values, openTaskPreOfferId],
    );
    if ((rowCount ?? 0) === 0) {
      throw new ResultValidationError('العرض المسبق المحدد غير موجود ضمن مهمة عرض الجهاز');
    }
    return 'updated_by_id';
  }

  if (sourceCustomerPreOfferId != null) {
    const { rowCount } = await db.query(
      `UPDATE open_task_pre_offers
          SET device_model_id = $2,
              offer_type = $3,
              quantity = $4,
              total_amount = $5,
              first_payment_amount = $6,
              installment_months = $7,
              currency = $8,
              discount_percentage = $9,
              applied_device_discount_id = $10,
              closed_by_employee_id = $11,
              no_closing_reason = $12,
              source_customer_pre_offer_id = $13,
              sale_reference_number = $14,
              updated_at = NOW()
        WHERE open_task_id = $1
          AND source_customer_pre_offer_id = $15`,
      [...values, sourceCustomerPreOfferId],
    );
    if ((rowCount ?? 0) === 0) {
      throw new ResultValidationError('العرض المرتبط المحدد غير موجود ضمن مهمة عرض الجهاز');
    }
    return 'updated_by_source';
  }

  await db.query(
    `INSERT INTO open_task_pre_offers
       (open_task_id, device_model_id, offer_type, quantity,
        total_amount, first_payment_amount, installment_months, currency,
        discount_percentage, applied_device_discount_id,
        closed_by_employee_id, no_closing_reason,
        source_customer_pre_offer_id, sale_reference_number, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),NOW())`,
    values,
  );
  return 'inserted';
}

// ────────────────────────────────────────────────────────────
// Main entry
// ────────────────────────────────────────────────────────────

export function applyDeviceDemoResult(
  visitTaskId: number,
  body: DeviceDemoResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<ReflectionResult> {
  return applyDemoResult({ channel: 'field_visit', visitTaskId }, body, performedByUserId, externalDb);
}

/**
 * DEC-027 D9: device demo in the office (showroom). Offers presented or a
 * direct sale only; no technical readings. The effects journal snapshots the
 * task's offers and every customer offer written, before and after, so the
 * revert restores or removes exactly what the result changed (owner design
 * 2026-11-29). A contract is never created here.
 */
export function applyOfficeDeviceDemoResult(
  context: OfficeCollectionContext,
  body: DeviceDemoResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<ReflectionResult> {
  return applyDemoResult({ ...context, channel: 'office' }, body, performedByUserId, externalDb);
}

async function applyDemoResult(
  context: { channel: 'field_visit'; visitTaskId: number } | (OfficeCollectionContext & { channel: 'office' }),
  body: DeviceDemoResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<ReflectionResult> {
  const office = context.channel === 'office' ? context : null;
  const visitTaskId = context.channel === 'field_visit' ? context.visitTaskId : null;
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    // ── 1. Load and validate ───────────────────────────────────
    let vt: any;
    let scheduledBooking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number] | undefined;
    if (office) {
      // Visit start and cancellation take the visit row before its open tasks.
      const lockedVisits = await loadOfficeCollectionBookings(db, office.openTaskId, true);
      const { rows } = await db.query(
        `SELECT ot.id AS source_open_task_id, ot.task_type, ot.status AS open_task_status,
                ot.client_id, ot.branch_id, c.branch_id AS client_branch_id
           FROM open_tasks ot JOIN clients c ON c.id = ot.client_id
          WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
        [office.openTaskId],
      );
      if (rows.length === 0) throw new ResultValidationError('مهمة عرض الجهاز غير موجودة', 404);
      vt = rows[0];
      if (vt.task_type !== 'device_demo') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا المسار خاص بعرض الجهاز`);
      }
      const branchId = Number(vt.branch_id);
      if (!isPositiveInteger(branchId) || branchId !== Number(vt.client_branch_id) || !office.authorizeBranch(branchId)) {
        throw new ResultValidationError('العرض الفني من المكتب مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
      }
      if (typeof office.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(office.submissionKey)) {
        throw new ResultValidationError('مفتاح تسجيل العرض غير صالح');
      }
      // A resent request returns the result it already recorded.
      const { rows: [previous] } = await db.query(
        `SELECT r.id, r.reverted_at, r.final_decision, s.id AS side_id, ot.status AS open_task_status, ot.expected_date::text
           FROM visit_task_results r
           JOIN visit_task_device_demo_results s ON s.visit_task_result_id = r.id
           JOIN open_tasks ot ON ot.id = r.open_task_id
          WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'office'`,
        [office.openTaskId, office.submissionKey],
      );
      if (previous) {
        if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
        if (!useExternal) await db.query('COMMIT');
        return {
          visitTaskResultId: Number(previous.id),
          deviceDemoResultId: Number(previous.side_id),
          openTaskNewStatus: previous.open_task_status,
          openTaskExpectedDate: previous.expected_date ?? null,
          visitCompleted: false,
          cascadeHints: { createContractFor: null },
        } as ReflectionResult;
      }
      const bookings = await loadOfficeCollectionBookings(db, office.openTaskId, false);
      const [booking] = bookings;
      if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
          || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
        throw new ResultValidationError(`لا يمكن تسجيل العرض من المكتب لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
      }
      if (booking && office.confirmedVisitId !== undefined && Number(booking.visit_id) !== office.confirmedVisitId) {
        throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
      }
      scheduledBooking = booking;
      const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
      if (!allowed.includes(vt.open_task_status)) {
        throw new ResultValidationError('حالة مهمة العرض الحالية لا تسمح بالتسجيل من المكتب', 409);
      }
      if (!['offer_presented', 'device_sold'].includes(body.final_decision)) {
        throw new ResultValidationError('العرض الفني من المكتب يقبل تقديم العروض أو البيع المباشر فقط');
      }
    } else {
      await db.query(
        `SELECT ot.id FROM open_tasks ot
           JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
          WHERE vt.id = $1 FOR UPDATE OF ot`,
        [visitTaskId],
      );
      const { rows: vtRows } = await db.query(
        `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
                fv.status AS visit_status, fv.client_id, fv.branch_id
           FROM visit_tasks vt
           JOIN field_visits fv ON fv.id = vt.field_visit_id
          WHERE vt.id = $1 LIMIT 1`,
        [visitTaskId],
      );
      if (vtRows.length === 0) throw new ResultValidationError('visit_task غير موجود');
      vt = vtRows[0];
      if (vt.task_type !== 'device_demo') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا الـ service لـ device_demo فقط`);
      }
      if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
        throw new ResultValidationError(`لا يمكن تسجيل النتيجة — الزيارة في حالة "${vt.visit_status}"`);
      }
      if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
        throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
      }
    }
    const demoTaskId = vt.source_open_task_id ? Number(vt.source_open_task_id) : null;
    const readOpenTaskState = async () => demoTaskId == null ? null : (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text, expected_time
         FROM open_tasks WHERE id = $1`,
      [demoTaskId],
    )).rows[0];
    const readTaskOffers = async () => demoTaskId == null ? [] : (await db.query(
      'SELECT * FROM open_task_pre_offers WHERE open_task_id = $1 ORDER BY id',
      [demoTaskId],
    )).rows;
    const taskBefore = await readOpenTaskState();
    const taskOffersBefore = await readTaskOffers();
    const customerOffersUpdated: Array<{ id: number; before: Record<string, unknown> }> = [];
    const customerOffersCreated: number[] = [];

    const decision = body.final_decision;
    if (!['offer_presented', 'device_sold', 'rescheduled', 'cancelled'].includes(decision)) {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }

    // ── 2. Decision-specific validation ────────────────────────
    let openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled' = 'completed';
    let openTaskExpectedDate: string | null = null;
    let cascadeHints: CascadeHints = { createContractFor: null };

    if (decision === 'offer_presented') {
      if (!Array.isArray(body.offers) || body.offers.length === 0) {
        throw new ResultValidationError('offers مطلوبة عند offer_presented');
      }
      body.offers.forEach(assertOfferShape);
      for (const [idx, offer] of body.offers.entries()) {
        if (offer.customer_response === 'rejected') {
          offer.no_closing_reason = await assertSystemListValue(
            db,
            offer.no_closing_reason,
            'device_demo_offer_refusal_reasons',
            `العرض #${idx + 1}: سبب الرفض`,
          );
        }
        // Optional (older clients do not send it); kept only for an extension.
        if (offer.customer_response !== 'extension_requested' || offer.extension_reason_id == null) {
          offer.extension_reason_id = null;
        } else {
          const { rows: [reasonRow] } = await db.query(
            `SELECT id FROM system_lists WHERE id = $1 AND category = 'device_demo_reschedule_reasons' AND is_active = TRUE`,
            [Number(offer.extension_reason_id)],
          );
          if (!reasonRow) throw new ResultValidationError(`العرض #${idx + 1}: سبب التأجيل غير صالح`);
          offer.extension_reason_id = Number(reasonRow.id);
        }
      }
      const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(
        db,
        body.offers.map((offer) => offer.device_model_id),
      );
      if (unavailableDeviceModels.length > 0) {
        throw new ResultValidationError(`device_model unavailable for new commercial use: ${unavailableDeviceModels.map((item) => item.id).join(', ')}`);
      }
      if (false && body.offers.some(o => o.customer_response === 'accepted') && !isPositiveNumber(body.closed_by_employee_id)) {
        throw new ResultValidationError('closed_by_employee_id مطلوب');
      }

      const reflection = deriveReflectionForOfferPresented(body.offers);
      openTaskNewStatus = reflection.openTaskNewStatus;

      if (openTaskNewStatus === 'needs_follow_up') {
        openTaskExpectedDate = body.expected_date ?? null;
      }
    } else if (decision === 'device_sold') {
      if (!isPositiveNumber(body.sold_device_model_id)) throw new ResultValidationError('sold_device_model_id مطلوب');
      if (body.offer_type !== 'cash' && body.offer_type !== 'installment') throw new ResultValidationError('offer_type غير صالح');
      if (!isPositiveNumber(body.offer_amount)) throw new ResultValidationError('offer_amount مطلوب');
      if (!isPositiveNumber(body.closed_by_employee_id)) throw new ResultValidationError('closed_by_employee_id مطلوب');
      if (body.offer_type === 'installment' && !isPositiveNumber(body.installment_months)) {
        throw new ResultValidationError('installment_months مطلوب للتقسيط');
      }
      const unavailableDeviceModels = await findUnavailableDeviceModelsForNewCommercialUse(db, [body.sold_device_model_id]);
      if (unavailableDeviceModels.length > 0) {
        throw new ResultValidationError(`device_model unavailable for new commercial use: ${unavailableDeviceModels.map((item) => item.id).join(', ')}`);
      }
      openTaskNewStatus = 'completed';
    } else if (decision === 'rescheduled') {
      if (!isPositiveNumber(body.reason_code_id)) throw new ResultValidationError('reason_code_id مطلوب');
      if (!body.expected_date) throw new ResultValidationError('expected_date مطلوب');
      body.reason_code_id = await assertSystemListCategory(
        db,
        body.reason_code_id,
        'device_demo_reschedule_reasons',
        'سبب إعادة الجدولة',
      );
      openTaskNewStatus = 'needs_follow_up';
      openTaskExpectedDate = body.expected_date;
    } else if (decision === 'cancelled') {
      if (!isPositiveNumber(body.reason_code_id)) throw new ResultValidationError('reason_code_id مطلوب');
      body.reason_code_id = await assertSystemListCategory(
        db,
        body.reason_code_id,
        'device_demo_cancellation_reasons',
        'سبب الإلغاء',
      );
      openTaskNewStatus = 'cancelled';
    }

    // ── 3. Insert visit_task_results ───────────────────────────
    const { rows: vtrRows } = office ? await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'office', $2, $3, NULL, $4, $5) RETURNING id`,
      [office.openTaskId, office.submissionKey, decision, body.closing_notes ?? null, performedByUserId],
    ) : await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, NULL, $3, $4, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [visitTaskId, decision, body.closing_notes ?? null, performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    // ── 4. Insert visit_task_device_demo_results (side table) ──
    const isDeviceSold = decision === 'device_sold' ||
      (decision === 'offer_presented' && (body.offers ?? []).some(o => o.customer_response === 'accepted'));
    const firstAcceptedOffer = decision === 'offer_presented'
      ? (body.offers ?? []).find(o => o.customer_response === 'accepted') ?? null
      : null;
    const deviceSoldSaleReference = isDeviceSold
      ? (
          decision === 'device_sold'
            ? normalizeSaleReference(body.sale_reference_number) ?? generateSaleReferenceNumber()
            : normalizeSaleReference(firstAcceptedOffer?.sale_reference_number) ?? generateSaleReferenceNumber()
        )
      : null;
    if (firstAcceptedOffer) {
      firstAcceptedOffer.sale_reference_number = deviceSoldSaleReference;
    }

    const { rows: vtdrRows } = await db.query(
      `INSERT INTO visit_task_device_demo_results
         (visit_task_result_id,
          offer_type, offer_amount, installment_months,
          closed_by_employee_id, contract_id,
          discount_percentage, sale_reference_number,
          is_device_sold, offered_device_model_id,
          reason_code_id, closing_notes,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,$10,$11,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          offer_type = EXCLUDED.offer_type,
          offer_amount = EXCLUDED.offer_amount,
          installment_months = EXCLUDED.installment_months,
          closed_by_employee_id = EXCLUDED.closed_by_employee_id,
          discount_percentage = EXCLUDED.discount_percentage,
          sale_reference_number = EXCLUDED.sale_reference_number,
          is_device_sold = EXCLUDED.is_device_sold,
          offered_device_model_id = EXCLUDED.offered_device_model_id,
          reason_code_id = EXCLUDED.reason_code_id,
          closing_notes = EXCLUDED.closing_notes,
          updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        decision === 'device_sold' ? body.offer_type : null,
        decision === 'device_sold' ? body.offer_amount : null,
        decision === 'device_sold' ? (body.installment_months ?? null) : null,
        body.closed_by_employee_id ?? null,
        decision === 'device_sold' ? (body.discount_percentage ?? null) : null,
        deviceSoldSaleReference,
        isDeviceSold,
        decision === 'device_sold' ? body.sold_device_model_id : firstAcceptedOffer?.device_model_id ?? null,
        body.reason_code_id ?? null,
        body.closing_notes ?? null,
      ],
    );
    const deviceDemoResultId: number = vtdrRows[0].id;

    // ── 5. Insert per-offer rows for offer_presented ───────────
    let acceptedPreOfferId: number | null = null;
    let acceptedOfferData: OfferInput | null = null;

    if (decision === 'offer_presented') {
      // Linked standalone offers keep their identity: result recording updates
      // customer_device_pre_offers instead of creating a duplicate history row.
      for (const offer of body.offers!) {
        const normalizedLinkIds = normalizeDeviceDemoOfferLinkIds(offer);
        let sourceCustomerPreOfferId = normalizedLinkIds.sourceCustomerPreOfferId;
        const openTaskPreOfferId = normalizedLinkIds.openTaskPreOfferId;

        // An echoed task-row id is authoritative. Resolve its stored CDPO link
        // before writing, and reject a payload that tries to pair two unrelated
        // existing identities. A NULL stored link is valid: result recording
        // will create the CDPO row and attach it to this same task offer.
        let storedTaskQuote: any = null;
        if (openTaskPreOfferId != null && vt.source_open_task_id) {
          const { rows: existingRows } = await db.query(
            `SELECT *, source_customer_pre_offer_id AS "cdpoId"
               FROM open_task_pre_offers
              WHERE id = $1
                AND open_task_id = $2
              LIMIT 1`,
            [openTaskPreOfferId, vt.source_open_task_id],
          );
          if (existingRows.length === 0) {
            throw new ResultValidationError('العرض المسبق المحدد غير موجود ضمن مهمة عرض الجهاز');
          }
          storedTaskQuote = existingRows[0];
          sourceCustomerPreOfferId = resolveStoredDeviceDemoOfferSourceId(
            existingRows[0].cdpoId,
            sourceCustomerPreOfferId,
          );
        }
        const offerCloserId = offer.closed_by_employee_id ?? body.closed_by_employee_id ?? null;
        const offerNoClosingReason = typeof offer.no_closing_reason === 'string'
          ? offer.no_closing_reason.trim() || null
          : null;
        const offerSaleReference = offer.customer_response === 'accepted'
          ? normalizeSaleReference(offer.sale_reference_number) ?? generateSaleReferenceNumber()
          : null;
        if (offer.customer_response === 'accepted') {
          offer.sale_reference_number = offerSaleReference;
        }

        let cdpoId: number | null = null;
        const { rows: [cdpoBefore] } = sourceCustomerPreOfferId == null ? { rows: [] }
          : await db.query('SELECT * FROM customer_device_pre_offers WHERE id = $1 AND customer_id = $2 FOR UPDATE',
            [sourceCustomerPreOfferId, vt.client_id]);
        if (sourceCustomerPreOfferId != null && !cdpoBefore) {
          throw new ResultValidationError('العرض المرتبط المحدد غير موجود لهذا الزبون');
        }
        const pricing = offerPriceFromDbFields(offer);
        const acceptedBefore = cdpoBefore?.response_state === 'accepted';
        if (acceptedBefore && !sameStoredAcceptedTerms(pricing, cdpoBefore)) {
          throw new ResultValidationError('تعديل سعر عرض مقبول يحتاج تصحيح النتيجة');
        }
        // An existing accepted quote is history; never recalculate it against today's catalog.
        if (!acceptedBefore) {
          const priceError = await validateStoredOrNewOfferPrice(db, pricing, cdpoBefore ?? storedTaskQuote);
          if (priceError) throw new ResultValidationError(priceError);
        }
        if (sourceCustomerPreOfferId != null) {
          if (cdpoBefore && !customerOffersUpdated.some(item => item.id === Number(cdpoBefore.id))) {
            customerOffersUpdated.push({ id: Number(cdpoBefore.id), before: cdpoBefore });
          }
          const { rows: updatedRows } = await db.query(
            `UPDATE customer_device_pre_offers
                SET branch_id = $2,
                    device_model_id = $3,
                    offer_type = $4,
                    quantity = $5,
                    total_amount = $6,
                    first_payment_amount = $7,
                    installment_months = $8,
                    currency = $9,
                    discount_percentage = $10,
                    applied_device_discount_id = $11,
                    closed_by_employee_id = $12,
                    no_closing_reason = $13,
                    response_state = $14,
                    response_notes = COALESCE($15, response_notes),
                    sale_reference_number = $16,
                    extension_reason_id = $18,
                    updated_at = NOW()
              WHERE id = $1
                AND customer_id = $17
              RETURNING id`,
            [
              sourceCustomerPreOfferId,
              vt.branch_id,
              offer.device_model_id,
              offer.offer_type,
              offer.quantity,
              offer.total_amount,
              offer.first_payment_amount ?? null,
              offer.installment_months ?? null,
              offer.currency,
              offer.discount_percentage ?? null,
              offer.applied_device_discount_id ?? null,
              offerCloserId,
              offerNoClosingReason,
              offer.customer_response,
              body.closing_notes ?? null,
              offerSaleReference,
              vt.client_id,
              offer.extension_reason_id ?? null,
            ],
          );
          if (updatedRows.length === 0) {
            throw new ResultValidationError('العرض المرتبط المحدد غير موجود لهذا الزبون');
          }
          cdpoId = normalizePositiveDbId(updatedRows[0].id);
          if (cdpoId == null) {
            throw new ResultValidationError('معرف العرض المرتبط المحفوظ غير صالح');
          }
        }

        if (cdpoId == null) {
          const { rows: cdpoRows } = await db.query(
            `INSERT INTO customer_device_pre_offers
               (customer_id, branch_id, device_model_id, offer_type, quantity,
                total_amount, first_payment_amount, installment_months, currency,
                discount_percentage, applied_device_discount_id,
                closed_by_employee_id, no_closing_reason, response_state,
                response_notes, sale_reference_number, created_by, extension_reason_id, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NOW(),NOW())
             RETURNING id`,
            [
              vt.client_id,
              vt.branch_id,
              offer.device_model_id,
              offer.offer_type,
              offer.quantity,
              offer.total_amount,
              offer.first_payment_amount ?? null,
              offer.installment_months ?? null,
              offer.currency,
              offer.discount_percentage ?? null,
              offer.applied_device_discount_id ?? null,
              offerCloserId,
              offerNoClosingReason,
              offer.customer_response,
              body.closing_notes ?? null,
              offerSaleReference,
              performedByUserId,
              offer.extension_reason_id ?? null,
            ],
          );
          cdpoId = normalizePositiveDbId(cdpoRows[0].id);
          if (cdpoId == null) {
            throw new ResultValidationError('معرف العرض الجديد المحفوظ غير صالح');
          }
          customerOffersCreated.push(cdpoId);
        }

        if (vt.source_open_task_id) {
          const openTaskOfferValues = [
            vt.source_open_task_id,
            offer.device_model_id,
            offer.offer_type,
            offer.quantity,
            offer.total_amount,
            offer.first_payment_amount ?? null,
            offer.installment_months ?? null,
            offer.currency,
            offer.discount_percentage ?? null,
            offer.applied_device_discount_id ?? null,
            offerCloserId,
            offerNoClosingReason,
            cdpoId,
            offerSaleReference,
          ];

          const writeResult = await persistOpenTaskPreOfferResult(db, {
            values: openTaskOfferValues,
            openTaskPreOfferId,
            sourceCustomerPreOfferId,
          });
          if (writeResult !== 'inserted') {
            if (offer.customer_response === 'accepted' && acceptedPreOfferId == null) {
              acceptedPreOfferId = cdpoId;
              acceptedOfferData = offer;
            }
            continue;
          }
        }

        if (offer.customer_response === 'accepted' && acceptedPreOfferId == null) {
          acceptedPreOfferId = cdpoId;
          acceptedOfferData = offer;
        }
      }
    }

    // ── 6. Update visit_tasks.status ───────────────────────────
    const newVtStatus = decision === 'cancelled' ? 'cancelled' : 'completed';
    let detachedBooking: Awaited<ReturnType<typeof detachOfficeBooking>> | null = null;
    if (!office) {
      await db.query(
        `UPDATE visit_tasks SET status = $1, updated_at = NOW() WHERE id = $2`,
        [newVtStatus, visitTaskId],
      );
    } else if (scheduledBooking) {
      detachedBooking = await detachOfficeBooking(db, scheduledBooking);
    }

    // ── 7. Reflect onto open_task ──────────────────────────────
    if (vt.source_open_task_id) {
      if (openTaskNewStatus === 'cancelled') {
        await db.query(
          `UPDATE open_tasks
              SET status = 'cancelled',
                  cancellation_reason = COALESCE($2, cancellation_reason),
                  updated_at = NOW()
            WHERE id = $1`,
          [vt.source_open_task_id, body.closing_notes ?? null],
        );
      } else if (openTaskNewStatus === 'needs_follow_up') {
        // Save last_waiting_status if currently in an active phase, then move back.
        await db.query(
          `UPDATE open_tasks
              SET last_waiting_status = CASE
                    WHEN status IN ('open', 'needs_follow_up') THEN status
                    ELSE COALESCE(last_waiting_status, 'open')
                  END,
                  status = 'needs_follow_up',
                  expected_date = COALESCE($2::date, expected_date),
                  expected_time = COALESCE($3, expected_time),
                  updated_at = NOW()
            WHERE id = $1`,
          [vt.source_open_task_id, openTaskExpectedDate, body.expected_time ?? null],
        );
      } else { // 'completed'
        await db.query(
          `UPDATE open_tasks
              SET last_waiting_status = CASE
                    WHEN status IN ('open', 'needs_follow_up') THEN status
                    ELSE last_waiting_status
                  END,
                  status = 'completed',
                  updated_at = NOW()
            WHERE id = $1`,
          [vt.source_open_task_id],
        );
      }
    }

    // ── 8. Cascade hints (contract + delivery chain) ───────────
    if (decision === 'device_sold') {
      cascadeHints.createContractFor = {
        deviceModelId:           body.sold_device_model_id!,
        offerType:               body.offer_type!,
        totalAmount:             body.offer_amount!,
        firstPaymentAmount:      null,
        installmentMonths:       body.installment_months ?? null,
        discountPercentage:      body.discount_percentage ?? null,
        closedByEmployeeId:      body.closed_by_employee_id ?? null,
        saleReferenceNumber:     deviceSoldSaleReference,
        sourceCustomerPreOfferId: null,
      };
    } else if (decision === 'offer_presented' && acceptedOfferData) {
      cascadeHints.createContractFor = {
        deviceModelId:           acceptedOfferData.device_model_id,
        offerType:               acceptedOfferData.offer_type,
        totalAmount:             acceptedOfferData.total_amount,
        firstPaymentAmount:      acceptedOfferData.first_payment_amount ?? null,
        installmentMonths:       acceptedOfferData.installment_months ?? null,
        discountPercentage:      acceptedOfferData.discount_percentage ?? null,
        closedByEmployeeId:      acceptedOfferData.closed_by_employee_id ?? body.closed_by_employee_id ?? null,
        saleReferenceNumber:     normalizeSaleReference(acceptedOfferData.sale_reference_number),
        sourceCustomerPreOfferId: acceptedPreOfferId,
      };
    }

    // ── 9. DEC-023 D2: effects journal the revert reads ────────
    if (demoTaskId != null) {
      const customerOfferIds = [...customerOffersUpdated.map(item => item.id), ...customerOffersCreated];
      const { rows: customerOffersAfter } = customerOfferIds.length > 0
        ? await db.query('SELECT * FROM customer_device_pre_offers WHERE id = ANY($1::bigint[]) ORDER BY id', [customerOfferIds])
        : { rows: [] as any[] };
      await db.query(
        `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
         VALUES ($1, 'device_demo', $2::jsonb)`,
        [visitTaskResultId, JSON.stringify({
          deviceDemoResultId: Number(deviceDemoResultId),
          saleReferenceNumber: deviceSoldSaleReference,
          taskOffers: { before: taskOffersBefore, after: await readTaskOffers() },
          customerOffers: { updated: customerOffersUpdated, createdIds: customerOffersCreated, after: customerOffersAfter },
          openTask: { id: demoTaskId, before: taskBefore, after: await readOpenTaskState() },
          visitTask: office ? null : { id: visitTaskId, before: vt.status, after: newVtStatus },
          detachedBooking,
        })],
      );
    }

    // ── 10. Auto-advance the visit if its guards pass ──────────
    const completion = office ? { completed: false } : await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceDemoResultId,
      openTaskNewStatus,
      openTaskExpectedDate,
      visitCompleted: completion.completed,
      cascadeHints,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ── Golden warranty: OFFER result (DEC-CT-17) ────────────────────────────────
// 3 outcomes: activated (create+activate a warranty per accepted device + baseline
// 01i reading + payments) / rescheduled (needs_follow_up) / cancelled (rejected).
interface GoldenOfferPaymentInput {
  method: string;
  amountValue?: number | null;
  currency?: string;
  exchangeRate?: number | null;
  amountSyp?: number | null;
  referenceNumber?: string | null;
  barterName?: string | null;
  barterValueSyp?: number | null;
  transferCompanyId?: number | null;
  entryType?: string;
  notes?: string | null;
}
interface GoldenOfferInstallmentInput {
  installmentNumber: number;
  dueDate: string;
  amountSyp: number;
}
interface GoldenOfferDeviceInput {
  installedDeviceId: number;
  months: number;
  totalValue?: number | null;
  visits?: number | null;
  reading?: Record<string, unknown> | null;
  // DEC-CT-17: three-axis payment + optional installment plan.
  paymentType?: 'cash' | 'installment';
  payments?: GoldenOfferPaymentInput[];
  installments?: GoldenOfferInstallmentInput[];
}
interface GoldenOfferResultBody {
  final_decision: 'activated' | 'rescheduled' | 'cancelled';
  receipt_date?: string | null;
  devices?: GoldenOfferDeviceInput[];
  reason_code?: string | null;
  expected_date?: string | null;
  expected_time?: string | null;
  closing_notes?: string | null;
}

interface GiftDeliveryResultBody {
  final_decision: GiftDeliveryFinalDecision;
  customer_acknowledged?: boolean;
  refusal_reason_id?: number | string | null;
  reschedule_reason_id?: number | string | null;
  rescheduled_date?: string | null;
  notes?: string | null;
  closing_notes?: string | null;
}

export const INSERT_GIFT_DELIVERY_RESULT_EVENTS_SQL = `
  INSERT INTO gift_record_events (
    gift_record_id, event_type, actor_user_id, previous_status, new_status, reason,
    metadata
  )
  SELECT record_id,
         'delivery_result_recorded',
         $3,
         previous_status,
         $4,
         $5,
         jsonb_build_object(
           'visitTaskId', $1::bigint,
           'visitTaskResultId', $2::bigint,
           'finalDecision', $6::text
         )
    FROM unnest($7::int[], $8::text[]) AS previous(record_id, previous_status)
`;

export async function insertGiftDeliveryResultEvents(
  db: Pick<PoolClient, 'query'>,
  input: {
    /** Null for an office result (DEC-027). */
    visitTaskId: number | null;
    visitTaskResultId: number;
    performedByUserId: number;
    newGiftStatus: string;
    closingNotes: string | null;
    decision: GiftDeliveryFinalDecision;
    giftRecordIds: number[];
    previousGiftStatuses: string[];
  },
) {
  await db.query(
    INSERT_GIFT_DELIVERY_RESULT_EVENTS_SQL,
    [
      input.visitTaskId,
      input.visitTaskResultId,
      input.performedByUserId,
      input.newGiftStatus,
      input.closingNotes,
      input.decision,
      input.giftRecordIds,
      input.previousGiftStatuses,
    ],
  );
}

export function applyGiftDeliveryResult(
  visitTaskId: number,
  body: GiftDeliveryResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; giftRecordIds: number[]; visitCompleted: boolean }> {
  return applyGiftResult({ channel: 'field_visit', visitTaskId }, body, performedByUserId, externalDb);
}

/**
 * DEC-027: gift delivery from the office — the beneficiary collects the gifts
 * at the branch. Successful delivery only, with the beneficiary's
 * acknowledgement; every linked gift record must still await delivery.
 */
export function applyOfficeGiftDeliveryResult(
  context: OfficeCollectionContext,
  body: GiftDeliveryResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; giftRecordIds: number[]; visitCompleted: boolean }> {
  return applyGiftResult({ ...context, channel: 'office' }, body, performedByUserId, externalDb);
}

async function applyGiftResult(
  context: { channel: 'field_visit'; visitTaskId: number } | (OfficeCollectionContext & { channel: 'office' }),
  body: GiftDeliveryResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; giftRecordIds: number[]; visitCompleted: boolean }> {
  const office = context.channel === 'office' ? context : null;
  const visitTaskId = context.channel === 'field_visit' ? context.visitTaskId : null;
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();
  try {
    if (!useExternal) await db.query('BEGIN');

    let vt: any;
    let scheduledBooking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number] | undefined;
    if (office) {
      // Visit start and cancellation take the visit row before its open tasks.
      const lockedVisits = await loadOfficeCollectionBookings(db, office.openTaskId, true);
      const { rows } = await db.query(
        `SELECT ot.id AS source_open_task_id, ot.task_type, ot.status AS open_task_status,
                ot.branch_id, c.branch_id AS client_branch_id
           FROM open_tasks ot JOIN clients c ON c.id = ot.client_id
          WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
        [office.openTaskId],
      );
      if (rows.length === 0) throw new ResultValidationError('مهمة تسليم الهدية غير موجودة', 404);
      vt = rows[0];
      if (vt.task_type !== 'gift_delivery') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا المسار خاص بتسليم الهدية`);
      }
      const branchId = Number(vt.branch_id);
      if (!isPositiveInteger(branchId) || branchId !== Number(vt.client_branch_id) || !office.authorizeBranch(branchId)) {
        throw new ResultValidationError('تسليم الهدية من المكتب مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
      }
      if (typeof office.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(office.submissionKey)) {
        throw new ResultValidationError('مفتاح تسجيل التسليم غير صالح');
      }
      // A resent request returns the result it already recorded.
      const { rows: [previous] } = await db.query(
        `SELECT r.id, r.reverted_at,
                ARRAY(SELECT s.gift_record_id FROM visit_task_gift_delivery_results s
                       WHERE s.visit_task_result_id = r.id ORDER BY s.gift_record_id) AS gift_record_ids
           FROM visit_task_results r
          WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'office'`,
        [office.openTaskId, office.submissionKey],
      );
      if (previous) {
        if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
        if (!useExternal) await db.query('COMMIT');
        return {
          visitTaskResultId: Number(previous.id),
          openTaskNewStatus: 'completed',
          giftRecordIds: (previous.gift_record_ids ?? []).map(Number),
          visitCompleted: false,
        };
      }
      const bookings = await loadOfficeCollectionBookings(db, office.openTaskId, false);
      const [booking] = bookings;
      if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
          || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
        throw new ResultValidationError(`لا يمكن تسليم الهدية من المكتب لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
      }
      if (booking && office.confirmedVisitId !== undefined && Number(booking.visit_id) !== office.confirmedVisitId) {
        throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
      }
      scheduledBooking = booking;
      const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
      if (!allowed.includes(vt.open_task_status)) {
        throw new ResultValidationError('حالة مهمة تسليم الهدية الحالية لا تسمح بالتسليم من المكتب', 409);
      }
      if (body.final_decision !== 'delivered_successfully') {
        throw new ResultValidationError('تسليم الهدية من المكتب يقبل التسليم الناجح فقط');
      }
    } else {
      await db.query(
        `SELECT ot.id FROM open_tasks ot
           JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
          WHERE vt.id = $1 FOR UPDATE OF ot`,
        [visitTaskId],
      );
      const { rows: vtRows } = await db.query(
        `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
                fv.status AS visit_status
           FROM visit_tasks vt
           JOIN field_visits fv ON fv.id = vt.field_visit_id
          WHERE vt.id = $1
          LIMIT 1`,
        [visitTaskId],
      );
      if (vtRows.length === 0) throw new ResultValidationError('visit_task غير موجود');
      vt = vtRows[0];
      if (vt.task_type !== 'gift_delivery') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" غير مدعوم في نتيجة تسليم الهدية`);
      }
      if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
        throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
      }
      if (!vt.source_open_task_id) {
        throw new ResultValidationError('مهمة تسليم الهدية يجب أن ترتبط بمهمة مفتوحة');
      }
    }
    const readOpenTaskState = async () => (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text
         FROM open_tasks WHERE id = $1`,
      [vt.source_open_task_id],
    )).rows[0];
    const taskBefore = await readOpenTaskState();

    const decision = body.final_decision;
    if (!['delivered_successfully', 'refused_gift', 'rescheduled'].includes(decision)) {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }
    if (decision === 'delivered_successfully' && body.customer_acknowledged !== true) {
      throw new ResultValidationError('إقرار الزبون بالاستلام مطلوب عند نجاح تسليم الهدية');
    }
    if (decision === 'refused_gift' && !isPositiveInteger(body.refusal_reason_id)) {
      throw new ResultValidationError('سبب رفض الهدية مطلوب');
    }
    if (decision === 'rescheduled') {
      if (!isPositiveInteger(body.reschedule_reason_id)) throw new ResultValidationError('سبب إعادة الجدولة مطلوب');
      if (!optionalDate(body.rescheduled_date)) throw new ResultValidationError('تاريخ إعادة الجدولة مطلوب');
    }

    const refusalReasonId = decision === 'refused_gift'
      ? await assertSystemListCategory(db, body.refusal_reason_id, 'gift_delivery_refusal_reasons', 'سبب رفض الهدية')
      : null;
    const rescheduleReasonId = decision === 'rescheduled'
      ? await assertSystemListCategory(db, body.reschedule_reason_id, 'gift_delivery_reschedule_reasons', 'سبب إعادة الجدولة')
      : null;

    const { rows: recordRows } = await db.query(
      `SELECT gr.id,
              gr.gift_definition_id,
              gr.approved_quantity,
              gr.status,
              gd.default_unit_label
         FROM gift_delivery_task_records gift_link
         JOIN gift_records gr ON gr.id = gift_link.gift_record_id
         JOIN gift_definitions gd ON gd.id = gr.gift_definition_id
        WHERE gift_link.open_task_id = $1
          AND gift_link.is_active = TRUE
          AND gr.status IN ('delivery_task_created', 'delivered', 'refused')
        ORDER BY gr.id`,
      [vt.source_open_task_id],
    );
    if (recordRows.length === 0) {
      throw new ResultValidationError('لا توجد سجلات هدايا نشطة مرتبطة بمهمة التسليم');
    }
    if (office && recordRows.some((row: any) => row.status !== 'delivery_task_created')) {
      throw new ResultValidationError('بعض هدايا المهمة لم تعد بانتظار التسليم — حدّث الصفحة', 409);
    }
    const giftRecordIds = recordRows.map((row: any) => Number(row.id));
    const previousGiftStatuses = recordRows.map((row: any) => String(row.status));
    const closingNotes = optionalText(body.closing_notes) ?? optionalText(body.notes);

    const { rows: vtrRows } = office ? await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'office', $2, $3, NULL, $4, $5) RETURNING id`,
      [office.openTaskId, office.submissionKey, decision, closingNotes, performedByUserId],
    ) : await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code = EXCLUDED.reason_code,
         closing_notes = EXCLUDED.closing_notes,
         closed_by = EXCLUDED.closed_by,
         closed_at = NOW(),
         updated_at = NOW()
       RETURNING id`,
      [
        visitTaskId,
        decision,
        decision === 'refused_gift'
          ? String(body.refusal_reason_id)
          : decision === 'rescheduled'
            ? String(body.reschedule_reason_id)
            : null,
        closingNotes,
        performedByUserId,
      ],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    await db.query(
      `INSERT INTO visit_task_gift_delivery_results (
         visit_task_result_id, gift_record_id, gift_definition_id,
         approved_quantity_snapshot, unit_label_snapshot,
         final_decision, customer_acknowledged,
         refusal_reason_id, reschedule_reason_id, rescheduled_date, notes,
         created_at, updated_at
       )
       SELECT $1, gr.id, gr.gift_definition_id, gr.approved_quantity, gd.default_unit_label,
              $2, $3, $4, $5, $6::date, $7, NOW(), NOW()
         FROM gift_records gr
         JOIN gift_definitions gd ON gd.id = gr.gift_definition_id
        WHERE gr.id = ANY($8::int[])
       ON CONFLICT (visit_task_result_id, gift_record_id) DO UPDATE SET
         gift_definition_id = EXCLUDED.gift_definition_id,
         approved_quantity_snapshot = EXCLUDED.approved_quantity_snapshot,
         unit_label_snapshot = EXCLUDED.unit_label_snapshot,
         final_decision = EXCLUDED.final_decision,
         customer_acknowledged = EXCLUDED.customer_acknowledged,
         refusal_reason_id = EXCLUDED.refusal_reason_id,
         reschedule_reason_id = EXCLUDED.reschedule_reason_id,
         rescheduled_date = EXCLUDED.rescheduled_date,
         notes = EXCLUDED.notes,
         updated_at = NOW()`,
      [
        visitTaskResultId,
        decision,
        body.customer_acknowledged === true,
        refusalReasonId,
        rescheduleReasonId,
        optionalDate(body.rescheduled_date),
        closingNotes,
        giftRecordIds,
      ],
    );

    const transition = giftDeliveryDecisionTransition(decision);
    let openTaskNewStatus: 'completed' | 'cancelled' | 'needs_follow_up';
    if (decision === 'delivered_successfully') {
      openTaskNewStatus = transition.openTaskStatus;
      await db.query(
        `UPDATE gift_records
            SET status = 'delivered', updated_by = $2, updated_at = NOW()
          WHERE id = ANY($1::int[])`,
        [giftRecordIds, performedByUserId],
      );
    } else if (decision === 'refused_gift') {
      openTaskNewStatus = transition.openTaskStatus;
      await db.query(
        `UPDATE gift_records
            SET status = 'refused', updated_by = $2, updated_at = NOW()
          WHERE id = ANY($1::int[])`,
        [giftRecordIds, performedByUserId],
      );
    } else {
      openTaskNewStatus = transition.openTaskStatus;
      await db.query(
        `UPDATE gift_records
            SET status = 'delivery_task_created', updated_by = $2, updated_at = NOW()
          WHERE id = ANY($1::int[])`,
        [giftRecordIds, performedByUserId],
      );
    }

    const newGiftStatus = transition.giftStatus;
    await insertGiftDeliveryResultEvents(db, {
      visitTaskId,
      visitTaskResultId,
      performedByUserId,
      newGiftStatus,
      closingNotes,
      decision,
      giftRecordIds,
      previousGiftStatuses,
    });

    let detachedBooking: Awaited<ReturnType<typeof detachOfficeBooking>> | null = null;
    if (!office) {
      await db.query(
        `UPDATE visit_tasks
            SET status = 'completed', updated_at = NOW()
          WHERE id = $1`,
        [visitTaskId],
      );
    } else if (scheduledBooking) {
      detachedBooking = await detachOfficeBooking(db, scheduledBooking);
    }

    if (openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                updated_at = NOW()
          WHERE id = $1`,
        [vt.source_open_task_id, optionalDate(body.rescheduled_date)],
      );
    } else if (openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [vt.source_open_task_id, closingNotes ?? 'refused_gift'],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET status = 'completed', updated_at = NOW()
          WHERE id = $1`,
        [vt.source_open_task_id],
      );
    }

    // DEC-023 D2: the effects journal the revert reads.
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'gift_delivery', $2::jsonb)`,
      [visitTaskResultId, JSON.stringify({
        giftRecords: giftRecordIds.map((id, i) => ({ id, before: previousGiftStatuses[i], after: newGiftStatus })),
        openTask: { id: Number(vt.source_open_task_id), before: taskBefore, after: await readOpenTaskState() },
        visitTask: office ? null : { id: visitTaskId, before: vt.status, after: 'completed' },
        detachedBooking,
      })],
    );
    await issueTaskResultReceipt(db, visitTaskResultId);
    const completion = office ? { completed: false } : await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);
    if (!useExternal) await db.query('COMMIT');
    return { visitTaskResultId, openTaskNewStatus, giftRecordIds, visitCompleted: completion.completed };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

export function applyGoldenWarrantyOfferResult(
  visitTaskId: number,
  body: GoldenOfferResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; visitCompleted: boolean; createdWarrantyIds: number[] }> {
  return applyGoldenOfferResult({ channel: 'field_visit', visitTaskId }, body, performedByUserId, externalDb);
}

/**
 * DEC-027: golden warranty offer accepted in the office. Activation only; the
 * payments taken are linked to the result, and the effects journal lists every
 * warranty, installment, payment, ledger movement and collection task created,
 * so the revert can undo them (DEC-023 D15).
 */
export function applyOfficeGoldenWarrantyOfferResult(
  context: OfficeCollectionContext,
  body: GoldenOfferResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; visitCompleted: boolean; createdWarrantyIds: number[] }> {
  return applyGoldenOfferResult({ ...context, channel: 'office' }, body, performedByUserId, externalDb);
}

async function applyGoldenOfferResult(
  context: { channel: 'field_visit'; visitTaskId: number } | (OfficeCollectionContext & { channel: 'office' }),
  body: GoldenOfferResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; visitCompleted: boolean; createdWarrantyIds: number[] }> {
  const office = context.channel === 'office' ? context : null;
  const visitTaskId = context.channel === 'field_visit' ? context.visitTaskId : null;
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();
  try {
    if (!useExternal) await db.query('BEGIN');

    let vt: any;
    let scheduledBooking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number] | undefined;
    if (office) {
      // Visit start and cancellation take the visit row before its open tasks.
      const lockedVisits = await loadOfficeCollectionBookings(db, office.openTaskId, true);
      const { rows } = await db.query(
        `SELECT ot.id AS source_open_task_id, ot.task_type, ot.status AS open_task_status, ot.contract_id,
                ot.branch_id, c.branch_id AS client_branch_id, ot.source_service_request_id,
                sr.request_type AS source_request_type,
                sr.installed_device_id AS requested_installed_device_id,
                sr.requested_warranty_months
           FROM open_tasks ot
           JOIN clients c ON c.id = ot.client_id
           LEFT JOIN service_requests sr ON sr.id = ot.source_service_request_id
          WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
        [office.openTaskId],
      );
      if (rows.length === 0) throw new ResultValidationError('مهمة عرض الكفالة غير موجودة', 404);
      vt = rows[0];
      if (vt.task_type !== 'golden_warranty_offer') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا المسار خاص بعرض الكفالة الذهبية`);
      }
      const branchId = Number(vt.branch_id);
      if (!isPositiveInteger(branchId) || branchId !== Number(vt.client_branch_id) || !office.authorizeBranch(branchId)) {
        throw new ResultValidationError('تفعيل الكفالة من المكتب مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
      }
      if (typeof office.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(office.submissionKey)) {
        throw new ResultValidationError('مفتاح تسجيل التفعيل غير صالح');
      }
      // A resent request returns the result it already recorded.
      const { rows: [previous] } = await db.query(
        `SELECT r.id, r.reverted_at,
                ARRAY(SELECT (w->>'warrantyId')::int FROM task_result_effects e,
                       jsonb_array_elements(e.payload->'warranties') w
                       WHERE e.visit_task_result_id = r.id AND e.effect_type = 'golden_warranty_offer') AS warranty_ids
           FROM visit_task_results r
          WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'office'`,
        [office.openTaskId, office.submissionKey],
      );
      if (previous) {
        if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
        if (!useExternal) await db.query('COMMIT');
        return {
          visitTaskResultId: Number(previous.id), openTaskNewStatus: 'completed', visitCompleted: false,
          createdWarrantyIds: (previous.warranty_ids ?? []).map(Number),
        };
      }
      const bookings = await loadOfficeCollectionBookings(db, office.openTaskId, false);
      const [booking] = bookings;
      if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
          || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
        throw new ResultValidationError(`لا يمكن تفعيل الكفالة من المكتب لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
      }
      if (booking && office.confirmedVisitId !== undefined && Number(booking.visit_id) !== office.confirmedVisitId) {
        throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
      }
      scheduledBooking = booking;
      const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
      if (!allowed.includes(vt.open_task_status)) {
        throw new ResultValidationError('حالة مهمة عرض الكفالة الحالية لا تسمح بالتفعيل من المكتب', 409);
      }
      if (body.final_decision !== 'activated') {
        throw new ResultValidationError('عرض الكفالة من المكتب يقبل التفعيل فقط');
      }
    } else {
      await db.query(
        `SELECT ot.id FROM open_tasks ot
           JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
          WHERE vt.id = $1 FOR UPDATE OF ot`,
        [visitTaskId],
      );
      const { rows: vtRows } = await db.query(
        `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
                fv.status AS visit_status, fv.branch_id, ot.contract_id,
                ot.source_service_request_id,
                sr.request_type AS source_request_type,
                sr.installed_device_id AS requested_installed_device_id,
                sr.requested_warranty_months
           FROM visit_tasks vt
           JOIN field_visits fv ON fv.id = vt.field_visit_id
           LEFT JOIN open_tasks ot ON ot.id = vt.source_open_task_id
           LEFT JOIN service_requests sr ON sr.id = ot.source_service_request_id
          WHERE vt.id = $1 LIMIT 1`,
        [visitTaskId],
      );
      if (vtRows.length === 0) throw new ResultValidationError('visit_task غير موجود');
      vt = vtRows[0];
      if (vt.task_type !== 'golden_warranty_offer') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا الـ service لعرض الكفالة الذهبية فقط`);
      }
      if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
        throw new ResultValidationError(`لا يمكن تسجيل النتيجة — الزيارة في حالة "${vt.visit_status}"`);
      }
      if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
        throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
      }
    }
    const offerTaskId = vt.source_open_task_id ? Number(vt.source_open_task_id) : null;
    const readOpenTaskState = async () => offerTaskId == null ? null : (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text, expected_time
         FROM open_tasks WHERE id = $1`,
      [offerTaskId],
    )).rows[0];
    const taskBefore = await readOpenTaskState();
    const warrantyEffects: Array<Record<string, unknown>> = [];

    const decision = body.final_decision;
    if (!['activated', 'rescheduled', 'cancelled'].includes(decision)) {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }

    let openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled' = 'completed';
    let openTaskExpectedDate: string | null = null;

    if (decision === 'rescheduled') {
      if (!body.reason_code) throw new ResultValidationError('سبب التفعيل لاحقاً مطلوب');
      if (!optionalDate(body.expected_date)) throw new ResultValidationError('التاريخ المتوقع مطلوب');
      openTaskNewStatus = 'needs_follow_up';
      openTaskExpectedDate = body.expected_date ?? null;
    } else if (decision === 'cancelled') {
      if (!body.reason_code) throw new ResultValidationError('سبب الرفض مطلوب');
      openTaskNewStatus = 'cancelled';
    } else {
      if (!Array.isArray(body.devices) || body.devices.length === 0) {
        throw new ResultValidationError('يجب تحديد جهاز واحد على الأقل للتفعيل');
      }
      if (vt.source_request_type === 'golden_warranty') {
        if (body.devices.length !== 1) {
          throw new ResultValidationError('طلب الكفالة الذهبية يسمح بتفعيل جهاز واحد فقط');
        }
        const lockedDeviceId = Number(vt.requested_installed_device_id);
        const lockedMonths = Number(vt.requested_warranty_months);
        if (
          Number(body.devices[0].installedDeviceId) !== lockedDeviceId
          || Number(body.devices[0].months) !== lockedMonths
        ) {
          throw new ResultValidationError('لا يمكن تغيير الجهاز أو مدة الكفالة المقفلة في الطلب');
        }
      }
    }

    const { rows: vtrRows } = office ? await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'office', $2, $3, NULL, $4, $5) RETURNING id`,
      [office.openTaskId, office.submissionKey, decision, body.closing_notes ?? null, performedByUserId],
    ) : await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision, reason_code = EXCLUDED.reason_code,
         closing_notes = EXCLUDED.closing_notes, closed_by = EXCLUDED.closed_by,
         closed_at = NOW(), updated_at = NOW()
       RETURNING id`,
      [visitTaskId, decision, body.reason_code ?? null, body.closing_notes ?? null, performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const createdWarrantyIds: number[] = [];
    if (decision === 'activated') {
      const receiptDate = body.receipt_date ?? new Date().toISOString().slice(0, 10);
      for (const d of body.devices!) {
        const deviceId = Number(d.installedDeviceId);
        const months = Number(d.months);
        if (!Number.isFinite(deviceId) || !Number.isFinite(months) || months <= 0) {
          throw new ResultValidationError('بيانات الجهاز أو المدة غير صالحة');
        }
        const { rows: [deviceBefore] } = await db.query(
          'SELECT golden_warranty_end_date::text AS end_date FROM installed_devices WHERE id = $1 FOR UPDATE',
          [deviceId],
        );
        const { rows: act } = await db.query(
          `SELECT id FROM device_warranties WHERE device_id=$1 AND status='active' AND end_date > $2 LIMIT 1`,
          [deviceId, receiptDate],
        );
        if (act[0]) throw new ResultValidationError(`الجهاز #${deviceId} عليه كفالة فعّالة لم تنتهِ بعد`);
        const totalValue = d.totalValue != null ? Number(d.totalValue) : null;
        const paymentType: 'cash' | 'installment' = d.paymentType === 'installment' ? 'installment' : 'cash';
        const installments = paymentType === 'installment' && Array.isArray(d.installments) ? d.installments : [];
        if (paymentType === 'installment') {
          if (totalValue == null || !(totalValue > 0)) {
            throw new ResultValidationError(`الجهاز #${deviceId}: قيمة الكفالة مطلوبة عند الدفع بالتقسيط`);
          }
          if (installments.length === 0) {
            throw new ResultValidationError(`الجهاز #${deviceId}: يجب توليد أقساط عند الدفع بالتقسيط`);
          }
        }
        const installmentsCount = paymentType === 'installment' ? installments.length : null;
        const { rows: wRows } = await db.query(
          `INSERT INTO device_warranties
             (device_id, warranty_type, start_date, end_date, months, visits, total_value,
              status, activated_at, source_task_id, offer_task_id, payment_type, installments_count)
           VALUES ($1,'golden',$2,($2::date + make_interval(months => $3::int))::date,$3::int,$4,$5,'active',now(),$6,$6,$7,$8)
           RETURNING id`,
          [deviceId, receiptDate, months, d.visits ?? null, totalValue, vt.source_open_task_id,
           paymentType, installmentsCount],
        );
        const warrantyId: number = wRows[0].id;
        createdWarrantyIds.push(warrantyId);

        // Installment schedule (mirrors contract_installments). Confirmed on
        // creation since the plan is agreed at activation time.
        for (const inst of installments) {
          const amt = Number(inst.amountSyp) || 0;
          await db.query(
            `INSERT INTO device_warranty_installments
               (warranty_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
             VALUES ($1,$2,$3,$4,$4,true)`,
            [warrantyId, inst.installmentNumber, inst.dueDate, amt],
          );
        }

        await insertTechnicalState(db, {
          installedDeviceId: deviceId,
          openTaskId: vt.source_open_task_id,
          contractId: vt.contract_id ?? null,
          taskTypeSnapshot: 'golden_warranty_offer',
          phase: 'baseline',
          recordedBy: performedByUserId,
          reading: d.reading ?? null,
        });

        if (Array.isArray(d.payments)) {
          for (const p of d.payments) {
            const isBarter = p.method === 'barter';
            const av = Number(p.amountValue) || 0;
            // Non-barter rows need a positive amount; barter carries its value
            // in barter_value_syp instead.
            if (!isBarter && !(av > 0)) continue;
            const er = p.exchangeRate != null ? Number(p.exchangeRate) : null;
            const syp = p.amountSyp != null ? Number(p.amountSyp)
              : isBarter ? (Number(p.barterValueSyp) || 0)
              : (er ? av * er : av);
            if (!(syp >= 0) || (isBarter && !(syp > 0))) continue;
            await db.query(
              `INSERT INTO device_warranty_payments
                 (warranty_id, method, currency, amount_value, exchange_rate, amount_syp,
                  reference_number, barter_name, barter_value_syp, transfer_company_id,
                  received_by_employee_id, notes, entry_type, visit_task_result_id)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
              [warrantyId, p.method, p.currency ?? 'SYP', av, er, syp,
               p.referenceNumber ?? null, p.barterName ?? null,
               isBarter ? syp : (p.barterValueSyp ?? null),
               p.transferCompanyId ?? null, performedByUserId,
               p.notes ?? null, office ? 'collection' : (p.entryType ?? 'collection'),
               office ? visitTaskResultId : null],
            );
          }
        }

        // Sale + installment charges and the payments taken at activation → unified ledger.
        await syncGoldenWarrantyMovements(db, warrantyId, performedByUserId);
        // Each installment is a receivable collected through the usual collection queue.
        const collectionTasks = installments.length > 0
          ? await createInstallmentCollectionTasksForWarranty(db, warrantyId, performedByUserId)
          : { created: [] as number[] };

        await db.query(
          `UPDATE installed_devices d SET golden_warranty_end_date = (
             SELECT MAX(w.end_date) FROM device_warranties w
              WHERE w.device_id = d.id AND w.warranty_type='golden' AND w.status='active')
           WHERE d.id = $1`,
          [deviceId],
        );
        // One client: the reads run one after another.
        const { rows: [deviceAfter] } = await db.query('SELECT golden_warranty_end_date::text AS end_date FROM installed_devices WHERE id = $1', [deviceId]);
        const { rows: installmentRows } = await db.query('SELECT id FROM device_warranty_installments WHERE warranty_id = $1 ORDER BY id', [warrantyId]);
        const { rows: paymentRows } = await db.query('SELECT id FROM device_warranty_payments WHERE warranty_id = $1 ORDER BY id', [warrantyId]);
        const { rows: movementRows } = await db.query(
            `SELECT id, kind, source_type AS "sourceType", source_ref_id AS "sourceRefId" FROM financial_movements
              WHERE source_id = $1 AND source_type IN ('golden_warranty', 'golden_warranty_installment', 'golden_warranty_payment')
              ORDER BY id`,
            [warrantyId],
          );
        warrantyEffects.push({
          warrantyId: Number(warrantyId),
          deviceId,
          deviceGoldenEnd: { before: deviceBefore?.end_date ?? null, after: deviceAfter?.end_date ?? null },
          installmentIds: installmentRows.map((row: any) => Number(row.id)),
          paymentIds: paymentRows.map((row: any) => Number(row.id)),
          movements: movementRows.map((row: any) => ({ ...row, id: Number(row.id), sourceRefId: Number(row.sourceRefId) })),
          collectionTaskIds: collectionTasks.created.map(Number),
        });
      }
    }

    const newVtStatus = decision === 'cancelled' ? 'cancelled' : 'completed';
    let detachedBooking: Awaited<ReturnType<typeof detachOfficeBooking>> | null = null;
    if (!office) {
      await db.query(`UPDATE visit_tasks SET status = $1, updated_at = NOW() WHERE id = $2`, [newVtStatus, visitTaskId]);
    } else if (scheduledBooking) {
      detachedBooking = await detachOfficeBooking(db, scheduledBooking);
    }

    if (vt.source_open_task_id) {
      if (openTaskNewStatus === 'cancelled') {
        await db.query(
          `UPDATE open_tasks SET status='cancelled', cancellation_reason=COALESCE($2, cancellation_reason), updated_at=NOW() WHERE id=$1`,
          [vt.source_open_task_id, body.reason_code ?? null],
        );
      } else if (openTaskNewStatus === 'needs_follow_up') {
        await db.query(
          `UPDATE open_tasks SET last_waiting_status = CASE WHEN status IN ('open','needs_follow_up') THEN status ELSE COALESCE(last_waiting_status,'open') END,
                  status='needs_follow_up', expected_date=COALESCE($2::date, expected_date), expected_time=COALESCE($3, expected_time), updated_at=NOW() WHERE id=$1`,
          [vt.source_open_task_id, openTaskExpectedDate, body.expected_time ?? null],
        );
      } else {
        await db.query(`UPDATE open_tasks SET status='completed', updated_at=NOW() WHERE id=$1`, [vt.source_open_task_id]);
      }
    }

    // DEC-023 D2: the effects journal the revert reads (D15 lists what it undoes).
    if (offerTaskId != null) {
      await db.query(
        `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
         VALUES ($1, 'golden_warranty_offer', $2::jsonb)`,
        [visitTaskResultId, JSON.stringify({
          warranties: warrantyEffects,
          openTask: { id: offerTaskId, before: taskBefore, after: await readOpenTaskState() },
          visitTask: office ? null : { id: visitTaskId, before: vt.status, after: newVtStatus },
          detachedBooking,
        })],
      );
    }
    await issueTaskResultReceipt(db, visitTaskResultId);
    const completion = office ? { completed: false } : await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);
    if (!useExternal) await db.query('COMMIT');
    return { visitTaskResultId, openTaskNewStatus, visitCompleted: completion.completed, createdWarrantyIds };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ── Golden warranty: CARD DELIVERY result (DEC-CT-17) ────────────────────────
// 3 outcomes: delivered (recipient + auto date, stamps card_delivery_task_id) /
// rescheduled (needs_follow_up) / cancelled (rejected receipt).
interface GoldenCardResultBody {
  final_decision: 'delivered' | 'rescheduled' | 'cancelled';
  recipient_type?: 'customer' | 'other';
  recipient_name?: string | null;
  reason_code?: string | null;
  expected_date?: string | null;
  expected_time?: string | null;
  closing_notes?: string | null;
}

export function applyGoldenWarrantyCardDeliveryResult(
  visitTaskId: number,
  body: GoldenCardResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; visitCompleted: boolean; deliveredCount: number }> {
  return applyGoldenCardResult({ channel: 'field_visit', visitTaskId }, body, performedByUserId, externalDb);
}

/**
 * DEC-027: VIP card delivery from the office — the customer (or a named
 * person on their behalf) collects the golden warranty card at the branch.
 * Successful delivery only; every linked warranty must still await its card.
 */
export function applyOfficeGoldenWarrantyCardDeliveryResult(
  context: OfficeCollectionContext,
  body: GoldenCardResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; visitCompleted: boolean; deliveredCount: number }> {
  return applyGoldenCardResult({ ...context, channel: 'office' }, body, performedByUserId, externalDb);
}

async function applyGoldenCardResult(
  context: { channel: 'field_visit'; visitTaskId: number } | (OfficeCollectionContext & { channel: 'office' }),
  body: GoldenCardResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; visitCompleted: boolean; deliveredCount: number }> {
  const office = context.channel === 'office' ? context : null;
  const visitTaskId = context.channel === 'field_visit' ? context.visitTaskId : null;
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();
  try {
    if (!useExternal) await db.query('BEGIN');

    let vt: any;
    let scheduledBooking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number] | undefined;
    if (office) {
      // Visit start and cancellation take the visit row before its open tasks.
      const lockedVisits = await loadOfficeCollectionBookings(db, office.openTaskId, true);
      const { rows } = await db.query(
        `SELECT ot.id AS source_open_task_id, ot.task_type, ot.status AS open_task_status, ot.device_id,
                ot.branch_id, c.branch_id AS client_branch_id
           FROM open_tasks ot JOIN clients c ON c.id = ot.client_id
          WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
        [office.openTaskId],
      );
      if (rows.length === 0) throw new ResultValidationError('مهمة تسليم الكرت غير موجودة', 404);
      vt = rows[0];
      if (vt.task_type !== 'golden_warranty_card_delivery') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا المسار خاص بتسليم كرت الكفالة`);
      }
      const branchId = Number(vt.branch_id);
      if (!isPositiveInteger(branchId) || branchId !== Number(vt.client_branch_id) || !office.authorizeBranch(branchId)) {
        throw new ResultValidationError('تسليم الكرت من المكتب مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
      }
      if (typeof office.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(office.submissionKey)) {
        throw new ResultValidationError('مفتاح تسجيل التسليم غير صالح');
      }
      // A resent request returns the result it already recorded.
      const { rows: [previous] } = await db.query(
        `SELECT r.id, r.reverted_at FROM visit_task_results r
          WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'office'`,
        [office.openTaskId, office.submissionKey],
      );
      if (previous) {
        if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
        const { rows: [{ count }] } = await db.query(
          `SELECT count(*)::int AS count FROM open_task_golden_warranties WHERE task_id = $1 AND link_status = 'delivered'`,
          [office.openTaskId],
        );
        if (!useExternal) await db.query('COMMIT');
        return { visitTaskResultId: Number(previous.id), openTaskNewStatus: 'completed', visitCompleted: false, deliveredCount: count };
      }
      const bookings = await loadOfficeCollectionBookings(db, office.openTaskId, false);
      const [booking] = bookings;
      if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
          || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
        throw new ResultValidationError(`لا يمكن تسليم الكرت من المكتب لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
      }
      if (booking && office.confirmedVisitId !== undefined && Number(booking.visit_id) !== office.confirmedVisitId) {
        throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
      }
      scheduledBooking = booking;
      const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
      if (!allowed.includes(vt.open_task_status)) {
        throw new ResultValidationError('حالة مهمة تسليم الكرت الحالية لا تسمح بالتسليم من المكتب', 409);
      }
      if (body.final_decision !== 'delivered') {
        throw new ResultValidationError('تسليم الكرت من المكتب يقبل التسليم الناجح فقط');
      }
    } else {
      await db.query(
        `SELECT ot.id FROM open_tasks ot
           JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
          WHERE vt.id = $1 FOR UPDATE OF ot`,
        [visitTaskId],
      );
      const { rows: vtRows } = await db.query(
        `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
                fv.status AS visit_status, ot.device_id
           FROM visit_tasks vt
           JOIN field_visits fv ON fv.id = vt.field_visit_id
           LEFT JOIN open_tasks ot ON ot.id = vt.source_open_task_id
          WHERE vt.id = $1 LIMIT 1`,
        [visitTaskId],
      );
      if (vtRows.length === 0) throw new ResultValidationError('visit_task غير موجود');
      vt = vtRows[0];
      if (vt.task_type !== 'golden_warranty_card_delivery') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا الـ service لتسليم كرت الكفالة فقط`);
      }
      if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
        throw new ResultValidationError(`لا يمكن تسجيل النتيجة — الزيارة في حالة "${vt.visit_status}"`);
      }
    }
    const taskId = vt.source_open_task_id ? Number(vt.source_open_task_id) : null;
    const readOpenTaskState = async () => taskId == null ? null : (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text, expected_time
         FROM open_tasks WHERE id = $1`,
      [taskId],
    )).rows[0];
    const readCardLinks = async () => taskId == null ? [] : (await db.query(
      `SELECT link.warranty_id AS "warrantyId", link.link_status AS "linkStatus",
              w.card_delivery_task_id AS "cardDeliveryTaskId"
         FROM open_task_golden_warranties link
         JOIN device_warranties w ON w.id = link.warranty_id
        WHERE link.task_id = $1 ORDER BY link.warranty_id`,
      [taskId],
    )).rows;
    const taskBefore = await readOpenTaskState();
    const linksBefore = await readCardLinks();

    const decision = body.final_decision;
    if (!['delivered', 'rescheduled', 'cancelled'].includes(decision)) {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }

    let openTaskNewStatus: 'completed' | 'needs_follow_up' | 'cancelled' = 'completed';
    let openTaskExpectedDate: string | null = null;
    let closingNotes = body.closing_notes ?? null;
    // DEC-023 D19: kept in the journal as well as in the notes, so a correction reads it as recorded.
    let deliveredTo: { type: 'customer' | 'other'; name: string } | null = null;

    if (decision === 'rescheduled') {
      if (!body.reason_code) throw new ResultValidationError('سبب إعادة الجدولة مطلوب');
      if (!optionalDate(body.expected_date)) throw new ResultValidationError('التاريخ المتوقع مطلوب');
      openTaskNewStatus = 'needs_follow_up';
      openTaskExpectedDate = body.expected_date ?? null;
    } else if (decision === 'cancelled') {
      if (!body.reason_code) throw new ResultValidationError('سبب الرفض مطلوب');
      openTaskNewStatus = 'cancelled';
    } else {
      const recipient = body.recipient_type === 'other' ? (body.recipient_name ?? '').trim() : 'الزبون';
      if (body.recipient_type === 'other' && !recipient) {
        throw new ResultValidationError('اسم المستلِم مطلوب عند التسليم لشخص آخر');
      }
      closingNotes = `تم تسليم الكرت إلى: ${recipient}${closingNotes ? ` — ${closingNotes}` : ''}`;
      deliveredTo = { type: body.recipient_type === 'other' ? 'other' : 'customer', name: recipient };
    }

    const { rows: vtrRows } = office ? await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'office', $2, $3, NULL, $4, $5) RETURNING id`,
      [office.openTaskId, office.submissionKey, decision, closingNotes, performedByUserId],
    ) : await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision, reason_code = EXCLUDED.reason_code,
         closing_notes = EXCLUDED.closing_notes, closed_by = EXCLUDED.closed_by,
         closed_at = NOW(), updated_at = NOW()
       RETURNING id`,
      [visitTaskId, decision, body.reason_code ?? null, closingNotes, performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    let deliveredCount = 0;
    if (decision === 'delivered') {
      deliveredCount = await deliverGoldenWarrantyCardLinks(db, Number(vt.source_open_task_id));
    } else if (decision === 'cancelled') {
      await assertActiveGoldenWarrantyCardLinks(db, Number(vt.source_open_task_id));
      await cancelGoldenWarrantyCardLinks(db, Number(vt.source_open_task_id));
    } else {
      // Rescheduling continues this exact attempt and preserves its links.
      await assertActiveGoldenWarrantyCardLinks(db, Number(vt.source_open_task_id));
    }

    const deliveryIssue = getGoldenWarrantyDeliveryResultIssue(decision, deliveredCount);
    if (deliveryIssue) {
      throw new ResultValidationError(deliveryIssue);
    }

    const newVtStatus = decision === 'cancelled' ? 'cancelled' : 'completed';
    let detachedBooking: Awaited<ReturnType<typeof detachOfficeBooking>> | null = null;
    if (!office) {
      await db.query(`UPDATE visit_tasks SET status = $1, updated_at = NOW() WHERE id = $2`, [newVtStatus, visitTaskId]);
    } else if (scheduledBooking) {
      detachedBooking = await detachOfficeBooking(db, scheduledBooking);
    }

    if (vt.source_open_task_id) {
      if (openTaskNewStatus === 'cancelled') {
        await db.query(
          `UPDATE open_tasks SET status='cancelled', cancellation_reason=COALESCE($2, cancellation_reason), updated_at=NOW() WHERE id=$1`,
          [vt.source_open_task_id, body.reason_code ?? null],
        );
      } else if (openTaskNewStatus === 'needs_follow_up') {
        await db.query(
          `UPDATE open_tasks SET last_waiting_status = CASE WHEN status IN ('open','needs_follow_up') THEN status ELSE COALESCE(last_waiting_status,'open') END,
                  status='needs_follow_up', expected_date=COALESCE($2::date, expected_date), expected_time=COALESCE($3, expected_time), updated_at=NOW() WHERE id=$1`,
          [vt.source_open_task_id, openTaskExpectedDate, body.expected_time ?? null],
        );
      } else {
        await db.query(`UPDATE open_tasks SET status='completed', updated_at=NOW() WHERE id=$1`, [vt.source_open_task_id]);
      }
    }

    // DEC-023 D2: the effects journal the revert reads.
    if (taskId != null) {
      const linksAfter = await readCardLinks();
      await db.query(
        `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
         VALUES ($1, 'golden_warranty_card_delivery', $2::jsonb)`,
        [visitTaskResultId, JSON.stringify({
          cards: linksBefore.map((before: any) => ({
            warrantyId: Number(before.warrantyId),
            before: { linkStatus: before.linkStatus, cardDeliveryTaskId: before.cardDeliveryTaskId },
            after: (({ linkStatus, cardDeliveryTaskId }: any) => ({ linkStatus, cardDeliveryTaskId }))(
              linksAfter.find((row: any) => Number(row.warrantyId) === Number(before.warrantyId)) ?? {},
            ),
          })),
          openTask: { id: taskId, before: taskBefore, after: await readOpenTaskState() },
          visitTask: office ? null : { id: visitTaskId, before: vt.status, after: newVtStatus },
          detachedBooking,
          recipient: deliveredTo,
        })],
      );
    }
    await issueTaskResultReceipt(db, visitTaskResultId);
    const completion = office ? { completed: false } : await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);
    if (!useExternal) await db.query('COMMIT');
    return { visitTaskResultId, openTaskNewStatus, visitCompleted: completion.completed, deliveredCount };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

export function applyDeviceDeliveryResult(
  visitTaskId: number,
  body: DeviceDeliveryResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceDeliveryReflectionResult> {
  return applyDeliveryResult({ channel: 'field_visit', visitTaskId }, body, performedByUserId, externalDb);
}

/**
 * DEC-027: «تسليم من المقر» — the customer picks the device up at the branch.
 * Same applier and effects journal as the visit delivery; only a successful
 * delivery is accepted, the recording employee is the deliverer, and a task
 * booked on a not-started visit is detached from it (D5).
 */
export function applyOfficeDeviceDeliveryResult(
  context: OfficeCollectionContext,
  body: DeviceDeliveryResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceDeliveryReflectionResult> {
  return applyDeliveryResult({ ...context, channel: 'office' }, body, performedByUserId, externalDb);
}

async function applyDeliveryResult(
  context: { channel: 'field_visit'; visitTaskId: number } | (OfficeCollectionContext & { channel: 'office' }),
  bodyIn: DeviceDeliveryResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceDeliveryReflectionResult> {
  const office = context.channel === 'office' ? context : null;
  const visitTaskId = context.channel === 'field_visit' ? context.visitTaskId : null;
  let body = bodyIn;
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    let vt: any;
    let scheduledBooking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number] | undefined;
    if (office) {
      // Visit start and cancellation take the visit row before its open tasks.
      const lockedVisits = await loadOfficeCollectionBookings(db, office.openTaskId, true);
      const { rows } = await db.query(
        `SELECT ot.id AS open_task_id, ot.task_type, ot.status AS open_task_status,
                ot.contract_id, ot.device_id, ot.reason, ot.delivery_address, ot.priority, ot.notes,
                ot.branch_id, ot.client_id, c.branch_id AS client_branch_id, b.name AS branch_name
           FROM open_tasks ot
           JOIN clients c ON c.id = ot.client_id
           LEFT JOIN branches b ON b.id = ot.branch_id
          WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
        [office.openTaskId],
      );
      if (rows.length === 0) throw new ResultValidationError('مهمة التسليم غير موجودة', 404);
      vt = rows[0];
      if (vt.task_type !== 'device_delivery') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا المسار خاص بتسليم الجهاز`);
      }
      const branchId = Number(vt.branch_id);
      if (!isPositiveInteger(branchId) || branchId !== Number(vt.client_branch_id) || !office.authorizeBranch(branchId)) {
        throw new ResultValidationError('التسليم من المقر مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
      }
      if (typeof office.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(office.submissionKey)) {
        throw new ResultValidationError('مفتاح تسجيل التسليم غير صالح');
      }
      // A resent request returns the result it already recorded.
      const { rows: [previous] } = await db.query(
        `SELECT r.id, r.reverted_at, s.id AS side_id,
                (SELECT (e.payload->>'createdInstallationTaskId')::int FROM task_result_effects e
                  WHERE e.visit_task_result_id = r.id AND e.effect_type = 'device_delivery'
                  ORDER BY e.id DESC LIMIT 1) AS created_installation_task_id
           FROM visit_task_results r
           JOIN visit_task_device_delivery_results s ON s.visit_task_result_id = r.id
          WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'office'`,
        [office.openTaskId, office.submissionKey],
      );
      if (previous) {
        if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
        if (!useExternal) await db.query('COMMIT');
        return {
          visitTaskResultId: Number(previous.id),
          deviceDeliveryResultId: Number(previous.side_id),
          openTaskNewStatus: 'completed',
          deviceNewStatus: 'delivered',
          createdInstallationTaskId: previous.created_installation_task_id == null ? null : Number(previous.created_installation_task_id),
          visitCompleted: false,
        };
      }
      const bookings = await loadOfficeCollectionBookings(db, office.openTaskId, false);
      const [booking] = bookings;
      if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
          || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
        throw new ResultValidationError(`لا يمكن التسليم من المقر لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
      }
      if (booking && office.confirmedVisitId !== undefined && Number(booking.visit_id) !== office.confirmedVisitId) {
        throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
      }
      scheduledBooking = booking;
      const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
      if (!allowed.includes(vt.open_task_status)) {
        throw new ResultValidationError('حالة مهمة التسليم الحالية لا تسمح بالتسليم من المقر', 409);
      }
      if (body.final_decision !== 'delivered_successfully') {
        throw new ResultValidationError('التسليم من المقر يقبل التسليم الناجح فقط');
      }
      if (body.update_device_main_address === true) {
        throw new ResultValidationError('تغيير عنوان الجهاز الرئيسي غير متاح في التسليم من المقر');
      }
      // The place, date and deliverer are the office's, not typed by the user.
      body = {
        ...body,
        delivery_address: `مقر فرع ${vt.branch_name ?? branchId}`,
        delivery_address_text: null,
        delivery_geo_unit_id: null,
        delivery_lat: null,
        delivery_lng: null,
        delivery_photos: [],
        actual_delivery_date: await getVisitCollectionDay(db),
        delivered_by_employee_id: await resolveEmployeeIdForUser(db, performedByUserId),
      };
      vt.status = null;
    } else {
      await db.query(
        `SELECT ot.id FROM open_tasks ot
           JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
          WHERE vt.id = $1 FOR UPDATE OF ot`,
        [visitTaskId],
      );
      const { rows: vtRows } = await db.query(
        `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
                fv.status AS visit_status, fv.scheduled_date AS visit_date, fv.client_id, fv.branch_id,
                ot.id AS open_task_id, ot.contract_id, ot.device_id, ot.reason,
                ot.delivery_address, ot.priority, ot.notes
           FROM visit_tasks vt
           JOIN field_visits fv ON fv.id = vt.field_visit_id
           JOIN open_tasks ot ON ot.id = vt.source_open_task_id
          WHERE vt.id = $1
          LIMIT 1 FOR UPDATE OF vt`,
        [visitTaskId],
      );
      if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مربوط بمهمة مفتوحة');
      vt = vtRows[0];
      if (vt.task_type !== 'device_delivery') {
        throw new ResultValidationError(`نوع المهمة "${vt.task_type}" — هذا الـ service لـ device_delivery فقط`);
      }
      // DEC-027 §3: a type's legacy re-save closes only in the release that ships
      // its revert. The visit delivery has no revert yet, so a second save stays an edit.
      if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
        throw new ResultValidationError(`لا يمكن تسجيل النتيجة — الزيارة في حالة "${vt.visit_status}"`);
      }
      if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
        throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
      }
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('device_delivery يجب أن ترتبط بـ installed_device');
    }

    const shape = assertDeliveryShape(body, vt);
    const { rows: [deviceBefore] } = await db.query(
      `SELECT status, customer_id, delivery_date::text, installation_geo_unit_id,
              installation_address_text, installation_lat, installation_lng
         FROM installed_devices WHERE id = $1 FOR UPDATE`,
      [vt.device_id],
    );
    if (!deviceBefore) throw new ResultValidationError('الجهاز المرتبط بالمهمة غير موجود', 404);
    // A non-success result moves the device back to pending_delivery. Allow it
    // only while nothing was built on the delivery (device not installed yet),
    // so an edit cannot undo an installation or activation.
    if (shape.decision !== 'delivered_successfully'
        && !['pending_delivery', 'delivered'].includes(String(deviceBefore.status))) {
      throw new ResultValidationError('حالة الجهاز الحالية لا تسمح بتسجيل نتيجة التسليم', 409);
    }
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_delivery',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
    });
    const readOpenTaskState = async () => (await db.query(
      `SELECT status, expected_date::text, expected_time, cancellation_reason, last_waiting_status
         FROM open_tasks WHERE id = $1`,
      [vt.open_task_id],
    )).rows[0];
    const taskBefore = await readOpenTaskState();
    let rescheduleReasonId: number | null = null;
    let failureReasonId: number | null = null;
    if (shape.decision === 'rescheduled') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'device_delivery_reschedule_reasons',
        'سبب إعادة جدولة التسليم',
      );
    }
    if (shape.decision === 'delivery_failed') {
      failureReasonId = await assertSystemListCategory(
        db,
        body.failure_reason_id,
        'device_delivery_failure_reasons',
        'سبب فشل التسليم',
      );
    }
    const reasonCode =
      rescheduleReasonId != null ? String(rescheduleReasonId)
        : failureReasonId != null ? String(failureReasonId)
          : optionalText(body.reason_code);

    const { rows: vtrRows } = office ? await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'office', $2, $3, $4, $5, $6) RETURNING id`,
      [office.openTaskId, office.submissionKey, shape.decision, reasonCode, body.closing_notes ?? body.notes ?? null, performedByUserId],
    ) : await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [
        visitTaskId,
        shape.decision,
        reasonCode,
        body.closing_notes ?? body.notes ?? null,
        performedByUserId,
      ],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const { rows: deliveryRows } = await db.query(
      `INSERT INTO visit_task_device_delivery_results
         (visit_task_result_id, serial_number, device_model_id, delivery_address,
          delivery_geo_unit_id, delivery_address_text,
          actual_delivery_date, delivered_by_employee_id, customer_acknowledged,
          delivery_photos, delivery_condition, outcome, delivery_lat, delivery_lng,
          notes, after_delivery_action, installation_address_same_as_delivery,
          installation_address, installation_geo_unit_id, installation_address_text,
          installation_lat, installation_lng,
           installation_required_date, update_device_main_address,
           new_installation_geo_unit_id, new_installation_address_text,
           new_installation_lat, new_installation_lng,
           reschedule_reason_id, failure_reason_id, rescheduled_at,
           created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::date,$24,$25,$26,$27,$28,$29,$30,$31::date,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          serial_number = EXCLUDED.serial_number,
          device_model_id = EXCLUDED.device_model_id,
          delivery_address = EXCLUDED.delivery_address,
          delivery_geo_unit_id = EXCLUDED.delivery_geo_unit_id,
          delivery_address_text = EXCLUDED.delivery_address_text,
          actual_delivery_date = EXCLUDED.actual_delivery_date,
          delivered_by_employee_id = EXCLUDED.delivered_by_employee_id,
          customer_acknowledged = EXCLUDED.customer_acknowledged,
          delivery_photos = EXCLUDED.delivery_photos,
          delivery_condition = EXCLUDED.delivery_condition,
          outcome = EXCLUDED.outcome,
          delivery_lat = EXCLUDED.delivery_lat,
          delivery_lng = EXCLUDED.delivery_lng,
          notes = EXCLUDED.notes,
          after_delivery_action = EXCLUDED.after_delivery_action,
          installation_address_same_as_delivery = EXCLUDED.installation_address_same_as_delivery,
          installation_address = EXCLUDED.installation_address,
          installation_geo_unit_id = EXCLUDED.installation_geo_unit_id,
          installation_address_text = EXCLUDED.installation_address_text,
          installation_lat = EXCLUDED.installation_lat,
          installation_lng = EXCLUDED.installation_lng,
          installation_required_date = EXCLUDED.installation_required_date,
          update_device_main_address = EXCLUDED.update_device_main_address,
          new_installation_geo_unit_id = EXCLUDED.new_installation_geo_unit_id,
           new_installation_address_text = EXCLUDED.new_installation_address_text,
           new_installation_lat = EXCLUDED.new_installation_lat,
           new_installation_lng = EXCLUDED.new_installation_lng,
           reschedule_reason_id = EXCLUDED.reschedule_reason_id,
           failure_reason_id = EXCLUDED.failure_reason_id,
           rescheduled_at = EXCLUDED.rescheduled_at,
           updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        optionalText(body.serial_number),
        isPositiveInteger(body.device_model_id) ? Number(body.device_model_id) : null,
        shape.deliveryAddress,
        isPositiveInteger(body.delivery_geo_unit_id) ? Number(body.delivery_geo_unit_id) : null,
        optionalText(body.delivery_address_text),
        optionalDate(body.actual_delivery_date) ?? optionalDate(vt.visit_date) ?? new Date().toISOString().slice(0, 10),
        isPositiveInteger(body.delivered_by_employee_id) ? Number(body.delivered_by_employee_id) : null,
        body.customer_acknowledged === true,
        JSON.stringify(Array.isArray(body.delivery_photos) ? body.delivery_photos : []),
        body.delivery_condition ?? null,
        shape.decision,
        optionalNumber(body.delivery_lat),
        optionalNumber(body.delivery_lng),
        body.notes ?? body.closing_notes ?? null,
        shape.afterDeliveryAction,
        body.installation_address_same_as_delivery ?? null,
        optionalText(body.installation_address),
        isPositiveInteger(body.installation_geo_unit_id) ? Number(body.installation_geo_unit_id) : null,
        optionalText(body.installation_address_text),
        optionalNumber(body.installation_lat),
        optionalNumber(body.installation_lng),
        optionalDate(body.installation_required_date),
        body.update_device_main_address === true,
        isPositiveInteger(body.new_installation_geo_unit_id) ? Number(body.new_installation_geo_unit_id) : null,
        optionalText(body.new_installation_address_text),
        optionalNumber(body.new_installation_lat),
        optionalNumber(body.new_installation_lng),
        rescheduleReasonId,
        failureReasonId,
        optionalDate(body.expected_date),
      ],
    );
    const deviceDeliveryResultId = Number(deliveryRows[0].id);

    const visitTaskStatus = shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed';
    let detachedBooking: { visitId: string; visitTaskId: string; visitCancelled: boolean; reason: string } | null = null;
    if (!office) {
      await db.query(
        `UPDATE visit_tasks
            SET status = $1,
                updated_at = NOW()
          WHERE id = $2`,
        [visitTaskStatus, visitTaskId],
      );
    } else if (scheduledBooking) {
      detachedBooking = await detachOfficeBooking(db, scheduledBooking);
    }

    if (shape.openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [vt.open_task_id, body.closing_notes ?? body.notes ?? reasonCode ?? 'delivery_failed'],
      );
    } else if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = COALESCE($3, expected_time),
                updated_at = NOW()
          WHERE id = $1`,
        [vt.open_task_id, optionalDate(body.expected_date), body.expected_time ?? null],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [vt.open_task_id],
      );
    }

    await db.query(
      `UPDATE installed_devices
          SET status = $1::varchar,
              delivery_date = CASE WHEN $4::boolean THEN COALESCE($3::date, delivery_date) ELSE delivery_date END,
              updated_at = NOW()
        WHERE id = $2::int`,
      [
        shape.deviceNewStatus,
        Number(vt.device_id),
        optionalDate(body.actual_delivery_date) ?? optionalDate(vt.visit_date),
        shape.deviceNewStatus === 'delivered',
      ],
    );

    let closedPossessions: { id: string | number; end_at: string }[] = [];
    let createdPossessionId: string | number | null = null;
    if (shape.deviceNewStatus === 'delivered') {
      const customerId = deviceBefore.customer_id;
      if (customerId) {
        const possessionReason = mapDeliveryReasonToPossessionReason(vt.reason ?? null);
        const closed = await db.query<{ id: string | number; end_at: string }>(
          `UPDATE device_possession_log
              SET end_at = NOW()
            WHERE device_id = $1 AND end_at IS NULL
            RETURNING id, end_at::text`,
          [Number(vt.device_id)],
        );
        closedPossessions = closed.rows;
        const { rows: [created] } = await db.query<{ id: string | number }>(
          `INSERT INTO device_possession_log
             (device_id, holder_type, holder_id, reason, notes)
           VALUES ($1, 'customer', $2, $3,
                   'Logged automatically from canonical device_delivery result')
           RETURNING id`,
          [Number(vt.device_id), customerId, possessionReason],
        );
        createdPossessionId = created.id;
      }
    }

    if (body.update_device_main_address === true) {
      await db.query(
        `UPDATE installed_devices
            SET installation_geo_unit_id = $2,
                installation_address_text = $3,
                installation_lat = $4,
                installation_lng = $5,
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.device_id),
          Number(body.new_installation_geo_unit_id),
          optionalText(body.new_installation_address_text),
          optionalNumber(body.new_installation_lat),
          optionalNumber(body.new_installation_lng),
        ],
      );
    }

    if (
      shape.afterDeliveryAction === 'create_installation_task'
      && isPositiveInteger(body.installation_geo_unit_id)
      && optionalText(body.installation_address_text)
    ) {
      await db.query(
        `UPDATE installed_devices
            SET installation_geo_unit_id = $2,
                installation_address_text = $3,
                installation_lat = $4,
                installation_lng = $5,
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.device_id),
          Number(body.installation_geo_unit_id),
          optionalText(body.installation_address_text),
          optionalNumber(body.installation_lat),
          optionalNumber(body.installation_lng),
        ],
      );
    }

    let createdInstallationTaskId: number | null = null;
    if (shape.afterDeliveryAction === 'create_installation_task') {
      const installationAddress = body.installation_address_same_as_delivery === true
        ? shape.deliveryAddress
        : (optionalText(body.installation_address) ?? optionalText(body.installation_address_text));
      const { rows: installRows } = await db.query(
        `INSERT INTO open_tasks (
           client_id, branch_id, task_type, task_family, reason, status,
           due_date, priority, source, notes, created_by, origin,
           contract_id, device_id, creation_origin, creation_reason, delivery_address,
           source_context_type, source_context_id
         ) VALUES ($1, $2, 'device_installation', 'delivery', 'service_request', 'open',
           $3::date, $4, 'system', $5, $6, 'device_delivery_result',
           $7, $8, $11, 'تركيب بعد نجاح التسليم', $9, 'device_delivery', $10)
         RETURNING id`,
        [
          Number(vt.client_id),
          Number(vt.branch_id),
          optionalDate(body.installation_required_date),
          vt.priority ?? null,
          'Created from device_delivery after_delivery_action=create_installation_task',
          performedByUserId,
          vt.contract_id ?? null,
          Number(vt.device_id),
          installationAddress,
          Number(vt.open_task_id),
          office ? 'system_trigger' : 'cascading_during_visit',
        ],
      );
      createdInstallationTaskId = Number(installRows[0].id);
    }

    const { rows: [deviceAfter] } = await db.query(
      `SELECT status, customer_id, delivery_date::text, installation_geo_unit_id,
              installation_address_text, installation_lat, installation_lng
         FROM installed_devices WHERE id = $1`,
      [vt.device_id],
    );
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'device_delivery', $2::jsonb)`,
      [visitTaskResultId, JSON.stringify({
        device: { id: Number(vt.device_id), before: deviceBefore, after: deviceAfter },
        openTask: { id: Number(vt.open_task_id), before: taskBefore, after: await readOpenTaskState() },
        visitTask: office ? null : { id: visitTaskId, before: vt.status, after: visitTaskStatus },
        possession: { closed: closedPossessions, createdId: createdPossessionId },
        createdInstallationTaskId,
        deviceDeliveryResultId,
        detachedBooking,
      })],
    );

    await issueTaskResultReceipt(db, visitTaskResultId);
    const completion = office ? { completed: false } : await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceDeliveryResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      createdInstallationTaskId,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

export async function applyDeviceInstallationResult(
  visitTaskId: number,
  body: DeviceInstallationResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceInstallationReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status, fv.scheduled_date AS visit_date, fv.client_id, fv.branch_id,
              ot.id AS open_task_id, ot.contract_id, ot.device_id, ot.priority, ot.delivery_address,
              idev.installation_address_text AS current_installation_address_text
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
        WHERE vt.id = $1
        LIMIT 1`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة مفتوحة');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_installation') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بتركيب الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('device_installation يجب أن يرتبط بجهاز مثبت');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const shape = assertInstallationShape(body);
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_installation',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
    });
    const notes = body.closing_notes ?? body.notes ?? null;

    // DEC-023 D2: what this result finds, so its revert can put it back.
    const readOpenTaskState = async () => (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text, expected_time
         FROM open_tasks WHERE id = $1`, [Number(vt.open_task_id)],
    )).rows[0];
    const readDevice = async () => (await db.query(
      `SELECT status, installation_date::text, installation_geo_unit_id, installation_address_text,
              installation_lat, installation_lng
         FROM installed_devices WHERE id = $1`, [Number(vt.device_id)],
    )).rows[0];
    const taskBefore = await readOpenTaskState();
    const deviceBefore = await readDevice();
    let activationTaskCreated = false;
    let removedParts: any[] = [];
    const insertedPartIds: number[] = [];

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [
        visitTaskId,
        shape.decision,
        shape.decision === 'installation_incomplete'
          ? String(body.installation_incomplete_reason_id)
          : shape.decision === 'refused_installation'
            ? String(body.installation_refusal_reason_id)
            : null,
        notes,
        performedByUserId,
      ],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    let createdActivationTaskId: number | null = null;
    const finalAddressText = optionalText(body.final_installation_address_text);
    const finalGeoUnitId = isPositiveInteger(body.final_installation_geo_unit_id)
      ? Number(body.final_installation_geo_unit_id)
      : null;
    const installationDate = optionalDate(vt.visit_date) ?? new Date().toISOString().slice(0, 10);
    const parts = shape.decision === 'installed_successfully'
      ? normalizeInstallationParts(body.parts)
      : [];
    const installationPayment = shape.decision === 'installed_successfully'
      ? normalizeInstallationPayment(body.installation_payment)
      : {};
    const installedByEmployeeId = await resolveEmployeeIdForUser(db, performedByUserId);

    if (shape.decision === 'installed_successfully') {
      await db.query(
        `UPDATE installed_devices
            SET status = 'installed',
                installation_date = COALESCE($2::date, installation_date),
                installation_geo_unit_id = $3,
                installation_address_text = $4,
                installation_lat = $5,
                installation_lng = $6,
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.device_id),
          installationDate,
          finalGeoUnitId,
          finalAddressText,
          optionalNumber(body.final_installation_lat),
          optionalNumber(body.final_installation_lng),
        ],
      );

      const { rows: activeActivationRows } = await db.query(
        `SELECT id
           FROM open_tasks
          WHERE device_id = $1
            AND task_type = 'device_activation'
            AND status NOT IN ('completed', 'closed', 'cancelled')
          ORDER BY created_at DESC
          LIMIT 1`,
        [Number(vt.device_id)],
      );
      if (activeActivationRows.length > 0) {
        createdActivationTaskId = Number(activeActivationRows[0].id);
      } else {
        const { rows: activationRows } = await db.query(
          `INSERT INTO open_tasks (
             client_id, branch_id, task_type, task_family, reason, status,
             due_date, expected_date, priority, source, notes, created_by, origin,
             contract_id, device_id, creation_origin, delivery_address,
             source_context_type, source_context_id
           ) VALUES ($1, $2, 'device_activation', 'delivery', 'service_request', 'open',
             $3::date, $3::date, $4, 'system', $5, $6, 'device_installation_result',
             $7, $8, 'cascading_during_visit', $9, 'device_installation', $10)
           RETURNING id`,
          [
            Number(vt.client_id),
            Number(vt.branch_id),
            optionalDate(body.activation_due_date),
            vt.priority ?? 'medium',
            'Created from device_installation result',
            performedByUserId,
            vt.contract_id ?? null,
            Number(vt.device_id),
            finalAddressText ?? vt.current_installation_address_text ?? vt.delivery_address ?? null,
            Number(vt.open_task_id),
          ],
        );
        createdActivationTaskId = Number(activationRows[0].id);
        activationTaskCreated = true;
      }

      ({ rows: removedParts } = await db.query(
        'DELETE FROM device_installed_parts WHERE open_task_id = $1 RETURNING *', [Number(vt.open_task_id)],
      ));
      for (const part of parts.filter((p) => p.placement_state === 'installed')) {
        const { rows: [insertedPart] } = await db.query(
          `INSERT INTO device_installed_parts
             (device_id, open_task_id, spare_part_id, part_name_snapshot, part_code_snapshot,
              maintenance_type, unit_price, quantity, line_total, event_type, event_date, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'installed',$10::date,$11)
           RETURNING id`,
          [
            Number(vt.device_id),
            Number(vt.open_task_id),
            part.spare_part_id ?? null,
            part.part_name ?? `Part #${part.spare_part_id}`,
            part.part_code ?? null,
            part.maintenance_type ?? null,
            part.source === 'customer_stock' ? 0 : part.unit_price,
            part.quantity ?? 1,
            (part.source === 'customer_stock' ? 0 : (part.unit_price ?? 0)) * (part.quantity ?? 1),
            installationDate,
            part.notes ?? null,
          ],
        );
        insertedPartIds.push(Number(insertedPart.id));
      }
    }

    const { rows: installationRows } = await db.query(
      `INSERT INTO visit_task_device_installation_results
         (visit_task_result_id, outcome,
          installation_incomplete_reason_id, installation_refusal_reason_id,
          activation_due_date, customer_acknowledged, receiver_name, receiver_signature,
          final_installation_geo_unit_id, final_installation_address_text,
          final_installation_lat, final_installation_lng,
          created_activation_task_id, installation_parts, installation_payment, technical_notes,
          installed_by_employee_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          outcome = EXCLUDED.outcome,
          installation_incomplete_reason_id = EXCLUDED.installation_incomplete_reason_id,
          installation_refusal_reason_id = EXCLUDED.installation_refusal_reason_id,
          activation_due_date = EXCLUDED.activation_due_date,
          customer_acknowledged = EXCLUDED.customer_acknowledged,
          receiver_name = EXCLUDED.receiver_name,
          receiver_signature = EXCLUDED.receiver_signature,
          final_installation_geo_unit_id = EXCLUDED.final_installation_geo_unit_id,
          final_installation_address_text = EXCLUDED.final_installation_address_text,
          final_installation_lat = EXCLUDED.final_installation_lat,
          final_installation_lng = EXCLUDED.final_installation_lng,
          created_activation_task_id = EXCLUDED.created_activation_task_id,
          installation_parts = EXCLUDED.installation_parts,
          installation_payment = EXCLUDED.installation_payment,
          technical_notes = EXCLUDED.technical_notes,
          installed_by_employee_id = EXCLUDED.installed_by_employee_id,
          updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        shape.decision,
        isPositiveInteger(body.installation_incomplete_reason_id) ? Number(body.installation_incomplete_reason_id) : null,
        isPositiveInteger(body.installation_refusal_reason_id) ? Number(body.installation_refusal_reason_id) : null,
        optionalDate(body.activation_due_date),
        shape.decision === 'installed_successfully' ? body.customer_acknowledged === true : null,
        shape.decision === 'installed_successfully' ? optionalText(body.receiver_name) : null,
        shape.decision === 'installed_successfully' ? optionalText(body.receiver_signature) : null,
        shape.decision === 'installed_successfully' ? finalGeoUnitId : null,
        shape.decision === 'installed_successfully' ? finalAddressText : null,
        shape.decision === 'installed_successfully' ? optionalNumber(body.final_installation_lat) : null,
        shape.decision === 'installed_successfully' ? optionalNumber(body.final_installation_lng) : null,
        createdActivationTaskId,
        JSON.stringify(parts),
        JSON.stringify(installationPayment),
        notes,
        installedByEmployeeId,
      ],
    );
    const deviceInstallationResultId = Number(installationRows[0].id);

    // سجل الحركات المالية: بيع قطع التركيب (charge) والمبلغ المحصّل (payment).
    const movementIds: { charge: number | null; payment: number | null } = { charge: null, payment: null };
    if (vt.client_id) {
      const partsCharge = Number((installationPayment as any).total_parts_amount) || 0;
      const collected = Number((installationPayment as any).total_paid_syp) || 0;
      movementIds.charge = await recordMovement(db, {
        clientId: Number(vt.client_id), occurredAt: installationDate, kind: 'charge', amountSyp: partsCharge,
        sourceType: 'installation', sourceId: Number(vt.open_task_id), sourceRefId: deviceInstallationResultId,
        contractId: vt.contract_id ?? null, description: `بيع قطع عند التركيب (مهمة #${vt.open_task_id})`,
        occurredBranchId: vt.branch_id ?? null, recordedBy: performedByUserId,
      });
      movementIds.payment = await recordMovement(db, {
        clientId: Number(vt.client_id), occurredAt: installationDate, kind: 'payment', amountSyp: collected,
        sourceType: 'installation', sourceId: Number(vt.open_task_id), sourceRefId: deviceInstallationResultId,
        contractId: vt.contract_id ?? null, description: `تحصيل عند التركيب (مهمة #${vt.open_task_id})`,
        occurredBranchId: vt.branch_id ?? null, recordedBy: performedByUserId,
      });
    }

    await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
    );

    if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = NULL,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date)],
      );
    } else if (shape.openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? 'refused_installation'],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    // DEC-023 D2: the effects journal the revert reads.
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'device_installation', $2::jsonb)`,
      [visitTaskResultId, JSON.stringify({
        deviceInstallationResultId,
        device: { id: Number(vt.device_id), before: deviceBefore, after: await readDevice() },
        openTask: { id: Number(vt.open_task_id), before: taskBefore, after: await readOpenTaskState() },
        visitTask: {
          id: visitTaskId, before: vt.status,
          after: shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed',
        },
        activationTask: createdActivationTaskId == null ? null
          : { id: createdActivationTaskId, created: activationTaskCreated },
        parts: { removed: removedParts, insertedIds: insertedPartIds },
        movements: movementIds,
      })],
    );

    await issueTaskResultReceipt(db, visitTaskResultId);
    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceInstallationResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      createdActivationTaskId,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ════════════════════════════════════════════════════════════════
// applyDeviceActivationResult
// ════════════════════════════════════════════════════════════════
// Records the field outcome that turns an installed device into an
// active device, or keeps the same activation task alive for follow-up.
// ════════════════════════════════════════════════════════════════
type FirstPeriodicMaintenanceGenerator = (
  db: Pick<PoolClient, 'query'>,
  installedDeviceId: number,
  createdByUserId: number | null,
) => Promise<PeriodicMaintenanceGenerationResult>;

export async function activateDeviceAndBootstrapPeriodicMaintenance(
  db: Pick<PoolClient, 'query'>,
  input: {
    activationTaskId?: number;
    installedDeviceId: number;
    contractId: number | null;
    performedByUserId: number;
    /**
     * DEC-027 D8: the date the customer stated. The device trigger stamps
     * activated_at only when it is empty, so a given date is kept, and the
     * contract warranty and the first periodic task count from it.
     */
    activatedOn?: string | null;
  },
  generateFirstTask: FirstPeriodicMaintenanceGenerator = generateFirstPeriodicMaintenanceTask,
): Promise<PeriodicMaintenanceGenerationResult> {
  await db.query(
    `UPDATE installed_devices
        SET status = 'active',
            activated_at = COALESCE($2::date::timestamptz, activated_at),
            updated_at = NOW()
      WHERE id = $1`,
    [input.installedDeviceId, input.activatedOn ?? null],
  );

  // The contract status is NOT touched here. Device activation is a device
  // lifecycle event (01d §5: a device transition never changes the contract
  // by itself). The contract became `active` at /approve, and only the
  // financial recompute moves it to `completed`; writing `active` here used
  // to reopen cash contracts that had already completed at approval.

  // Keep first-task creation in the activation transaction. The device trigger
  // has already stamped activated_at, which anchors the first periodic due date.
  const generation = await generateFirstTask(
    db,
    input.installedDeviceId,
    input.performedByUserId,
  );
  if (input.activationTaskId) {
    await recordIncompletePeriodicSource(db, input.activationTaskId, input.installedDeviceId, input.performedByUserId, generation.skippedReason);
  }
  if ([
    'device_not_found',
    'device_not_active',
    'missing_customer_or_branch',
    'missing_activation_timestamp',
  ].includes(String(generation.skippedReason))) {
    throw new Error(
      `Periodic maintenance bootstrap failed after device activation: ${generation.skippedReason}`,
    );
  }
  return generation;
}

export interface CustomerSelfActivationBody {
  /** YYYY-MM-DD, as the customer stated it. */
  activation_date: string;
  closing_notes?: string | null;
}

/**
 * DEC-027 D8: the customer switched the device on himself; an employee
 * confirms it after a call or a message. Success only (owner 2026-12-01): a
 * failed attempt leaves the task waiting for a visit. The date is the one the
 * customer gave — not in the future, not before the installation. No
 * technical reading (the baseline is taken at the first periodic visit) and
 * no training confirmation (a field-team condition).
 */
export async function applyCustomerSelfActivationResult(
  context: OfficeCollectionContext,
  body: CustomerSelfActivationBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<{ visitTaskResultId: number; openTaskNewStatus: string; activationDate: string; firstPeriodicMaintenanceTaskId: number | null }> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();
  try {
    if (!useExternal) await db.query('BEGIN');
    // Visit start and cancellation take the visit row before its open tasks.
    const lockedVisits = await loadOfficeCollectionBookings(db, context.openTaskId, true);
    const { rows: [task] } = await db.query(
      `SELECT ot.id, ot.task_type, ot.status AS open_task_status, ot.device_id, ot.contract_id,
              ot.branch_id, c.branch_id AS client_branch_id,
              d.status AS device_status, d.installation_date::text AS installation_date
         FROM open_tasks ot
         JOIN clients c ON c.id = ot.client_id
         LEFT JOIN installed_devices d ON d.id = ot.device_id
        WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
      [context.openTaskId],
    );
    if (!task) throw new ResultValidationError('مهمة التشغيل غير موجودة', 404);
    if (task.task_type !== 'device_activation') {
      throw new ResultValidationError(`نوع المهمة "${task.task_type}" — هذا المسار خاص بتشغيل الجهاز`);
    }
    const branchId = Number(task.branch_id);
    if (!isPositiveInteger(branchId) || branchId !== Number(task.client_branch_id) || !context.authorizeBranch(branchId)) {
      throw new ResultValidationError('تأكيد التشغيل مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
    }
    if (typeof context.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(context.submissionKey)) {
      throw new ResultValidationError('مفتاح تسجيل التشغيل غير صالح');
    }
    // A resent request returns the result it already recorded.
    const { rows: [previous] } = await db.query(
      `SELECT r.id, r.reverted_at, e.payload->>'activationDate' AS activation_date,
              (e.payload->>'createdPeriodicTaskId')::bigint AS periodic_id
         FROM visit_task_results r
         LEFT JOIN task_result_effects e ON e.visit_task_result_id = r.id AND e.effect_type = 'device_activation'
        WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'customer_self'`,
      [context.openTaskId, context.submissionKey],
    );
    if (previous) {
      if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
      if (!useExternal) await db.query('COMMIT');
      return {
        visitTaskResultId: Number(previous.id), openTaskNewStatus: 'completed',
        activationDate: previous.activation_date, firstPeriodicMaintenanceTaskId: previous.periodic_id == null ? null : Number(previous.periodic_id),
      };
    }
    if (!isPositiveInteger(task.device_id)) throw new ResultValidationError('مهمة التشغيل غير مرتبطة بجهاز');
    const { rows: [lockedDevice] } = await db.query(
      'SELECT status FROM installed_devices WHERE id = $1 FOR UPDATE', [Number(task.device_id)],
    );
    if (lockedDevice?.status !== 'installed') {
      throw new ResultValidationError('تأكيد التشغيل يحتاج جهازاً مركّباً غير مشغّل', 409);
    }
    const activationDate = optionalDate(body.activation_date);
    if (!activationDate) throw new ResultValidationError('تاريخ التشغيل الذي ذكره الزبون مطلوب');
    const { rows: [{ today }] } = await db.query(`SELECT CURRENT_DATE::text AS today`);
    if (activationDate > today) throw new ResultValidationError('تاريخ التشغيل لا يكون في المستقبل');
    if (task.installation_date && activationDate < task.installation_date) {
      throw new ResultValidationError(`تاريخ التشغيل لا يسبق تاريخ التركيب (${task.installation_date})`);
    }

    const bookings = await loadOfficeCollectionBookings(db, context.openTaskId, false);
    const [booking] = bookings;
    if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
        || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
      throw new ResultValidationError(`لا يمكن تأكيد التشغيل لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
    }
    if (booking && context.confirmedVisitId !== undefined && Number(booking.visit_id) !== context.confirmedVisitId) {
      throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
    }
    const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
    if (!allowed.includes(task.open_task_status)) {
      throw new ResultValidationError('حالة مهمة التشغيل الحالية لا تسمح بتأكيده من المكتب', 409);
    }

    // DEC-023 D2: what this result finds, so its revert can put it back.
    const readOpenTaskState = async () => (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text, expected_time
         FROM open_tasks WHERE id = $1`, [context.openTaskId],
    )).rows[0];
    const readDevice = async () => (await db.query(
      'SELECT status, activated_at FROM installed_devices WHERE id = $1', [Number(task.device_id)],
    )).rows[0];
    const readContractWarranties = async () => (await db.query(
      `SELECT id, status, activated_at, start_date::text, end_date::text
         FROM device_warranties WHERE device_id = $1 AND warranty_type = 'contract' ORDER BY id`,
      [Number(task.device_id)],
    )).rows;
    const taskBefore = await readOpenTaskState();
    const deviceBefore = await readDevice();
    const warrantiesBefore = await readContractWarranties();

    const notes = optionalText(body.closing_notes);
    const closingNotes = `أكّد الزبون تشغيل الجهاز بنفسه بتاريخ ${activationDate}${notes ? ` — ${notes}` : ''}`;
    const { rows: [result] } = await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'customer_self', $2, 'activated_successfully', NULL, $3, $4) RETURNING id`,
      [context.openTaskId, context.submissionKey, closingNotes, performedByUserId],
    );
    const visitTaskResultId = Number(result.id);

    const periodic = await activateDeviceAndBootstrapPeriodicMaintenance(db, {
      activationTaskId: context.openTaskId,
      installedDeviceId: Number(task.device_id),
      contractId: task.contract_id != null ? Number(task.contract_id) : null,
      performedByUserId,
      activatedOn: activationDate,
    });
    const { rows: [side] } = await db.query(
      `INSERT INTO visit_task_device_activation_results
         (visit_task_result_id, outcome, customer_trained, training_notes, activation_photos, activated_by_employee_id)
       VALUES ($1, 'activated_successfully', false, NULL, '[]'::jsonb, NULL) RETURNING id`,
      [visitTaskResultId],
    );

    const detachedBooking = booking ? await detachOfficeBooking(db, booking) : null;
    await db.query(
      `UPDATE open_tasks
          SET last_waiting_status = CASE WHEN status IN ('open', 'needs_follow_up') THEN status ELSE last_waiting_status END,
              status = 'completed', updated_at = NOW()
        WHERE id = $1`,
      [context.openTaskId],
    );

    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'device_activation', $2::jsonb)`,
      [visitTaskResultId, JSON.stringify({
        deviceActivationResultId: Number(side.id),
        activationDate,
        device: { id: Number(task.device_id), before: deviceBefore, after: await readDevice() },
        contractWarranties: { before: warrantiesBefore, after: await readContractWarranties() },
        openTask: { id: context.openTaskId, before: taskBefore, after: await readOpenTaskState() },
        visitTask: null,
        createdPeriodicTaskId: periodic.createdTaskId ?? null,
        technicalStateId: null,
        detachedBooking,
      })],
    );
    if (!useExternal) await db.query('COMMIT');
    return {
      visitTaskResultId, openTaskNewStatus: 'completed', activationDate,
      firstPeriodicMaintenanceTaskId: periodic.createdTaskId ?? null,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

export async function applyDeviceActivationResult(
  visitTaskId: number,
  body: DeviceActivationResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceActivationReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status,
              ot.id AS open_task_id, ot.contract_id, ot.device_id,
              idev.status AS device_status
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
        WHERE vt.id = $1
        LIMIT 1`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة مفتوحة');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_activation') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بتشغيل الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('device_activation يجب أن يرتبط بجهاز مثبت');
    }
    if (!['installed', 'active'].includes(String(vt.device_status))) {
      throw new ResultValidationError('لا يمكن تسجيل تشغيل لجهاز لم يصل إلى حالة مركّب');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const shape = assertActivationShape(body);
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_activation',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
    });
    const notes = body.closing_notes ?? body.notes ?? null;
    const activationReasonCode = shape.decision === 'activation_failed'
      ? await assertSystemListValue(db, body.reason_code, 'device_activation_failure_reasons', 'سبب فشل التشغيل')
      : shape.decision === 'device_issue'
        ? await assertSystemListValue(db, body.reason_code, 'device_activation_reschedule_reasons', 'سبب إعادة جدولة التشغيل')
        : null;

    // DEC-023 D2: what this result finds, so its revert can put it back.
    const readOpenTaskState = async () => (await db.query(
      `SELECT status, last_waiting_status, cancellation_reason, expected_date::text, expected_time
         FROM open_tasks WHERE id = $1`, [Number(vt.open_task_id)],
    )).rows[0];
    const readDevice = async () => (await db.query(
      'SELECT status, activated_at FROM installed_devices WHERE id = $1', [Number(vt.device_id)],
    )).rows[0];
    // The device trigger activates the contract warranty with the device.
    const readContractWarranties = async () => (await db.query(
      `SELECT id, status, activated_at, start_date::text, end_date::text
         FROM device_warranties WHERE device_id = $1 AND warranty_type = 'contract' ORDER BY id`,
      [Number(vt.device_id)],
    )).rows;
    const taskBefore = await readOpenTaskState();
    const deviceBefore = await readDevice();
    const warrantiesBefore = await readContractWarranties();
    let technicalStateId: number | null = null;

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [
        visitTaskId,
        shape.decision,
        activationReasonCode,
        notes,
        performedByUserId,
      ],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const firstPeriodicMaintenanceTask = shape.decision === 'activated_successfully'
      ? await activateDeviceAndBootstrapPeriodicMaintenance(db, {
        activationTaskId: Number(vt.open_task_id),
        installedDeviceId: Number(vt.device_id),
        contractId: vt.contract_id != null ? Number(vt.contract_id) : null,
        performedByUserId,
      })
      : null;

    const photos = Array.isArray(body.activation_photos) ? body.activation_photos : [];
    // Technical measurements moved to device_technical_states (constitution 01i);
    // only activation-specific data stays here (outcome, training, photos).
    const { rows: activationRows } = await db.query(
      `INSERT INTO visit_task_device_activation_results
         (visit_task_result_id, outcome, customer_trained,
          training_notes, activation_photos, activated_by_employee_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          outcome = EXCLUDED.outcome,
          customer_trained = EXCLUDED.customer_trained,
          training_notes = EXCLUDED.training_notes,
          activation_photos = EXCLUDED.activation_photos,
          activated_by_employee_id = EXCLUDED.activated_by_employee_id,
          updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        shape.decision,
        body.customer_trained === true,
        optionalText(body.training_notes),
        JSON.stringify(photos),
        isPositiveInteger(body.activated_by_employee_id) ? Number(body.activated_by_employee_id) : null,
      ],
    );
    const deviceActivationResultId = Number(activationRows[0].id);

    // Integrated technical health reading — baseline reference at first operation,
    // keyed on the physical device (constitution 01i §4). Same transaction.
    if (shape.decision === 'activated_successfully') {
      technicalStateId = await insertTechnicalState(db, {
        installedDeviceId: Number(vt.device_id),
        openTaskId: Number(vt.open_task_id),
        contractId: vt.contract_id != null ? Number(vt.contract_id) : null,
        taskTypeSnapshot: 'device_activation',
        phase: 'baseline',
        recordedBy: performedByUserId,
        reading: body.technical_state ?? null,
      });
    }

    await db.query(
      `UPDATE visit_tasks
          SET status = 'completed',
              updated_at = NOW()
        WHERE id = $1`,
      [visitTaskId],
    );

    if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date), optionalText(body.expected_time)],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    // DEC-023 D2: the effects journal the revert reads.
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'device_activation', $2::jsonb)`,
      [visitTaskResultId, JSON.stringify({
        deviceActivationResultId,
        device: { id: Number(vt.device_id), before: deviceBefore, after: await readDevice() },
        contractWarranties: { before: warrantiesBefore, after: await readContractWarranties() },
        openTask: { id: Number(vt.open_task_id), before: taskBefore, after: await readOpenTaskState() },
        visitTask: { id: visitTaskId, before: vt.status, after: 'completed' },
        createdPeriodicTaskId: firstPeriodicMaintenanceTask?.createdTaskId ?? null,
        technicalStateId,
      })],
    );

    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceActivationResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      firstPeriodicMaintenanceTask,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ════════════════════════════════════════════════════════════════
// applyDeviceDisconnectionResult
// ════════════════════════════════════════════════════════════════
// Records فك الجهاز: a field-side technical stop/disconnection. It never
// implies possession transfer; retrieval/workshop movement must be recorded
// through a separate task or possession event.
// ════════════════════════════════════════════════════════════════
export async function applyDeviceDisconnectionResult(
  visitTaskId: number,
  body: DeviceDisconnectionResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceDisconnectionReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status,
              ot.id AS open_task_id, ot.device_id,
              idev.status AS device_status
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
        WHERE vt.id = $1
        LIMIT 1`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة مفتوحة');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_disconnection') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بفك الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('مهمة فك الجهاز يجب أن ترتبط بجهاز مثبت');
    }
    // contract_cancelled: the contract was cancelled with the device still at
    // the customer; it is disconnected before its return to the company.
    if (!(DISCONNECTABLE_DEVICE_STATUSES as readonly string[]).includes(String(vt.device_status))) {
      throw new ResultValidationError('لا يمكن تسجيل فك إلا لجهاز موجود لدى الزبون');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const shape = assertDisconnectionShape(body);
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_disconnection',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
    });
    const notes = body.closing_notes ?? body.notes ?? null;
    let rescheduleReasonId: number | null = null;
    let failureReasonId: number | null = null;
    if (shape.decision === 'rescheduled') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'device_disconnection_reschedule_reasons',
        'سبب إعادة جدولة فك الجهاز',
      );
    }
    if (shape.decision === 'disconnection_failed') {
      failureReasonId = await assertSystemListCategory(
        db,
        body.failure_reason_id,
        'device_disconnection_failure_reasons',
        'سبب فشل فك الجهاز',
      );
    }
    const reasonCode =
      rescheduleReasonId != null ? String(rescheduleReasonId)
        : failureReasonId != null ? String(failureReasonId)
          : optionalText(body.reason_code);
    const requiresRetrieval = shape.decision === 'disconnected_successfully' && body.requires_retrieval_task === true;
    const retrievalReason = requiresRetrieval
      ? await assertSystemListValue(
          db,
          body.retrieval_reason,
          'device_disconnection_retrieval_reasons',
          'سبب السحب اللاحق لفك الجهاز',
        )
      : null;

    // DEC-023 D2: the rows this result may change, before it writes.
    const stageBefore = await captureDeviceStage(db, Number(vt.device_id), Number(vt.open_task_id));

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [
        visitTaskId,
        shape.decision,
        reasonCode,
        notes,
        performedByUserId,
      ],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    // A cancelled contract's device keeps contract_cancelled: it is out of every
    // service path already, and its return retrieval reads that status.
    if (shape.deviceNewStatus === 'out_of_service' && vt.device_status !== 'contract_cancelled') {
      await db.query(
        `UPDATE installed_devices
            SET status = 'out_of_service',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.device_id)],
      );
      // DEC-031 D11: an out-of-service device carries no open periodic.
      await cancelOpenPeriodicMaintenanceForDisconnection(db, {
        installedDeviceId: Number(vt.device_id),
        performedByUserId,
      });
    }

    const { rows: disconnectionRows } = await db.query(
       `INSERT INTO visit_task_device_disconnection_results
          (visit_task_result_id, outcome, device_left_on_site,
           water_disconnected, electricity_disconnected, accessories_removed,
           customer_acknowledged, requires_retrieval_task, retrieval_reason,
           disconnected_by_employee_id, technical_notes,
           reschedule_reason_id, failure_reason_id, rescheduled_at,
           created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::date,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          outcome = EXCLUDED.outcome,
          device_left_on_site = EXCLUDED.device_left_on_site,
          water_disconnected = EXCLUDED.water_disconnected,
          electricity_disconnected = EXCLUDED.electricity_disconnected,
          accessories_removed = EXCLUDED.accessories_removed,
          customer_acknowledged = EXCLUDED.customer_acknowledged,
          requires_retrieval_task = EXCLUDED.requires_retrieval_task,
          retrieval_reason = EXCLUDED.retrieval_reason,
           disconnected_by_employee_id = EXCLUDED.disconnected_by_employee_id,
           technical_notes = EXCLUDED.technical_notes,
           reschedule_reason_id = EXCLUDED.reschedule_reason_id,
           failure_reason_id = EXCLUDED.failure_reason_id,
           rescheduled_at = EXCLUDED.rescheduled_at,
           updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        shape.decision,
        body.device_left_on_site !== false,
        body.water_disconnected === true,
        body.electricity_disconnected === true,
        body.accessories_removed === true,
        body.customer_acknowledged === true ? true : (body.customer_acknowledged === false ? false : null),
        requiresRetrieval,
        retrievalReason,
        isPositiveInteger(body.disconnected_by_employee_id) ? Number(body.disconnected_by_employee_id) : null,
        optionalText(body.technical_notes),
        rescheduleReasonId,
        failureReasonId,
        optionalDate(body.expected_date),
      ],
    );
    const deviceDisconnectionResultId = Number(disconnectionRows[0].id);

    await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
    );

    if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date), optionalText(body.expected_time)],
      );
    } else if (shape.openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? reasonCode ?? 'disconnection_failed'],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    // DEC-023 D2: the effects journal the revert reads.
    await writeDeviceStageJournal(db, {
      resultId: visitTaskResultId,
      taskType: 'device_disconnection',
      deviceId: Number(vt.device_id),
      openTaskId: Number(vt.open_task_id),
      visitTaskId,
      visitTaskBefore: String(vt.status),
      before: stageBefore,
    });

    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceDisconnectionResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ════════════════════════════════════════════════════════════════
// applyInstallmentCollectionResult
// ════════════════════════════════════════════════════════════════
// Records "تسديد ذمة" outcomes for the existing installment_collection task.
// One result targets one contract_installments row. Partial payment and
// reschedule close the current task and spawn a fresh collection task for the
// same installment after the current task is terminal.
// ════════════════════════════════════════════════════════════════
export async function applyDeviceRetrievalResult(
  visitTaskId: number,
  body: DeviceRetrievalResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceRetrievalReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status,
              ot.id AS open_task_id, ot.status AS open_task_status, ot.device_id,
              ot.retrieval_purpose, ot.service_branch_id,
              idev.status AS device_status,
              idev.branch_id AS current_device_branch_id,
              idev.installation_geo_unit_id AS current_device_geo_unit_id,
              idev.installation_address_text AS current_device_address_text,
              idev.installation_lat AS current_device_lat,
              idev.installation_lng AS current_device_lng,
              br.location_geo_id AS service_branch_geo_id,
              br.detailed_address AS service_branch_address,
              br.status AS service_branch_status
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
         JOIN branches br ON br.id = ot.service_branch_id
        WHERE vt.id = $1
        LIMIT 1
        FOR UPDATE OF vt, ot`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة سحب جهاز');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_retrieval') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بسحب الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('مهمة سحب الجهاز يجب أن ترتبط بجهاز مثبت');
    }
    // DEF-049: a trial return takes a device still at the customer; the purpose
    // is the task's own (trial-retrieval sets it), never the result body's.
    if (!retrievableDeviceStatuses(vt.retrieval_purpose).includes(String(vt.device_status))) {
      throw new ResultValidationError(
        vt.retrieval_purpose === 'trial_return'
          ? `لا يمكن تسجيل سحب جهاز التجربة إلا لجهاز موجود لدى الزبون (حالة الجهاز: «${deviceStatusLabel(vt.device_status)}»)`
          : vt.retrieval_purpose === 'contract_cancel_return'
            ? `لا يمكن تسجيل سحب جهاز عقد ملغى إلا لجهاز ما يزال لدى الزبون (حالة الجهاز: «${deviceStatusLabel(vt.device_status)}»)`
            : `لا يمكن تسجيل سحب إلا لجهاز مفكوك حالته «خارج الخدمة» (حالة الجهاز: «${deviceStatusLabel(vt.device_status)}»)`,
      );
    }
    if (vt.service_branch_status === 'inactive') {
      throw new ResultValidationError('فرع الخدمة المحدد موقوف عن العمل');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const shape = assertRetrievalShape(body, vt);
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_retrieval',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
      // trial_return only when the task says so (assertRetrievalShape).
      retrievalPurpose: shape.retrievalPurpose,
    });
    let refusalReasonId: number | null = null;
    let rescheduleReasonId: number | null = null;

    if (shape.decision === 'customer_refused_retrieval') {
      refusalReasonId = await assertSystemListCategory(
        db,
        body.refusal_reason_id,
        'device_retrieval_refusal_reasons',
        'سبب رفض سحب الجهاز',
      );
    }
    if (shape.decision === 'reschedule') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'device_retrieval_reschedule_reasons',
        'سبب إعادة جدولة سحب الجهاز',
      );
    }

    const notes = body.closing_notes ?? body.notes ?? null;
    const reasonCode =
      refusalReasonId != null ? String(refusalReasonId)
      : rescheduleReasonId != null ? String(rescheduleReasonId)
      : shape.retrievalPurpose;

    // DEC-023 D2: the rows this result may change, before it writes.
    const stageBefore = await captureDeviceStage(db, Number(vt.device_id), Number(vt.open_task_id));

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [visitTaskId, shape.decision, reasonCode, notes, performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const { rows: retrievalRows } = await db.query(
      `INSERT INTO visit_task_device_retrieval_results
         (visit_task_result_id, final_decision, retrieval_purpose, service_branch_id,
          refusal_reason_id, reschedule_reason_id, rescheduled_at,
          customer_acknowledged, technical_notes, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          final_decision = EXCLUDED.final_decision,
          retrieval_purpose = EXCLUDED.retrieval_purpose,
          service_branch_id = EXCLUDED.service_branch_id,
          refusal_reason_id = EXCLUDED.refusal_reason_id,
          reschedule_reason_id = EXCLUDED.reschedule_reason_id,
          rescheduled_at = EXCLUDED.rescheduled_at,
          customer_acknowledged = EXCLUDED.customer_acknowledged,
          technical_notes = EXCLUDED.technical_notes,
          updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        shape.decision,
        shape.retrievalPurpose,
        shape.serviceBranchId,
        refusalReasonId,
        rescheduleReasonId,
        optionalDate(body.expected_date),
        body.customer_acknowledged === true ? true : (body.customer_acknowledged === false ? false : null),
        optionalText(body.technical_notes),
      ],
    );
    const deviceRetrievalResultId = Number(retrievalRows[0].id);

    if (shape.deviceNewStatus !== 'unchanged') {
      await db.query(
        `UPDATE open_tasks
            SET pre_retrieval_branch_id = COALESCE(pre_retrieval_branch_id, $2),
                pre_retrieval_geo_unit_id = COALESCE(pre_retrieval_geo_unit_id, $3),
                pre_retrieval_address_text = COALESCE(pre_retrieval_address_text, $4),
                pre_retrieval_lat = COALESCE(pre_retrieval_lat, $5),
                pre_retrieval_lng = COALESCE(pre_retrieval_lng, $6),
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.open_task_id),
          vt.current_device_branch_id ?? null,
          vt.current_device_geo_unit_id ?? null,
          vt.current_device_address_text ?? null,
          vt.current_device_lat == null ? null : Number(vt.current_device_lat),
          vt.current_device_lng == null ? null : Number(vt.current_device_lng),
        ],
      );

      await db.query(
        `UPDATE installed_devices
            SET status = $2,
                branch_id = $3,
                installation_geo_unit_id = $4,
                installation_address_text = COALESCE($5, installation_address_text),
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.device_id),
          shape.deviceNewStatus,
          shape.serviceBranchId,
          vt.service_branch_geo_id ?? null,
          vt.service_branch_address ?? null,
        ],
      );
    }

    const cancelledOpenTaskIds: number[] = [];
    if (shape.decision === 'retrieved_successfully' && shape.retrievalPurpose === 'replacement') {
      const employeeId = await resolveEmployeeIdForUser(db, performedByUserId);

      await db.query(
        `UPDATE device_possession_log
            SET end_at = NOW()
          WHERE device_id = $1
            AND end_at IS NULL`,
        [Number(vt.device_id)],
      );
      await db.query(
        `INSERT INTO device_possession_log
           (device_id, holder_type, holder_id, start_at, reason, notes, created_by)
         VALUES ($1, 'workshop', $2, NOW(), 'retrieval', $3, $4)`,
        [
          Number(vt.device_id),
          shape.serviceBranchId,
          notes ?? 'سحب الجهاز للتبديل',
          employeeId,
        ],
      );

      const { rows: cancelledRows } = await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE(cancellation_reason, 'device_retrieved_for_replacement'),
                updated_at = NOW()
          WHERE device_id = $1
            AND id <> $2
            AND status NOT IN ('completed', 'closed', 'cancelled')
          RETURNING id`,
        [Number(vt.device_id), Number(vt.open_task_id)],
      );
      cancelledOpenTaskIds.push(...cancelledRows.map((row: any) => Number(row.id)));

      for (const cancelledId of cancelledOpenTaskIds) {
        await db.query(
          `INSERT INTO task_activity_log
             (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
           VALUES ($1, 'status_change', $2, NULL, 'cancelled', 'device_retrieved_for_replacement', $3, NOW())`,
          [cancelledId, performedByUserId, visitTaskResultId],
        );
      }
    }

    // Return after the contract's cancel: the contract is already cancelled (the
    // cancel voided the money at once); the device now leaves the customer for
    // the company's workshop and nothing else stays open on it.
    if (shape.decision === 'retrieved_successfully' && shape.retrievalPurpose === 'contract_cancel_return') {
      const employeeId = await resolveEmployeeIdForUser(db, performedByUserId);

      await db.query(
        `UPDATE device_possession_log
            SET end_at = NOW()
          WHERE device_id = $1
            AND end_at IS NULL`,
        [Number(vt.device_id)],
      );
      await db.query(
        `INSERT INTO device_possession_log
           (device_id, holder_type, holder_id, start_at, reason, notes, created_by)
         VALUES ($1, 'workshop', $2, NOW(), 'retrieval', $3, $4)`,
        [
          Number(vt.device_id),
          shape.serviceBranchId,
          notes ?? 'إرجاع جهاز عقد ملغى إلى الشركة',
          employeeId,
        ],
      );

      const { rows: cancelReturnCancelled } = await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE(cancellation_reason, 'contract_cancelled'),
                updated_at = NOW()
          WHERE device_id = $1
            AND id <> $2
            AND status NOT IN ('completed', 'closed', 'cancelled')
          RETURNING id`,
        [Number(vt.device_id), Number(vt.open_task_id)],
      );
      for (const row of cancelReturnCancelled) {
        cancelledOpenTaskIds.push(Number(row.id));
        await db.query(
          `INSERT INTO task_activity_log
             (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
           VALUES ($1, 'status_change', $2, NULL, 'cancelled', 'contract_cancelled', $3, NOW())`,
          [Number(row.id), performedByUserId, visitTaskResultId],
        );
      }
    }

    // نهاية التجربة دون شراء: الجهاز عاد فعلاً، فيُغلق العقد الآن لا قبل ذلك.
    // ربط الإلغاء بنجاح السحب الفيزيائي يمنع إغلاق عقد وجهاز الشركة ما يزال
    // في يد الزبون.
    if (shape.decision === 'retrieved_successfully' && shape.retrievalPurpose === 'trial_return') {
      const employeeId = await resolveEmployeeIdForUser(db, performedByUserId);

      await db.query(
        `UPDATE device_possession_log
            SET end_at = NOW()
          WHERE device_id = $1
            AND end_at IS NULL`,
        [Number(vt.device_id)],
      );
      await db.query(
        `INSERT INTO device_possession_log
           (device_id, holder_type, holder_id, start_at, reason, notes, created_by)
         VALUES ($1, 'workshop', $2, NOW(), 'retrieval', $3, $4)`,
        [
          Number(vt.device_id),
          shape.serviceBranchId,
          notes ?? 'إرجاع جهاز تجربة لم تُحسم',
          employeeId,
        ],
      );

      const { rows: trialCancelled } = await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE(cancellation_reason, 'trial_not_settled'),
                updated_at = NOW()
          WHERE device_id = $1
            AND id <> $2
            AND status NOT IN ('completed', 'closed', 'cancelled')
          RETURNING id`,
        [Number(vt.device_id), Number(vt.open_task_id)],
      );
      for (const row of trialCancelled) {
        cancelledOpenTaskIds.push(Number(row.id));
        await db.query(
          `INSERT INTO task_activity_log
             (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
           VALUES ($1, 'status_change', $2, NULL, 'cancelled', 'trial_not_settled', $3, NOW())`,
          [Number(row.id), performedByUserId, visitTaskResultId],
        );
      }

      // الكفالة تُلغى بـ trigger الاسترجاع على installed_devices، والصيانة
      // الدورية تسقط لأن كل مسارات التوليد تحرس على status='active'.
      await db.query(
        `UPDATE contracts
            SET status = 'cancelled',
                cancellation_reason = COALESCE(NULLIF(cancellation_reason, ''), 'trial_not_settled'),
                cancelled_at = NOW(),
                cancelled_by = $2
          WHERE id = (SELECT contract_id FROM installed_devices WHERE id = $1)
            AND sale_subtype = 'temporary'
            AND status = 'active'`,
        [Number(vt.device_id), performedByUserId],
      );
    }

    // The tasks cancelled above leave their visits too. A cancelled task kept
    // 'pending' in a visit blocks that visit's completion for good: its own
    // result is then refused (the device is gone) and nothing clears the line.
    // A visit not started yet and left with no task is cancelled, as an office
    // detach does (DEC-027 D5). The journal below records both for a revert.
    if (cancelledOpenTaskIds.length > 0) {
      const { rows: leftLines } = await db.query(
        `UPDATE visit_tasks vt
            SET status = 'cancelled', updated_at = NOW()
           FROM field_visits fv
          WHERE fv.id = vt.field_visit_id
            AND vt.source_open_task_id = ANY($1::int[])
            AND vt.status IN ('pending', 'in_progress')
            AND fv.status IN ('scheduled', 'in_progress', 'ended')
          RETURNING vt.field_visit_id`,
        [cancelledOpenTaskIds],
      );
      const leftVisitIds = [...new Set(leftLines.map((row: any) => Number(row.field_visit_id)))];
      if (leftVisitIds.length > 0) {
        const { rows: emptiedVisits } = await db.query(
          `UPDATE field_visits fv
              SET status = 'cancelled', cancellation_notes = $2, updated_at = NOW()
            WHERE fv.id = ANY($1::int[])
              AND fv.status = 'scheduled'
              AND NOT EXISTS (
                SELECT 1 FROM visit_tasks rest
                 WHERE rest.field_visit_id = fv.id AND rest.status <> 'cancelled'
              )
            RETURNING fv.id`,
          [leftVisitIds, 'أُلغيت مهامها بعد سحب الجهاز'],
        );
        if (emptiedVisits.length > 0) {
          await db.query(
            'UPDATE visit_scheduled_alerts SET resolved_at = NOW() WHERE visit_id = ANY($1::int[]) AND resolved_at IS NULL',
            [emptiedVisits.map((row: any) => Number(row.id))],
          );
        }
      }
    }

    await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
    );

    if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date), optionalText(body.expected_time)],
      );
    } else if (shape.openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? reasonCode],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    await db.query(
      `INSERT INTO task_activity_log
         (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
       VALUES ($1, 'status_change', $2, $3, $4, $5, $6, NOW())`,
      [
        Number(vt.open_task_id),
        performedByUserId,
        String(vt.open_task_status ?? ''),
        shape.openTaskNewStatus,
        shape.decision,
        visitTaskResultId,
      ],
    );

    // DEC-023 D2: the effects journal the revert reads.
    await writeDeviceStageJournal(db, {
      resultId: visitTaskResultId,
      taskType: 'device_retrieval',
      deviceId: Number(vt.device_id),
      openTaskId: Number(vt.open_task_id),
      visitTaskId,
      visitTaskBefore: String(vt.status),
      before: stageBefore,
      // D12: a trial return cancels the temporary contract — a contract is
      // never reversed by a revert, so this result cannot be reverted.
      blocked: shape.decision === 'retrieved_successfully' && shape.retrievalPurpose === 'trial_return'
        ? 'السحب أنهى عقد التجربة، والعقد لا يُعاد بالتراجع (DEC-023 D12)' : null,
    });

    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceRetrievalResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      cancelledOpenTaskIds,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ════════════════════════════════════════════════════════════════
// applyInstallmentCollectionResult
export async function applyDeviceCheckupResult(
  visitTaskId: number,
  body: DeviceCheckupResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceCheckupReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status,
              ot.id AS open_task_id, ot.status AS open_task_status, ot.device_id, ot.contract_id,
              idev.status AS device_status
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
        WHERE vt.id = $1
        LIMIT 1
        FOR UPDATE OF vt, ot`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة تشييك جهاز');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_checkup') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بتشييك الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('مهمة تشييك الجهاز يجب أن ترتبط بجهاز مثبت');
    }
    if (!['delivered', 'installed', 'active'].includes(String(vt.device_status))) {
      throw new ResultValidationError('لا يمكن تسجيل تشييك إلا لجهاز موجود عند الزبون');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }
    const decision = body.final_decision;
    if (!['checked_successfully', 'reschedule', 'customer_refused_checkup'].includes(decision)) {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }
    if (decision === 'checked_successfully' && !hasAnyReading(body.technical_state)) {
      throw new ResultValidationError('الحالة الفنية مطلوبة لتسجيل تشييك الجهاز');
    }
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_checkup',
      installedDeviceId: Number(vt.device_id),
      finalDecision: decision,
    });

    let refusalReasonId: number | null = null;
    let rescheduleReasonId: number | null = null;
    if (decision === 'customer_refused_checkup') {
      refusalReasonId = await assertSystemListCategory(
        db,
        body.refusal_reason_id,
        'device_checkup_refusal_reasons',
        'سبب رفض تشييك الجهاز',
      );
    }
    if (decision === 'reschedule') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'device_checkup_reschedule_reasons',
        'سبب إعادة جدولة تشييك الجهاز',
      );
      if (!optionalDate(body.expected_date)) {
        throw new ResultValidationError('تاريخ إعادة جدولة تشييك الجهاز مطلوب');
      }
    }

    const notes = body.closing_notes ?? body.notes ?? body.technical_notes ?? null;
    const reasonCode =
      refusalReasonId != null ? String(refusalReasonId)
      : rescheduleReasonId != null ? String(rescheduleReasonId)
      : 'device_checkup';
    // DEC-023 D2: the rows this result may change, before it writes.
    const stageBefore = await captureDeviceStage(db, Number(vt.device_id), Number(vt.open_task_id));

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [visitTaskId, decision, reasonCode, notes, performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const technicalStateId = decision === 'checked_successfully'
      ? await insertTechnicalState(db, {
          installedDeviceId: Number(vt.device_id),
          openTaskId: Number(vt.open_task_id),
          contractId: vt.contract_id != null ? Number(vt.contract_id) : null,
          taskTypeSnapshot: 'device_checkup',
          phase: 'diagnostic',
          recordedBy: performedByUserId,
          reading: body.technical_state ?? null,
        })
      : null;
    if (decision === 'checked_successfully' && !technicalStateId) {
      throw new ResultValidationError('الحالة الفنية مطلوبة لتسجيل تشييك الجهاز');
    }

    const { rows: checkupRows } = await db.query(
      `INSERT INTO visit_task_device_checkup_results
         (visit_task_result_id, final_decision, technical_state_id,
          refusal_reason_id, reschedule_reason_id, rescheduled_at,
          technical_notes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, NOW(), NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         technical_state_id = EXCLUDED.technical_state_id,
         refusal_reason_id = EXCLUDED.refusal_reason_id,
         reschedule_reason_id = EXCLUDED.reschedule_reason_id,
         rescheduled_at = EXCLUDED.rescheduled_at,
         technical_notes = EXCLUDED.technical_notes,
         updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        decision,
        technicalStateId,
        refusalReasonId,
        rescheduleReasonId,
        optionalDate(body.expected_date),
        optionalText(body.technical_notes),
      ],
    );
    const deviceCheckupResultId = Number(checkupRows[0].id);

    const openTaskNewStatus =
      decision === 'reschedule' ? 'needs_follow_up'
      : decision === 'customer_refused_checkup' ? 'cancelled'
      : 'completed';

    await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
    );
    if (openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date), optionalText(body.expected_time)],
      );
    } else if (openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? reasonCode],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }
    await db.query(
      `INSERT INTO task_activity_log
         (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
       VALUES ($1, 'status_change', $2, $3, $4, $5, $6, NOW())`,
      [
        Number(vt.open_task_id),
        performedByUserId,
        String(vt.open_task_status ?? ''),
        openTaskNewStatus,
        decision,
        visitTaskResultId,
      ],
    );

    // DEC-023 D2: the effects journal the revert reads.
    await writeDeviceStageJournal(db, {
      resultId: visitTaskResultId,
      taskType: 'device_checkup',
      deviceId: Number(vt.device_id),
      openTaskId: Number(vt.open_task_id),
      visitTaskId,
      visitTaskBefore: String(vt.status),
      before: stageBefore,
      technicalStateId,
    });

    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);
    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceCheckupResultId,
      technicalStateId,
      openTaskNewStatus,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ════════════════════════════════════════════════════════════════
// Records "تسديد ذمة" outcomes for the existing installment_collection task.
// One result targets one contract_installments row. Partial payment and
// reschedule close the current task and spawn a fresh collection task for the
// same installment after the current task is terminal.
// ════════════════════════════════════════════════════════════════
export async function applyDeviceReturnResult(
  visitTaskId: number,
  body: DeviceReturnResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceReturnReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status, fv.scheduled_date AS visit_date,
              ot.id AS open_task_id, ot.status AS open_task_status, ot.device_id,
              idev.status AS device_status,
              retr.retrieval_task_id,
              retr.pre_retrieval_branch_id,
              retr.pre_retrieval_geo_unit_id,
              retr.pre_retrieval_address_text,
              retr.pre_retrieval_lat,
              retr.pre_retrieval_lng
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
         LEFT JOIN LATERAL (
           SELECT otret.id AS retrieval_task_id,
                  otret.pre_retrieval_branch_id,
                  otret.pre_retrieval_geo_unit_id,
                  otret.pre_retrieval_address_text,
                  otret.pre_retrieval_lat,
                  otret.pre_retrieval_lng
             FROM open_tasks otret
             JOIN visit_tasks vtret ON vtret.source_open_task_id = otret.id
             JOIN visit_task_results vtr ON vtr.visit_task_id = vtret.id AND vtr.reverted_at IS NULL
             JOIN visit_task_device_retrieval_results rr ON rr.visit_task_result_id = vtr.id
            WHERE otret.device_id = ot.device_id
              AND otret.task_type = 'device_retrieval'
              AND vtr.final_decision = 'retrieved_successfully'
              AND rr.retrieval_purpose = 'maintenance'
            ORDER BY vtr.closed_at DESC NULLS LAST, vtr.id DESC
            LIMIT 1
         ) retr ON TRUE
        WHERE vt.id = $1
        LIMIT 1
        FOR UPDATE OF vt, ot`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة إرجاع جهاز');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_return') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بإرجاع الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('مهمة إرجاع الجهاز يجب أن ترتبط بجهاز مثبت');
    }
    if (vt.device_status !== 'in_workshop') {
      throw new ResultValidationError('لا يمكن تسجيل إرجاع إلا لجهاز حالته in_workshop');
    }
    if (!vt.retrieval_task_id) {
      throw new ResultValidationError('لا يمكن تسجيل إرجاع قبل وجود سحب صيانة ناجح للجهاز');
    }
    if (!vt.pre_retrieval_geo_unit_id || !optionalText(vt.pre_retrieval_address_text)) {
      throw new ResultValidationError('عنوان التركيب السابق قبل السحب غير محفوظ ولا يمكن إرجاع الجهاز بدونه');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const shape = assertReturnShape(body);
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_return',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
    });
    let refusalReasonId: number | null = null;
    let rescheduleReasonId: number | null = null;

    if (shape.decision === 'customer_refused_return') {
      refusalReasonId = await assertSystemListCategory(
        db,
        body.refusal_reason_id,
        'device_return_refusal_reasons',
        'سبب رفض إرجاع الجهاز',
      );
    }
    if (shape.decision === 'reschedule') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'device_return_reschedule_reasons',
        'سبب إعادة جدولة إرجاع الجهاز',
      );
    }

    const notes = body.closing_notes ?? body.notes ?? null;
    const reasonCode =
      refusalReasonId != null ? String(refusalReasonId)
      : rescheduleReasonId != null ? String(rescheduleReasonId)
      : 'device_return_after_maintenance';

    // DEC-023 D2: the rows this result may change, before it writes.
    const stageBefore = await captureDeviceStage(db, Number(vt.device_id), Number(vt.open_task_id));

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      // The window records one note (technical); it is the result note too when none was sent.
      [visitTaskId, shape.decision, reasonCode, notes ?? optionalText(body.technical_notes), performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const actualReturnDate =
      optionalDate(body.actual_return_date)
      ?? optionalDate(vt.visit_date)
      ?? new Date().toISOString().slice(0, 10);

    const { rows: returnRows } = await db.query(
      `INSERT INTO visit_task_device_return_results
         (visit_task_result_id, final_decision, source_retrieval_task_id,
          restored_branch_id, restored_geo_unit_id, restored_address_text,
          restored_lat, restored_lng, actual_return_date,
          refusal_reason_id, reschedule_reason_id, rescheduled_at,
          customer_acknowledged, technical_notes, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,$11,$12::date,$13,$14,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          final_decision = EXCLUDED.final_decision,
          source_retrieval_task_id = EXCLUDED.source_retrieval_task_id,
          restored_branch_id = EXCLUDED.restored_branch_id,
          restored_geo_unit_id = EXCLUDED.restored_geo_unit_id,
          restored_address_text = EXCLUDED.restored_address_text,
          restored_lat = EXCLUDED.restored_lat,
          restored_lng = EXCLUDED.restored_lng,
          actual_return_date = EXCLUDED.actual_return_date,
          refusal_reason_id = EXCLUDED.refusal_reason_id,
          reschedule_reason_id = EXCLUDED.reschedule_reason_id,
          rescheduled_at = EXCLUDED.rescheduled_at,
          customer_acknowledged = EXCLUDED.customer_acknowledged,
          technical_notes = EXCLUDED.technical_notes,
          updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        shape.decision,
        Number(vt.retrieval_task_id),
        vt.pre_retrieval_branch_id ?? null,
        vt.pre_retrieval_geo_unit_id ?? null,
        vt.pre_retrieval_address_text ?? null,
        vt.pre_retrieval_lat == null ? null : Number(vt.pre_retrieval_lat),
        vt.pre_retrieval_lng == null ? null : Number(vt.pre_retrieval_lng),
        shape.decision === 'returned_successfully' ? actualReturnDate : null,
        refusalReasonId,
        rescheduleReasonId,
        optionalDate(body.expected_date),
        body.customer_acknowledged === true ? true : (body.customer_acknowledged === false ? false : null),
        optionalText(body.technical_notes),
      ],
    );
    const deviceReturnResultId = Number(returnRows[0].id);

    if (shape.deviceNewStatus === 'delivered') {
      await db.query(
        `UPDATE installed_devices
            SET status = 'delivered',
                branch_id = COALESCE($2, branch_id),
                installation_geo_unit_id = $3,
                installation_address_text = $4,
                installation_lat = $5,
                installation_lng = $6,
                delivery_date = COALESCE($7::date, delivery_date),
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.device_id),
          vt.pre_retrieval_branch_id ?? null,
          vt.pre_retrieval_geo_unit_id,
          vt.pre_retrieval_address_text,
          vt.pre_retrieval_lat == null ? null : Number(vt.pre_retrieval_lat),
          vt.pre_retrieval_lng == null ? null : Number(vt.pre_retrieval_lng),
          actualReturnDate,
        ],
      );
    }

    await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
    );

    if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date), optionalText(body.expected_time)],
      );
    } else if (shape.openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? reasonCode],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    await db.query(
      `INSERT INTO task_activity_log
         (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
       VALUES ($1, 'status_change', $2, $3, $4, $5, $6, NOW())`,
      [
        Number(vt.open_task_id),
        performedByUserId,
        String(vt.open_task_status ?? ''),
        shape.openTaskNewStatus,
        shape.decision,
        visitTaskResultId,
      ],
    );

    // DEC-023 D2: the effects journal the revert reads.
    await writeDeviceStageJournal(db, {
      resultId: visitTaskResultId,
      taskType: 'device_return',
      deviceId: Number(vt.device_id),
      openTaskId: Number(vt.open_task_id),
      visitTaskId,
      visitTaskBefore: String(vt.status),
      before: stageBefore,
    });

    await issueTaskResultReceipt(db, visitTaskResultId);

    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceReturnResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

export async function applyDeviceTransferResult(
  visitTaskId: number,
  body: DeviceTransferResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<DeviceTransferReflectionResult> {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status,
              ot.id AS open_task_id, ot.status AS open_task_status, ot.device_id,
              ot.client_id AS from_client_id,
              ot.transfer_kind, ot.target_client_id,
              ot.planned_transfer_geo_unit_id, ot.planned_transfer_address_text,
              ot.planned_transfer_lat, ot.planned_transfer_lng,
              idev.status AS device_status,
              idev.customer_id AS current_customer_id,
              idev.branch_id AS current_device_branch_id,
              gu.level AS planned_geo_level,
              gu.status AS planned_geo_status,
              target.id AS target_client_exists,
              target.branch_id AS target_client_branch_id
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN installed_devices idev ON idev.id = ot.device_id
         LEFT JOIN geo_units gu ON gu.id = ot.planned_transfer_geo_unit_id
         LEFT JOIN clients target ON target.id = ot.target_client_id
        WHERE vt.id = $1
        LIMIT 1
        FOR UPDATE OF vt, ot`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير مرتبط بمهمة نقل جهاز');

    const vt = vtRows[0];
    if (vt.task_type !== 'device_transfer') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بنقل الجهاز فقط`);
    }
    if (!isPositiveInteger(vt.device_id)) {
      throw new ResultValidationError('مهمة نقل الجهاز يجب أن ترتبط بجهاز مثبت');
    }
    const deviceStatus = String(vt.device_status);
    if (deviceStatus !== 'out_of_service') {
      throw new ResultValidationError('لا يمكن تسجيل نقل إلا لجهاز مفكوك حالته out_of_service');
    }
    const { rows: disconnectionRows } = await db.query(
      `SELECT vtr.id
         FROM visit_tasks dvt
         JOIN visit_task_results vtr ON vtr.visit_task_id = dvt.id AND vtr.reverted_at IS NULL
        WHERE dvt.task_type = 'device_disconnection'
          AND dvt.source_open_task_id IN (
            SELECT id FROM open_tasks WHERE device_id = $1 AND task_type = 'device_disconnection'
          )
          AND vtr.final_decision IN ('disconnected_successfully', 'requires_retrieval')
        ORDER BY vtr.closed_at DESC NULLS LAST, vtr.id DESC
        LIMIT 1`,
      [Number(vt.device_id)],
    );
    if (disconnectionRows.length === 0) {
      throw new ResultValidationError('لا يمكن تسجيل نقل قبل وجود مهمة فك ناجحة سابقة لهذا الجهاز');
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const shape = assertTransferShape(body, vt);
    await assertCanRecordSuccessfulDeviceTaskResult(db, {
      taskType: 'device_transfer',
      installedDeviceId: Number(vt.device_id),
      finalDecision: shape.decision,
    });

    const { rows: geoRows } = await db.query(
      `SELECT id, level, status
         FROM geo_units
        WHERE id = $1
        LIMIT 1`,
      [shape.plannedGeoUnitId],
    );
    if (!geoRows[0]) {
      throw new ResultValidationError('الموقع المحدد في العنوان المبدئي غير موجود');
    }
    if (!isInstallationGeoLevel(geoRows[0].level)) {
      throw new ResultValidationError(`العنوان المبدئي: ${INSTALLATION_GEO_LEVEL_ERROR}`);
    }
    if (geoRows[0].status === 'inactive') {
      throw new ResultValidationError('لا يمكن اختيار موقع موقوف');
    }

    if (shape.transferKind === 'another_customer') {
      const { rows: targetRows } = await db.query(
        `SELECT id, branch_id
           FROM clients
          WHERE id = $1
          LIMIT 1`,
        [shape.targetClientId],
      );
      if (!targetRows[0]) {
        throw new ResultValidationError('الزبون الجديد غير موجود');
      }
      if (Number(targetRows[0].id) === Number(vt.from_client_id)) {
        throw new ResultValidationError('الزبون الجديد يجب أن يختلف عن الزبون الحالي عند نقل الملكية');
      }
    }

    let refusalReasonId: number | null = null;
    let rescheduleReasonId: number | null = null;

    if (shape.decision === 'customer_refused_transfer') {
      refusalReasonId = await assertSystemListCategory(
        db,
        body.refusal_reason_id,
        'device_transfer_refusal_reasons',
        'سبب رفض نقل الجهاز',
      );
    }
    if (shape.decision === 'reschedule') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'device_transfer_reschedule_reasons',
        'سبب إعادة جدولة نقل الجهاز',
      );
    }

    const notes = body.closing_notes ?? body.notes ?? null;
    const reasonCode =
      refusalReasonId != null ? String(refusalReasonId)
      : rescheduleReasonId != null ? String(rescheduleReasonId)
      : shape.transferKind;

    // DEC-023 D2: the rows this result may change, before it writes.
    const stageBefore = await captureDeviceStage(db, Number(vt.device_id), Number(vt.open_task_id));

    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      // The window records one note (technical); it is the result note too when none was sent.
      [visitTaskId, shape.decision, reasonCode, notes ?? optionalText(body.technical_notes), performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);

    const ownershipTransferred = shape.decision === 'transferred_successfully' && shape.transferKind === 'another_customer';
    const toClientId = shape.transferKind === 'another_customer' ? shape.targetClientId : Number(vt.from_client_id);
    let cancelledPeriodicTaskIds: number[] = [];

    if (ownershipTransferred) {
      try {
        cancelledPeriodicTaskIds = await cancelUpcomingPeriodicMaintenanceForTransfer(db, {
          installedDeviceId: Number(vt.device_id),
          fromClientId: Number(vt.from_client_id),
          toClientId: Number(toClientId),
          performedByUserId,
        });
      } catch (error) {
        if (error instanceof PeriodicMaintenanceTransferError) {
          throw new ResultValidationError(error.message);
        }
        throw error;
      }
    }

    const { rows: transferRows } = await db.query(
      `INSERT INTO visit_task_device_transfer_results
         (visit_task_result_id, final_decision, transfer_kind,
          from_client_id, to_client_id, ownership_transferred,
          planned_geo_unit_id, planned_address_text, planned_lat, planned_lng,
          refusal_reason_id, reschedule_reason_id, rescheduled_at,
          customer_acknowledged, target_customer_acknowledged, technical_notes,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::date,$14,$15,$16,NOW(),NOW())
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
          final_decision = EXCLUDED.final_decision,
          transfer_kind = EXCLUDED.transfer_kind,
          from_client_id = EXCLUDED.from_client_id,
          to_client_id = EXCLUDED.to_client_id,
          ownership_transferred = EXCLUDED.ownership_transferred,
          planned_geo_unit_id = EXCLUDED.planned_geo_unit_id,
          planned_address_text = EXCLUDED.planned_address_text,
          planned_lat = EXCLUDED.planned_lat,
          planned_lng = EXCLUDED.planned_lng,
          refusal_reason_id = EXCLUDED.refusal_reason_id,
          reschedule_reason_id = EXCLUDED.reschedule_reason_id,
          rescheduled_at = EXCLUDED.rescheduled_at,
          customer_acknowledged = EXCLUDED.customer_acknowledged,
          target_customer_acknowledged = EXCLUDED.target_customer_acknowledged,
          technical_notes = EXCLUDED.technical_notes,
          updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        shape.decision,
        shape.transferKind,
        Number(vt.from_client_id),
        toClientId,
        ownershipTransferred,
        shape.plannedGeoUnitId,
        shape.plannedAddressText,
        shape.plannedLat,
        shape.plannedLng,
        refusalReasonId,
        rescheduleReasonId,
        optionalDate(body.expected_date),
        body.customer_acknowledged === true ? true : (body.customer_acknowledged === false ? false : null),
        body.target_customer_acknowledged === true ? true : (body.target_customer_acknowledged === false ? false : null),
        optionalText(body.technical_notes),
      ],
    );
    const deviceTransferResultId = Number(transferRows[0].id);

    if (shape.decision === 'transferred_successfully') {
      await db.query(
        `UPDATE installed_devices
            SET status = 'delivered',
                customer_id = $2,
                branch_id = COALESCE($3, branch_id),
                installation_geo_unit_id = $4,
                installation_address_text = $5,
                installation_lat = $6,
                installation_lng = $7,
                updated_at = NOW()
          WHERE id = $1`,
        [
          Number(vt.device_id),
          toClientId,
          ownershipTransferred ? (vt.target_client_branch_id ?? vt.current_device_branch_id ?? null) : vt.current_device_branch_id ?? null,
          shape.plannedGeoUnitId,
          shape.plannedAddressText,
          shape.plannedLat,
          shape.plannedLng,
        ],
      );

      if (ownershipTransferred) {
        const employeeId = await resolveEmployeeIdForUser(db, performedByUserId);
        await db.query(
          `UPDATE device_possession_log
              SET end_at = NOW()
            WHERE device_id = $1
              AND end_at IS NULL`,
          [Number(vt.device_id)],
        );
        await db.query(
          `INSERT INTO device_possession_log
             (device_id, holder_type, holder_id, start_at, reason, notes, created_by)
           VALUES ($1, 'customer', $2, NOW(), 'transfer', $3, $4)`,
          [
            Number(vt.device_id),
            toClientId,
            notes ?? 'نقل ملكية الجهاز إلى زبون آخر',
            employeeId,
          ],
        );
        // The installments, golden-warranty remainder and open collection tasks
        // follow the new holder, as in the administrative transfer (migr 500/501).
        await recordFieldTransferFinances(db as PoolClient, {
          deviceId: Number(vt.device_id),
          visitTaskResultId,
          fromClientId: Number(vt.from_client_id),
          toClientId: Number(toClientId),
          userId: performedByUserId,
        });
      }
    }

    await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [shape.openTaskNewStatus === 'cancelled' ? 'cancelled' : 'completed', visitTaskId],
    );

    if (shape.openTaskNewStatus === 'needs_follow_up') {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE COALESCE(last_waiting_status, 'open')
                END,
                status = 'needs_follow_up',
                expected_date = COALESCE($2::date, expected_date),
                expected_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), optionalDate(body.expected_date), optionalText(body.expected_time)],
      );
    } else if (shape.openTaskNewStatus === 'cancelled') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? reasonCode],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    await db.query(
      `INSERT INTO task_activity_log
         (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
       VALUES ($1, 'status_change', $2, $3, $4, $5, $6, NOW())`,
      [
        Number(vt.open_task_id),
        performedByUserId,
        String(vt.open_task_status ?? ''),
        shape.openTaskNewStatus,
        shape.decision,
        visitTaskResultId,
      ],
    );

    // DEC-023 D2: the effects journal the revert reads.
    await writeDeviceStageJournal(db, {
      resultId: visitTaskResultId,
      taskType: 'device_transfer',
      deviceId: Number(vt.device_id),
      openTaskId: Number(vt.open_task_id),
      visitTaskId,
      visitTaskBefore: String(vt.status),
      before: stageBefore,
      // Ownership moved the installments and debts to the new holder: its
      // revert needs its own design, refused for now.
      blocked: ownershipTransferred
        ? 'نقل الملكية نقل الأقساط والذمم إلى الزبون الجديد — التراجع عنه غير متاح بعد' : null,
    });

    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      deviceTransferResultId,
      openTaskNewStatus: shape.openTaskNewStatus,
      deviceNewStatus: shape.deviceNewStatus,
      ownershipTransferred,
      cancelledPeriodicTaskIds,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ─── Receivable installments other than contracts (migr 484) ─────────────────
// Maintenance plan installments pay into emergency_payment_entries (ledger:
// maintenance_installment_payment); golden-warranty installments pay into
// device_warranty_payments (ledger: golden_warranty_payment). Contracts keep their path.

type ReceivablePaymentEntry = {
  method: ContractCollectionPaymentMethod;
  currency: 'SYP' | 'USD';
  amountValue: number;
  exchangeRate: number | null;
  amountSyp: number;
  reference: string | null;
  barterName: string | null;
};

async function readReceivableInstallmentRemaining(
  db: PoolClient,
  kind: InstallmentKind,
  installmentId: number,
  lock: boolean,
): Promise<number | null> {
  const table = kind === 'contract' ? 'contract_installments'
    : kind === 'maintenance' ? 'emergency_installments'
    : 'device_warranty_installments';
  const { rows } = await db.query(
    `SELECT remaining_balance FROM ${table} WHERE id = $1 LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [installmentId],
  );
  return rows[0] ? Number(rows[0].remaining_balance) : null;
}

type CollectionPaymentEffect = {
  entryId: number;
  movementId: number | null;
  fxDifferenceId?: number;
};

// USD-linked maintenance installment payments (migr 495). Mirrors the legacy
// maintenance writer below, but amount_syp = credited original SYP and the
// real cash / USD settled / day rate go to their own columns + FX ledger.
async function writeUsdLinkedMaintenancePayments(
  db: PoolClient,
  m: {
    state: InstallmentUsdState;
    plan: UsdCollectionPlan;
    dayRate: number;
    parts: Array<{ method: string; currency: 'usd' | 'syp'; amountValue: number; transferCompanyId: number | null; barterName: string | null }>;
    clientId: number;
    visitTaskResultId: number;
    performedByUserId: number;
  },
): Promise<CollectionPaymentEffect[]> {
  const { rows } = await db.query(
    `SELECT i.costs_id, i.installment_number, c.open_task_id, ot.task_type
       FROM emergency_installments i
       JOIN emergency_result_costs c ON c.id = i.costs_id
       JOIN open_tasks ot ON ot.id = c.open_task_id
      WHERE i.id = $1 LIMIT 1`,
    [m.state.installmentId],
  );
  const inst = rows[0];
  if (!inst) throw new ResultValidationError('قسط الصيانة غير موجود');
  const serviceLabel = inst.task_type === 'periodic_maintenance' ? 'صيانة دورية' : 'صيانة طارئة';
  const effects: CollectionPaymentEffect[] = [];
  for (const [i, part] of m.parts.entries()) {
    const plan = m.plan.parts[i];
    const isUsd = part.currency === 'usd';
    const { rows: pr } = await db.query(
      `INSERT INTO emergency_payment_entries
         (costs_id, method, amount_value, currency, exchange_rate, amount_syp,
          transfer_company_id, barter_description, sort_order, installment_id,
          collected_syp, usd_settled, day_rate, visit_task_result_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [inst.costs_id, part.method, part.amountValue, part.currency, isUsd ? m.dayRate : null,
       plan.creditedSyp, part.transferCompanyId, part.barterName, i, m.state.installmentId,
       plan.collectedSyp, plan.usdSettled, m.dayRate, m.visitTaskResultId],
    );
    const entryId = Number(pr[0].id);
    const movementId = await recordMovement(db, {
      clientId: m.clientId, occurredAt: new Date(), kind: 'payment', amountSyp: plan.creditedSyp,
      currency: isUsd ? 'USD' : 'SYP', amountOriginal: part.amountValue, exchangeRate: isUsd ? m.dayRate : null,
      sourceType: 'maintenance_installment_payment', sourceId: Number(inst.open_task_id),
      sourceRefId: entryId, contractId: m.state.contractId,
      description: `تحصيل قسط رقم ${inst.installment_number} — ${serviceLabel} (مهمة #${inst.open_task_id})`,
      referenceNo: null, occurredBranchId: m.state.branchId, recordedBy: m.performedByUserId,
    });
    const fxDifferenceId = await recordFxDifference(db, {
      branchId: m.state.branchId!,
      sourceKind: 'maintenance_installment',
      contractId: m.state.contractId,
      installmentId: null,
      paymentEntryId: null,
      maintenanceInstallmentId: m.state.installmentId,
      maintenancePaymentEntryId: entryId,
      openTaskId: Number(inst.open_task_id),
      visitTaskResultId: m.visitTaskResultId,
      contractRate: m.state.contractRate,
      dayRate: m.dayRate,
      usdSettled: plan.usdSettled,
      collectedSyp: plan.collectedSyp,
      settledSyp: plan.creditedSyp,
      recordedBy: m.performedByUserId,
    });
    effects.push({ entryId, movementId, fxDifferenceId });
  }
  await db.query('SELECT recompute_maintenance_installment_balance($1)', [m.state.installmentId]);
  return effects;
}

async function writeReceivableInstallmentPayments(
  db: PoolClient,
  m: {
    kind: Exclude<InstallmentKind, 'contract'>;
    installmentId: number;
    entries: ReceivablePaymentEntry[];
    receivedByEmployeeId: number;
    notes: string | null;
    performedByUserId: number;
    clientId: number;
    branchId: number | null;
    contractId: number | null;
    visitTaskResultId: number;
    /** D5: rate of the visit day, stored as the entry's reference rate (maintenance). */
    refRate?: number | null;
    linkWarrantyResult?: boolean;
  },
): Promise<CollectionPaymentEffect[]> {
  const effects: CollectionPaymentEffect[] = [];
  if (m.kind === 'maintenance') {
    const { rows } = await db.query(
      `SELECT i.costs_id, i.installment_number, i.open_task_id, ot.task_type
         FROM emergency_installments i JOIN open_tasks ot ON ot.id = i.open_task_id
        WHERE i.id = $1 LIMIT 1`,
      [m.installmentId],
    );
    const inst = rows[0];
    if (!inst) throw new ResultValidationError('قسط الصيانة غير موجود');
    const serviceLabel = inst.task_type === 'periodic_maintenance' ? 'صيانة دورية' : 'صيانة طارئة';
    for (const [i, e] of m.entries.entries()) {
      const { rows: pr } = await db.query(
        `INSERT INTO emergency_payment_entries
           (costs_id, method, amount_value, currency, exchange_rate, amount_syp,
            barter_description, sort_order, installment_id, ref_rate, ref_usd, visit_task_result_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [inst.costs_id, e.method, e.amountValue, e.currency.toLowerCase(), e.exchangeRate,
         e.amountSyp, e.barterName, i, m.installmentId,
         m.refRate ?? null,
         m.refRate ? round2Ref(e.currency === 'USD' && e.method !== 'barter' ? e.amountValue : e.amountSyp / m.refRate) : null,
         m.visitTaskResultId],
      );
      const entryId = Number(pr[0].id);
      const movementId = await recordMovement(db, {
        clientId: m.clientId, occurredAt: new Date(), kind: 'payment', amountSyp: e.amountSyp,
        currency: e.currency, amountOriginal: e.amountValue, exchangeRate: e.exchangeRate,
        sourceType: 'maintenance_installment_payment', sourceId: Number(inst.open_task_id),
        sourceRefId: entryId, contractId: m.contractId,
        description: `تحصيل قسط رقم ${inst.installment_number} — ${serviceLabel} (مهمة #${inst.open_task_id})`,
        referenceNo: e.reference, occurredBranchId: m.branchId, recordedBy: m.performedByUserId,
      });
      effects.push({ entryId, movementId });
    }
    await db.query('SELECT recompute_maintenance_installment_balance($1)', [m.installmentId]);
    return effects;
  }

  const { rows } = await db.query(
    `SELECT warranty_id FROM device_warranty_installments WHERE id = $1 LIMIT 1`,
    [m.installmentId],
  );
  if (!rows[0]) throw new ResultValidationError('قسط الكفالة غير موجود');
  for (const e of m.entries) {
    const { rows: pr } = await db.query(
      `INSERT INTO device_warranty_payments
         (warranty_id, method, currency, amount_value, exchange_rate, amount_syp,
          reference_number, barter_name, barter_value_syp, received_by_employee_id,
          notes, entry_type, installment_id, visit_task_result_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'collection',$12,$13) RETURNING id`,
      [rows[0].warranty_id, e.method, e.currency, e.amountValue, e.exchangeRate, e.amountSyp,
       e.reference, e.barterName, e.method === 'barter' ? e.amountSyp : null,
       m.receivedByEmployeeId, m.notes, m.installmentId, m.linkWarrantyResult ? m.visitTaskResultId : null],
    );
    const entryId = Number(pr[0].id);
    const movementId = await recordGoldenWarrantyPaymentMovement(db, entryId, m.performedByUserId);
    effects.push({ entryId, movementId });
  }
  await db.query('SELECT recompute_warranty_installment_balance($1)', [m.installmentId]);
  return effects;
}

export function applyInstallmentCollectionResult(
  visitTaskId: number,
  body: InstallmentCollectionResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<InstallmentCollectionReflectionResult> {
  return applyCollectionResult({ channel: 'field_visit', visitTaskId }, body, performedByUserId, externalDb);
}

interface OfficeCollectionContext {
  openTaskId: number;
  submissionKey: string;
  confirmedVisitId?: number | null;
  /** The caller's subject policy, evaluated with the locked task's branch. */
  authorizeBranch: (branchId: number) => boolean;
}

async function loadOfficeCollectionBookings(db: PoolClient, openTaskId: number, lockVisits: boolean) {
  const { rows } = await db.query<{ visit_id: string; visit_task_id: string; visit_status: string; task_status: string; branch_id: number }>(
    `SELECT fv.id AS visit_id, vt.id AS visit_task_id, fv.status AS visit_status,
            vt.status AS task_status, fv.branch_id
       FROM visit_tasks vt JOIN field_visits fv ON fv.id = vt.field_visit_id
      WHERE vt.source_open_task_id = $1 AND vt.status <> 'cancelled'
        AND (fv.status IN ('scheduled', 'in_progress', 'ended')
          OR (fv.status IN ('completed', 'closed') AND vt.status IN ('pending', 'in_progress')))
      ORDER BY fv.id, vt.id${lockVisits ? ' FOR UPDATE OF fv' : ''}`,
    [openTaskId],
  );
  return rows;
}

/** DEC-027 D5: detach a task done in the office from its not-started visit; an emptied visit is cancelled. */
async function detachOfficeBooking(
  db: PoolClient,
  booking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number],
): Promise<{ visitId: string; visitTaskId: string; visitCancelled: boolean; reason: string }> {
  const reason = 'نُفّذت المهمة في المكتب';
  const detached = await db.query(
    `UPDATE visit_tasks SET status = 'cancelled',
             execution_notes = concat_ws(E'\\n', NULLIF(execution_notes, ''), $2::text), updated_at = NOW()
        WHERE id = $1 AND status = 'pending' RETURNING id`,
    [booking.visit_task_id, reason],
  );
  if (!detached.rowCount) throw new ResultValidationError('تغيّرت حالة مهمة الزيارة أثناء التسجيل', 409);
  const cancelledVisit = await db.query(
    `UPDATE field_visits fv
        SET status = 'cancelled', cancellation_notes = $2, updated_at = NOW()
      WHERE fv.id = $1 AND fv.status = 'scheduled'
        AND NOT EXISTS (SELECT 1 FROM visit_tasks WHERE field_visit_id = fv.id AND status <> 'cancelled')
      RETURNING id`,
    [booking.visit_id, reason],
  );
  if (cancelledVisit.rowCount) {
    await db.query(
      'UPDATE visit_scheduled_alerts SET resolved_at = NOW() WHERE visit_id = $1 AND resolved_at IS NULL',
      [booking.visit_id],
    );
  }
  return { visitId: booking.visit_id, visitTaskId: booking.visit_task_id, visitCancelled: Boolean(cancelledVisit.rowCount), reason };
}

export function applyOfficeInstallmentCollectionResult(
  context: OfficeCollectionContext,
  body: InstallmentCollectionResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<InstallmentCollectionReflectionResult> {
  return applyCollectionResult({ ...context, channel: 'office' }, body, performedByUserId, externalDb);
}

async function applyCollectionResult(
  context: { channel: 'field_visit'; visitTaskId: number } | (OfficeCollectionContext & { channel: 'office' }),
  body: InstallmentCollectionResultBody,
  performedByUserId: number,
  externalDb?: PoolClient,
): Promise<InstallmentCollectionReflectionResult> {
  const office = context.channel === 'office' ? context : null;
  const visitTaskId = context.channel === 'field_visit' ? context.visitTaskId : null;
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();

  try {
    if (!useExternal) await db.query('BEGIN');

    // Visit start and cancellation take the visit row before its open tasks.
    const lockedVisits = office ? await loadOfficeCollectionBookings(db, office.openTaskId, true) : [];
    // Collection reversal also locks the open task first.
    if (!office) await db.query(
      `SELECT ot.id FROM open_tasks ot
         JOIN visit_tasks vt ON vt.source_open_task_id = ot.id
        WHERE vt.id = $1 FOR UPDATE OF ot`,
      [visitTaskId],
    );
    const { rows: vtRows } = office ? await db.query(
      `SELECT ot.id AS open_task_id, ot.task_type, ot.installment_id, ot.contract_id, ot.branch_id,
              ot.client_id, ot.maintenance_installment_id, ot.warranty_installment_id,
              ot.status AS open_task_status, ot.last_waiting_status, ot.cancellation_reason,
              ot.receivable_source_type, ot.receivable_source_id, ot.receivable_source_label,
              i.contract_id AS installment_contract_id, c.branch_id AS client_branch_id
         FROM open_tasks ot JOIN clients c ON c.id = ot.client_id
         LEFT JOIN contract_installments i ON i.id = ot.installment_id
        WHERE ot.id = $1 FOR UPDATE OF ot FOR SHARE OF c`,
      [office.openTaskId],
    ) : await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status,
              ot.id AS open_task_id, ot.installment_id, ot.contract_id, ot.branch_id,
              ot.client_id, ot.maintenance_installment_id, ot.warranty_installment_id,
              ot.status AS open_task_status,
              ot.last_waiting_status, ot.cancellation_reason,
              ot.receivable_source_type, ot.receivable_source_id, ot.receivable_source_label,
              i.remaining_balance, i.amount_syp, i.contract_id AS installment_contract_id
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
         JOIN open_tasks ot ON ot.id = vt.source_open_task_id
         LEFT JOIN contract_installments i ON i.id = ot.installment_id
        WHERE vt.id = $1
        LIMIT 1
        FOR UPDATE OF vt, ot`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('مهمة التحصيل غير موجودة', 404);

    const vt = vtRows[0];
    let scheduledBooking: Awaited<ReturnType<typeof loadOfficeCollectionBookings>>[number] | undefined;
    if (vt.task_type !== 'installment_collection') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" - هذا المسار خاص بتسديد الذمم فقط`);
    }
    if (office) {
      const branchId = Number(vt.branch_id);
      if (!isPositiveInteger(branchId) || branchId !== Number(vt.client_branch_id) || !office.authorizeBranch(branchId)) {
        throw new ResultValidationError('التحصيل مسموح في فرع الزبون وللموظف المخوّل فقط', 403);
      }
      if (typeof office.submissionKey !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(office.submissionKey)) {
        throw new ResultValidationError('مفتاح تسجيل التحصيل غير صالح');
      }
      const { rows: [previous] } = await db.query(
        `SELECT r.id, r.reverted_at, s.id AS side_id,
                s.payment_entry_id, s.created_followup_task_id, s.remaining_after_syp
           FROM visit_task_results r
           JOIN visit_task_installment_collection_results s ON s.visit_task_result_id = r.id
          WHERE r.open_task_id = $1 AND r.submission_key = $2 AND r.execution_channel = 'office'`,
        [office.openTaskId, office.submissionKey],
      );
      if (previous) {
        if (previous.reverted_at) throw new ResultValidationError('سبق التراجع عن نتيجة هذا الطلب', 409);
        if (!useExternal) await db.query('COMMIT');
        return {
          visitTaskResultId: Number(previous.id),
          installmentCollectionResultId: Number(previous.side_id),
          openTaskNewStatus: 'completed',
          paymentEntryId: previous.payment_entry_id == null ? null : Number(previous.payment_entry_id),
          createdFollowupTaskId: previous.created_followup_task_id == null ? null : Number(previous.created_followup_task_id),
          remainingAfterSyp: Number(previous.remaining_after_syp),
          visitCompleted: false,
        };
      }
      const bookings = await loadOfficeCollectionBookings(db, office.openTaskId, false);
      const [booking] = bookings;
      if (booking && (bookings.length !== 1 || booking.visit_status !== 'scheduled' || booking.task_status !== 'pending'
          || Number(booking.branch_id) !== branchId || !lockedVisits.some(locked => locked.visit_id === booking.visit_id))) {
        throw new ResultValidationError(`لا يمكن تسجيل التحصيل من المكتب لأن المهمة مرتبطة بالزيارة #${booking.visit_id}`, 409);
      }
      scheduledBooking = booking;
      if (booking && office.confirmedVisitId !== undefined && Number(booking.visit_id) !== office.confirmedVisitId) {
        throw new ResultValidationError('تغيّر حجز المهمة. حدّث الصفحة وأكّد فصل المهمة من الزيارة.', 409);
      }
      const allowed = booking ? ['scheduled', 'waiting_execution'] : ['open', 'needs_follow_up'];
      if (!allowed.includes(vt.open_task_status)) {
        throw new ResultValidationError('حالة مهمة التحصيل الحالية لا تسمح بتسجيل دفعة من المكتب', 409);
      }
      if (!['paid_full', 'paid_partial'].includes(body.final_decision)) {
        throw new ResultValidationError('مسار تحصيل المكتب يقبل الدفع الكامل أو الجزئي فقط');
      }
    } else {
      // Read under the visit-task and open-task locks, before any payment writes.
      const { rows: prior } = await db.query(
        `SELECT s.reversed_at
           FROM visit_task_results r
           LEFT JOIN visit_task_installment_collection_results s ON s.visit_task_result_id = r.id
          WHERE r.visit_task_id = $1 AND r.reverted_at IS NULL`,
        [visitTaskId],
      );
      if (prior.length > 0 && prior[0].reversed_at == null) {
        throw new ResultValidationError('لهذه المحاولة نتيجة مسجّلة. استخدم إجراء التصحيح المتاح للمهمة.', 409);
      }
    }
    // The task points at exactly one installment: a contract's, a maintenance plan's or
    // a golden warranty's (migr 484). Each kind keeps its own payments and balance.
    const installmentKind: InstallmentKind | null = isPositiveInteger(vt.installment_id) ? 'contract'
      : isPositiveInteger(vt.maintenance_installment_id) ? 'maintenance'
      : isPositiveInteger(vt.warranty_installment_id) ? 'warranty'
      : null;
    if (!installmentKind) {
      throw new ResultValidationError('مهمة تسديد الذمة يجب أن ترتبط بقسط');
    }
    const targetInstallmentId = Number(
      installmentKind === 'contract' ? vt.installment_id
        : installmentKind === 'maintenance' ? vt.maintenance_installment_id
        : vt.warranty_installment_id,
    );
    // USD link (migr 493): lock the contract installment row too (only vt/ot were
    // locked before), then re-read its balance under the lock.
    let usdState: InstallmentUsdState | null = null;
    if (installmentKind !== 'contract') {
      vt.remaining_balance = await readReceivableInstallmentRemaining(db, installmentKind, targetInstallmentId, true);
      if (office && installmentKind === 'warranty') {
        const { rows: [warranty] } = await db.query(
          `SELECT w.status, d.customer_id, d.branch_id
             FROM device_warranty_installments i
             JOIN device_warranties w ON w.id = i.warranty_id
             JOIN installed_devices d ON d.id = w.device_id
            WHERE i.id = $1 AND i.confirmed AND w.warranty_type = 'golden'
            FOR SHARE OF w, d`, [targetInstallmentId],
        );
        if (!warranty || !['active', 'expired'].includes(warranty.status)
            || Number(warranty.customer_id) !== Number(vt.client_id)
            || Number(warranty.branch_id) !== Number(vt.branch_id)) {
          throw new ResultValidationError('قسط الكفالة غير متاح للتحصيل لهذه المهمة', 409);
        }
      }
      // Maintenance installments can be USD-linked too (migr 495); golden warranty stays legacy.
      if (installmentKind === 'maintenance') {
        usdState = (await loadInstallmentUsdStates(db, [targetInstallmentId], false, 'maintenance')).get(targetInstallmentId) ?? null;
      }
    } else {
      const states = await loadInstallmentUsdStates(db, [targetInstallmentId], true);
      usdState = states.get(targetInstallmentId) ?? null;
      const { rows: lockedInst } = await db.query(
        'SELECT remaining_balance FROM contract_installments WHERE id = $1',
        [targetInstallmentId],
      );
      if (lockedInst[0]) vt.remaining_balance = lockedInst[0].remaining_balance;
    }
    if (!office && !['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة - الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!office && !['pending', 'in_progress', 'completed'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    const decision = body.final_decision;
    if (!['paid_full', 'paid_partial', 'rescheduled', 'refused_to_pay'].includes(decision)) {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }

    const amountBefore = Number(vt.remaining_balance) || 0;
    if (amountBefore <= 0) {
      throw new ResultValidationError('القسط المحدد لا يملك رصيداً مفتوحاً للتحصيل');
    }

    const notes = body.closing_notes ?? null;
    const nextExpectedDate = optionalDate(body.next_expected_date);
    const nextPriority = normalizePriority(body.next_priority);
    const parts = Array.isArray(body.payment_parts) ? body.payment_parts : [];
    const usingParts = parts.length > 0;
    let normalizedParts: ReturnType<typeof normalizeCollectionPaymentPart>[] = [];
    let singlePaymentMethod: ContractCollectionPaymentMethod | null = null;
    let paidAmount = optionalNumber(body.paid_amount_syp);
    let partialReasonId: number | null = null;
    let rescheduleReasonId: number | null = null;
    let refusalReasonId: number | null = null;
    let usdPlan: UsdCollectionPlan | null = null;
    let usdDayRate: number | null = null;
    // D5: the collection day is the day the field visit was executed, not the
    // day the result is saved. Its rate (latest row of that day) prices USD.
    const collectionDay = await getVisitCollectionDay(db, Number(vt.field_visit_id));
    const collectionRate = (decision === 'paid_full' || decision === 'paid_partial')
      ? await getRateOn(db, collectionDay)
      : null;

    if (usdState && (decision === 'paid_full' || decision === 'paid_partial')) {
      // ── USD-linked installment ──────────────────────────────────────────
      // Due today = remaining USD × rate of the day, rounded to the unit. USD
      // cash counts at face value; any rate typed by the collector is ignored.
      const dayRate = collectionRate;
      if (!dayRate) {
        throw new ResultValidationError(`لا يوجد سعر صرف معتمد ساري في يوم الزيارة (${collectionDay}) — لا يمكن تحصيل قسط مربوط بالدولار قبل إدخال سعر الصرف`);
      }
      usdDayRate = dayRate.rate;
      if (usingParts) {
        normalizedParts = parts.map(normalizeCollectionPaymentPart);
        for (const p of normalizedParts) {
          if (!(Number(p.amountValue) > 0)) {
            throw new ResultValidationError('قيمة كل جزء دفع مطلوبة');
          }
          if (p.paymentCategory === 'barter' && !optionalText(p.barterDescription)) {
            throw new ResultValidationError('وصف المقايضة مطلوب');
          }
        }
      } else {
        if (!paidAmount || paidAmount <= 0) throw new ResultValidationError('قيمة الدفعة مطلوبة');
        if (!optionalText(body.payment_method)) throw new ResultValidationError('طريقة الدفع مطلوبة');
        singlePaymentMethod = normalizeCollectionPaymentPart({
          method: optionalText(body.payment_method) as CollectionPaymentPart['method'],
          amountValue: paidAmount,
        }).method;
      }
      const planned = planUsdCollection({
        decision,
        parts: usingParts
          ? normalizedParts.map((p) => {
              const isUsd = p.paymentCategory !== 'barter' && p.currency === 'usd';
              return isUsd
                ? { collectedSyp: Number(p.amountValue) * dayRate.rate, usdFace: Number(p.amountValue) }
                : { collectedSyp: collectionPartSyp(p), usdFace: null };
            })
          : [{ collectedSyp: Number(paidAmount), usdFace: null }],
        remainingUsd: usdState.remainingUsd,
        remainingBalance: Number(vt.remaining_balance) || 0,
        contractRate: usdState.contractRate,
        dayRate: dayRate.rate,
        roundingUnit: await getRoundingUnit(),
      });
      if (planned.ok === false) throw new ResultValidationError(planned.error);
      usdPlan = planned.plan;
      paidAmount = usdPlan.collectedSyp;
      if (decision === 'paid_partial') {
        partialReasonId = await assertSystemListCategory(
          db,
          body.partial_payment_reason_id,
          'collection_partial_payment_reasons',
          'سبب الدفعة الجزئية',
        );
        if (!nextExpectedDate) throw new ResultValidationError('تاريخ المتابعة مطلوب عند الدفعة الجزئية');
        if (!nextPriority) throw new ResultValidationError('أولوية المهمة الجديدة مطلوبة عند الدفعة الجزئية');
      }
    } else if (decision === 'paid_full' || decision === 'paid_partial') {
      if (usingParts) {
        normalizedParts = parts.map(normalizeCollectionPaymentPart);
        // Office USD cash uses the central rate for all installment kinds.
        // Field warranty collections keep their existing manual rate.
        if ((office || installmentKind !== 'warranty')
          && normalizedParts.some((p) => p.paymentCategory !== 'barter' && p.currency === 'usd')) {
          const central = collectionRate;
          if (!central) {
            throw new ResultValidationError(`لا يوجد سعر صرف مركزي معتمد في يوم التحصيل (${collectionDay}) — لا يمكن قبول دفعة بالدولار. الدفع بالليرة متاح.`);
          }
          normalizedParts = normalizedParts.map((p) => (
            p.paymentCategory !== 'barter' && p.currency === 'usd' ? { ...p, exchangeRate: central.rate } : p
          ));
        }
        // كل جزء دفع يجب أن يكون مكتملاً قبل قبول الدفعة.
        for (const p of normalizedParts) {
          if (!(Number(p.amountValue) > 0)) {
            throw new ResultValidationError('قيمة كل جزء دفع مطلوبة');
          }
          if (p.paymentCategory === 'barter' && !optionalText(p.barterDescription)) {
            throw new ResultValidationError('وصف المقايضة مطلوب');
          }
          if (p.paymentCategory !== 'barter' && p.currency === 'usd' && !(Number(p.exchangeRate) > 0)) {
            throw new ResultValidationError('سعر الصرف مطلوب للدفع بالدولار');
          }
        }
        paidAmount = normalizedParts.reduce((sum, p) => sum + collectionPartSyp(p), 0);
      }
      if (!paidAmount || paidAmount <= 0) {
        throw new ResultValidationError('قيمة الدفعة مطلوبة');
      }
      if (!usingParts && !optionalText(body.payment_method)) {
        throw new ResultValidationError('طريقة الدفع مطلوبة');
      }
      if (!usingParts) {
        singlePaymentMethod = normalizeCollectionPaymentPart({
          method: optionalText(body.payment_method) as CollectionPaymentPart['method'],
          amountValue: paidAmount ?? 0,
        }).method;
      }
      if (decision === 'paid_full' && paidAmount + 0.5 < amountBefore) {
        throw new ResultValidationError('الدفع الكامل يجب أن يغطي كامل الرصيد المتبقي');
      }
      if (decision === 'paid_partial') {
        if (paidAmount >= amountBefore) {
          throw new ResultValidationError('الدفع الجزئي يجب أن يكون أقل من الرصيد المتبقي');
        }
        partialReasonId = await assertSystemListCategory(
          db,
          body.partial_payment_reason_id,
          'collection_partial_payment_reasons',
          'سبب الدفعة الجزئية',
        );
        if (!nextExpectedDate) throw new ResultValidationError('تاريخ المتابعة مطلوب عند الدفعة الجزئية');
        if (!nextPriority) throw new ResultValidationError('أولوية المهمة الجديدة مطلوبة عند الدفعة الجزئية');
      }
    } else {
      paidAmount = null;
    }

    if (decision === 'rescheduled') {
      rescheduleReasonId = await assertSystemListCategory(
        db,
        body.reschedule_reason_id,
        'collection_reschedule_reasons',
        'سبب إعادة الجدولة',
      );
      if (!nextExpectedDate) throw new ResultValidationError('تاريخ المتابعة مطلوب عند إعادة الجدولة');
      if (!nextPriority) throw new ResultValidationError('أولوية المهمة الجديدة مطلوبة عند إعادة الجدولة');
    }

    if (decision === 'refused_to_pay') {
      refusalReasonId = await assertSystemListCategory(
        db,
        body.refusal_reason_id,
        'collection_refusal_reasons',
        'سبب رفض الدفع',
      );
    }

    const reasonCode =
      partialReasonId != null ? String(partialReasonId)
      : rescheduleReasonId != null ? String(rescheduleReasonId)
      : refusalReasonId != null ? String(refusalReasonId)
      : null;

    const { rows: vtrRows } = office ? await db.query(
      `INSERT INTO visit_task_results
         (open_task_id, execution_channel, submission_key, final_decision, reason_code, closing_notes, closed_by)
       VALUES ($1, 'office', $2, $3, $4, $5, $6) RETURNING id`,
      [office.openTaskId, office.submissionKey, decision, reasonCode, notes, performedByUserId],
    ) : await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL DO UPDATE SET
         final_decision = EXCLUDED.final_decision,
         reason_code    = EXCLUDED.reason_code,
         closing_notes  = EXCLUDED.closing_notes,
         closed_by      = EXCLUDED.closed_by,
         closed_at      = NOW(),
         updated_at     = NOW()
       RETURNING id`,
      [visitTaskId, decision, reasonCode, notes, performedByUserId],
    );
    const visitTaskResultId = Number(vtrRows[0].id);
    let detachedBooking = null;
    if (scheduledBooking) {
      const cancellationReason = 'نُفّذت المهمة في المكتب';
      const detached = await db.query(
        `UPDATE visit_tasks SET status = 'cancelled',
                 execution_notes = concat_ws(E'\\n', NULLIF(execution_notes, ''), $2::text), updated_at = NOW()
            WHERE id = $1 AND status = 'pending' RETURNING id`,
        [scheduledBooking.visit_task_id, cancellationReason],
      );
      if (!detached.rowCount) throw new ResultValidationError('تغيّرت حالة مهمة الزيارة أثناء التسجيل', 409);
      const cancelledVisit = await db.query(
        `UPDATE field_visits fv
            SET status = 'cancelled', cancellation_notes = $2, updated_at = NOW()
          WHERE fv.id = $1 AND fv.status = 'scheduled'
            AND NOT EXISTS (SELECT 1 FROM visit_tasks WHERE field_visit_id = fv.id AND status <> 'cancelled')
          RETURNING id`,
        [scheduledBooking.visit_id, cancellationReason],
      );
      if (cancelledVisit.rowCount) {
        await db.query(
          'UPDATE visit_scheduled_alerts SET resolved_at = NOW() WHERE visit_id = $1 AND resolved_at IS NULL',
          [scheduledBooking.visit_id],
        );
      }
      detachedBooking = {
        visitId: scheduledBooking.visit_id,
        visitTaskId: scheduledBooking.visit_task_id,
        visitCancelled: Boolean(cancelledVisit.rowCount),
        reason: cancellationReason,
      };
    }

    const paymentContractId = Number(vt.installment_contract_id ?? vt.contract_id);
    const receivedByEmployeeId = !office && isPositiveInteger(body.received_by_employee_id)
      ? Number(body.received_by_employee_id)
      : performedByUserId;
    let paymentEntryId: number | null = null;
    let paymentEffects: CollectionPaymentEffect[] = [];
    if (paidAmount != null && installmentKind === 'maintenance' && usdState && usdPlan && usdDayRate) {
      // USD-linked maintenance installment (migr 495): same split as the contract
      // path — credited original SYP on amount_syp, real cash / USD / day rate in
      // their own columns, the gap to the FX ledger on the maintenance task's branch.
      if (usdState.branchId == null) {
        throw new ResultValidationError('مهمة الصيانة غير مرتبطة بفرع — لا يمكن تسجيل فرق سعر الصرف');
      }
      paymentEffects = await writeUsdLinkedMaintenancePayments(db, {
        state: usdState,
        plan: usdPlan,
        dayRate: usdDayRate,
        parts: usingParts
          ? normalizedParts.map((p) => {
              const isBarter = p.paymentCategory === 'barter';
              const isUsd = !isBarter && p.currency === 'usd';
              return {
                method: p.method,
                currency: isUsd ? 'usd' : 'syp',
                amountValue: Number(p.amountValue),
                transferCompanyId: p.transferCompanyId != null && Number(p.transferCompanyId) > 0 ? Number(p.transferCompanyId) : null,
                barterName: isBarter ? optionalText(p.barterDescription) : null,
              };
            })
          : [{ method: singlePaymentMethod!, currency: 'syp', amountValue: Number(paidAmount), transferCompanyId: null, barterName: null }],
        clientId: Number(vt.client_id),
        visitTaskResultId,
        performedByUserId,
      });
    } else if (paidAmount != null && installmentKind !== 'contract') {
      const entries: ReceivablePaymentEntry[] = usingParts
        ? normalizedParts.map((p) => {
            const partSyp = collectionPartSyp(p);
            const isBarter = p.paymentCategory === 'barter';
            return {
              method: p.method,
              currency: isBarter ? 'SYP' : (p.currency === 'usd' ? 'USD' : 'SYP'),
              amountValue: Number(p.amountValue),
              exchangeRate: !isBarter && p.currency === 'usd' ? Number(p.exchangeRate) : null,
              amountSyp: partSyp,
              reference: p.paymentCategory === 'transfer'
                ? optionalText(p.referenceNumber) ?? optionalText(body.payment_reference)
                : optionalText(body.payment_reference),
              barterName: isBarter ? optionalText(p.barterDescription) : null,
            };
          })
        : [{
            method: singlePaymentMethod!, currency: 'SYP', amountValue: paidAmount, exchangeRate: null,
            amountSyp: paidAmount, reference: optionalText(body.payment_reference), barterName: null,
          }];
      paymentEffects = await writeReceivableInstallmentPayments(db, {
        kind: installmentKind, installmentId: targetInstallmentId, entries,
        refRate: collectionRate ? collectionRate.rate : null,
        receivedByEmployeeId, notes, performedByUserId,
        clientId: Number(vt.client_id), branchId: vt.branch_id ?? null, contractId: vt.contract_id ?? null,
        visitTaskResultId,
        linkWarrantyResult: Boolean(office),
      });
    } else if (paidAmount != null && usdState && usdPlan && usdDayRate) {
      // USD-linked: each part is credited at the installment's ORIGINAL SYP
      // (amount_syp), real cash / USD settled / day rate go to their own
      // columns, and the gap is appended to the branch FX ledger.
      const planParts = usdPlan.parts;
      const writeParts = usingParts
        ? normalizedParts.map((p, idx) => {
            const isBarter = p.paymentCategory === 'barter';
            const isUsd = !isBarter && p.currency === 'usd';
            return {
              method: p.method,
              currency: isBarter ? 'SYP' : (isUsd ? 'USD' : 'SYP'),
              amountValue: Number(p.amountValue),
              exchangeRate: isUsd ? usdDayRate : null,
              reference: p.paymentCategory === 'transfer'
                ? optionalText(p.referenceNumber) ?? optionalText(body.payment_reference)
                : optionalText(body.payment_reference),
              barterName: isBarter ? optionalText(p.barterDescription) : null,
              barterValueSyp: isBarter ? planParts[idx].collectedSyp : null,
              plan: planParts[idx],
            };
          })
        : [{
            method: singlePaymentMethod!,
            currency: 'SYP',
            amountValue: Number(paidAmount),
            exchangeRate: null as number | null,
            reference: optionalText(body.payment_reference),
            barterName: null as string | null,
            barterValueSyp: null as number | null,
            plan: planParts[0],
          }];
      const fxBranchId = usdState.branchId;
      if (fxBranchId == null) {
        throw new ResultValidationError('العقد غير مرتبط بفرع — لا يمكن تسجيل فرق سعر الصرف');
      }
      for (const w of writeParts) {
        const { rows: pr } = await db.query(
          `INSERT INTO contract_payment_entries (
             contract_id, method, currency, amount_value, exchange_rate, amount_syp,
             reference_number, barter_name, barter_value_syp,
             received_by_employee_id, notes, entry_type, installment_id,
             collected_syp, usd_settled, day_rate, visit_task_result_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'collection',$12,$13,$14,$15,$16)
           RETURNING id`,
          [
            paymentContractId, w.method, w.currency, w.amountValue, w.exchangeRate,
            w.plan.creditedSyp, w.reference, w.barterName, w.barterValueSyp,
            receivedByEmployeeId, notes, targetInstallmentId,
            w.plan.collectedSyp, w.plan.usdSettled, usdDayRate,
            visitTaskResultId,
          ],
        );
        const id = Number(pr[0].id);
        if (paymentEntryId == null) paymentEntryId = id;
        const movementId = await recordContractPaymentMovement(db, id, performedByUserId);
        const fxDifferenceId = await recordFxDifference(db, {
          branchId: fxBranchId,
          contractId: usdState.contractId,
          installmentId: targetInstallmentId,
          paymentEntryId: id,
          visitTaskResultId,
          contractRate: usdState.contractRate,
          dayRate: usdDayRate,
          usdSettled: w.plan.usdSettled,
          collectedSyp: w.plan.collectedSyp,
          settledSyp: w.plan.creditedSyp,
          recordedBy: performedByUserId,
        });
        paymentEffects.push({ entryId: id, movementId, fxDifferenceId });
      }
      await db.query('SELECT recompute_installment_balance($1)', [targetInstallmentId]);
    } else if (paidAmount != null) {
      if (usingParts) {
        // صف دفعة لكل جزء (يد/حوالة/مقايضة، بالليرة أو الدولار)، الكل مرتبط بالقسط.
        for (const p of normalizedParts) {
          const partSyp = collectionPartSyp(p);
          const { rows: pr } = await db.query(
            `INSERT INTO contract_payment_entries (
               contract_id, method, currency, amount_value, exchange_rate, amount_syp,
               reference_number, barter_name, barter_value_syp,
               received_by_employee_id, notes, entry_type, installment_id,
               ref_rate, ref_usd, visit_task_result_id
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'collection',$12,$13,$14,$15)
             RETURNING id`,
            [
              paymentContractId,
              p.method,
              p.paymentCategory === 'barter' ? 'SYP' : (p.currency === 'usd' ? 'USD' : 'SYP'),
              Number(p.amountValue),
              p.paymentCategory !== 'barter' && p.currency === 'usd' ? Number(p.exchangeRate) : null,
              partSyp,
              p.paymentCategory === 'transfer'
                ? optionalText(p.referenceNumber) ?? optionalText(body.payment_reference)
                : optionalText(body.payment_reference),
              p.paymentCategory === 'barter' ? optionalText(p.barterDescription) : null,
              p.paymentCategory === 'barter' ? partSyp : null,
              receivedByEmployeeId,
              notes,
              Number(vt.installment_id),
              // D5: reference rate = rate of the visit day (not of the save day).
              collectionRate ? collectionRate.rate : null,
              collectionRate
                ? round2Ref(p.paymentCategory !== 'barter' && p.currency === 'usd' ? Number(p.amountValue) : partSyp / collectionRate.rate)
                : null,
              visitTaskResultId,
            ],
          );
          const id = Number(pr[0].id);
          if (paymentEntryId == null) paymentEntryId = id;
          const movementId = await recordContractPaymentMovement(db, id, performedByUserId);
          paymentEffects.push({ entryId: id, movementId });
        }
        await db.query('SELECT recompute_installment_balance($1)', [Number(vt.installment_id)]);
      } else {
        const method = singlePaymentMethod!;
        const { rows: paymentRows } = await db.query(
          `INSERT INTO contract_payment_entries (
             contract_id, method, currency, amount_value, amount_syp,
             reference_number, received_by_employee_id, notes, entry_type, installment_id,
             ref_rate, ref_usd, visit_task_result_id
           ) VALUES ($1, $2, 'SYP', $3, $3, $4, $5, $6, 'collection', $7, $8, $9, $10)
           RETURNING id`,
          [
            paymentContractId,
            method,
            paidAmount,
            optionalText(body.payment_reference),
            receivedByEmployeeId,
            notes,
            Number(vt.installment_id),
            collectionRate ? collectionRate.rate : null,
            collectionRate ? round2Ref(Number(paidAmount) / collectionRate.rate) : null,
            visitTaskResultId,
          ],
        );
        paymentEntryId = Number(paymentRows[0].id);
        await db.query('SELECT recompute_installment_balance($1)', [Number(vt.installment_id)]);
        // سجل الحركات المالية: دفعة تحصيل القسط.
        const movementId = await recordContractPaymentMovement(db, paymentEntryId, performedByUserId);
        paymentEffects.push({ entryId: paymentEntryId, movementId });
      }
    }

    const remainingAfter = Number(
      (await readReceivableInstallmentRemaining(db, installmentKind, targetInstallmentId, false)) ?? amountBefore,
    );

    const openTaskNewStatus = decision === 'refused_to_pay' ? 'cancelled' : 'completed';
    if (!office) await db.query(
      `UPDATE visit_tasks
          SET status = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [decision === 'refused_to_pay' ? 'cancelled' : 'completed', visitTaskId],
    );

    if (decision === 'refused_to_pay') {
      await db.query(
        `UPDATE open_tasks
            SET status = 'cancelled',
                cancellation_reason = COALESCE($2, cancellation_reason),
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id), notes ?? 'refused_to_pay'],
      );
    } else {
      await db.query(
        `UPDATE open_tasks
            SET last_waiting_status = CASE
                  WHEN status IN ('open', 'needs_follow_up') THEN status
                  ELSE last_waiting_status
                END,
                status = 'completed',
                updated_at = NOW()
          WHERE id = $1`,
        [Number(vt.open_task_id)],
      );
    }

    await db.query(
      `INSERT INTO task_activity_log
         (task_id, event_type, performed_by, old_value, new_value, reason, reference_id, created_at)
       VALUES ($1, 'status_change', $2, $3, $4, $5, $6, NOW())`,
      [
        Number(vt.open_task_id),
        performedByUserId,
        String(vt.open_task_status ?? ''),
        openTaskNewStatus,
        detachedBooking?.reason ?? decision,
        visitTaskResultId,
      ],
    );

    let createdFollowupTaskId: number | null = null;
    if (decision === 'paid_partial' && remainingAfter > 0) {
      const followup = await createInstallmentCollectionTask(db, {
        installmentId: targetInstallmentId,
        installmentKind,
        dueDate: nextExpectedDate,
        priority: nextPriority,
        reason: 'remaining_installment_balance',
        creationOrigin: 'system_trigger',
        createdBy: performedByUserId,
        sourceContextType: 'collection_result',
        sourceContextId: visitTaskResultId,
        receivableSourceType: vt.receivable_source_type ?? 'contract',
        receivableSourceId: vt.receivable_source_id != null ? Number(vt.receivable_source_id) : Number(vt.contract_id),
        receivableSourceLabel: vt.receivable_source_label ?? null,
      });
      createdFollowupTaskId = followup.taskId;
    }
    if (decision === 'rescheduled') {
      const followup = await createInstallmentCollectionTask(db, {
        installmentId: targetInstallmentId,
        installmentKind,
        dueDate: nextExpectedDate,
        priority: nextPriority,
        reason: 'rescheduled_collection',
        creationOrigin: 'system_trigger',
        createdBy: performedByUserId,
        sourceContextType: 'collection_result',
        sourceContextId: visitTaskResultId,
        receivableSourceType: vt.receivable_source_type ?? 'contract',
        receivableSourceId: vt.receivable_source_id != null ? Number(vt.receivable_source_id) : Number(vt.contract_id),
        receivableSourceLabel: vt.receivable_source_label ?? null,
      });
      createdFollowupTaskId = followup.taskId;
    }

    const { rows: sideRows } = await db.query(
      `INSERT INTO visit_task_installment_collection_results (
         visit_task_result_id, installment_id, maintenance_installment_id, warranty_installment_id,
         receivable_source_type, receivable_source_id,
         amount_before_syp, paid_amount_syp, remaining_after_syp,
         payment_entry_id, payment_method, payment_reference, received_by_employee_id,
         partial_payment_reason_id, reschedule_reason_id, refusal_reason_id,
         next_expected_date, next_priority, notes, created_followup_task_id,
         day_rate, remaining_usd_before, due_today_syp,
         created_at, updated_at
       ) VALUES (
         $1,$2,$19,$20,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::date,$16,$17,$18,$21,$22,$23,NOW(),NOW()
       )
       ON CONFLICT (visit_task_result_id) DO UPDATE SET
         installment_id = EXCLUDED.installment_id,
         maintenance_installment_id = EXCLUDED.maintenance_installment_id,
         warranty_installment_id = EXCLUDED.warranty_installment_id,
         receivable_source_type = EXCLUDED.receivable_source_type,
         receivable_source_id = EXCLUDED.receivable_source_id,
         amount_before_syp = EXCLUDED.amount_before_syp,
         paid_amount_syp = EXCLUDED.paid_amount_syp,
         remaining_after_syp = EXCLUDED.remaining_after_syp,
         payment_entry_id = EXCLUDED.payment_entry_id,
         payment_method = EXCLUDED.payment_method,
         payment_reference = EXCLUDED.payment_reference,
         received_by_employee_id = EXCLUDED.received_by_employee_id,
         partial_payment_reason_id = EXCLUDED.partial_payment_reason_id,
         reschedule_reason_id = EXCLUDED.reschedule_reason_id,
         refusal_reason_id = EXCLUDED.refusal_reason_id,
         next_expected_date = EXCLUDED.next_expected_date,
         next_priority = EXCLUDED.next_priority,
         notes = EXCLUDED.notes,
         created_followup_task_id = EXCLUDED.created_followup_task_id,
         day_rate = EXCLUDED.day_rate,
         remaining_usd_before = EXCLUDED.remaining_usd_before,
         due_today_syp = EXCLUDED.due_today_syp,
         reversed_at = NULL,
         reversed_by = NULL,
         reversal_reason = NULL,
         updated_at = NOW()
       RETURNING id`,
      [
        visitTaskResultId,
        installmentKind === 'contract' ? targetInstallmentId : null,
        vt.receivable_source_type ?? null,
        vt.receivable_source_id != null ? Number(vt.receivable_source_id) : null,
        amountBefore,
        paidAmount,
        remainingAfter,
        paymentEntryId,
        usingParts ? (normalizedParts.length > 1 ? 'mixed' : normalizedParts[0].method) : singlePaymentMethod,
        usingParts && normalizedParts.length === 1
          ? optionalText(normalizedParts[0].referenceNumber) ?? optionalText(body.payment_reference)
          : optionalText(body.payment_reference),
        (!office && isPositiveInteger(body.received_by_employee_id)) || paidAmount != null
          ? receivedByEmployeeId
          : null,
        partialReasonId,
        rescheduleReasonId,
        refusalReasonId,
        nextExpectedDate,
        nextPriority,
        notes,
        createdFollowupTaskId,
        installmentKind === 'maintenance' ? targetInstallmentId : null,
        installmentKind === 'warranty' ? targetInstallmentId : null,
        usdDayRate,
        usdState ? usdState.remainingUsd : null,
        usdPlan ? usdPlan.dueTodaySyp : null,
      ],
    );

    const { rows: [taskAfter] } = await db.query(
      'SELECT status, last_waiting_status, cancellation_reason FROM open_tasks WHERE id = $1',
      [vt.open_task_id],
    );
    await db.query(
      `INSERT INTO task_result_effects (visit_task_result_id, effect_type, payload)
       VALUES ($1, 'installment_collection', $2::jsonb)`,
      [visitTaskResultId, JSON.stringify({
        installment: { kind: installmentKind, id: targetInstallmentId, amountBefore, remainingAfter },
        payments: paymentEffects,
        createdFollowupTaskId,
        openTask: {
          id: Number(vt.open_task_id),
          before: {
            status: vt.open_task_status,
            last_waiting_status: vt.last_waiting_status,
            cancellation_reason: vt.cancellation_reason,
          },
          after: taskAfter,
        },
        visitTask: office ? null : { id: visitTaskId, before: vt.status, after: openTaskNewStatus },
        detachedBooking,
      })],
    );
    await issueTaskResultReceipt(db, visitTaskResultId);
    const completion = office ? { completed: false } : await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');

    return {
      visitTaskResultId,
      installmentCollectionResultId: Number(sideRows[0].id),
      openTaskNewStatus,
      paymentEntryId,
      createdFollowupTaskId,
      remainingAfterSyp: remainingAfter,
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

// ════════════════════════════════════════════════════════════════
// applyEmergencyMaintenanceLifecycleResult
// ════════════════════════════════════════════════════════════════
// Slim reflection for emergency_maintenance "reschedule" / "cancel"
// outcomes — the "apply maintenance" outcome still goes through the
// existing /api/emergency-result wizard (saveCosts).
//
// Mirrors device_demo lifecycle semantics:
//   - rescheduled → open_task.status = needs_follow_up + expected_date
//   - cancelled   → open_task.status = cancelled
// Writes visit_task_results with reason_code + closing_notes, marks
// visit_task as completed/cancelled, then calls checkAndCompleteVisit.
// ════════════════════════════════════════════════════════════════
export interface EmergencyLifecycleBody {
  final_decision: 'rescheduled' | 'cancelled';
  reason_code_id: number;
  expected_date?: string | null;   // required for rescheduled
  closing_notes?: string | null;
}

export async function applyEmergencyMaintenanceLifecycleResult(
  visitTaskId: number,
  body: EmergencyLifecycleBody,
  performedByUserId: number,
  externalDb?: PoolClient,
) {
  const useExternal = externalDb != null;
  const db = useExternal ? (externalDb as PoolClient) : await pool.connect();
  try {
    if (!useExternal) await db.query('BEGIN');

    const { rows: vtRows } = await db.query(
      `SELECT vt.id, vt.field_visit_id, vt.source_open_task_id, vt.task_type, vt.status,
              fv.status AS visit_status, fv.branch_id
         FROM visit_tasks vt
         JOIN field_visits fv ON fv.id = vt.field_visit_id
        WHERE vt.id = $1 LIMIT 1 FOR UPDATE OF vt,fv`,
      [visitTaskId],
    );
    if (vtRows.length === 0) throw new ResultValidationError('visit_task غير موجود');
    const vt = vtRows[0];
    if (vt.task_type !== 'emergency_maintenance' && vt.task_type !== 'periodic_maintenance') {
      throw new ResultValidationError(`نوع المهمة "${vt.task_type}" غير مدعوم لهذا المسار`);
    }
    if (!['in_progress', 'ended', 'completed'].includes(vt.visit_status)) {
      throw new ResultValidationError(`لا يمكن تسجيل النتيجة — الزيارة في حالة "${vt.visit_status}"`);
    }
    if (!['pending', 'in_progress'].includes(vt.status)) {
      throw new ResultValidationError(`المهمة في حالة "${vt.status}" ولا تقبل تسجيل نتيجة جديدة`);
    }

    if(!vt.source_open_task_id)throw new ResultValidationError('تعذر إثبات المهمة الأصلية');
    await db.query('SELECT id FROM open_tasks WHERE id=$1 FOR UPDATE',[vt.source_open_task_id]);
    if((await db.query('SELECT id FROM visit_task_results WHERE visit_task_id=$1 AND reverted_at IS NULL',[visitTaskId])).rowCount)
      throw new ResultValidationError('النتيجة معتمدة، استخدم التراجع',409);
    const decision = body.final_decision;
    if (decision !== 'rescheduled' && decision !== 'cancelled') {
      throw new ResultValidationError(`final_decision غير صالح: ${decision}`);
    }
    if (!body.reason_code_id || !Number.isFinite(Number(body.reason_code_id))) {
      throw new ResultValidationError('reason_code_id مطلوب');
    }
    if (decision === 'rescheduled' && !body.expected_date) {
      throw new ResultValidationError('expected_date مطلوب');
    }
    if (decision === 'rescheduled') {
      body.reason_code_id = await assertSystemListCategory(
        db,
        body.reason_code_id,
        vt.task_type === 'periodic_maintenance'
          ? 'periodic_maintenance_reschedule_reasons'
          : 'emergency_maintenance_reschedule_reasons',
        'سبب إعادة الجدولة',
      );
    }
    if (decision === 'cancelled' && vt.task_type === 'emergency_maintenance') {
      body.reason_code_id = await assertSystemListCategory(
        db,
        body.reason_code_id,
        'emergency_cancelled_reason',
        'سبب الإلغاء',
      );
    }

    // D2: the state of the task before the attempt, kept at its first save.
    if (vt.source_open_task_id) {
      await ensureMaintenanceSnapshot(db, { visitTaskId, openTaskId: Number(vt.source_open_task_id) });
    }

    // visit_task_results — single row per visit_task
    const { rows: vtrRows } = await db.query(
      `INSERT INTO visit_task_results
         (visit_task_id, final_decision, reason_code, closing_notes, closed_by, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
       RETURNING id`,
      [visitTaskId, decision, String(body.reason_code_id), body.closing_notes ?? null, performedByUserId],
    );

    // visit_tasks.status
    const newVtStatus = decision === 'cancelled' ? 'cancelled' : 'completed';
    await db.query(
      `UPDATE visit_tasks SET status = $1, updated_at = NOW() WHERE id = $2`,
      [newVtStatus, visitTaskId],
    );

    // Reflect onto open_tasks
    if (vt.source_open_task_id) {
      if (decision === 'cancelled') {
        await db.query(
          `UPDATE open_tasks
              SET status = 'cancelled',
                  cancellation_reason = COALESCE($2, cancellation_reason),
                  updated_at = NOW()
            WHERE id = $1`,
          [vt.source_open_task_id, body.closing_notes ?? null],
        );
      } else {
        await db.query(
          `UPDATE open_tasks
              SET last_waiting_status = CASE
                    WHEN status IN ('open', 'needs_follow_up') THEN status
                    ELSE COALESCE(last_waiting_status, 'open')
                  END,
                  status = 'needs_follow_up',
                  expected_date = COALESCE($2::date, expected_date),
                  updated_at = NOW()
            WHERE id = $1`,
          [vt.source_open_task_id, body.expected_date ?? null],
        );
      }
    }

    if (vt.source_open_task_id) {
      await writeMaintenanceJournal(db, { visitTaskId, openTaskId: Number(vt.source_open_task_id), taskType: vt.task_type, detail:{version:1,operational:true,decision,follow:false,links:[],total:0,paid:0} });
    }

    // Auto-advance the visit if guards pass
    const completion = await checkAndCompleteVisit(vt.field_visit_id, performedByUserId, db);

    if (!useExternal) await db.query('COMMIT');
    return {
      visitTaskResultId: vtrRows[0].id,
      openTaskNewStatus: decision === 'cancelled' ? 'cancelled' : 'needs_follow_up',
      visitCompleted: completion.completed,
    };
  } catch (err) {
    if (!useExternal) await db.query('ROLLBACK');
    throw err;
  } finally {
    if (!useExternal) (db as PoolClient).release();
  }
}

export { ResultValidationError };
