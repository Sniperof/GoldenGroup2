/** Unit price in SYP. A selected catalog discount is applied once to the base. */
export function deviceDiscountPrice(basePrice: number, percentage: number) {
  if (!Number.isFinite(basePrice) || basePrice < 0 ||
      !Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
    throw new RangeError('Invalid device price or discount');
  }
  const netPrice = Math.round(basePrice * (1 - percentage / 100));
  return { basePrice, percentage, netPrice, discountAmount: basePrice - netPrice };
}
