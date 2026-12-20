import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test from 'node:test';
import pino from 'pino';
import { auditContextMiddleware, setAuditActor } from './auditContext.js';
import { loggerOptions } from './logger.js';

function captured() {
  const lines: any[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) { lines.push(JSON.parse(String(chunk))); done(); },
  });
  return { log: pino({ ...loggerOptions, level: 'info' }, stream), lines };
}

test('credentials never reach the log, but a database error code does', () => {
  const { log, lines } = captured();
  const parseError = Object.assign(new SyntaxError('bad JSON'), { body: '{"username":"a","password":"SECRET"', status: 400 });
  log.error({ err: parseError }, 'Unhandled API error');
  log.info({ password: 'SECRET', user: { password: 'SECRET', token: 'T0K' }, otp: '123456' }, 'x');
  const dbError = Object.assign(new Error('duplicate key'), { code: '23505' });
  log.error({ err: dbError }, 'db');

  const text = JSON.stringify(lines);
  assert.ok(!text.includes('SECRET'));
  assert.ok(!text.includes('T0K'));
  assert.ok(!text.includes('123456'));
  assert.equal(lines[2].err.code, '23505');
});

test('a line written during a request carries its id and actor', () => {
  const { log, lines } = captured();
  const headers: Record<string, string> = {};
  auditContextMiddleware(
    { header: () => undefined } as any,
    { setHeader: (name: string, value: string) => { headers[name] = value; } } as any,
    () => {
      setAuditActor(5, 'technician');
      log.warn('inside');
    },
  );
  log.warn('outside');
  assert.equal(lines[0].reqId, headers['X-Request-Id']);
  assert.equal(lines[0].userId, 5);
  assert.equal(lines[0].role, 'technician');
  assert.equal(lines[1].reqId, undefined);
});
