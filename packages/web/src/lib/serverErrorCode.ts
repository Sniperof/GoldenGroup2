import { withRequestReference } from './requestReference';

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
    if (typeof payload.message === 'string' && payload.message.trim()) {
      error.message = withRequestReference(payload.message, error.status ?? 0, error.requestId ?? null);
    }
  }
  throw error;
}
