// Display names for device-catalog models (DEF-046).
//
// device_models carries two name pairs: the current nameAr/nameEn edited in the
// device form, and the legacy name/brand columns. Saving a device copies
// nameAr→name and nameEn→brand, but imported devices that were never saved keep
// a generic legacy description in `name` (e.g. «موديل سابق»). Always label a
// model from nameAr first, the same way the device catalog does.

export interface DeviceModelNameSource {
  id?: number | string | null;
  name?: string | null;
  nameAr?: string | null;
  nameEn?: string | null;
  code?: string | null;
}

const clean = (value: string | null | undefined): string => (value ?? '').trim();

/** The model's own name, as shown in the device catalog. */
export function deviceModelName(model: DeviceModelNameSource | null | undefined): string {
  if (!model) return '';
  return clean(model.nameAr) || clean(model.name) || clean(model.nameEn) || (model.id != null ? `#${model.id}` : '');
}

/**
 * Secondary text that tells apart models with the same Arabic name:
 * the English name when it differs, then the code.
 */
export function deviceModelHint(model: DeviceModelNameSource | null | undefined): string {
  if (!model) return '';
  const primary = deviceModelName(model);
  const parts: string[] = [];
  const nameEn = clean(model.nameEn);
  const code = clean(model.code);
  if (nameEn && nameEn !== primary && nameEn !== code) parts.push(nameEn);
  if (code) parts.push(code);
  return parts.join(' · ');
}
