const PAYMENT_METHODS = new Map([
  ['cash', 'نقد'],
  ['sham_cash', 'شام كاش'],
  ['syriatel_cash', 'سيرياتيل كاش'],
  ['mtn_cash', 'MTN كاش'],
  ['alharam', 'الهرم'],
  ['bank_transfer', 'حوالة بنكية'],
  ['barter', 'مقايضة'],
  ['usd_cash', 'دولار نقدي'],
]);

const SALE_SUBTYPES = new Map([
  ['definitive', 'عقد قطعي'],
  ['temporary', 'عقد مؤقت'],
  ['free', 'عقد مجاني'],
]);

export function saleSubtypeLabel(subtype?: string | null): string {
  return subtype ? SALE_SUBTYPES.get(subtype) ?? 'فئة عقد غير محددة' : '—';
}

export function paymentMethodLabel(method?: string | null): string {
  return method ? PAYMENT_METHODS.get(method) ?? 'طريقة دفع غير محددة' : '—';
}
