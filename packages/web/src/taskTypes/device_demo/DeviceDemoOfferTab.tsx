// «العروض المقدَّمة» — the device demo's own section (task-detail-page.md §2.3):
// a card per offer — device and offer type, the total in large type, the
// discount, the client's reply as a badge, and the closing state at the
// bottom. A rejected offer is faded.
import { discountPercentLabel, labelOf } from '@golden-crm/shared';
import { Link } from 'react-router-dom';
import { Monitor, ShoppingCart } from '../../components/ui/icons';
import { formatMoney } from '../../components/tasks/shared';
import type { TaskDetailData } from '../../components/tasks/types';
import { Chip, SectionEmpty } from '../../components/tasks/page/primitives';

const OFFER_TYPE_LABELS: Record<string, string> = { cash: 'كاش', installment: 'تقسيط' };
const CUSTOMER_RESPONSE: Record<string, { label: string; cls: string }> = {
  accepted: { label: 'تم البيع', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  rejected: { label: 'مرفوض', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  extension_requested: { label: 'طلب مهلة', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
};
const NO_CLOSING_REASON_LABELS: Record<string, string> = {
  '': 'بدون سبب',
  not_closed: 'لم يتم التسكير',
  follow_up: 'متابعة لاحقة',
  customer_busy: 'العميل مشغول',
  price_issue: 'سبب سعري',
  other: 'أخرى',
};

function responseMeta(value: string | null | undefined) {
  if (!value) return { label: 'بانتظار الرد', cls: 'bg-slate-50 text-slate-600 border-slate-200' };
  return CUSTOMER_RESPONSE[value] ?? { label: labelOf({}, value), cls: 'bg-slate-50 text-slate-600 border-slate-200' };
}

function closingMeta(offer: any): { label: string; detail: string; tone: string } {
  if (offer?.closedByEmployeeName || offer?.closedByEmployeeId) {
    return { label: 'مغلق', detail: `بواسطة ${offer.closedByEmployeeName ?? `موظف #${offer.closedByEmployeeId}`}`, tone: 'text-emerald-700' };
  }
  if (offer?.noClosingReason) {
    return { label: 'غير مغلق', detail: labelOf(NO_CLOSING_REASON_LABELS, offer.noClosingReason), tone: 'text-amber-700' };
  }
  return { label: 'بانتظار الإغلاق', detail: '—', tone: 'text-slate-500' };
}

export default function DeviceDemoOfferTab({ data }: { data: TaskDetailData }) {
  const { preOffers } = data;
  if (preOffers.length === 0) {
    return <SectionEmpty icon={ShoppingCart} title="لا توجد عروض مسجلة" description="تظهر هنا العروض المحددة عند إنشاء المهمة، مع رد الزبون عليها." />;
  }
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {preOffers.map((offer: any, i: number) => {
        const response = responseMeta(offer?.customerResponse);
        const closing = closingMeta(offer);
        const rejected = offer?.customerResponse === 'rejected';
        const discount = Number(offer?.discountPercentage || 0);
        return (
          <article key={offer.id ?? i} className={`flex flex-col rounded-xl border border-slate-200 bg-white shadow-sm ${rejected ? 'opacity-55' : ''}`}>
            <div className="flex items-start gap-3 p-4">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600"><Monitor className="h-5 w-5" /></span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-black text-slate-800">{offer?.deviceName || `جهاز #${offer?.deviceModelId ?? '—'}`}</div>
                <div className="text-xs text-slate-500">
                  {labelOf(OFFER_TYPE_LABELS, offer?.offerType) ?? '—'}
                  {offer?.quantity ? ` · الكمية ${offer.quantity}` : ''}
                  {offer?.offerType === 'installment' && offer?.installmentMonths ? ` · ${offer.installmentMonths} شهر` : ''}
                </div>
              </div>
              <Chip tone={response.cls}>{response.label}</Chip>
            </div>
            <div className="px-4 pb-4">
              <div className="text-[11px] font-bold text-slate-400">الإجمالي</div>
              <div className="text-2xl font-black text-slate-800">{formatMoney(offer?.totalAmount, offer?.currency)}</div>
              <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-500">
                <span>الحسم: {discount > 0 ? <span className="font-bold text-rose-600">{discountPercentLabel(discount)}</span> : '—'}</span>
                {offer?.offerType === 'installment' && <span>الدفعة الأولى: {formatMoney(offer?.firstPaymentAmount, offer?.currency)}</span>}
              </div>
            </div>
            <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-2.5 text-xs">
              <span className={`font-bold ${closing.tone}`}>{closing.label}<span className="font-normal text-slate-500"> · {closing.detail}</span></span>
              {offer?.contractId && (
                <Link to={`/contracts/${offer.contractId}`} className="font-bold text-sky-600 hover:underline">العقد #{offer.contractId}</Link>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
