// Asks before saving a sale price far from the device's catalog price. The usual
// cause is typing the amount in old pounds (100 new = 1 × 100 old).
import { confirmDialog } from './dialogs';

/** How many times above or below the catalog price counts as far. */
export const FAR_PRICE_FACTOR = 5;

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

/** The question to ask, or null when the price is plausible or there is nothing to compare with. */
export function farPriceMessage(price: unknown, catalogPrice: unknown): string | null {
  const entered = Number(price);
  const catalog = Number(catalogPrice);
  // A catalog price of 1 is a placeholder for service-only devices.
  if (!(entered > 0) || !(catalog > 1)) return null;
  const above = entered > catalog * FAR_PRICE_FACTOR;
  if (!above && entered * FAR_PRICE_FACTOR >= catalog) return null;
  return `السعر المدخل ${fmt(entered)} ل.س ${above ? 'أعلى' : 'أقل'} بكثير من سعر الجهاز في القائمة (${fmt(catalog)} ل.س).\n`
    + 'المبالغ في النظام بالليرة الجديدة. هل السعر صحيح؟';
}

/** True when the price can be saved: plausible, or confirmed by the user. */
export async function confirmFarPrice(price: unknown, catalogPrice: unknown): Promise<boolean> {
  const message = farPriceMessage(price, catalogPrice);
  if (!message) return true;
  return confirmDialog({
    title: 'تحقق من السعر', message, confirmText: 'السعر صحيح', cancelText: 'تعديل السعر', tone: 'danger',
  });
}
