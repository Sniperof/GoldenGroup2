import type { NextFunction, Request, Response } from 'express';
import { getAuditContext } from '../auditContext.js';
import { logger } from '../logger.js';

const LOGGED_PREFIXES = ['/api/', '/trpc'];

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return value != null && value !== '' && Number.isFinite(n) ? n : null;
}

/**
 * One structured line per API request once its response is sent: the request
 * id, who made it (staff user or app account), the branch it acted on, what it
 * was and how it ended. The query string is left out on purpose: it can carry
 * phone numbers and names. Must run after auditContextMiddleware.
 */
export function requestLogMiddleware(req: Request, res: Response, next: NextFunction) {
  const path = req.originalUrl.split('?')[0];
  if (!LOGGED_PREFIXES.some(prefix => path.startsWith(prefix))) {
    next();
    return;
  }
  // The context object is shared with the request; auth fills the actor in later.
  const context = getAuditContext();
  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const user = (req as any).user as { id?: number; role?: string; branchId?: number | null } | undefined;
    const appAccount = (req as any).appAccount as { appAccountId?: number } | undefined;
    const status = res.statusCode;
    const entry = {
      reqId: context?.requestId ?? null,
      method: req.method,
      path,
      status,
      durationMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
      userId: user?.id ?? context?.actorId ?? null,
      role: user?.role ?? context?.actorRole ?? null,
      branchId: numberOrNull(req.header('x-branch-id')) ?? user?.branchId ?? null,
      ...(appAccount?.appAccountId != null ? { appAccountId: appAccount.appAccountId } : {}),
    };
    if (status >= 500) logger.error(entry, 'request failed');
    else if (status >= 400) logger.warn(entry, 'request refused');
    else logger.info(entry, 'request');
  });
  next();
}
