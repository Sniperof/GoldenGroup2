/** Unit price in SYP. A selected catalog discount is applied once to the base. */
export function deviceDiscountPrice(basePrice: number, percentage: number) {
  if (!Number.isFinite(basePrice) || basePrice < 0 ||
      !Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
    throw new RangeError('Invalid device price or discount');
  }
  const netPrice = Math.round(basePrice * (1 - percentage / 100));
  return { basePrice, percentage, netPrice, discountAmount: basePrice - netPrice };
}

/**
 * The percentage as shown to people. A fixed-amount discount is entered as a long
 * percentage (6.6667); it is shown to the nearest quarter (6.75%). Display only:
 * prices, storage and validation always use the exact value.
 */
export function discountPercentLabel(percentage: unknown): string {
  const exact = Number(percentage);
  if (!Number.isFinite(exact)) return '';
  if (Number(exact.toFixed(2)) === exact) return `${exact}%`;
  const quarter = Math.round(exact * 4) / 4;
  // Never show a real discount as 0% or as a full 100%.
  return `${quarter === 0 || quarter === 100 ? Number(exact.toFixed(2)) : quarter}%`;
}
