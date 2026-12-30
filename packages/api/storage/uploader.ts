import { randomUUID } from 'crypto';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { LEGACY_UPLOAD_MAX_BYTES, UPLOADS_DIR } from '../config/env.js';
import { singleFileUpload } from '../middleware/multipartUpload.js';

export { UPLOADS_DIR };

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Files are streamed here, under a random name, until their content is checked.
// It sits inside UPLOADS_DIR so that publishing is a link on one volume rather
// than a second copy; express.static does not serve dot folders, and the mode
// keeps other system users (nginx) out.
const INCOMING_DIR = path.join(UPLOADS_DIR, '.incoming');

export const legacyUpload = singleFileUpload({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdir(INCOMING_DIR, { recursive: true, mode: 0o700 }, (err) => cb(err, INCOMING_DIR));
    },
    filename: (_req, _file, cb) => cb(null, randomUUID()),
  }),
  maxFileBytes: LEGACY_UPLOAD_MAX_BYTES,
});

const MAX_NAME_LENGTH = 120;

/** `<epoch ms>_<original name>`, the shape stored in existing records. */
export function legacyFileName(originalName: string, timestamp: number): string {
  const safe = originalName.replace(/[^a-zA-Z0-9.\-_]/g, '_');
  const extension = path.extname(safe);
  const base = safe.slice(0, safe.length - extension.length).slice(0, MAX_NAME_LENGTH);
  return `${timestamp}_${base}${extension}`;
}

/** Gives a checked file its public name, without ever replacing another file. */
export async function publishLegacyUpload(incomingPath: string, originalName: string): Promise<string> {
  for (let timestamp = Date.now(), attempt = 0; ; timestamp += 1, attempt += 1) {
    const name = legacyFileName(originalName, timestamp);
    const target = path.join(UPLOADS_DIR, name);
    try {
      // Unlike rename, link fails when the name is taken. Some file systems have
      // no links; a copy does the same job there.
      await fs.promises.link(incomingPath, target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw error;
        return fs.promises.copyFile(incomingPath, target, fs.constants.COPYFILE_EXCL);
      });
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 20) throw error;
    }
  }
}
