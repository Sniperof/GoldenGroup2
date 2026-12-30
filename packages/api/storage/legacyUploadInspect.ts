// ============================================================
// legacyUploadInspect.ts — what a file sent to /api/upload really is
// ============================================================
// The filename is client-supplied, so the type is read from the bytes. Works
// on a path and reads in small chunks: memory use does not grow with the file.
// ============================================================

import fs from 'node:fs/promises';

export type LegacyUploadFamily = 'image' | 'pdf' | 'word';

const FAMILY_BY_EXTENSION: Record<string, LegacyUploadFamily> = {
  '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.webp': 'image',
  '.pdf': 'pdf',
  '.doc': 'word', '.docx': 'word',
};

const HEAD_BYTES = 1024;
const SCAN_CHUNK_BYTES = 256 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

// A .doc is an OLE container holding a stream of this name; .xls and .msi use
// the same container without it.
const DOC_STREAM = Buffer.from('WordDocument', 'utf16le');
// Entry names are stored uncompressed in a zip. .xlsx/.pptx have no word/ part.
const DOCX_CONTENT_TYPES = Buffer.from('[Content_Types].xml');
const DOCX_WORD_PART = Buffer.from('word/');
const DOCX_MACROS = Buffer.from('vbaProject.bin');

export function familyForExtension(extension: string): LegacyUploadFamily | null {
  return FAMILY_BY_EXTENSION[extension.toLowerCase()] ?? null;
}

const startsWith = (buffer: Buffer, signature: Buffer) =>
  buffer.length >= signature.length && buffer.subarray(0, signature.length).equals(signature);

/** Which of the needles occur anywhere in the file. */
async function scan(handle: fs.FileHandle, needles: Buffer[]): Promise<boolean[]> {
  const found = needles.map(() => false);
  // Carry the tail over so a needle split between two chunks is still seen.
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const buffer = Buffer.allocUnsafe(overlap + SCAN_CHUNK_BYTES);
  let carried = 0;
  let position = 0;
  while (!found.every(Boolean)) {
    const { bytesRead } = await handle.read(buffer, carried, SCAN_CHUNK_BYTES, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const window = buffer.subarray(0, carried + bytesRead);
    needles.forEach((needle, i) => { found[i] ||= window.includes(needle); });
    carried = Math.min(overlap, window.length);
    buffer.copyWithin(0, window.length - carried, window.length);
  }
  return found;
}

export async function inspectLegacyUpload(filePath: string): Promise<LegacyUploadFamily | null> {
  const handle = await fs.open(filePath, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const head = buffer.subarray(0, bytesRead);

    if (startsWith(head, JPEG_SIGNATURE) || startsWith(head, PNG_SIGNATURE)) return 'image';
    if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image';
    if (startsWith(head, OLE_SIGNATURE)) {
      const [isWord] = await scan(handle, [DOC_STREAM]);
      return isWord ? 'word' : null;
    }
    if (startsWith(head, ZIP_SIGNATURE)) {
      const [contentTypes, wordPart, macros] = await scan(
        handle, [DOCX_CONTENT_TYPES, DOCX_WORD_PART, DOCX_MACROS],
      );
      return contentTypes && wordPart && !macros ? 'word' : null;
    }
    // Readers accept a PDF whose header is preceded by a few stray bytes, and
    // some scanners produce them.
    if (head.includes('%PDF-')) return 'pdf';
    return null;
  } finally {
    await handle.close();
  }
}
