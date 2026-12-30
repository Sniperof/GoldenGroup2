// Rich text written by the note editor (Quill), kept safe to render as HTML.
//
// The output is rebuilt from an allowlist, never filtered from the input: a tag is
// written back only as its bare name, and any other «<» is escaped. So no script,
// event handler, style or unknown element can survive, whatever the input looks like.
// Used on save (API) and again on display (web), because rows can also be written to
// the database directly.

const ALLOWED_TAGS = new Set([
  'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ol', 'ul', 'li', 'h1', 'h2', 'h3', 'blockquote', 'span',
]);
/** Elements whose content is code, not text: dropped whole. */
const CODE_TAGS = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'textarea', 'title']);
/** Anchored: read at one position at a time, so a long hostile text stays linear. */
const TAG_AT = /<(\/?)([a-z][a-z0-9]*)([^<>]*)>/iy;
/** The value must start with the scheme itself, so an encoded one never passes. */
const SAFE_HREF = /\bhref\s*=\s*["']((?:https?:\/\/|mailto:|tel:)[^"'<>\s]*)["']/i;

export function sanitizeRichText(input: string | null | undefined): string {
  if (typeof input !== 'string' || !input) return '';
  const lower = input.toLowerCase();
  const neverClosed = new Set<string>();
  /** End of the closing mark, or -1; a mark missing once is not searched again. */
  const skipPast = (mark: string, from: number): number => {
    if (neverClosed.has(mark)) return -1;
    const at = lower.indexOf(mark, from);
    if (at < 0) { neverClosed.add(mark); return -1; }
    const end = mark === '-->' ? at + 3 : lower.indexOf('>', at) + 1;
    return end > 0 ? end : -1;
  };

  let out = '';
  let openLinks = 0;
  let i = 0;
  while (i < input.length) {
    const next = input.indexOf('<', i);
    if (next < 0) { out += input.slice(i); break; }
    out += input.slice(i, next);
    if (input.startsWith('<!--', next)) {
      const end = skipPast('-->', next + 4);
      if (end > 0) { i = end; continue; }
    }
    TAG_AT.lastIndex = next;
    const match = TAG_AT.exec(input);
    if (!match) { out += '&lt;'; i = next + 1; continue; }
    const [whole, slash, name, attributes] = match;
    const tag = name.toLowerCase();
    i = next + whole.length;
    if (CODE_TAGS.has(tag)) {
      if (!slash) { const end = skipPast('</' + tag, i); if (end > 0) i = end; }
    } else if (tag === 'a') {
      if (slash) {
        if (openLinks) { openLinks -= 1; out += '</a>'; }
      } else {
        const href = SAFE_HREF.exec(attributes)?.[1];
        if (href) { openLinks += 1; out += '<a href="' + href + '" target="_blank" rel="noopener noreferrer">'; }
      }
    } else if (ALLOWED_TAGS.has(tag)) {
      out += '<' + slash + tag + '>';
    }
  }
  return out;
}

/** True when nothing readable is left: an emptied editor still holds «<p><br></p>». */
export function isBlankRichText(input: string | null | undefined): boolean {
  return sanitizeRichText(input).replace(/<[^>]*>/g, '').replace(/&nbsp;|​|﻿/gi, '').trim() === '';
}

/** For text placed inside an HTML string (receipts, print windows). */
export function escapeHtmlText(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!
  ));
}
