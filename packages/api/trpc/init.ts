import { initTRPC, TRPCError } from '@trpc/server';
import type { CreateExpressContextOptions } from '@trpc/server/adapters/express';
import jwt from 'jsonwebtoken';
import type { AuthContext, AuthUser } from '@golden-crm/shared';
import { JWT_SECRET } from '../middleware/auth.js';
import { authorize, buildAuthContext } from '../services/authorizationService.js';
import { loadSessionUserFromToken } from '../services/sessionUserService.js';
import { getRequestId, setAuditActor } from '../auditContext.js';
import { GENERIC_SERVER_ERROR, isRawServerMessage } from '../middleware/serverErrorBody.js';

export type Context = {
  user: AuthUser | null;
  authContext: AuthContext | null;
  xBranchId: number | null;
};

export async function createContext({ req }: CreateExpressContextOptions): Promise<Context> {
  const authHeader = req.headers.authorization;
  const hb = Number(req.headers['x-branch-id']);
  const xBranchId = Number.isFinite(hb) && hb > 0 ? hb : null;

  if (!authHeader?.startsWith('Bearer ')) {
    return { user: null, authContext: null, xBranchId };
  }

  try {
    const tokenUser = jwt.verify(authHeader.slice(7), JWT_SECRET) as AuthUser;
    const user = await loadSessionUserFromToken(tokenUser);
    setAuditActor(user.id, user.role);
    return { user, authContext: null, xBranchId };
  } catch {
    return { user: null, authContext: null, xBranchId };
  }
}

/**
 * Every tRPC error carries the request id; a server failure also shows it in
 * the message, so a user's report can be matched to the log (as on REST).
 */
export function withRequestIdInError<S extends { message: string; data: { code: string } }>(
  shape: S,
  requestId: string | null,
): S & { data: S['data'] & { requestId?: string } } {
  const internal = shape.data.code === 'INTERNAL_SERVER_ERROR';
  // A thrown database/driver error reaches here with its own English wording;
  // the user gets the generic message (the original is in the log via onError).
  const message = internal && isRawServerMessage(shape.message) ? GENERIC_SERVER_ERROR : shape.message;
  if (!requestId) return { ...shape, message };
  return {
    ...shape,
    message: internal ? `${message} (رقم المرجع: ${requestId})` : message,
    data: { ...shape.data, requestId },
  };
}

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape }) {
    return withRequestIdInError(shape, getRequestId());
  },
});

export const router = t.router;

const isAuthed = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'غير مصرح: يجب تسجيل الدخول أولاً' });
  }

  return next({ ctx: { user: ctx.user, authContext: ctx.authContext, xBranchId: ctx.xBranchId } });
});

const authedProcedure = t.procedure.use(isAuthed);

export function withPermission(...keys: string[]) {
  return authedProcedure.use(async ({ ctx, next }) => {
    const authContext = await buildAuthContext({
      user: ctx.user,
      headerBranchId: ctx.xBranchId,
    });

    if (!keys.some(key => authorize(authContext, { permission: key }).allowed)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'غير مسموح: صلاحياتك لا تسمح بهذا الإجراء',
      });
    }

    return next({ ctx: { ...ctx, authContext } });
  });
}
