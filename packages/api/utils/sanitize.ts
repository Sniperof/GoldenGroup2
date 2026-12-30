/**
 * Removes every block from `open` up to its first closing tag. One pass: when no
 * closing tag is left, the rest is kept as it is instead of being searched again
 * from each opening tag, so a long hostile text cannot hold the server.
 */
function removeBlocks(input: string, open: RegExp, close: RegExp): string {
  let out = '';
  let from = 0;
  for (;;) {
    open.lastIndex = from;
    const start = open.exec(input);
    if (!start) break;
    close.lastIndex = open.lastIndex;
    if (!close.exec(input)) break;
    out += input.slice(from, start.index);
    from = close.lastIndex;
  }
  return out + input.slice(from);
}

/** Removes `<...>` tags in one pass; a lone "<" and an empty "<>" stay. */
function removeTags(input: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const start = input.indexOf('<', from);
    const end = start < 0 ? -1 : input.indexOf('>', start);
    if (end < 0) break;
    out += input.slice(from, end === start + 1 ? end + 1 : start);
    from = end + 1;
  }
  return out + input.slice(from);
}

/**
 * Strip all HTML/script content from a free-text input.
 * Removes script and style tags (with contents), all other HTML tags, and
 * javascript: and data: URI schemes.
 */
export function sanitizeText(input: string): string {
  if (!input || typeof input !== 'string') return input;

  let out = removeBlocks(input, /<script\b/gi, /<\/script>/gi);
  out = removeBlocks(out, /<style\b/gi, /<\/style>/gi);
  out = removeTags(out);
  // URI schemes may be left outside tags after stripping.
  out = out.replace(/javascript\s*:/gi, '');
  out = out.replace(/data\s*:/gi, '');

  return out.trim();
}

/** Email shape check. The length limit (RFC 5321) comes first and keeps it cheap. */
export function isEmailAddress(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
