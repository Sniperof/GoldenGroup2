import type { PoolClient } from 'pg';
import pool from '../db.js';
import { ContractCreationContextError } from './contractCreationContextService.js';

/**
 * DEC-CT-26: a contract linked to an accepted offer carries that offer's
 * commercial terms — device, discount, price, payment type, down payment total
 * and instalment schedule. They are checked against the offer at creation and
 * frozen while the contract is a draft. Everything else (serial number, legal
 * identity, address, warranty, how the down payment is paid) stays editable.
 */
type Db = PoolClient | typeof pool;

export interface OfferTerms {
  deviceModelId: number;
  offerType: string;
  totalAmount: number;
  firstPaymentAmount: number;
  installmentMonths: number;
  appliedDeviceDiscountId: number | null;
}

export interface ScheduleRow {
  installmentNumber: number;
  dueDate: string;
  amountSyp: number;
}

export interface LineItemInput {
  itemType: string;
  sparePartId: number | null;
  description: string | null;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

const LOCKED_CODE = 'OFFER_TERMS_LOCKED';
const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const num = (v: unknown) => Number(v) || 0;
const idOf = (v: unknown) => (Number(v) > 0 ? Number(v) : null);

function locked(what: string): never {
  throw new ContractCreationContextError(
    409,
    LOCKED_CODE,
    `لا يمكن تعديل ${what} لأن العقد مرتبط بعرض مسبق`,
  );
}

export function normalizeLineItems(items: unknown): LineItemInput[] {
  if (!Array.isArray(items)) return [];
  return items.map((item: any) => {
    const quantity = num(item.quantity) || 1;
    const unitPrice = num(item.unitPrice);
    return {
      itemType: String(item.itemType),
      sparePartId: idOf(item.sparePartId),
      description: item.description || null,
      quantity,
      unitPrice,
      totalPrice: num(item.totalPrice) || quantity * unitPrice,
    };
  });
}

/** Same items in the same order. */
export function sameLineItems(a: LineItemInput[], b: LineItemInput[], ignoreDescription = false): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return x.itemType === y.itemType
      && x.sparePartId === y.sparePartId
      && x.quantity === y.quantity
      && x.unitPrice === y.unitPrice
      && x.totalPrice === y.totalPrice
      && (ignoreDescription || x.description === y.description);
  });
}

/** Equal monthly instalments; the last one takes the remainder. Mirrors ContractForm. */
export function buildOfferSchedule(terms: OfferTerms, contractDate: unknown): ScheduleRow[] {
  const remaining = terms.totalAmount - terms.firstPaymentAmount;
  const count = terms.installmentMonths || 6;
  if (terms.offerType !== 'installment' || remaining <= 0) return [];
  const start = contractDate ? new Date(String(contractDate).slice(0, 10)) : new Date();
  const monthly = Math.floor(remaining / count);
  return Array.from({ length: count }, (_, i) => {
    const due = new Date(start);
    due.setUTCMonth(due.getUTCMonth() + i + 1);
    return {
      installmentNumber: i + 1,
      dueDate: due.toISOString().slice(0, 10),
      amountSyp: i === count - 1 ? remaining - monthly * (count - 1) : monthly,
    };
  });
}

function assertScheduleMatches(incoming: unknown, expected: ScheduleRow[]) {
  const rows = Array.isArray(incoming) ? incoming : [];
  if (rows.length !== expected.length) locked('عدد الأقساط');
  for (const want of expected) {
    const got = rows.find((r: any) => Number(r?.installmentNumber) === want.installmentNumber);
    if (!got || !near(num(got.amountSyp), want.amountSyp)) locked('مبالغ الأقساط');
    if (String(got.dueDate ?? '').slice(0, 10) !== want.dueDate) locked('تواريخ الأقساط');
  }
}

/** The offer behind a contract being created: accepted, and this customer's. */
export async function loadOfferTerms(
  db: Db,
  offerId: number,
  customerId: number,
  sourceOpenTaskId: unknown,
): Promise<OfferTerms> {
  const { rows: [offer] } = await db.query(
    `SELECT otpo.device_model_id, otpo.offer_type, otpo.total_amount, otpo.first_payment_amount,
            otpo.installment_months, otpo.applied_device_discount_id
       FROM open_task_pre_offers otpo
       JOIN open_tasks ot ON ot.id = otpo.open_task_id
       JOIN customer_device_pre_offers cpo
         ON cpo.id = otpo.source_customer_pre_offer_id AND cpo.response_state = 'accepted'
      WHERE otpo.id = $1 AND ot.client_id = $2
        AND ($3::bigint IS NULL OR ot.id = $3)`,
    [offerId, customerId, idOf(sourceOpenTaskId)],
  );
  if (!offer) {
    throw new ContractCreationContextError(
      409,
      'SOURCE_OFFER_NOT_ELIGIBLE',
      'العرض المختار غير مقبول أو لا يخص هذا الزبون',
    );
  }
  return {
    deviceModelId: Number(offer.device_model_id),
    offerType: offer.offer_type,
    totalAmount: num(offer.total_amount),
    firstPaymentAmount: offer.offer_type === 'installment' ? num(offer.first_payment_amount) : 0,
    installmentMonths: num(offer.installment_months),
    appliedDeviceDiscountId: idOf(offer.applied_device_discount_id),
  };
}

