import assert from 'node:assert/strict';
import test from 'node:test';
import { auditContextMiddleware } from '../auditContext.js';
import { logger } from '../logger.js';
import { serverErrorBodyMiddleware } from './serverErrorBody.js';

/** Runs one response through the middleware; returns what the client gets and what was logged. */
function respond(status: number, body: unknown) {
  const logged: any[] = [];
  const originalError = logger.error;
  (logger as any).error = (entry: any) => { logged.push(entry); };
  let sent: unknown;
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: status,
    setHeader: (name: string, value: string) => { headers[name] = value; },
    json: (b: unknown) => { sent = b; return res; },
  };
  try {
    auditContextMiddleware({ header: () => undefined } as any, res, () => {
      serverErrorBodyMiddleware({} as any, res, () => {});
      res.json(body);
    });
  } finally {
    (logger as any).error = originalError;
  }
  return { sent: sent as any, logged, requestId: headers['X-Request-Id'] };
}

test('a raw database message on a 500 is logged, not shown; the client gets the request id', () => {
  const { sent, logged, requestId } = respond(500, { error: 'value "99999999999999999999" is out of range for type integer', code: '22003' });
  assert.equal(sent.error, 'حدث خطأ داخلي في الخادم');
  assert.equal(sent.requestId, requestId);
  assert.equal(sent.code, '22003');
  assert.equal(logged.length, 1);
  assert.match(logged[0].rawMessage, /out of range/);
  assert.equal(logged[0].reqId, requestId);
});

test('an Arabic message written for users is kept on a 500, with the request id added', () => {
  const { sent, logged, requestId } = respond(500, { error: 'تعذر حفظ العقد' });
  assert.equal(sent.error, 'تعذر حفظ العقد');
  assert.equal(sent.requestId, requestId);
  assert.equal(logged.length, 0);
});

test('a raw `message` field is hidden too', () => {
  const { sent } = respond(503, { message: 'connect ECONNREFUSED 127.0.0.1:5432' });
  assert.equal(sent.message, 'حدث خطأ داخلي في الخادم');
});

test('success, refusals and non-object bodies pass through untouched', () => {
  assert.deepEqual(respond(200, { error: 'raw english' }).sent, { error: 'raw english' });
  assert.deepEqual(respond(400, { error: 'Invalid input' }).sent, { error: 'Invalid input' });
  assert.deepEqual(respond(500, ['a']).sent, ['a']);
});
