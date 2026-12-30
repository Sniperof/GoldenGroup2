// The call list's search box: by name, or by any saved number of the contact.

const toLatinDigits = (value: string) => value
  .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
  .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06f0));

/** Digits without the Syrian country code or the leading zero: 0991…, 963991… → 991… */
function localDigits(digits: string): string {
  const withoutCountry = digits.startsWith('00963') ? digits.slice(5)
    : /^963\d{8,}$/.test(digits) ? digits.slice(3)
    : digits;
  return withoutCountry.replace(/^0/, '');
}

/** The typed text as digits, or null when it is not a phone number. */
function phoneQuery(query: string): { digits: string; fromStart: boolean } | null {
  // Copied numbers often carry spaces and invisible direction marks.
  const text = toLatinDigits(query).replace(/[\s\-().\/‎‏‪-‮⁦-⁩]/g, '');
  if (!/^\+?\d+$/.test(text)) return null;
  const digits = text.startsWith('+963') ? `00${text.slice(1)}` : text.replace('+', '');
  const local = localDigits(digits);
  // Only a zero typed so far: compare the raw digits.
  return local ? { digits: local, fromStart: local !== digits } : { digits, fromStart: false };
}

export function matchesContactSearch(
  query: string,
  names: Array<string | null | undefined>,
  numbers: Array<string | null | undefined>,
): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  if (names.some(name => (name ?? '').toLowerCase().includes(text))) return true;
  const phone = phoneQuery(text);
  if (!phone) return false;
  return numbers.some(number => {
    const raw = toLatinDigits(number ?? '').replace(/\D/g, '');
    if (!raw) return false;
    return phone.fromStart ? localDigits(raw).startsWith(phone.digits) : raw.includes(phone.digits);
  });
}
