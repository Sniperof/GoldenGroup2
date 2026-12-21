import type { ErrorRequestHandler } from 'express';
import { getRequestId } from '../auditContext.js';
import { logger } from '../logger.js';

export const apiErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (!req.originalUrl.startsWith('/api/')) {
    next(error);
    return;
  }

  // The logger adds the request id and the actor.
  logger.error({
    method: req.method,
    path: req.originalUrl.split('?')[0],
    err: error,
  }, 'Unhandled API error');

  const reportedStatus = (error as { status?: unknown })?.status;
  const status = typeof reportedStatus === 'number' && reportedStatus >= 400 && reportedStatus < 500
    ? reportedStatus
    : 500;
  const message = status === 500 ? 'حدث خطأ داخلي في الخادم' : 'تعذر معالجة الطلب';
  // The id lets a user's report be matched to this log line.
  const requestId = getRequestId();
  res.status(status).json(requestId ? { error: message, requestId } : { error: message });
};
