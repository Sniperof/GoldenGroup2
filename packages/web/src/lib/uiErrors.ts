import { withRequestReference } from './requestReference';

type ErrorMetadata = {
  status?: number;
  requestId?: string | null;
  message?: unknown;
  payload?: { error?: unknown; message?: unknown };
  data?: { httpStatus?: number; requestId?: string };
};

const KNOWN_API_MESSAGES: Readonly<Record<string, string>> = {
  'Branch context required': 'يجب تحديد الفرع.',
  'date must be YYYY-MM-DD': 'يجب تحديد تاريخ صالح.',
  'teamKey must be team_X or solo_X': 'يجب اختيار فريق صالح.',
  'customerId غير صالح': 'رقم الزبون غير صالح.',
  'ids غير صالحة': 'أرقام الزبائن غير صالحة.',
};

const SESSION_EXPIRED = 'انتهت صلاحية الجلسة. سجّل الدخول مجدداً.';
export const UNCERTAIN_WRITE = 'تعذّر التأكد من إتمام العملية. راجع السجل قبل إعادة المحاولة.';

function metadata(error: unknown): ErrorMetadata {
  return typeof error === 'object' && error !== null ? error as ErrorMetadata : {};
}

export function publicErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const message = value.trim();
  if (Object.prototype.hasOwnProperty.call(KNOWN_API_MESSAGES, message)) return KNOWN_API_MESSAGES[message];
  if (message.length > 500 || !/[\u0621-\u064A]/.test(message)) return undefined;
  if (/[<>]/.test(message) || /\b(?:API Error|SQL(?:STATE)?|TypeError|SyntaxError|PostgreSQL)\b|\b(?:SELECT|INSERT INTO|UPDATE\s+\w+\s+SET|DELETE FROM)\b|\b[a-z]+(?:_[a-z0-9]+)+\b|^\s*[\[{]|\r?\n\s*at\s/i.test(message)) return undefined;
  return message;
}

export function readErrorMessage(error: unknown, fallback: string): string {
  return displayError(error, fallback);
}

export function writeErrorMessage(error: unknown, fallback: string, uncertain = UNCERTAIN_WRITE): string {
  return displayError(error, fallback, uncertain);
}

function displayError(error: unknown, fallback: string, uncertain?: string): string {
  const { status, requestId, data, payload, message } = metadata(error);
  const httpStatus = status ?? data?.httpStatus;
  const ref = requestId ?? data?.requestId;
  const safeRef = typeof ref === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(ref) ? ref : null;
  const localMessage = error instanceof Error ? publicErrorText(message) : undefined;
  const confirmed = httpStatus != null && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 499;
  const refusal = publicErrorText(payload?.message) ?? publicErrorText(payload?.error) ?? localMessage;

  let text = fallback;
  if (httpStatus === 401) text = SESSION_EXPIRED;
  else if (confirmed) text = refusal ?? (httpStatus === 403 ? 'ليس لديك صلاحية لتنفيذ هذا الإجراء.' : fallback);
  else if (httpStatus == null && localMessage) text = localMessage;
  else if (uncertain) text = uncertain;
  else if (httpStatus === 408 || httpStatus === 499) text = 'تعذّر الاتصال. حاول تحديث البيانات.';

  return withRequestReference(text, confirmed ? (httpStatus ?? 0) : 500, safeRef);
}
