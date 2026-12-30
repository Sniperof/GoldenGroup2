import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';

// The upload folder is read when the module loads, so it is set before import.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-upload-test-'));
process.env.UPLOADS_DIR = path.join(root, 'uploads');
process.env.LEGACY_UPLOAD_MAX_MB = '1';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.alloc(64)]);
const PDF = Buffer.from('%PDF-1.7\n%%EOF');
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const DOC = Buffer.concat([OLE, Buffer.alloc(1024), Buffer.from('WordDocument', 'utf16le')]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const DOCX = Buffer.concat([ZIP, Buffer.from('[Content_Types].xml ... word/document.xml')]);

let server: http.Server;
let base = '';
let uploader: typeof import('../storage/uploader.js');

before(async () => {
  uploader = await import('../storage/uploader.js');
  const app = express();
  app.use('/api/upload', (await import('./upload.js')).default);
  app.use('/uploads', express.static(process.env.UPLOADS_DIR!));
  app.use((await import('../middleware/apiErrorHandler.js')).apiErrorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

async function upload(content: Buffer, name: string, field = 'file') {
  const form = new FormData();
  form.append(field, new Blob([new Uint8Array(content)]), name);
  const response = await fetch(`${base}/api/upload`, { method: 'POST', body: form });
  return { status: response.status, body: await response.json() as { url?: string; error?: string; code?: string } };
}
const stored = () => fs.readdirSync(process.env.UPLOADS_DIR!, { recursive: true, encoding: 'utf8' }).filter((name) => name !== '.incoming');

test('photos, PDF and Word keep the { url } contract and are stored unchanged', async () => {
  for (const [content, name, pattern] of [
    [JPG, 'photo.jpg', /^\/uploads\/\d{13}_photo\.jpg$/],
    [PNG, 'photo.PNG', /^\/uploads\/\d{13}_photo\.PNG$/],
    [WEBP, 'photo.webp', /^\/uploads\/\d{13}_photo\.webp$/],
    [PDF, 'cv.pdf', /^\/uploads\/\d{13}_cv\.pdf$/],
    [Buffer.concat([Buffer.from('\r\n'), PDF]), 'scan.pdf', /_scan\.pdf$/],
    [DOC, 'cv.doc', /^\/uploads\/\d{13}_cv\.doc$/],
    [DOCX, 'cv.docx', /^\/uploads\/\d{13}_cv\.docx$/],
    // Common in practice: the right kind of file under a sibling extension.
    [PNG, 'renamed.jpg', /_renamed\.jpg$/],
    [DOCX, 'renamed.doc', /_renamed\.doc$/],
    [PDF, 'السيرة الذاتية.pdf', /^\/uploads\/\d{13}__+\.pdf$/],
  ] as const) {
    const { status, body } = await upload(content, name);
    assert.equal(status, 200, name);
    assert.deepEqual(Object.keys(body), ['url'], name);
    assert.match(body.url!, pattern);
    const read = await fetch(base + body.url);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), content, name);
  }
});

test('content that is not what the extension claims is refused and never published', async () => {
  const before = stored();
  for (const [content, name] of [
    [Buffer.from('plain text'), 'cv.pdf'],
    [Buffer.from('<html><script></script></html>'), 'photo.jpg'],
    [Buffer.from('<html></html>'), 'page.html'],
    [Buffer.alloc(0), 'cv.pdf'],
    [PDF, 'photo.jpg'],
    [ZIP, 'cv.docx'],
    [Buffer.concat([ZIP, Buffer.from('[Content_Types].xml xl/workbook.xml')]), 'cv.docx'],
    [Buffer.concat([DOCX, Buffer.from(' word/vbaProject.bin')]), 'cv.docx'],
    [Buffer.concat([OLE, Buffer.alloc(600)]), 'cv.doc'],
    [Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom')]), 'clip.mp4'],
  ] as const) {
    const { status, body } = await upload(content, name);
    assert.equal(status, 415, name);
    assert.equal(body.code, 'unsupported_media_type');
    assert.match(body.error!, /[؀-ۿ]/);
  }
  assert.deepEqual(stored(), before);
});

test('size, field and malformed-body errors are client errors, not 500s', async () => {
  const before = stored();
  const large = await upload(Buffer.concat([PDF, Buffer.alloc(1024 * 1024)]), 'cv.pdf');
  assert.deepEqual([large.status, large.body.code], [413, 'file_too_large']);
  const field = await upload(JPG, 'photo.jpg', 'photo');
  assert.deepEqual([field.status, field.body.code], [400, 'unexpected_file']);
  for (const [type, body] of [
    ['multipart/form-data', 'x'],
    ['multipart/form-data; boundary=B', '--B\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-1.7'],
  ]) {
    const response = await fetch(`${base}/api/upload`, { method: 'POST', headers: { 'Content-Type': type }, body });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { code: string }).code, 'upload_failed');
  }
  const none = await fetch(`${base}/api/upload`, { method: 'POST' });
  assert.equal(none.status, 400);
  assert.deepEqual(stored(), before);
});

test('an interrupted upload leaves nothing behind and the server keeps serving', async () => {
  const before = stored();
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => {
      const request = http.request(`${base}/api/upload`, {
        method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=B', 'Content-Length': 500_000 },
      });
      request.on('error', () => resolve());
      request.write('--B\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-1.7');
      setTimeout(() => request.destroy(new Error('client left')), 30);
    });
  }
  // The client is gone, so the server finishes its cleanup in its own time.
  for (let i = 0; i < 100 && stored().length !== before.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(stored(), before);
  assert.equal((await upload(PDF, 'cv.pdf')).status, 200);
});

test('two uploads with one name in the same millisecond keep both files', async () => {
  const names = [];
  for (const content of ['first', 'second']) {
    const source = path.join(root, content);
    fs.writeFileSync(source, content);
    const now = Date.now;
    Date.now = () => 1_700_000_000_000;
    try { names.push(await uploader.publishLegacyUpload(source, 'same.jpg')); } finally { Date.now = now; }
  }
  assert.deepEqual(names, ['1700000000000_same.jpg', '1700000000001_same.jpg']);
  assert.deepEqual(names.map((n) => fs.readFileSync(path.join(process.env.UPLOADS_DIR!, n), 'utf8')), ['first', 'second']);
});

test('a file still being checked cannot be read from /uploads', async () => {
  fs.writeFileSync(path.join(process.env.UPLOADS_DIR!, '.incoming', 'pending'), 'x');
  assert.equal((await fetch(`${base}/uploads/.incoming/pending`)).status, 404);
  fs.rmSync(path.join(process.env.UPLOADS_DIR!, '.incoming', 'pending'));
});

test('a very long name is shortened and keeps its extension', () => {
  const name = uploader.legacyFileName(`${'a'.repeat(400)}.docx`, 1_700_000_000_000);
  assert.equal(name.length, 13 + 1 + 120 + 5);
  assert.match(name, /\.docx$/);
});