/** Creation: the posted contract must carry exactly the chosen offer's terms. */
export function assertContractMatchesOffer(c: Record<string, any>, terms: OfferTerms) {
  const subtype = c.saleSubtype || 'definitive';
  if (subtype === 'free') {
    throw new ContractCreationContextError(
      409,
      'OFFER_NOT_FOR_FREE_CONTRACT',
      'لا يمكن ربط عقد هدية بعرض مسبق له سعر — أنشئ عقد الهدية دون ربط العرض',
    );
  }
  if (Number(c.deviceModelId) !== terms.deviceModelId) locked('نوع الجهاز');
  const discount = idOf(c.appliedDeviceDiscountId ?? c.discountId);
  // A trial has no price yet, so the form stores no discount on it.
  if (discount !== terms.appliedDeviceDiscountId && !(subtype === 'temporary' && discount == null)) locked('الحسم');

  const items = normalizeLineItems(c.lineItems);
  if (items.length !== 1 || items[0].itemType !== 'device' || !near(items[0].totalPrice, terms.totalAmount)) {
    locked('بنود العقد وأسعارها');
  }
  // A trial carries no price or payments until the sale is settled.
  if (subtype !== 'definitive') return;

  if (!near(num(c.finalPrice), terms.totalAmount)) locked('السعر');
  if (c.paymentType !== terms.offerType) locked('طريقة الدفع');
  assertScheduleMatches(c.installments, buildOfferSchedule(terms, c.contractDate));
}

/** What must be received at signing: the whole price in cash, or the down payment. */
export function offerSigningTotal(terms: OfferTerms): number {
  return terms.offerType === 'cash' ? terms.totalAmount : terms.firstPaymentAmount;
}

/** `entries` are already priced server-side, so amountSyp is authoritative. */
export function assertSigningTotal(entries: any[], expected: number) {
  if (!near(entries.reduce((s, e) => s + num(e?.amountSyp), 0), expected)) {
    throw new ContractCreationContextError(
      409,
      LOCKED_CODE,
      `مجموع الدفعات يجب أن يساوي ${expected} ل.س كما في العرض المسبق`,
    );
  }
}

export interface StoredOfferContract {
  sourceTaskOfferId: unknown;
  deviceModelId: unknown;
  deviceModelName: string | null;
  discountId: unknown;
  appliedDeviceDiscountId: unknown;
  saleSubtype: string | null;
  paymentType: string | null;
  basePrice: unknown;
  finalPrice: unknown;
  downPayment: unknown;
  installmentsCount: unknown;
}

/**
 * Draft edit: the terms fixed at creation win. A different value is refused;
 * an omitted or purely derived one is replaced by the stored value.
 */
export function bindDraftToOfferTerms(
  c: Record<string, any>,
  stored: StoredOfferContract,
  storedItems: LineItemInput[],
): Record<string, any> {
  if (!idOf(stored.sourceTaskOfferId)) return c;
  const discount = idOf(stored.appliedDeviceDiscountId) ?? idOf(stored.discountId);

  if (c.deviceModelId !== undefined && Number(c.deviceModelId) !== Number(stored.deviceModelId)) locked('نوع الجهاز');
  if ((c.appliedDeviceDiscountId !== undefined || c.discountId !== undefined)
      && idOf(c.appliedDeviceDiscountId ?? c.discountId) !== discount) locked('الحسم');
  if (c.saleSubtype !== undefined && c.saleSubtype !== (stored.saleSubtype || 'definitive')) locked('نوع العقد');
  if (c.paymentType !== undefined && c.paymentType !== stored.paymentType) locked('طريقة الدفع');
  if (c.finalPrice !== undefined && !near(num(c.finalPrice), num(stored.finalPrice))) locked('السعر');
  if (c.installmentsCount !== undefined && num(c.installmentsCount) !== num(stored.installmentsCount)) locked('عدد الأقساط');
  if (Array.isArray(c.lineItems) && !sameLineItems(normalizeLineItems(c.lineItems), storedItems, true)) {
    locked('بنود العقد وأسعارها');
  }

  return {
    ...c,
    deviceModelId: Number(stored.deviceModelId),
    deviceModelName: stored.deviceModelName,
    discountId: stored.discountId,
    appliedDeviceDiscountId: stored.appliedDeviceDiscountId,
    saleSubtype: stored.saleSubtype || 'definitive',
    paymentType: stored.paymentType,
    basePrice: stored.basePrice,
    finalPrice: stored.finalPrice,
    downPayment: stored.downPayment,
    installmentsCount: stored.installmentsCount,
    lineItems: undefined, // unchanged: leave the stored rows alone
  };
}

