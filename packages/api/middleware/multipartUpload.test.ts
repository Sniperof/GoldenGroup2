import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { MULTIPART_LIMITS, describeUploadError, singleFileUpload } from './multipartUpload.js';

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('failures of the request are explained; failures of the server stay 500', () => {
  assert.equal(describeUploadError(new multer.MulterError('LIMIT_FILE_SIZE'))?.status, 413);
  assert.equal(describeUploadError(new multer.MulterError('LIMIT_UNEXPECTED_FILE'))?.code, 'unexpected_file');
  assert.equal(describeUploadError(new Error('Unexpected end of form'))?.code, 'upload_failed');
  const diskFull = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', syscall: 'write' });
  assert.equal(describeUploadError(diskFull), null);
});

test('text parts beyond the limits are refused, ordinary ones pass', async (t) => {
  const app = express();
  const parse = singleFileUpload({ storage: multer.memoryStorage(), maxFileBytes: 1024 });
  app.post('/', (req, res) => parse(req, res, (error: unknown) => {
    const rejection = error ? describeUploadError(error) : null;
    res.status(rejection?.status ?? 200).json({ handle: req.body?.handle, size: req.file?.size });
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const send = async (fields: Array<[string, string]>) => {
    const form = new FormData();
    for (const [name, value] of fields) form.append(name, value);
    form.append('file', new Blob(['abc']), 'a.txt');
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: 'POST', body: form });
  };
  const ok = await send([['handle', 'abc']]);
  assert.deepEqual([ok.status, await ok.json()], [200, { handle: 'abc', size: 3 }]);
  const many = Array.from({ length: MULTIPART_LIMITS.fields + 1 }, (_, i): [string, string] => [`f${i}`, 'x']);
  assert.equal((await send(many)).status, 400);
  assert.equal((await send([['handle', 'x'.repeat(MULTIPART_LIMITS.fieldSize + 1)]])).status, 400);
});

test('every multer route goes through the shared limits', () => {
  for (const folder of ['routes', 'storage', 'services', 'middleware']) {
    for (const file of readdirSync(path.join(apiRoot, folder), { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file === 'multipartUpload.ts') continue;
      assert.doesNotMatch(readFileSync(path.join(apiRoot, folder, file), 'utf8'), /\bmulter\(/, file);
    }
  }
});

test('multer is new enough to carry the published security fixes', () => {
  const lock = readFileSync(path.resolve(apiRoot, '../../pnpm-lock.yaml'), 'utf8');
  const [, major, minor] = /^ {2}multer@(\d+)\.(\d+)\.\d+:/m.exec(lock)!.map(Number);
  assert.ok(major > 2 || (major === 2 && minor >= 5), `multer ${major}.${minor}`);
});
