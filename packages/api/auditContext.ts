import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Per-request audit context read by the database triggers that own the task
 * activity log (migration 475). db.ts copies it onto every pooled connection
 * as `app.actor_id`, `app.actor_role`, `app.change_context`,
 * `app.reference_id` and `app.change_reason` before handing the connection
 * out. Outside a request (CRON, boot jobs) everything is empty and the
 * triggers attribute the change to role 'system'.
 */
export interface AuditContext {
  actorId?: number | null;
  actorRole?: string | null;
  changeContext?: string | null;
  referenceId?: number | null;
  changeReason?: string | null;
  /** The visit task whose result is being applied; read by the device activity log (498). */
  visitTaskId?: number | null;
  /** The HTTP request's id: on every log line and in the X-Request-Id response header. */
  requestId?: string | null;
}

const storage = new AsyncLocalStorage<AuditContext>();

export const REQUEST_ID_HEADER = 'X-Request-Id';
// An id handed in by the reverse proxy is kept so one id spans nginx and the
// API; anything else (missing, too long, odd characters) is replaced.
const INCOMING_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** A short id a user can read off an error message and a log search can find. */
export function newRequestId(): string {
  return randomBytes(6).toString('hex');
}

/**
 * Opens a mutable audit context for the request; auth fills in the actor.
 * Also gives the request its id and returns it in the X-Request-Id header.
 */
export function auditContextMiddleware(req: Request, res: Response, next: NextFunction) {
  const incoming = typeof req?.header === 'function' ? req.header(REQUEST_ID_HEADER) : undefined;
  const requestId = incoming && INCOMING_REQUEST_ID.test(incoming) ? incoming : newRequestId();
  if (typeof res?.setHeader === 'function') res.setHeader(REQUEST_ID_HEADER, requestId);
  storage.run({ requestId }, next);
}

export function getRequestId(): string | null {
  return storage.getStore()?.requestId ?? null;
}

/**
 * Runs one pass of a background job under its own id (`job-<name>-<id>`), so
 * every log line of that pass can be found together. No actor is set: the
 * audit triggers keep attributing its changes to 'system'.
 */
export function runInJobContext<T>(jobName: string, fn: () => T): T {
  return storage.run({ requestId: `job-${jobName}-${newRequestId()}` }, fn);
}

export function setAuditActor(actorId: number | null | undefined, actorRole: string | null | undefined) {
  const store = storage.getStore();
  if (!store) return;
  store.actorId = actorId ?? null;
  store.actorRole = actorRole ?? null;
}

/**
 * Runs `fn` with extra change context (e.g. 'visit_result', 'result_edit').
 * The actor of the surrounding request is kept. Only connections acquired
 * inside `fn` carry the context.
 */
export function runWithChangeContext<T>(
  change: Pick<AuditContext, 'changeContext' | 'referenceId' | 'changeReason' | 'visitTaskId'>,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = storage.getStore() ?? {};
  return storage.run({ ...parent, ...change }, fn);
}

export function getAuditContext(): AuditContext | undefined {
  return storage.getStore();
}

/** Ordered values for the `app.*` settings; '' clears a setting. */
export function auditSettingValues(context: AuditContext | undefined): [string, string, string, string, string, string] {
  return [
    context?.actorId != null ? String(context.actorId) : '',
    context?.actorRole ?? '',
    context?.changeContext ?? '',
    context?.referenceId != null ? String(context.referenceId) : '',
    context?.changeReason ?? '',
    context?.visitTaskId != null ? String(context.visitTaskId) : '',
  ];
}
