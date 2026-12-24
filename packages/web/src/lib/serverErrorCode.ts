import { publicErrorText } from './uiErrors';

/**
 * Callers that branch on the server's error code (e.g. a handoff that needs a
 * location decision) read it as `error.code`; the server's own Arabic
 * `message`, when it sends one, replaces the bare code in the text.
 */
export function rethrowWithServerCode(error: any): never {
  const payload = error?.payload as { error?: unknown; message?: unknown; details?: unknown } | undefined;
  if (payload && typeof payload.error === 'string') {
    error.code = payload.error;
    error.details = payload.details ?? null;
    const message = publicErrorText(payload.message);
    if (message && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 499) {
      error.message = message;
    }
  }
  throw error;
}