async function loadStoredSchedule(db: Db, contractId: number): Promise<ScheduleRow[]> {
  const { rows } = await db.query(
    `SELECT installment_number, LEFT(due_date::text, 10) AS due_date, amount_syp
       FROM contract_installments WHERE contract_id = $1 ORDER BY installment_number`,
    [contractId],
  );
  return rows.map((r: any) => ({
    installmentNumber: Number(r.installment_number),
    dueDate: r.due_date,
    amountSyp: num(r.amount_syp),
  }));
}

async function loadLinkedDefinitive(db: Db, contractId: number) {
  const { rows: [c] } = await db.query(
    `SELECT source_task_offer_id, customer_id, payment_type, final_price,
            LEFT(contract_date::text, 10) AS contract_date
       FROM contracts
      WHERE id = $1 AND source_task_offer_id IS NOT NULL
        AND COALESCE(sale_subtype, 'definitive') = 'definitive'`,
    [contractId],
  );
  return c ?? null;
}

/** Draft payment save: the split may change, the total at signing may not. */
export async function assertDraftPaymentsKeepOffer(db: Db, contractId: number, entries: any[]) {
  const c = await loadLinkedDefinitive(db, contractId);
  if (!c) return;
  if (c.payment_type === 'cash') return assertSigningTotal(entries, num(c.final_price));
  const schedule = await loadStoredSchedule(db, contractId);
  if (schedule.length > 0) {
    return assertSigningTotal(entries, num(c.final_price) - schedule.reduce((s, r) => s + r.amountSyp, 0));
  }
  const terms = await loadOfferTerms(db, Number(c.source_task_offer_id), Number(c.customer_id), null);
  assertSigningTotal(entries, offerSigningTotal(terms));
}

/** Draft schedule save: only the stored schedule (or, if none, the offer's) is accepted. */
export async function assertDraftScheduleKeepsOffer(db: Db, contractId: number, installments: any[]) {
  const c = await loadLinkedDefinitive(db, contractId);
  if (!c) return;
  if (c.payment_type === 'cash') return assertScheduleMatches(installments, []);
  const schedule = await loadStoredSchedule(db, contractId);
  if (schedule.length > 0) return assertScheduleMatches(installments, schedule);
  const terms = await loadOfferTerms(db, Number(c.source_task_offer_id), Number(c.customer_id), null);
  assertScheduleMatches(installments, buildOfferSchedule(terms, c.contract_date));
}

export async function loadLineItems(db: Db, contractId: number): Promise<LineItemInput[]> {
  const { rows } = await db.query(
    `SELECT item_type AS "itemType", spare_part_id AS "sparePartId", description, quantity,
            unit_price AS "unitPrice", total_price AS "totalPrice"
       FROM contract_line_items WHERE contract_id = $1 ORDER BY id`,
    [contractId],
  );
  return normalizeLineItems(rows);
}

export async function insertLineItems(db: Db, contractId: number, items: LineItemInput[]) {
  for (const item of items) {
    await db.query(
      `INSERT INTO contract_line_items
        (contract_id, item_type, spare_part_id, description, quantity, unit_price, total_price)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [contractId, item.itemType, item.sparePartId, item.description, item.quantity, item.unitPrice, item.totalPrice],
    );
  }
}

/**
 * Draft edit: the items follow the edited total. Without this the legal copy
 * prints the creation-time items next to the new price. An unchanged list is
 * left alone (keeps ids and is_installed); an omitted list changes nothing.
 */
export async function replaceDraftLineItems(db: Db, contractId: number, items: unknown) {
  if (!Array.isArray(items)) return;
  const next = normalizeLineItems(items);
  if (sameLineItems(next, await loadLineItems(db, contractId))) return;
  await db.query('DELETE FROM contract_line_items WHERE contract_id = $1', [contractId]);
  await insertLineItems(db, contractId, next);
}
