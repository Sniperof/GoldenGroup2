import type { PoolClient } from 'pg';
import { deviceDiscountPrice } from '@golden-crm/shared';

type Queryable = Pick<PoolClient, 'query'>;
export interface OfferPrice {
  deviceModelId: unknown;
  discountId: unknown;
  discountPercentage: unknown;
  netPrice: unknown;
  offerType?: unknown;
  firstPaymentAmount?: unknown;
  quantity?: unknown;
  installmentMonths?: unknown;
  currency?: unknown;
}

export function sameStoredOfferPrice(offer: OfferPrice, stored: {
  device_model_id: unknown; applied_device_discount_id: unknown;
  discount_percentage: unknown; total_amount: unknown;
}) {
  return Number(offer.deviceModelId) === Number(stored.device_model_id)
    && Number(offer.discountId ?? 0) === Number(stored.applied_device_discount_id ?? 0)
    && Number(offer.discountPercentage ?? 0) === Number(stored.discount_percentage ?? 0)
    && Number(offer.netPrice) === Number(stored.total_amount);
}

/** Same effective catalog price and active discount window as the device API. */
export async function activeDeviceDiscountPrice(db: Queryable, deviceModelId: number, discountId: number) {
  const { rows } = await db.query(`
    SELECT COALESCE((
      SELECT ph.price FROM device_model_price_history ph
      WHERE ph.device_model_id = dm.id
        AND ph.effective_from <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Damascus')
        AND (ph.effective_to IS NULL OR ph.effective_to > (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Damascus'))
      ORDER BY ph.effective_from DESC, ph.id DESC LIMIT 1
    ), dm.base_price) AS base_price, d.percentage
    FROM device_models dm JOIN device_discounts d ON d.device_model_id = dm.id
    WHERE dm.id = $1 AND d.id = $2 AND d.is_active = TRUE
      AND d.start_date <= CURRENT_DATE AND d.end_date >= CURRENT_DATE
  `, [deviceModelId, discountId]);
  if (!rows.length) return null;
  return deviceDiscountPrice(Number(rows[0].base_price), Number(rows[0].percentage));
}

export function validateOfferPaymentTerms(offer: OfferPrice): string | null {
  if (offer.offerType !== 'installment') return null;
  const down = Number(offer.firstPaymentAmount ?? 0);
  return !Number.isFinite(down) || down < 0 || down > Number(offer.netPrice)
    ? 'الدفعة الأولى تتجاوز سعر العرض بعد الحسم' : null;
}

export function sameStoredAcceptedTerms(offer: OfferPrice, stored: any) {
  return sameStoredOfferPrice(offer, stored) &&
    String(offer.offerType) === String(stored.offer_type) &&
    Number(offer.quantity ?? 1) === Number(stored.quantity ?? 1) &&
    Number(offer.firstPaymentAmount ?? 0) === Number(stored.first_payment_amount ?? 0) &&
    Number(offer.installmentMonths ?? 0) === Number(stored.installment_months ?? 0) &&
    String(offer.currency ?? 'SYP') === String(stored.currency ?? 'SYP');
}

/** A previously stored pending quote is valid if its net reconciles to the
 * catalog price at its own creation/update time. Expiration today must not
 * silently reprice an unchanged quote.
 */
export async function validateStoredOrNewOfferPrice(db: Queryable, offer: OfferPrice, stored?: any): Promise<string | null> {
  const paymentError = validateOfferPaymentTerms(offer);
  if (paymentError) return paymentError;
  if (stored && stored.applied_device_discount_id != null && sameStoredOfferPrice(offer, stored)) {
    const { rows } = await db.query(`
      SELECT ph.price FROM device_model_price_history ph
      JOIN device_discounts d ON d.device_model_id=ph.device_model_id AND d.id=$2
      WHERE ph.device_model_id=$1
        AND ((ph.effective_from <= ($3::timestamptz AT TIME ZONE 'Asia/Damascus')
              AND (ph.effective_to IS NULL OR ph.effective_to > ($3::timestamptz AT TIME ZONE 'Asia/Damascus')))
          OR (ph.effective_from <= ($4::timestamptz AT TIME ZONE 'Asia/Damascus')
              AND (ph.effective_to IS NULL OR ph.effective_to > ($4::timestamptz AT TIME ZONE 'Asia/Damascus'))))
    `, [offer.deviceModelId, offer.discountId, stored.created_at ?? null, stored.updated_at ?? null]);
    const pct = Number(offer.discountPercentage);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100 && rows.some(r=>
      deviceDiscountPrice(Number(r.price),pct).netPrice===Number(offer.netPrice))) return null;
  }
  return validateNewOfferPrice(db, offer);
}

export async function validateNewOfferPrice(db: Queryable, offer: OfferPrice): Promise<string | null> {
  const deviceId = Number(offer.deviceModelId);
  const id = Number(offer.discountId ?? 0);
  const pct = Number(offer.discountPercentage ?? 0);
  const net = Number(offer.netPrice);
  if (!Number.isSafeInteger(deviceId) || deviceId <= 0 || !Number.isFinite(net) || net <= 0 ||
      !Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isSafeInteger(id) || id < 0) {
    return 'بيانات سعر العرض أو الحسم غير صالحة';
  }
  const paymentError = validateOfferPaymentTerms(offer);
  if (paymentError) return paymentError;
  if (!id) return pct === 0 ? null : 'اختر حسم الجهاز من القائمة';
  const pricing = await activeDeviceDiscountPrice(db, deviceId, id);
  if (!pricing) return 'الحسم غير فعال أو لا يتبع الجهاز. راجع العرض وأعد اختيار الحسم';
  if (pricing.percentage !== pct || pricing.netPrice !== net) {
    return 'سعر العرض لا يطابق الحسم المختار. راجع العرض وأعد اختيار الحسم';
  }
  return null;
}

export function offerPriceFromDbFields(offer: any): OfferPrice {
  return { deviceModelId: offer.device_model_id, discountId: offer.applied_device_discount_id,
    discountPercentage: offer.discount_percentage, netPrice: offer.total_amount,
    offerType: offer.offer_type, firstPaymentAmount: offer.first_payment_amount,
    quantity: offer.quantity, installmentMonths: offer.installment_months, currency: offer.currency };
}


/** Display only: use the immutable saved gross and device line, never reprice from today's catalog. */
export function savedContractDiscount(base: unknown, lines: any[], percentage: unknown, linkedOffer = false) {
  const devices = lines.filter(line => line.itemType === 'device');
  const gross = Number(base), net = Number(devices[0]?.unitPrice);
  if (devices.length !== 1 || Number(devices[0].quantity) !== 1 || !Number.isFinite(gross) || gross <= 0 || !Number.isFinite(net) || net < 0 || net > gross) return { amount: null, percentage: null };
  const pct = percentage == null ? NaN : Number(percentage);
  const reconciles = Number.isFinite(pct) && pct >= 0 && pct <= 100 && deviceDiscountPrice(gross, pct).netPrice === net;
  // Older linked contracts may contain a catalog gross rather than the historical offer gross.
  if (linkedOffer && !reconciles) return { amount: null, percentage: null };
  return { amount: gross - net, percentage: reconciles ? pct : null };
}