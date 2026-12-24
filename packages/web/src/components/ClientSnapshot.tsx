import { useState } from 'react';
import { Phone, MessageCircle, MapPin, FileText, Users } from './ui/icons';
import { buildMapsEmbedUrl, buildMapsUrl } from '../utils/addressUtils';
import ClientAvatar from './ClientAvatar';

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
// ============================================================
// ClientSnapshot — Standard (Level 2)
// ============================================================
// Canonical "lb of the project" customer card for tasks/visits per
//   docs/constitution/components/client-snapshot.md → المستوى الثاني.
// Consumes the `clientSnapshot` object built by GET /api/field-visits/:id.
// ============================================================

interface GeoUnit { id: number; name: string; level: number; }
interface ContactEntry {
    id?: string; label?: string; number?: string; type?: string;
    isPrimary?: boolean; hasWhatsApp?: boolean; status?: string;
}
export interface ClientSnapshotData {
  id?: number;
  ownerLabel?: string;
  deviceCount?: number;
  referralCount?: number;
  hasDebt?: boolean;
  waterSource?: string | null;
    gender?: 'male' | 'female' | null;
    dataQuality?: string | null;
    firstName?: string | null;
    fatherName?: string | null;
    lastName?: string | null;
    nickname?: string | null;
    fullName?: string | null;
    classification?: string | null;
    primaryMobile?: string | null;
    contacts?: ContactEntry[];
    address?: {
        governorate?: string | null;
        district?: string | null;
        subArea?: string | null;
        neighborhood?: string | null;
        detailedAddress?: string | null;
        gps?: { lat?: number; lng?: number } | null;
        geoPath?: GeoUnit[];
    };
    occupation?: string | null;
    spouseOccupation?: string | null;
    committed?: string | null;
  referrers?: Array<{ type?: string | null; name?: string | null; source?: string | null }>;
    referrersCount?: number;
    notes?: string | null;
    sourceChannel?: string | null;
    ownership?: {
        assignees?: Array<{ userName: string; roleDisplay?: string | null }>;
        branchName?: string | null;
    };
}

// classification badge (LEAD / OP / FOP) — empty renders nothing
const CLASSIFICATION_BADGE: Record<string, string> = {
    LEAD: 'bg-slate-100 text-slate-600 border border-slate-200',
    OP: 'bg-blue-50 text-blue-700 border border-blue-200',
    FOP: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
};

const NA = 'غير محدد';

