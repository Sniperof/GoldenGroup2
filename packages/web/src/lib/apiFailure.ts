import { readErrorMessage, writeErrorMessage, UNCERTAIN_WRITE } from './uiErrors';

export class ApiFailure extends Error {
  readonly uncertain: boolean;
  status?: number;
  requestId?: string | null;
  payload?: unknown;
  response?: { status: number; data: unknown };

  constructor(message: string, uncertain: boolean, status?: number, requestId?: string | null) {
    super(message);
    this.name = 'ApiFailure';
    this.uncertain = uncertain;
    this.status = status;
    this.requestId = requestId;
  }
}

export function isWriteRequest(method?: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes((method ?? 'GET').toUpperCase());
}

export function uncertainWriteMessage(error: unknown, wording: string): string | undefined {
  if (!(error instanceof ApiFailure) || !error.uncertain) return undefined;
  return writeErrorMessage({ status: 0, requestId: error.requestId }, wording, wording);
}

export function missingResponseFailure(write: boolean, status?: number, requestId?: string | null): ApiFailure {
  const metadata = { status: status ?? 0, requestId };
  const message = write
    ? writeErrorMessage(metadata, UNCERTAIN_WRITE, UNCERTAIN_WRITE)
    : readErrorMessage(metadata, 'تعذّر تحميل البيانات. تحقق من الاتصال وحاول مجدداً.');
  return new ApiFailure(message, write, status ?? 0, requestId);
}

export function responseFailure(status: number, write: boolean, requestId?: string | null, payload?: unknown): ApiFailure {
  const uncertain = write && (status >= 500 || status === 408 || status === 499);
  const data = payload && typeof payload === 'object' ? payload as { error?: unknown; message?: unknown } : undefined;
  const metadata = { status, requestId, payload: data };
  const fallback = status >= 500 ? 'تعذّر تحميل البيانات. حاول تحديث الصفحة.'
    : status === 404 ? 'السجل المطلوب غير متاح.'
    : status === 409 ? 'تعارضت العملية مع الحالة الحالية للسجل. حدّث البيانات.'
    : 'تعذّر إتمام الطلب. تحقق من البيانات المدخلة.';
  const message = write ? writeErrorMessage(metadata, fallback) : readErrorMessage(metadata, fallback);
  const err = new ApiFailure(message, uncertain, status, requestId);
  err.payload = payload;
  err.response = { status, data: payload };
  return err;
}