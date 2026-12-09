// «الزبون» (task-detail-page.md §2.2, §2.3, §5): identity, contact numbers,
// address, personal information, referrers and owner — read live from the
// client, falling back to the task client snapshot.
// Reference: docs/constitution/components/client-snapshot.md (level 2).
import { labelOf } from '@golden-crm/shared';
import { useEffect, useMemo, useState } from 'react';
import {
  Briefcase, ExternalLink, Home, MapPin, MessageCircle, Phone, Smartphone, StickyNote, Users2, UserRound,
  type LucideIcon,
} from '../../ui/icons';
import { getGeoUnits, type GeoUnit } from '../../../lib/geoUnitsCache';
import { buildMapsEmbedUrl } from '../../../utils/addressUtils';
import { TabAlert } from '../shared';
import { Avatar, Chip, Field, FieldGrid, SectionShell, waUrl } from '../page/primitives';

const CLASSIFICATION_META: Record<string, { label: string; cls: string }> = {
  LEAD: { label: 'LEAD', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  FOP:  { label: 'FOP',  cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  OP:   { label: 'OP',   cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
};

const RATING_LABELS: Record<string, string> = {
  Committed:    'ملتزم',
  NotCommitted: 'غير ملتزم',
  Undefined:    'غير محدد',
};

// Source channel labels — mirror of ClientInfoCard.CHANNEL_LABELS.
const CHANNEL_LABELS: Record<string, string> = {
  Acquaintance: 'معرفة شخصية',
  PhoneCall:    'اتصال هاتفي',
  SocialMedia:  'تواصل اجتماعي',
  Campaign:     'حملة',
  App:          'تطبيق',
};

// Legacy single-referrer type labels — mirror of ClientInfoCard.REFERRER_TYPE_LABELS.
const REFERRER_TYPE_LABELS: Record<string, string> = {
  Personal:   'شخصي',
  Employee:   'موظف',
  Client:     'زبون',
  Unknown:    'مجهول',
  FieldVisit: 'زيارة ميدانية',
};

// Normalize a mobile/phone string for dedupe comparison: digits only.
function normalizePhone(p: any): string {
  if (typeof p !== 'string') return '';
  return p.replace(/\D+/g, '');
}

const CONTACT_ICON: Record<string, LucideIcon> = {
  موبايل:  Smartphone,
  بيت:     Home,
  واتساب:  MessageCircle,
  عمل:     Briefcase,
};

function getContactIcon(label?: string) {
  if (!label) return Phone;
  return CONTACT_ICON[label.trim()] ?? Phone;
}

function buildFullName(t: any, snap: any): string {
  const parts = [
    t.clientFirstName ?? snap?.firstName,
    t.clientFatherName ?? snap?.fatherName,
    t.clientLastName ?? snap?.lastName,
  ].map((p: any) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean);
  if (parts.length > 0) return parts.join(' ');
  return snap?.name || t.clientName || '—';
}

function buildMapUrl(gps: any): string | null {
  if (!gps || typeof gps !== 'object') return null;
  const lat = Number(gps.lat);
  const lng = Number(gps.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}

function parseGeoId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function resolveGeoName(value: unknown, geoMap: Map<number, GeoUnit>): string {
  if (typeof value === 'string' && value.trim() && !/^\d+$/.test(value.trim())) return value.trim();
  const id = parseGeoId(value);
  return id ? geoMap.get(id)?.name ?? '' : '';
}

function buildAddressShort(neighborhoodValue: unknown, districtValue: unknown, geoMap: Map<number, GeoUnit>): string {
  const neighborhoodId = parseGeoId(neighborhoodValue);
  const districtId = parseGeoId(districtValue);
  const neighborhood = neighborhoodId ? geoMap.get(neighborhoodId) : null;
  if (neighborhood) {
    const subArea = neighborhood.parentId ? geoMap.get(neighborhood.parentId) : null;
    if (subArea) return `${subArea.name} ← ${neighborhood.name}`;
    return neighborhood.name;
  }
  const district = districtId ? geoMap.get(districtId) : null;
  if (district) {
    const subArea = Array.from(geoMap.values()).find((unit) => unit.parentId === district.id && unit.level === 3);
    if (subArea) return `${district.name} ← ${subArea.name}`;
    return district.name;
  }
  return '';
}


export interface TaskClientTabProps {
  task: any;
  onClientClick: (clientId: number) => void;
}

function NumberRow({ label, number, whatsapp, primary, inactive }: { label: string; number: string; whatsapp?: boolean; primary?: boolean; inactive?: boolean }) {
  const Icon = getContactIcon(label);
  return (
    <li className={`flex flex-wrap items-center gap-3 rounded-xl border p-3 ${primary ? 'border-sky-200 bg-sky-50/40' : 'border-slate-100 bg-white'} ${inactive ? 'opacity-50' : ''}`}>
      <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-100 text-slate-500"><Icon className="h-4 w-4" /></span>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
          {label}
          {primary && <Chip tone="bg-sky-100 text-sky-700 border-sky-200">رئيسي</Chip>}
          {inactive && <span>(غير نشط)</span>}
        </div>
        <div className="font-mono text-lg font-black text-slate-800" dir="ltr">{number}</div>
      </div>
      <div className="mr-auto flex items-center gap-2">
        <a href={`tel:${number}`} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 hover:border-sky-200 hover:text-sky-700">
          <Phone className="h-3.5 w-3.5" /> اتصال
        </a>
        {whatsapp && (
          <a href={waUrl(number)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100">
            <MessageCircle className="h-3.5 w-3.5" /> واتساب
          </a>
        )}
      </div>
    </li>
  );
}

/** Location path as chips, detailed address, and a map box with its pin (§2.3). */
export function AddressBlock({ path, detailed, lat, lng, mapTitle }: { path: string[]; detailed?: string | null; lat?: number | null; lng?: number | null; mapTitle: string }) {
  const hasCoords = lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
  const embed = hasCoords ? buildMapsEmbedUrl({ lat: Number(lat), lng: Number(lng) }) : null;
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="space-y-4">
        <div>
          <div className="mb-1.5 text-[11px] font-bold text-slate-400">الموقع</div>
          {path.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {path.map((name, i) => (
                <span key={`${name}-${i}`} className="inline-flex items-center gap-1.5">
                  <span className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-bold text-slate-700">{name}</span>
                  {i < path.length - 1 && <span className="text-slate-300">›</span>}
                </span>
              ))}
            </div>
          ) : <span className="text-slate-300">—</span>}
        </div>
        <Field label="العنوان التفصيلي" value={detailed} />
      </div>
      <div className="relative h-48 overflow-hidden rounded-xl border border-slate-200 bg-slate-100">
        {embed ? (
          <>
            <iframe src={embed} title={mapTitle} loading="lazy" className="h-full w-full border-0" />
            <a href={`https://www.google.com/maps?q=${lat},${lng}`} target="_blank" rel="noopener noreferrer"
              className="absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-lg bg-white/95 px-2.5 py-1.5 text-xs font-bold text-sky-700 shadow hover:bg-white">
              <ExternalLink className="h-3.5 w-3.5" /> فتح الخريطة
            </a>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-slate-400">
            <MapPin className="h-6 w-6" />
            <span className="text-xs font-bold">لا توجد إحداثيات</span>
          </div>
        )}
      </div>
    </div>
  );
}

export default function TaskClientTab({ task, onClientClick }: TaskClientTabProps) {
  const snap = task.clientSnapshot || {};
  const [geoUnits, setGeoUnits] = useState<GeoUnit[]>([]);
  useEffect(() => { getGeoUnits().then(setGeoUnits).catch(() => setGeoUnits([])); }, []);
  const geoMap = useMemo(() => new Map(geoUnits.map(unit => [unit.id, unit])), [geoUnits]);

  const fullName = buildFullName(task, snap);
  const nickname = task.clientNickname || snap.nickname || '';
  const classification: string | null = task.clientClassification || null;
  const classMeta = classification ? CLASSIFICATION_META[classification] : null;

  const primaryMobile = task.clientMobile || snap.mobile || '';
  const primaryDigits = normalizePhone(primaryMobile);
  const contactsRaw: any[] = Array.isArray(task.clientContacts) && task.clientContacts.length > 0
    ? task.clientContacts
    : (Array.isArray(snap.contacts) ? snap.contacts : []);
  // The primary mobile's WhatsApp flag lives on its matching contact row, if any.
  const primaryContact = contactsRaw.find((c: any) => c?.isPrimary || normalizePhone(c?.number) === primaryDigits);
  const primaryHasWhatsApp = primaryContact ? primaryContact.hasWhatsApp !== false : true;
  const contacts = contactsRaw.filter((c: any) => !c?.isPrimary && normalizePhone(c?.number) !== primaryDigits);

  const governorate = resolveGeoName(snap.address?.governorate || task.clientGovernorate || '', geoMap);
  const district = resolveGeoName(snap.address?.district || task.clientDistrict || '', geoMap);
  const neighborhood = resolveGeoName(snap.address?.neighborhood || task.clientNeighborhood || '', geoMap);
  const subArea = (() => {
    const explicit = resolveGeoName(snap.address?.subArea || '', geoMap);
    if (explicit) return explicit;
    const neighborhoodId = parseGeoId(snap.address?.neighborhood || task.clientNeighborhood || '');
    const unit = neighborhoodId ? geoMap.get(neighborhoodId) : null;
    return unit?.parentId ? geoMap.get(unit.parentId)?.name ?? '' : '';
  })();
  const path = [governorate, district, subArea, neighborhood].filter(Boolean);
  if (path.length === 0) {
    const short = buildAddressShort(snap.address?.neighborhood || task.clientNeighborhood || '', snap.address?.district || task.clientDistrict || '', geoMap);
    if (short) path.push(...short.split(' ← '));
  }
  const detailedAddress = task.clientDetailedAddress || snap.address?.detailed || '';
  const gps = task.clientGps || snap.address?.gps || null;
  const hasMap = Boolean(buildMapUrl(gps));

  const occupation = task.clientOccupation || snap.occupation || '';
  const spouseOccupation = task.clientSpouseOccupation || snap.spouseOccupation || '';
  const rating = task.clientRating || snap.rating || null;
  const showRating = classification === 'OP' && rating && rating !== 'Undefined';
  const notes = task.clientNotes || snap.notes || '';
  const sourceChannel = task.clientSourceChannel || snap.sourceChannel || '';

  const referrersArray: any[] = Array.isArray(task.clientReferrers) ? task.clientReferrers : (Array.isArray(snap.referrers) ? snap.referrers : []);
  const allReferrers = [
    ...referrersArray.map((r: any) => ({ type: r?.type ?? r?.referrerType, name: r?.name ?? r?.referrerName, id: r?.id ?? r?.referrerId, notes: r?.notes })),
    ...((task.clientReferrerType || task.clientReferrerId || task.clientReferrerName)
      ? [{ type: task.clientReferrerType, name: task.clientReferrerName, id: task.clientReferrerId, notes: task.clientReferralNotes }]
      : []),
  ];
  // The legacy single referrer is often the same person as the first array entry.
  const referrers = allReferrers.filter((r, i) => allReferrers.findIndex(o =>
    (r.id != null && o.id != null && String(o.id) === String(r.id) && o.type === r.type) || (!!r.name && o.name === r.name)) === i);
  const assignments: any[] = Array.isArray(task.assignments) ? task.assignments : [];

  const issues: string[] = [];
  if (!primaryMobile) issues.push('رقم الهاتف غير متوفر');
  if (!detailedAddress) issues.push('العنوان التفصيلي غير متوفر');
  if (!occupation) issues.push('المهنة غير محددة');

  return (
    <>
      <TabAlert title="ملاحظات على بيانات الزبون" items={issues} />

      <SectionShell id="client-identity" title="هوية الزبون" subtitle="من هو الزبون وكيف وصل إلينا">
        <div className="flex flex-wrap items-center gap-4">
          <Avatar name={fullName} size="lg" />
          <div className="min-w-0 flex-1 space-y-2">
            <button type="button" onClick={() => task.clientId && onClientClick(task.clientId)}
              className="text-right text-xl font-black text-slate-800 hover:text-sky-700 hover:underline">
              {fullName}{nickname && <span className="font-semibold text-slate-500"> ({nickname})</span>}
            </button>
            <div className="flex flex-wrap items-center gap-1.5">
              {classMeta ? <Chip tone={classMeta.cls}>{classMeta.label}</Chip> : <Chip>بلا تصنيف</Chip>}
              {showRating && (
                <Chip tone={rating === 'Committed' ? 'bg-green-50 text-green-700 border-green-200' : 'bg-rose-50 text-rose-700 border-rose-200'}>
                  {labelOf(RATING_LABELS, rating)}
                </Chip>
              )}
              <Chip tone="bg-violet-50 text-violet-700 border-violet-200">المصدر: {sourceChannel ? labelOf(CHANNEL_LABELS, sourceChannel): '—'}</Chip>
              {assignments.length === 0 && task.branchName && <Chip icon={Home}>ملكية الفرع: {task.branchName}</Chip>}
            </div>
          </div>
          {primaryMobile && (
            <div className="flex items-center gap-2">
              <a href={`tel:${primaryMobile}`} className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-4 py-2 text-sm font-bold text-white hover:bg-sky-700">
                <Phone className="h-4 w-4" /> اتصال
              </a>
              {primaryHasWhatsApp && <a href={waUrl(primaryMobile)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-100">
                <MessageCircle className="h-4 w-4" /> واتساب
              </a>}
            </div>
          )}
        </div>
      </SectionShell>

      <SectionShell id="client-contacts" title="أرقام التواصل" subtitle="الرقم الرئيسي أولاً ثم بقية الأرقام">
        <ul className="space-y-2">
          {primaryMobile
            ? <NumberRow label="موبايل" number={primaryMobile} primary whatsapp={primaryHasWhatsApp} />
            : <li className="rounded-xl border border-dashed border-slate-200 p-3 text-sm font-bold text-slate-400">لا يوجد رقم رئيسي</li>}
          {contacts.map((c: any, i: number) => (
            <NumberRow key={c.id ?? i} label={c.label || 'رقم'} number={c.number} whatsapp={Boolean(c.hasWhatsApp)} inactive={c.status === 'inactive'} />
          ))}
        </ul>
      </SectionShell>

      <SectionShell id="client-address" title="العنوان" subtitle="عنوان الزبون المسجّل">
        <AddressBlock path={path} detailed={detailedAddress} lat={hasMap ? Number(gps.lat) : null} lng={hasMap ? Number(gps.lng) : null} mapTitle="موقع الزبون" />
      </SectionShell>

      <SectionShell id="client-personal" title="المعلومات الشخصية" subtitle="العمل والملاحظات">
        <div className="space-y-4">
          <FieldGrid>
            <Field label="المهنة" value={occupation ? <span className="inline-flex items-center gap-1"><Briefcase className="h-3.5 w-3.5 text-slate-400" />{occupation}</span> : null} />
            <Field label="مهنة الزوج/ة" value={spouseOccupation ? <span className="inline-flex items-center gap-1"><Briefcase className="h-3.5 w-3.5 text-slate-400" />{spouseOccupation}</span> : null} />
          </FieldGrid>
          <div>
            <div className="mb-1.5 flex items-center gap-1 text-[11px] font-bold text-slate-400"><StickyNote className="h-3.5 w-3.5" /> ملاحظات الزبون</div>
            {notes
              ? <p className="whitespace-pre-wrap rounded-xl border border-slate-100 bg-slate-50 p-3 text-sm leading-relaxed text-slate-700">{notes}</p>
              : <span className="text-slate-300">—</span>}
          </div>
        </div>
      </SectionShell>

      <SectionShell id="client-people" title="الوسطاء والمسؤول" subtitle="من عرّف بالزبون ومن يتابعه">
        <div className="grid gap-6 lg:grid-cols-2">
          <div>
            <div className="mb-2 flex items-center gap-1 text-[11px] font-bold text-slate-400"><Users2 className="h-3.5 w-3.5" /> الوسطاء</div>
            {referrers.length > 0 ? (
              <ul className="space-y-2">
                {referrers.map((r, i) => (
                  <li key={`${r.id ?? r.name ?? i}-${i}`} className="flex items-center gap-3 rounded-xl border border-slate-100 p-3">
                    <Avatar name={r.name || '؟'} size="sm" />
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-slate-800">{r.name || (r.id ? `#${r.id}` : 'غير معروف')}</div>
                      <div className="text-[11px] text-slate-500">{r.type ? labelOf(REFERRER_TYPE_LABELS, r.type): '—'}{r.notes ? ` · ${r.notes}` : ''}</div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : <div className="rounded-xl border border-dashed border-slate-200 p-3 text-sm font-bold text-slate-400">لا يوجد وسطاء مسجّلون</div>}
          </div>
          <div>
            <div className="mb-2 flex items-center gap-1 text-[11px] font-bold text-slate-400"><UserRound className="h-3.5 w-3.5" /> المسؤول</div>
            {assignments.length > 0 ? (
              <ul className="space-y-2">
                {assignments.map((a: any) => (
                  <li key={a.userId} className="flex items-center gap-3 rounded-xl border border-slate-100 p-3">
                    <Avatar name={a.userName} size="sm" />
                    <div>
                      <div className="text-sm font-bold text-slate-800">{a.userName}</div>
                      <div className="text-[11px] text-slate-500">{a.roleDisplayName || '—'}</div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : task.branchName ? (
              <div className="flex items-center gap-3 rounded-xl border border-slate-100 p-3">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-slate-500"><Home className="h-3.5 w-3.5" /></span>
                <div className="text-sm font-bold text-slate-700">ملكية الفرع: {task.branchName}</div>
              </div>
            ) : <span className="text-slate-300">—</span>}
          </div>
        </div>
      </SectionShell>
    </>
  );
}
