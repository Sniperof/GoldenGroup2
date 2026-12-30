// ============================================================
// middleware/multipartUpload.ts — shared rules for every multer route
// ============================================================
// Each upload route in this API takes one file in the field `file` plus, at
// most, a couple of short text fields. The limits below say exactly that, so
// the parser stops early on anything else instead of buffering it.
// ============================================================

import multer from 'multer';

/** Everything except fileSize, which each route sets for itself. */
export const MULTIPART_LIMITS = {
  files: 1,
  fields: 20,
  parts: 21,
  fieldNameSize: 100,
  fieldSize: 64 * 1024,
  fieldNestingDepth: 2,
  fieldArrayIndexLimit: 20,
  headerPairs: 100,
} as const;

export function singleFileUpload(options: {
  storage: multer.StorageEngine;
  maxFileBytes: number;
}) {
  return multer({
    storage: options.storage,
    limits: { ...MULTIPART_LIMITS, fileSize: options.maxFileBytes },
  }).single('file');
}

export interface UploadRejection {
  status: number;
  code: 'file_too_large' | 'unexpected_file' | 'upload_failed';
  message: string;
}

/**
 * Maps a multipart error to a client-visible rejection, or null when the
 * failure is ours (disk full, permissions) and must stay a logged 500.
 * Parser errors are plain Errors with no code, so the server-side failures are
 * the ones recognised, by the `syscall` Node puts on them.
 */
export function describeUploadError(error: unknown): UploadRejection | null {
  const { code, syscall } = (error ?? {}) as { code?: string; syscall?: string };
  if (code === 'LIMIT_FILE_SIZE') {
    return { status: 413, code: 'file_too_large', message: 'حجم الملف أكبر من المسموح' };
  }
  if (code === 'LIMIT_UNEXPECTED_FILE' || code === 'LIMIT_FILE_COUNT') {
    return { status: 400, code: 'unexpected_file', message: 'يجب إرسال ملف واحد فقط في الحقل المخصص له' };
  }
  if (syscall) return null;
  return { status: 400, code: 'upload_failed', message: 'تعذّرت قراءة الملف المرسل. أعد المحاولة.' };
}