export default function ClientSnapshot({ data }: { data: ClientSnapshotData }) {
    const name = [data.firstName, data.fatherName, data.lastName].filter(Boolean).join(' ')
        || data.fullName || '—';
    const classification = (data.classification ?? '').toUpperCase();
    const badgeCls = CLASSIFICATION_BADGE[classification];
    const addr = data.address ?? {};
    const hierarchy = (addr.geoPath?.length
        ? addr.geoPath.map((g) => g.name)
        : [addr.governorate, addr.district, addr.subArea, addr.neighborhood]
    ).filter(Boolean) as string[];
    const gps = addr.gps;
  const [copyState, setCopyState] = useState('');
  const point = typeof gps?.lat === 'number' && typeof gps.lng === 'number' ? { lat: gps.lat, lng: gps.lng } : null;
  const map = buildMapsEmbedUrl(point);
  const primary = data.primaryMobile || data.contacts?.find(p => p.isPrimary)?.number;
  const digits = (s?: string) => String(s ?? '').replace(/[٠-٩]/g, c => String(c.charCodeAt(0)-1632)).replace(/[^0-9+]/g, '');
  const phones = (data.contacts ?? []).filter(p => digits(p?.number));
  const main = phones.find(p => digits(p.number) === digits(primary));
  const numbers = digits(primary) ? [{...main, number: primary, isPrimary: true}, ...phones.filter(p => digits(p.number) !== digits(primary))] : phones;
  const quality: Record<string,string> = { correct:'صحيحة', incorrect:'غير صحيحة', needs_edit:'بحاجة لتعديل', Complete:'كاملة', Partial:'جزئية', Minimal:'محدودة' };
  const rating = data.committed === 'Committed' ? 'ملتزم' : data.committed === 'NotCommitted' ? 'غير ملتزم' : NA;
  const stats = [
    ['الأجهزة بكل الفروع', data.deviceCount ?? '—'],
    ['أسماء رشّحها', data.referralCount ?? '—'],
    ['الذمم المالية', data.hasDebt == null ? '—' : data.hasDebt ? 'عليه ذمم مالية' : 'لا توجد ذمم مالية'],
    ['الالتزام', rating],
    ['الملكية الحالية', data.ownerLabel || data.ownership?.assignees?.map(a => a.userName).join('، ') || NA],
  ];
  const fields = [
    [data.gender === 'female' ? 'مهنة الزبونة' : 'مهنة الزبون', data.occupation],
    [data.gender === 'female' ? 'مهنة الزوج' : data.gender === 'male' ? 'مهنة الزوجة' : 'مهنة الزوج/الزوجة', data.spouseOccupation],
    ['مصدر المياه', data.waterSource],
  ];
  const panel = 'rounded-2xl border border-slate-200 p-4 min-w-0';
  const heading = 'mb-3 flex items-center gap-2 font-bold text-slate-800';
  return (
    <section dir="rtl" aria-label="معلومات الزبون" className="min-w-0 space-y-4 rounded-3xl border border-slate-200 bg-white p-3 text-sm text-slate-700 shadow-sm sm:p-5 [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center gap-3">
        <ClientAvatar gender={data.gender} dataQuality={data.dataQuality === 'correct' || data.dataQuality === 'incorrect' || data.dataQuality === 'needs_edit' ? data.dataQuality : null} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-lg font-black text-slate-900">{name} {data.nickname && <small className="text-slate-500">({data.nickname})</small>}</h3>
            {classification && <span className={'rounded-lg px-2 py-0.5 text-xs font-bold '+badgeCls}>{classification}</span>}
          </div>
          <div className="mt-1 flex flex-wrap gap-x-4 text-xs text-slate-500">
            {data.id && <span>رقم الزبون <b dir="ltr">{data.id}</b></span>}
            <span>فرع التسجيل <b>{data.ownership?.branchName || NA}</b></span>
          </div>
        </div>
        <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold">صحة البيانات · {quality[data.dataQuality ?? ''] || NA}</span>
      </header>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
        {stats.map(([label,value],i) => <div key={label} className={'rounded-xl p-3 '+(i===2 && data.hasDebt != null ? data.hasDebt ? 'bg-amber-50 text-amber-800' : 'bg-emerald-50 text-emerald-800' : 'bg-slate-50')}>
          <dt className="text-xs">{label}</dt><dd className="mt-1 font-extrabold">{value}</dd>
        </div>)}
      </dl>
      <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))]">
        <div className={panel}>
          <h4 className={heading}><Phone size={16}/>أرقام التواصل · {numbers.length}</h4>
          {numbers.map((p,i) => {
            const number = digits(p.number);
            const inactive = p.status === 'inactive';
            return <div key={i} className="flex flex-wrap items-center gap-2 border-t border-slate-100 py-2">
              <span className="text-xs text-slate-500">{i===0 && primary ? 'رئيسي' : p.label || 'هاتف'}</span>
              <b dir="ltr" className="me-auto">{number}</b>
              {inactive ? <small>غير فعّال</small> : <>
                <a aria-label={'اتصال '+number} href={'tel:'+number} className="p-1 text-blue-700"><Phone size={16}/></a>
                {p.hasWhatsApp && <a aria-label={'واتساب '+number} href={'https://wa.me/'+number.replace(/^00|^\+/,'').replace(/^0/,'963')} target="_blank" rel="noreferrer" className="p-1 text-green-700"><MessageCircle size={17}/></a>}
              </>}
              <button type="button" className="rounded-lg bg-slate-100 px-2 py-1 text-xs" onClick={async () => {
                try { await navigator.clipboard.writeText(number); setCopyState('تم نسخ '+number); }
                catch { setCopyState('تعذّر النسخ'); }
              }}>نسخ</button>
            </div>;
          })}
          {!numbers.length && NA}<small role="status">{copyState}</small>
        </div>
        <div className={panel}>
          <h4 className={heading}><MapPin size={16}/>عنوان السكن</h4>
          <p className="font-semibold">{hierarchy.join(' ‹ ') || NA}</p>
          <p className="mt-1 text-slate-500">{addr.detailedAddress}</p>
          {map && point && <>
            <iframe title="موقع السكن" loading="lazy" referrerPolicy="no-referrer" src={map} className="my-2 h-32 w-full rounded-xl border-0"/>
            <a href={buildMapsUrl(point) ?? undefined} target="_blank" rel="noreferrer" className="text-xs font-bold text-blue-700">تكبير الخريطة</a>
          </>}
        </div>
      </div>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3 px-1">
        {fields.map(([label,value]) => <div key={label}><dt className="text-xs text-slate-500">{label}</dt><dd className="font-bold">{value || NA}</dd></div>)}
      </dl>
      <div className={panel}>
        <h4 className={heading}><Users size={16}/>الوسطاء · {data.referrers?.length ?? 0}</h4>
        {!!data.referrers?.length && <table className="w-full table-fixed text-start text-xs">
          <thead className="bg-slate-50"><tr>{['اسم الوسيط','النوع','مصدر الوسيط'].map(title => <th className="p-2 text-start" key={title}>{title}</th>)}</tr></thead>
          <tbody>{data.referrers.map((r,i) => <tr key={i} className="border-t border-slate-100">
            <td className="p-2 font-bold">{r.name || NA}</td><td className="p-2">{REFERRER_TYPE_LABELS[r.type ?? ""] || (r.type ? 'وسيط غير محدد' : NA)}</td><td className="p-2">{CHANNEL_LABELS[r.source ?? ""] || (r.source ? 'مصدر غير محدد' : NA)}</td>
          </tr>)}</tbody>
        </table>}
      </div>
      <div className="rounded-2xl bg-amber-50/60 p-4"><h4 className={heading}><FileText size={16}/>الملاحظات</h4>
        <p className="whitespace-pre-wrap leading-6">{data.notes || 'لا توجد ملاحظات'}</p>
      </div>
    </section>
  );
}
