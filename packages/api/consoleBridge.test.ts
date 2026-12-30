import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pino from 'pino';
import { auditContextMiddleware, getRequestId, runInJobContext } from './auditContext.js';
import { installConsoleBridge, uninstallConsoleBridge } from './consoleBridge.js';
import { loggerOptions } from './logger.js';
import { withRequestIdInError } from './trpc/init.js';

function captured() {
  const lines: any[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) { lines.push(JSON.parse(String(chunk))); done(); },
  });
  return { log: pino({ ...loggerOptions, level: 'debug' }, stream), lines };
}

test('console calls go through the logger with the request id, and an Error keeps its stack', () => {
  const { log, lines } = captured();
  installConsoleBridge(log);
  const headers: Record<string, string> = {};
  try {
    auditContextMiddleware(
      { header: () => undefined } as any,
      { setHeader: (name: string, value: string) => { headers[name] = value; } } as any,
      () => {
        console.error('[clients] save failed', new Error('deadlock detected'));
        console.log('count=%d', 3);
      },
    );
    console.warn('outside a request');
  } finally {
    uninstallConsoleBridge();
  }
  assert.equal(lines[0].level, 50);
  assert.equal(lines[0].msg, '[clients] save failed');
  assert.equal(lines[0].err.message, 'deadlock detected');
  assert.match(lines[0].err.stack, /deadlock detected/);
  assert.equal(lines[0].reqId, headers['X-Request-Id']);
  assert.equal(lines[1].level, 30);
  assert.equal(lines[1].msg, 'count=3');
  assert.equal(lines[2].level, 40);
  assert.equal(lines[2].reqId, undefined);
});

test('each background job pass gets its own id, with no actor', async () => {
  const ids = await Promise.all([1, 2].map(() => runInJobContext('outbox', async () => getRequestId())));
  assert.match(ids[0]!, /^job-outbox-[0-9a-f]{12}$/);
  assert.notEqual(ids[0], ids[1]);
});

test('a tRPC server failure shows its reference; other errors only carry the id', () => {
  const internal = withRequestIdInError({ message: 'خطأ في إدارة الدور', data: { code: 'INTERNAL_SERVER_ERROR' } }, 'abc123def456');
  assert.equal(internal.message, 'خطأ في إدارة الدور (رقم المرجع: abc123def456)');
  assert.equal(internal.data.requestId, 'abc123def456');
  const forbidden = withRequestIdInError({ message: 'غير مسموح', data: { code: 'FORBIDDEN' } }, 'abc123def456');
  assert.equal(forbidden.message, 'غير مسموح');
  assert.equal(forbidden.data.requestId, 'abc123def456');
  const outside = { message: 'خطأ في إدارة الدور', data: { code: 'INTERNAL_SERVER_ERROR' } };
  assert.deepEqual(withRequestIdInError(outside, null), outside);
});

test('a raw database message in a tRPC server failure is replaced, never shown', () => {
  const raw = withRequestIdInError({ message: 'relation "roles" does not exist', data: { code: 'INTERNAL_SERVER_ERROR' } }, 'abc123def456');
  assert.equal(raw.message, 'حدث خطأ داخلي في الخادم (رقم المرجع: abc123def456)');
  // A refusal keeps its wording even when it is not Arabic (e.g. zod validation).
  const invalid = withRequestIdInError({ message: 'Expected number', data: { code: 'BAD_REQUEST' } }, 'abc123def456');
  assert.equal(invalid.message, 'Expected number');
});

// Ratchet: the console bridge covers existing calls, but new code should use
// `logger` (with fields) instead. The ceiling only goes down.
// Hand-run scripts (dev-*, seed-*) print to a terminal and are not counted.
const CONSOLE_CALL_CEILING = 323;

test('no new console calls in the API (use logger)', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  let count = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !/^(dev|seed)-/.test(name)) {
        count += (readFileSync(full, 'utf8').match(/\bconsole\.(log|info|warn|error|debug)\(/g) ?? []).length;
      }
    }
  };
  walk(root);
  assert.ok(count <= CONSOLE_CALL_CEILING, `console calls: ${count} > ${CONSOLE_CALL_CEILING}. Use logger from logger.ts.`);
});
