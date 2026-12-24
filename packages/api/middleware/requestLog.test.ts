import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { auditContextMiddleware, getRequestId, runWithChangeContext, setAuditActor } from '../auditContext.js';
import { logger } from '../logger.js';
import { requestLogMiddleware } from './requestLog.js';

function fakeResponse(statusCode = 200) {
  const res = new EventEmitter() as EventEmitter & {
    statusCode: number;
    headers: Record<string, string>;
    setHeader(name: string, value: string): void;
  };
  res.statusCode = statusCode;
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[name] = value; };
  return res;
}

function fakeRequest(path: string, headers: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method: 'POST', originalUrl: path, header: (name: string) => lower[name.toLowerCase()] } as any;
}

/** Captures what the logger writes at each level while `fn` runs. */
function captureLogs(fn: () => void) {
  const lines: Array<{ level: string; entry: any; msg: string }> = [];
  const original = { info: logger.info, warn: logger.warn, error: logger.error };
  for (const level of ['info', 'warn', 'error'] as const) {
    (logger as any)[level] = (entry: any, msg: string) => { lines.push({ level, entry, msg }); };
  }
  try { fn(); } finally { Object.assign(logger, original); }
  return lines;
}

test('every request gets an id, returned in the X-Request-Id header', () => {
  const res = fakeResponse();
  let seen: string | null = null;
  auditContextMiddleware(fakeRequest('/api/x'), res as any, () => { seen = getRequestId(); });
  assert.match(res.headers['X-Request-Id'], /^[0-9a-f]{12}$/);
  assert.equal(seen, res.headers['X-Request-Id']);
});

test('an id from the proxy is kept; a malformed one is replaced', () => {
  const kept = fakeResponse();
  auditContextMiddleware(fakeRequest('/api/x', { 'X-Request-Id': 'nginx-abc12345' }), kept as any, () => {});
  assert.equal(kept.headers['X-Request-Id'], 'nginx-abc12345');

  const replaced = fakeResponse();
  auditContextMiddleware(fakeRequest('/api/x', { 'X-Request-Id': 'bad id <script>' }), replaced as any, () => {});
  assert.match(replaced.headers['X-Request-Id'], /^[0-9a-f]{12}$/);
});

test('the id survives a nested change context', async () => {
  const res = fakeResponse();
  await new Promise<void>(resolve => {
    auditContextMiddleware(fakeRequest('/api/x'), res as any, () => {
      void runWithChangeContext({ changeContext: 'visit_result' }, async () => {
        assert.equal(getRequestId(), res.headers['X-Request-Id']);
      }).then(resolve);
    });
  });
});

test('a finished API request is logged once with id, user, branch, status and no query string', () => {
  const res = fakeResponse(201);
  const req = fakeRequest('/api/clients?phone=0999123456', { 'X-Branch-Id': '4' });
  const lines = captureLogs(() => {
    auditContextMiddleware(req, res as any, () => {
      requestLogMiddleware(req, res as any, () => {
        // What auth does later in the chain.
        req.user = { id: 12, role: 'branch_manager', branchId: 2 };
        setAuditActor(12, 'branch_manager');
      });
    });
    res.emit('finish');
  });
  assert.equal(lines.length, 1);
  const { level, entry } = lines[0];
  assert.equal(level, 'info');
  assert.equal(entry.reqId, res.headers['X-Request-Id']);
  assert.equal(entry.method, 'POST');
  assert.equal(entry.path, '/api/clients');
  assert.equal(entry.status, 201);
  assert.equal(entry.userId, 12);
  assert.equal(entry.role, 'branch_manager');
  assert.equal(entry.branchId, 4); // the acting branch header wins over the user's home branch
  assert.equal(typeof entry.durationMs, 'number');
  assert.ok(!JSON.stringify(entry).includes('0999123456'));
});

test('failures are logged as warn (4xx) and error (5xx); app accounts are named', () => {
  for (const [status, expected] of [[404, 'warn'], [503, 'error']] as const) {
    const res = fakeResponse(status);
    const req = fakeRequest('/api/app/devices');
    const lines = captureLogs(() => {
      auditContextMiddleware(req, res as any, () => {
        requestLogMiddleware(req, res as any, () => { req.appAccount = { appAccountId: 77 }; });
      });
      res.emit('finish');
    });
    assert.equal(lines[0].level, expected);
    assert.equal(lines[0].entry.appAccountId, 77);
    assert.equal(lines[0].entry.userId, null);
  }
});

test('static files and pages are not logged', () => {
  const res = fakeResponse();
  const req = fakeRequest('/m/abc.webp');
  const lines = captureLogs(() => {
    auditContextMiddleware(req, res as any, () => requestLogMiddleware(req, res as any, () => {}));
    res.emit('finish');
  });
  assert.equal(lines.length, 0);
});
