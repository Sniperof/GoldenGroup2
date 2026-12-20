import pino, { type LoggerOptions } from 'pino';
import { getAuditContext } from './auditContext.js';

/**
 * The API's structured logger: one JSON object per line on stdout, which pm2
 * already captures. Every line written while a request is running carries that
 * request's id and actor, so a line can be traced back to the request a user
 * reports (the id is shown to them on a server error).
 *
 * LOG_LEVEL: trace | debug | info (default) | warn | error | fatal | silent.
 */
export const loggerOptions: LoggerOptions = {
  level: process.env.LOG_LEVEL || 'info',
  base: { pid: process.pid },
  timestamp: pino.stdTimeFunctions.isoTime,
  // A body-parser error carries the raw request body (a login carries the
  // password); credentials must never reach the log, whatever object holds them.
  // `code` is left alone on purpose: on a database error it is the SQLSTATE.
  redact: {
    paths: [
      'err.body', 'err.raw',
      'password', '*.password', 'newPassword', '*.newPassword',
      'token', '*.token', 'accessToken', '*.accessToken', 'refreshToken', '*.refreshToken',
      'otp', '*.otp',
      'authorization', '*.authorization', 'headers.authorization', '*.headers.authorization',
    ],
    censor: '[redacted]',
  },
  mixin() {
    const context = getAuditContext();
    if (!context?.requestId) return {};
    return {
      reqId: context.requestId,
      ...(context.actorId != null ? { userId: context.actorId } : {}),
      ...(context.actorRole ? { role: context.actorRole } : {}),
    };
  },
};

export const logger = pino(loggerOptions);
