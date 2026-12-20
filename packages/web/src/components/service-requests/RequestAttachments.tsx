import { useState } from 'react';
import { FileText, ImageOff, Paperclip, Video } from 'lucide-react';

/**
 * The files sent with a service request (from the app or entered by staff),
 * for every request type. Until this section existed, the request page showed
 * attachments only for an agent licence, so an emergency request's photos
 * were visible only after it became a task.
 *
 * Each stored item is { url, mediaType: image | video | document, mimeType,
 * byteSize, category }. Older rows may carry only a url (or a bare string).
 */
type Attachment = { url: string; kind: 'image' | 'video' | 'document'; label: string };

const CATEGORY_LABELS: Record<string, string> = {
  device_overview: 'صورة الجهاز',
  photo: 'صورة',
  document: 'مستند',
};

function readAttachment(raw: unknown): Omit<Attachment, 'label'> & { category: string | null } | null {
  const item = typeof raw === 'string' ? { url: raw } : (raw && typeof raw === 'object' ? raw as Record<string, any> : null);
  const url = typeof item?.url === 'string' ? item.url.trim() : '';
  if (!url) return null;
  const declared = String(item?.mediaType ?? item?.type ?? '').toLowerCase();
  const kind: Attachment['kind'] = declared === 'video' || /\.(mp4|mov|avi|webm|3gp)$/i.test(url)
    ? 'video'
    : declared === 'document' || /\.(pdf|docx?|xlsx?)$/i.test(url)
      ? 'document'
      : 'image';
  return { url, kind, category: typeof item?.category === 'string' ? item.category : null };
}

export function readRequestAttachments(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  const counters = { image: 0, video: 0, document: 0 };
  return value.map(readAttachment).filter((x): x is NonNullable<typeof x> => x !== null).map((item) => {
    counters[item.kind] += 1;
    const base = item.kind === 'video' ? 'فيديو' : item.kind === 'document' ? 'مستند'
      : (item.category && CATEGORY_LABELS[item.category]) || 'صورة';
    return { url: item.url, kind: item.kind, label: `${base} ${counters[item.kind]}` };
  });
}

function ImageThumb({ attachment }: { attachment: Attachment }) {
  const [missing, setMissing] = useState(false);
  if (missing) {
    // The record points at a file the server no longer has.
    return (
      <div className="flex h-28 w-28 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-amber-300 bg-amber-50 p-2 text-center text-[11px] font-semibold text-amber-700">
        <ImageOff className="h-5 w-5" />
        {attachment.label}: الملف غير موجود على الخادم
      </div>
    );
  }
  return (
    <a href={attachment.url} target="_blank" rel="noopener noreferrer" title={attachment.label}
      className="block h-28 w-28 overflow-hidden rounded-lg border border-slate-200 bg-slate-100 hover:border-sky-300">
      <img src={attachment.url} alt={attachment.label} loading="lazy" onError={() => setMissing(true)}
        className="h-full w-full object-cover" />
    </a>
  );
}

export default function RequestAttachments({ attachments }: { attachments: unknown }) {
  const items = readRequestAttachments(attachments);
  if (items.length === 0) return null;
  const images = items.filter((x) => x.kind === 'image');
  const others = items.filter((x) => x.kind !== 'image');
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="mb-3 inline-flex items-center gap-1.5 text-sm font-bold text-slate-800">
        <Paperclip className="h-4 w-4 text-slate-400" /> المرفقات ({items.length})
      </h3>
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((attachment, index) => <ImageThumb key={`${attachment.url}-${index}`} attachment={attachment} />)}
        </div>
      )}
      {others.length > 0 && (
        <div className={`flex flex-wrap gap-2 ${images.length > 0 ? 'mt-3' : ''}`}>
          {others.map((attachment, index) => (
            <a key={`${attachment.url}-${index}`} href={attachment.url} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:border-sky-200 hover:text-sky-700">
              {attachment.kind === 'video' ? <Video className="h-3.5 w-3.5" /> : <FileText className="h-3.5 w-3.5" />}
              {attachment.label}
            </a>
          ))}
        </div>
      )}
    </section>
  );
}
