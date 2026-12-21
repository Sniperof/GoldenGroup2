import type { NextFunction, Request, Response } from 'express';
import { getAuditContext } from '../auditContext.js';
import { logger } from '../logger.js';

export const GENERIC_SERVER_ERROR = 'حدث خطأ داخلي في الخادم';
const ARABIC_LETTER = /[؀-ۿ]/;

/**
 * A message written for users is in Arabic. A 5xx message with no Arabic in
 * it is a raw technical one (a database or driver error passed through by
 * `res.status(500).json({ error: err.message })`), and is not shown.
 */
export function isRawServerMessage(message: unknown): message is string {
  return typeof message === 'string' && message.trim() !== '' && !ARABIC_LETTER.test(message);
}

/**
 * Many routes answer a failure with `res.status(err.status || 500).json({ error:
 * err.message })`, which shows the user the database's own wording. For every
 * 5xx JSON response this keeps that wording in the log (with the request id)
 * and gives the client a generic Arabic message plus the request id instead.
 * Arabic messages, deliberately written for users, are kept as they are.
 * Must run after auditContextMiddleware.
 */
export function serverErrorBodyMiddleware(_req: Request, res: Response, next: NextFunction) {
  const context = getAuditContext();
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode < 500 || body == null || typeof body !== 'object' || Array.isArray(body)) {
      return json(body);
    }
    const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
    for (const key of ['error', 'message'] as const) {
      if (isRawServerMessage(out[key])) {
        logger.error({ reqId: context?.requestId ?? null, status: res.statusCode, rawMessage: out[key] }, 'Raw server error hidden from the client');
        out[key] = GENERIC_SERVER_ERROR;
      }
    }
    if (context?.requestId && out.requestId == null) out.requestId = context.requestId;
    return json(out);
  }) as Response['json'];
  next();
}
