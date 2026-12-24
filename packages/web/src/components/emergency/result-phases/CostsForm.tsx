import { countOpenFaults, labelOf } from '@golden-crm/shared';
import { useEffect, useState } from 'react';
import {
  AlertCircle, ArrowRight, CheckCircle2, Loader2, Plus, Save,
} from '../../ui/icons';
import { api, type EmergencyResultContext } from '../../../lib/api';
import { writeErrorMessage } from '../../../lib/uiErrors';
import DateField from '../../ui/DateField';
import { useSystemListItems } from '../../../hooks/useSystemListItems';
import PaymentEntriesList, { type PaymentEntry, newEntry } from '../PaymentEntriesList';
import InstallmentsSchedule, { type Installment } from '../InstallmentsSchedule';
import { useCurrentUsdRate } from '../../../hooks/useCurrentUsdRate';
import Select from '../../ui/Select';
import Card from '../../ui/Card';
import Badge from '../../ui/Badge';

const inp = "w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:border-rose-400 focus:ring-2 focus:ring-rose-400/20 bg-white";
const sel = `${inp} appearance-none cursor-pointer`;

// ── Decisions ─────────────────────────────────────────────────────────────────

const DECISIONS = [
  { value: 'resolved',      label: 'تمت المعالجة',  description: 'المشكلة حُلّت بالكامل',    cls: 'border-emerald-400 bg-emerald-500', reasonKey: 'emergency_resolved_reason' },
  { value: 'unresolved',    label: 'لم تُحل',        description: 'تعذّر حلّ المشكلة',          cls: 'border-red-400 bg-red-500',        reasonKey: 'emergency_unresolved_reason' },
  { value: 'needs_followup',label: 'تحتاج متابعة',  description: 'تحتاج إجراء متابعة لاحق',    cls: 'border-violet-400 bg-violet-500',  reasonKey: 'emergency_followup_reason' },
  { value: 'cancelled',     label: 'ملغاة',           description: 'رفض الخدمة نهائياً',        cls: 'border-slate-400 bg-slate-500',    reasonKey: 'emergency_cancelled_reason' },
] as const;

const PERIODIC_DECISIONS = [
  { value: 'performed',             label: 'نُفذت',         description: 'تم تنفيذ الصيانة الدورية بالكامل', cls: 'border-emerald-400 bg-emerald-500' },
  { value: 'partially_performed',   label: 'نُفذت جزئياً',  description: 'بقي جزء جوهري غير منفذ',           cls: 'border-amber-400 bg-amber-500', reasonKey: 'periodic_partially_performed_reason' },
  { value: 'not_performed',         label: 'لم تُنفذ',       description: 'تمت الزيارة دون تنفيذ الصيانة',     cls: 'border-red-400 bg-red-500', reasonKey: 'periodic_not_performed_reason' },
] as const;

type DecisionOption = (typeof DECISIONS[number] | typeof PERIODIC_DECISIONS[number]) & { reasonKey?: string };
type DecisionValue = typeof DECISIONS[number]['value'] | typeof PERIODIC_DECISIONS[number]['value'];
type MaintenanceKind = 'emergency' | 'periodic';

// Values open_tasks.priority accepts (high / medium / low); the old Critical /
// High / Normal values broke the follow-up task insert.
const PRIORITY_META = [
  { value: 'high',   label: 'عالية',   cls: 'border-red-300 bg-red-50 text-red-700' },
  { value: 'medium', label: 'متوسطة', cls: 'border-amber-300 bg-amber-50 text-amber-700' },
  { value: 'low',    label: 'منخفضة', cls: 'border-slate-200 bg-slate-50 text-slate-600' },
];

function normalizeFollowUpPriority(value: unknown): string {
  const p = String(value ?? '').toLowerCase();
  return p === 'medium' || p === 'normal' ? 'medium' : p === 'low' ? 'low' : 'high';
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-2.5">{children}</p>;
}

// ── Component ─────────────────────────────────────────────────────────────────

interface Props {
  employeeClosers: { id: number; name: string }[];
  taskId: number;
  resultContext: EmergencyResultContext | null;
  initialData?: any;
  readOnly?: boolean;
  onSaved: () => void;
  onBack?: () => void;
  maintenanceKind?: MaintenanceKind;
  // Phase 6c.2 — new-path props. When sourceServiceRequestId is set,
  // the manual DECISIONS picker is replaced by a readonly derived_outcome
  // badge and finalDecision is auto-mapped to a legacy CHECK value.
  sourceServiceRequestId?: number | null;
  derivedOutcome?: { outcome: string; counts: Record<string, number>; total: number } | null;
  periodicAttachmentCandidate?: {
    taskId: number;
    dueDate: string;
    daysUntilDue: number;
    attachWindowDays: number;
  } | null;
  installedDeviceId?: number | null;
  /** Active service agreement covering this periodic visit — visit fees are zero. */
  serviceAgreementCoverage?: { id: number; agreementNumber: string | null; endDate: string | null } | null;
  directWorkshopRetrieval?: {
    disconnectionTaskId: number;
    retrievalTaskId: number;
    waterDisconnected?: boolean;
    electricityDisconnected?: boolean;
    accessoriesRemoved?: boolean;
    customerAcknowledged?: boolean;
  } | null;
}

/** Maps the §٠.١٩.ح derived outcome to one of the 4 legacy
 *  emergency_result_costs.final_decision CHECK values. The new wizard
 *  is meant to surface the richer outcome label; the legacy DB write
 *  still needs a 4-value enum. */
const DERIVED_TO_LEGACY: Record<string, DecisionValue> = {
  fully_resolved: 'resolved',
  partially_resolved: 'resolved',
  all_deferred: 'needs_followup',
  partially_unresolvable: 'unresolved',
  fully_unresolvable: 'unresolved',
  all_cancelled: 'cancelled',
  mixed: 'needs_followup',
  no_problems: 'resolved',
};

export const DERIVED_LABELS: Record<string, string> = {
  fully_resolved: 'محلولة بالكامل',
  partially_resolved: 'محلولة جزئياً',
  all_deferred: 'كل الأعطال مُؤجَّلة',
  partially_unresolvable: 'بعض الأعطال غير قابلة',
  fully_unresolvable: 'كل الأعطال غير قابلة',
  all_cancelled: 'كل الأعطال مُلغاة',
  mixed: 'حالة مَختلطة',
  no_problems: 'لا توجد أعطال',
};

const DERIVED_COLORS: Record<string, string> = {
  fully_resolved: 'border-emerald-400 bg-emerald-500 text-white',
  partially_resolved: 'border-amber-400 bg-amber-500 text-white',
  all_deferred: 'border-yellow-400 bg-yellow-500 text-white',
  partially_unresolvable: 'border-orange-400 bg-orange-500 text-white',
  fully_unresolvable: 'border-red-400 bg-red-500 text-white',
  all_cancelled: 'border-slate-400 bg-slate-500 text-white',
  mixed: 'border-violet-400 bg-violet-500 text-white',
  no_problems: 'border-slate-300 bg-slate-300 text-slate-700',
};

export default function CostsForm({
  taskId,
  resultContext,
  initialData,
  employeeClosers,
  readOnly = false,
  onSaved,
  onBack,
  maintenanceKind = 'emergency',
  sourceServiceRequestId = null,
  derivedOutcome = null,
  periodicAttachmentCandidate = null,
  installedDeviceId = null,
  serviceAgreementCoverage = null,
  directWorkshopRetrieval = null,
}: Props) {
  const isNewPath = sourceServiceRequestId != null;
  const isPeriodic = maintenanceKind === 'periodic';
  // The agreement fee pays for periodic visits; the server zeroes them too.
  const visitFeesCovered = isPeriodic && serviceAgreementCoverage != null;
  const decisionOptions: DecisionOption[] = isPeriodic ? [...PERIODIC_DECISIONS] : [...DECISIONS];

  // ── Decision ───────────────────────────────────────────────────────────────
  const [finalDecision, setFinalDecision]       = useState<DecisionValue | ''>(initialData?.finalDecision ?? '');
  const [decisionReasonId, setDecisionReasonId] = useState(initialData?.decisionReasonId ? String(initialData.decisionReasonId) : '');
  const [followUpPriority, setFollowUpPriority] = useState(normalizeFollowUpPriority(initialData?.followUpPriority));
  const [followUpExpectedDate, setFollowUpExpectedDate] = useState(initialData?.followUpExpectedDate ?? '');
  const [operationRestored, setOperationRestored] = useState(false);
  useEffect(() => setOperationRestored(false), [installedDeviceId, finalDecision]);
  const [closingNotes, setClosingNotes]         = useState(initialData?.closingNotes ?? '');
  const [coverPeriodic, setCoverPeriodic]       = useState(false);
  const directRetrievalRecorded = directWorkshopRetrieval != null;
  const [retrieveToWorkshop, setRetrieveToWorkshop] = useState(directRetrievalRecorded);
  const [waterDisconnected, setWaterDisconnected] = useState(directWorkshopRetrieval?.waterDisconnected === true);
  const [electricityDisconnected, setElectricityDisconnected] = useState(directWorkshopRetrieval?.electricityDisconnected === true);
  const [accessoriesRemoved, setAccessoriesRemoved] = useState(directWorkshopRetrieval?.accessoriesRemoved === true);
  const [retrievalCustomerAcknowledged, setRetrievalCustomerAcknowledged] = useState(directWorkshopRetrieval?.customerAcknowledged === true);

  // ── Costs breakdown ────────────────────────────────────────────────────────
  const [transportFee, setTransportFee]         = useState(String(initialData?.transportFee ?? ''));
  const [assemblyFee, setAssemblyFee]           = useState(String(initialData?.assemblyFee ?? ''));
  const [discountPct, setDiscountPct]           = useState(String(initialData?.discountPercentage ?? ''));
  const [discountReasonText,setDiscountReasonText]=useState("");
  const [discountReasonId, setDiscountReasonId] = useState(initialData?.discountReasonId ? String(initialData.discountReasonId) : '');
  const [partsCostTotal, setPartsCostTotal]     = useState(0);

  // ── Payment type ───────────────────────────────────────────────────────────
  const [paymentType, setPaymentType]           = useState(initialData?.paymentType ?? '');
  const [hasFirstPayment, setHasFirstPayment]   = useState(initialData?.hasFirstPayment ?? false);

  // ── Payment entries (cash OR first-payment portion) ───────────────────────
  const [paymentEntries, setPaymentEntries]     = useState<PaymentEntry[]>([newEntry()]);

  // ── Installments ──────────────────────────────────────────────────────────
  const [installments, setInstallments]         = useState<Installment[]>([]);
  const [installmentsConfirmed, setInstallmentsConfirmed] = useState(false);
  const [confirmedDraft, setConfirmedDraft] = useState<string | null>(null);
  // USD link (migr 495): central rate of the day — USD cash is priced at it and
  // the deferred schedule is fixed in USD when confirmed.
  const { rate: usdRate, usdLinkEnabled } = useCurrentUsdRate();
  const [usdRateSnapshot, setUsdRateSnapshot] = useState<number | null>(null);

  // ── Employee ───────────────────────────────────────────────────────────────
  const [closingEmployeeId, setClosingEmployeeId] = useState(initialData?.closingEmployeeId ? String(initialData.closingEmployeeId) : '');
  const [invoiceNotes, setInvoiceNotes]           = useState(initialData?.invoiceNotes ?? '');

  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState('');
  const [saved, setSaved]   = useState(false);
  const isFollowupDecision = finalDecision === 'needs_followup'
    || finalDecision === 'partially_performed'
    || finalDecision === 'not_performed';
  const requiresDecisionReason = finalDecision === 'partially_performed'
    || finalDecision === 'not_performed';

  // The server refuses "done" while a fault is open; say so before the choice is made.
  const openFaults = readOnly ? 0 : countOpenFaults(derivedOutcome?.counts ?? {});
  const doneBlocked = (value: DecisionValue) => openFaults > 0 && (value === 'resolved' || value === 'performed');

  const activeDecision  = decisionOptions.find(d => d.value === finalDecision);
  const decisionReasons = useSystemListItems(activeDecision?.reasonKey ?? '');
  const discountReasons = useSystemListItems('discount_reason');

  // ── Load on mount ──────────────────────────────────────────────────────────
  useEffect(() => {
    if(!readOnly) setPartsCostTotal((resultContext?.draft?.parts??[]).reduce((sum:number,p:any)=>sum+(['replaced','delivered_to_customer_stock'].includes(p.executionStatus)?p.unitPrice*p.quantity:0),0));
    else     api.emergencyResult.getParts(taskId)
      .then(parts => setPartsCostTotal(parts.reduce((s: number, p: any) => {
        const status = p.executionStatus ?? (p.placementState === 'customer_stock' ? 'delivered_to_customer_stock' : 'replaced');
        return status === 'replaced' || status === 'delivered_to_customer_stock'
          ? s + Number(p.lineTotal ?? 0)
          : s;
      }, 0)))
      .catch(() => {});
    if (initialData) {
      api.emergencyResult.getPaymentEntries(taskId)
        .then(entries => { if (entries.length) setPaymentEntries(entries.map((e: any) => ({ ...e, _key: String(e.id), amountValue: String(e.amountValue ?? ''), exchangeRate: String(e.exchangeRate ?? ''), transferCompanyId: e.transferCompanyId ? String(e.transferCompanyId) : '' }))); })
        .catch(() => {});
      api.emergencyResult.getInstallments(taskId)
        .then(data => {
          if (data.installments?.length) {
            setInstallments(data.installments.map((i: any) => ({ ...i, amountSyp: String(i.amountSyp), amountUsdFixed: i.amountUsd ?? null })));
            setUsdRateSnapshot((data as any).usdRateSnapshot ?? null);
            setInstallmentsConfirmed(data.confirmed);
            setHasFirstPayment(data.hasFirstPayment);
          }
        })
        .catch(() => {});
    }
  }, [taskId]);

  // Reset incompatible saved selections if the same component is reused for another maintenance kind.
  useEffect(() => {
    if (finalDecision && !decisionOptions.some(d => d.value === finalDecision)) {
      setFinalDecision('');
      setDecisionReasonId('');
    }
  }, [maintenanceKind]);

  // Phase 6c.2 — On the new path, auto-map derivedOutcome to a legacy
  // final_decision value so the existing save logic + CHECK constraint
  // stay happy. Re-runs whenever the outcome changes.
  useEffect(() => {
    if (isNewPath && !isPeriodic && derivedOutcome) {
      const mapped = DERIVED_TO_LEGACY[derivedOutcome.outcome] ?? 'resolved';
      setFinalDecision(mapped);
    }
  }, [isNewPath, isPeriodic, derivedOutcome?.outcome]);

  useEffect(() => {
    if (finalDecision !== 'unresolved' && !directRetrievalRecorded) {
      setRetrieveToWorkshop(false);
      setWaterDisconnected(false);
      setElectricityDisconnected(false);
      setAccessoriesRemoved(false);
      setRetrievalCustomerAcknowledged(false);
    }
  }, [finalDecision, directRetrievalRecorded]);

  // ── Calculations ───────────────────────────────────────────────────────────
  const transport  = visitFeesCovered ? 0 : Number(transportFee) || 0;
  const assembly   = visitFeesCovered ? 0 : Number(assemblyFee)  || 0;
  const discPctNum = Number(discountPct)  || 0;
  const subtotal   = partsCostTotal + transport + assembly;
  // Each approved attempt may have a different discount.
  const grandTotal = readOnly && initialData?.totalCost != null
    ? Number(initialData.totalCost)
    : subtotal - Math.round(subtotal * discPctNum / 100);
  const discAmt = Math.max(0, subtotal - grandTotal);

  const entrySyp = (e: PaymentEntry) => {
    const v = Number(e.amountValue) || 0;
    if (e.method === 'barter') return v;
    // USD cash counts at the central rate of the day (the server re-applies it).
    return e.currency === 'usd' ? Math.round(v * (usdRate || 0)) : v;
  };
  const totalFirstPaymentSyp = paymentType === 'installment' && hasFirstPayment
    ? paymentEntries.reduce((s, e) => s + entrySyp(e), 0)
    : paymentType === 'cash'
      ? paymentEntries.reduce((s, e) => s + entrySyp(e), 0)
      : 0;
  const installableAmount = grandTotal - (paymentType === 'installment' ? totalFirstPaymentSyp : 0);

  const confirmationContext = JSON.stringify([paymentType, grandTotal, totalFirstPaymentSyp, usdLinkEnabled, usdLinkEnabled ? usdRate : null]);
  const needsDraftConfirmation = paymentType === 'installment' && installableAmount > 0 && !installmentsConfirmed;
  const draftConfirmed = confirmedDraft === confirmationContext;
  useEffect(() => { setConfirmedDraft(null); }, [confirmationContext]);

  // ── Shared save logic ────────────────────────
  const [refuseRemainder,setRefuse]=useState(false);
  const [laterDate,setLaterDate]=useState('');
  const [singleDue,setSingleDue]=useState(false);
  const remaining=Math.max(0,grandTotal-totalFirstPaymentSyp);
  const defer=paymentType==='cash'&&remaining>0&&singleDue;
  const follows=['needs_followup','unresolved','partially_performed','not_performed'].includes(finalDecision);
  const saveCostsAndEntries = async () => {
    if (!resultContext) {
      throw new Error('يجب فتح نتيجة الصيانة من داخل الزيارة المرتبطة');
    }
    const costs = { discountReasonText,refuseRemainder:follows&&refuseRemainder,
      finalDecision,
      operationRestored: operationRestored && finalDecision === 'resolved',
      closingNotes:        closingNotes.trim() || null,
      partsCost:           partsCostTotal,
      transportFee:        transport,
      assemblyFee:         assembly,
      discountPercentage:  discPctNum,
      discountReasonId:    discountReasonId ? Number(discountReasonId) : null,
      invoiceNotes:        invoiceNotes.trim() || null,
      decisionReasonId:    decisionReasonId ? Number(decisionReasonId) : null,
      followUpPriority:    follows ? followUpPriority : null,
      followUpExpectedDate: follows && followUpExpectedDate ? followUpExpectedDate : null,
      paymentType:         defer?'installment':paymentType || null,
      hasFirstPayment:     paymentType === 'installment' ? hasFirstPayment : null,
      closingEmployeeId:   closingEmployeeId ? Number(closingEmployeeId) : null,
      coveredPeriodicTaskId: !isPeriodic && coverPeriodic && periodicAttachmentCandidate
        ? periodicAttachmentCandidate.taskId
        : null,
      directWorkshopRetrieval: !isPeriodic && retrieveToWorkshop ? {
        requested: true,
        waterDisconnected,
        electricityDisconnected,
        accessoriesRemoved,
        customerAcknowledged: retrievalCustomerAcknowledged,
      } : null,
    };
    const entries = paymentType==='installment'&&!hasFirstPayment?[]:paymentEntries.filter(e=>e.method&&Number(e.amountValue)>0);
    await api.emergencyResult.approve(taskId,{...resultContext.draft,costs,entries,installments:defer?[{amountSyp:remaining,dueDate:laterDate}]:paymentType==='installment'&&(installmentsConfirmed||needsDraftConfirmation)?installments:[]},resultContext);
  };

  // ── Save (with onSaved trigger) ───────────────────────────────────────────
  const handleSave = async () => {
    if (!employeeClosers.some(e => String(e.id) === closingEmployeeId)) {
      setError('اختر موظف التسكير لاعتماد النتيجة');
      return;
    }
    if (!finalDecision) { setError('يجب تحديد القرار النهائي'); return; }
    if (needsDraftConfirmation && !draftConfirmed) { setError('يجب تأكيد جدول الأقساط قبل اعتماد النتيجة'); return; }
    if (requiresDecisionReason && !decisionReasonId) { setError('يجب تحديد سبب القرار'); return; }
    if (retrieveToWorkshop && !waterDisconnected && !electricityDisconnected && !accessoriesRemoved) {
      setError('يجب توثيق إجراء فك واحد على الأقل قبل سحب الجهاز إلى الورشة'); return;
    }
    if (retrieveToWorkshop && !retrievalCustomerAcknowledged) {
      setError('تأكيد الزبون مطلوب عند سحب الجهاز إلى الورشة'); return;
    }
    setSaving(true); setError('');
    try {
      await saveCostsAndEntries();
    } catch (error) {
      setError(writeErrorMessage(error, 'تعذّر اعتماد نتيجة الصيانة.', 'تعذّر التأكد من اعتماد النتيجة. تحقق من حالة المهمة قبل إعادة المحاولة'));
      return;
    } finally { setSaving(false); }
    setSaved(true);
    onSaved();
  };

  const handleSaveInstallments = async (rows: Installment[]) => {
    if (!resultContext) throw new Error('يجب فتح نتيجة الصيانة من داخل الزيارة المرتبطة');
    setInstallments(rows);
    setConfirmedDraft(null);
  };

  const handleConfirmInstallments = async (rows: Installment[]) => {
    if (!resultContext) throw new Error('يجب فتح نتيجة الصيانة من داخل الزيارة المرتبطة');
    setInstallments(rows);
    setConfirmedDraft(confirmationContext);
    setError('');
  };

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <Card padding="none" className="overflow-hidden" dir="rtl">
      <div className="px-5 py-3.5 border-b border-slate-100 bg-rose-50/50 flex items-center justify-between">
        <h3 className="font-bold text-slate-800 text-base">تكاليف الصيانة والقرار النهائي</h3>
        {((readOnly && initialData) || saved) && (
          <Badge variant="success" size="sm">{saved ? 'تم اعتماد نتيجة الصيانة بنجاح' : 'نتيجة معتمدة'}</Badge>
        )}
      </div>

      <div className="p-5 space-y-5">

        {/* ══ القرار النهائي ══ */}
        {isNewPath && !isPeriodic ? (
          // Phase 6c.2 — readonly derived_outcome badge (§٠.١٩.ح).
          // The user no longer picks one of the 4 manual DECISIONS; the
          // result is computed from the problems list. The legacy
          // finalDecision is auto-mapped for the DB write below.
          <div>
            <SectionLabel>النتيجة المُحسوبة (من لائحة الأعطال)</SectionLabel>
            {derivedOutcome ? (
              <div className={`rounded-xl border-2 px-4 py-3 flex items-center justify-between ${DERIVED_COLORS[derivedOutcome.outcome] ?? 'border-slate-200 bg-slate-100 text-slate-600'}`}>
                <div>
                  <div className="text-sm font-black">
                    {labelOf(DERIVED_LABELS, derivedOutcome.outcome)}
                  </div>
                  <div className="text-xs opacity-80 mt-0.5">
                    {Object.entries(derivedOutcome.counts).map(([k, n]) => `${k}: ${n}`).join(' • ') || '—'}
                  </div>
                </div>
                <CheckCircle2 className="h-6 w-6 opacity-90" />
              </div>
            ) : (
              <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded p-3">
                لا توجد أعطال على هذه المهمة بعد.
              </div>
            )}
            <p className="text-xs text-slate-500 mt-2">
              النتيجة محسوبة آلياً من لائحة الأعطال (§٠.١٩.ح). لا يَتمّ اختيار قرار يدوي على المَسار الجديد.
            </p>
          </div>
        ) : (
          <div>
            <SectionLabel>القرار النهائي <span className="text-red-500 normal-case">*</span></SectionLabel>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {decisionOptions.map(d => (
                <button key={d.value} type="button" disabled={readOnly || doneBlocked(d.value)}
                  onClick={() => { setFinalDecision(d.value); setDecisionReasonId(''); }}
                  className={`flex flex-col items-center gap-1.5 px-3 py-3 rounded-xl border-2 text-xs font-bold transition-all ${doneBlocked(d.value) ? 'opacity-50 cursor-not-allowed ' : ''}${
                    finalDecision === d.value ? `${d.cls} text-white` : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                  }`}>
                  {finalDecision === d.value && <CheckCircle2 className="h-4 w-4" />}
                  <span>{d.label}</span>
                  <span className={`text-xs font-normal ${finalDecision === d.value ? 'opacity-75' : 'text-slate-400'}`}>{d.description}</span>
                </button>
              ))}
            </div>
            {openFaults > 0 && (
              <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">
                عدد الأعطال غير المحلولة: {openFaults}، لذلك لا يمكن اختيار «{isPeriodic ? 'نُفذت' : 'تمت المعالجة'}».
                اختر «{isPeriodic ? 'نُفذت جزئياً' : 'تحتاج متابعة'}» وحدد موعد المتابعة، أو سجّل أن الزبون رفض المتبقي نهائياً.
              </p>
            )}
          </div>
        )}

        {/* ══ سبب القرار ══ */}
        {!isPeriodic && periodicAttachmentCandidate && (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={coverPeriodic}
                disabled={readOnly}
                onChange={(e) => setCoverPeriodic(e.target.checked)}
                className="mt-1 h-4 w-4 rounded border-emerald-300 text-emerald-600 focus:ring-emerald-500"
              />
              <span className="text-sm text-emerald-900">
                <span className="block font-black">أُنجزت الدورية المستحقة ضمن هذه الطارئة</span>
                <span className="mt-1 block text-xs text-emerald-800">
                  الدورية #{periodicAttachmentCandidate.taskId}، تاريخها {periodicAttachmentCandidate.dueDate}،
                  الفارق {periodicAttachmentCandidate.daysUntilDue} يوم ضمن نافذة {periodicAttachmentCandidate.attachWindowDays} يوم.
                </span>
              </span>
            </label>
          </div>
        )}

        {finalDecision && activeDecision?.reasonKey && (
          <div className="space-y-1">
            <label className="block text-xs font-bold text-slate-600">
              سبب {activeDecision?.label}
              {requiresDecisionReason
                ? <span className="text-red-500 normal-case"> *</span>
                : <span className="font-normal text-slate-400"> (اختياري)</span>}
            </label>
            <Select
              value={decisionReasonId}
              onChange={setDecisionReasonId}
              disabled={readOnly || decisionReasons.loading}
              placeholder="— اختر السبب —"
              ariaLabel="سبب القرار"
              className="w-full"
              options={decisionReasons.items.map(r => ({ value: String(r.id), label: r.value }))}
            />
          </div>
        )}

        {/* ══ needs_followup — hidden on new path (no cascade per V-R007) ══ */}
        {!isPeriodic && installedDeviceId && finalDecision === 'resolved' && (!isNewPath || derivedOutcome?.outcome === 'fully_resolved') && (
          <label className="flex items-center gap-2 rounded-xl border p-3">
            <input type="checkbox" checked={operationRestored} onChange={e => setOperationRestored(e.target.checked)} />
            اختبرت الجهاز وأؤكد عودته للعمل بعد الإصلاح
          </label>
        )}
        {!isPeriodic && installedDeviceId && finalDecision === 'unresolved' && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-3">
            <label className={`flex items-start gap-3 ${directRetrievalRecorded || readOnly ? '' : 'cursor-pointer'}`}>
              <input
                type="checkbox"
                checked={retrieveToWorkshop}
                disabled={readOnly || directRetrievalRecorded}
                onChange={(e) => setRetrieveToWorkshop(e.target.checked)}
                className="mt-1 h-4 w-4 rounded border-amber-300 text-amber-600 focus:ring-amber-500"
              />
              <span className="text-sm text-amber-950">
                <span className="block font-black">تم فك الجهاز وسحبه مباشرة إلى ورشة الفرع</span>
                <span className="mt-1 block text-xs text-amber-800">
                  عند الاعتماد، يُنقل الجهاز إلى الورشة وتصبح إعادته متاحة للمتابعة.
                </span>
              </span>
            </label>

            {retrieveToWorkshop && (
              <div className="border-t border-amber-200 pt-3 space-y-2">
                <p className="text-xs font-bold text-amber-900">إجراءات الفك المنفذة <span className="text-red-500">*</span></p>
                <div className="grid gap-2 sm:grid-cols-3">
                  {[
                    { label: 'فصل المياه', checked: waterDisconnected, set: setWaterDisconnected },
                    { label: 'فصل الكهرباء', checked: electricityDisconnected, set: setElectricityDisconnected },
                    { label: 'إزالة الملحقات', checked: accessoriesRemoved, set: setAccessoriesRemoved },
                  ].map(item => (
                    <label key={item.label} className="flex items-center gap-2 text-xs font-bold text-slate-700">
                      <input
                        type="checkbox"
                        checked={item.checked}
                        disabled={readOnly || directRetrievalRecorded}
                        onChange={(e) => item.set(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                      />
                      {item.label}
                    </label>
                  ))}
                </div>
                <label className="flex items-center gap-2 pt-1 text-xs font-bold text-slate-800">
                  <input
                    type="checkbox"
                    checked={retrievalCustomerAcknowledged}
                    disabled={readOnly || directRetrievalRecorded}
                    onChange={(e) => setRetrievalCustomerAcknowledged(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                  />
                  أقر الزبون بفك الجهاز وسحبه إلى الورشة <span className="text-red-500">*</span>
                </label>
                {directRetrievalRecorded && (
                  <p className="text-xs font-bold text-emerald-700">
                    تم تسجيل الفك #{directWorkshopRetrieval.disconnectionTaskId} والسحب #{directWorkshopRetrieval.retrievalTaskId}.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {['needs_followup','partially_performed'].includes(finalDecision) && <label><input type="checkbox" checked={refuseRemainder} onChange={e=>setRefuse(e.target.checked)}/> رفض العميل المتبقي نهائياً، اذكر السبب في ملاحظات الإغلاق</label>}
        {follows && !refuseRemainder && (
          <div className="rounded-2xl border-2 border-violet-200 bg-violet-50/30 p-4 space-y-3">
            <div className="flex items-center gap-2 text-xs font-bold text-violet-700">
              <Plus className="h-4 w-4" /> ستبقى المهمة نفسها بحاجة متابعة
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs font-bold text-slate-600">الأولوية <span className="text-red-400">*</span></label>
                <div className="flex gap-1.5">
                  {PRIORITY_META.map(p => (
                    <button key={p.value} type="button" disabled={readOnly}
                      onClick={() => setFollowUpPriority(p.value)}
                      className={`flex-1 py-1.5 rounded-lg border-2 text-xs font-bold transition-all ${followUpPriority === p.value ? `${p.cls} border-current` : 'bg-white border-slate-200 text-slate-500'}`}>
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-bold text-slate-600">التاريخ المتوقع <span className="text-red-400">*</span></label>
                <DateField value={followUpExpectedDate}
                  onChange={setFollowUpExpectedDate}
                  min={new Date().toISOString().slice(0,10)}
                  disabled={readOnly} className={inp} />
              </div>
            </div>
          </div>
        )}

        {/* ══ ملاحظات الإغلاق ══ */}
        <div className="space-y-1">
          <label className="block text-xs font-bold text-slate-600">ملاحظات الإغلاق</label>
          <textarea value={closingNotes} onChange={e => setClosingNotes(e.target.value)}
            rows={2} disabled={readOnly} className={`${inp} resize-none`} placeholder="ملاحظات ختامية..." />
        </div>

        {/* ══ التكاليف ══ */}
        <div className="rounded-2xl border border-slate-200 overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 bg-slate-50 border-b border-slate-100">
            <span className="text-xs font-bold text-slate-600">إجمالي القطع المنفذة</span>
            <span className="font-black text-slate-800">{partsCostTotal.toLocaleString('ar-SY')} ل.س</span>
          </div>
          {visitFeesCovered && (
            <div className="px-4 py-2.5 border-b border-emerald-100 bg-emerald-50 text-xs font-bold text-emerald-800">
              الجهاز ضمن اتفاقية خدمة{serviceAgreementCoverage?.agreementNumber ? ` ${serviceAgreementCoverage.agreementNumber}` : ''}
              {serviceAgreementCoverage?.endDate ? ` حتى ${String(serviceAgreementCoverage.endDate).slice(0, 10)}` : ''}
              {' '}— أجور الزيارة مشمولة برسوم الاتفاقية، والقطع على الزبون
            </div>
          )}
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
            <label className="text-xs font-bold text-slate-600 shrink-0">أجور مواصلات وخدمة</label>
            <input type="number" min="0" value={visitFeesCovered ? '0' : transportFee} onChange={e => setTransportFee(e.target.value)}
              placeholder="0" disabled={readOnly || visitFeesCovered}
              className="w-36 rounded-xl border border-slate-200 px-3 py-1.5 text-sm text-left font-bold focus:outline-none focus:border-rose-400 bg-white" dir="ltr" />
          </div>
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
            <label className="text-xs font-bold text-slate-600 shrink-0">أجور الخدمة والتركيب</label>
            <input type="number" min="0" value={visitFeesCovered ? '0' : assemblyFee} onChange={e => setAssemblyFee(e.target.value)}
              placeholder="0" disabled={readOnly || visitFeesCovered}
              className="w-36 rounded-xl border border-slate-200 px-3 py-1.5 text-sm text-left font-bold focus:outline-none focus:border-rose-400 bg-white" dir="ltr" />
          </div>
          <div className="flex items-center justify-between px-4 py-3 bg-slate-50 border-b border-slate-200">
            <span className="text-xs font-bold text-slate-500">المجموع قبل الحسم</span>
            <span className="font-bold text-slate-700">{subtotal.toLocaleString('ar-SY')} ل.س</span>
          </div>
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
            <label className="text-xs font-bold text-slate-600 shrink-0">نسبة الحسم %</label>
            <div className="flex items-center gap-2">
              <input type="number" min="0" max="100" value={discountPct} onChange={e => setDiscountPct(e.target.value)}
                placeholder="0" disabled={readOnly}
                className="w-24 rounded-xl border border-slate-200 px-3 py-1.5 text-sm text-center font-bold focus:outline-none focus:border-amber-400 bg-white" />
              {discAmt > 0 && <span className="text-xs font-bold text-amber-700">− {discAmt.toLocaleString('ar-SY')} ل.س</span>}
            </div>
          </div>
          {discPctNum>0 && <input placeholder="تفاصيل سبب الخصم الآخر" value={discountReasonText} onChange={e=>setDiscountReasonText(e.target.value)}/>}
        {discPctNum > 0 && (
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 bg-amber-50/40">
              <label className="text-xs font-bold text-amber-700 shrink-0">سبب الحسم</label>
              <Select
                value={discountReasonId}
                onChange={setDiscountReasonId}
                disabled={readOnly}
                placeholder="— اختر —"
                ariaLabel="سبب الحسم"
                size="sm"
                className="w-48"
                options={discountReasons.items.map(r => ({ value: String(r.id), label: r.value }))}
              />
            </div>
          )}
          <div className="flex items-center justify-between px-4 py-4 bg-emerald-50 border-t-2 border-emerald-200">
            <span className="text-sm font-black text-emerald-800">الإجمالي الواجب دفعه</span>
            <span className="text-lg font-black text-emerald-700">{grandTotal.toLocaleString('ar-SY')} ل.س</span>
          </div>
        </div>

        {/* ══ نوع الدفع ══ */}
        <div className="rounded-2xl border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 bg-slate-50 border-b border-slate-100">
            <SectionLabel>تفاصيل الدفع</SectionLabel>
          </div>
          <div className="p-4 space-y-4">

            {/* نوع الدفع */}
            <div>
              <label className="block text-xs font-bold text-slate-600 mb-2">نوع الدفع</label>
              <div className="flex gap-2">
                {[
                  { value: 'cash',        label: 'كاش',   desc: 'تحصيل كامل أو جزئي' },
                  { value: 'installment', label: 'تقسيط', desc: 'دفعة أولى + أقساط' },
                ].map(pt => (
                  <button key={pt.value} type="button" disabled={readOnly}
                    onClick={() => setPaymentType(pt.value)}
                    className={`flex-1 flex flex-col items-center gap-1 py-2.5 rounded-xl border-2 text-xs font-bold transition-all ${
                      paymentType === pt.value ? 'border-rose-400 bg-rose-50 text-rose-700' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                    }`}>
                    <span>{pt.label}</span>
                    <span className="font-normal text-xs opacity-60">{pt.desc}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* ── كاش: دفعات جزئية ── */}
            {paymentType === 'cash' && (
              <PaymentEntriesList
                entries={paymentEntries}
                onChange={setPaymentEntries}
                disabled={readOnly}
                grandTotal={grandTotal}
                fixedUsdRate={usdRate}
                requireCentralRate
                label="الدفعات الجزئية"
              />
            )}

            {paymentType==='cash'&&remaining>0&&!readOnly&&<div className="p-2">
              <p>المتبقي من المحاولة {remaining.toLocaleString('ar-SY')} ل.س</p>
              <label><input type="checkbox" checked={singleDue} onChange={e=>setSingleDue(e.target.checked)}/> تحديد تحصيل لاحق بقسط واحد</label>
              {singleDue?<DateField value={laterDate} onChange={setLaterDate}/>:<p>يبقى المتبقي ذمة غير مجدولة. للتوزيع على أقساط اختر تقسيط.</p>}
            </div>}
            {/* ── تقسيط ── */}
            {paymentType === 'installment' && (
              <div className="space-y-4">

                {/* هل يوجد دفعة أولى؟ */}
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-2">هل يوجد دفعة أولى؟</label>
                  <div className="flex gap-2">
                    {[{ v: true, l: 'نعم' }, { v: false, l: 'لا' }].map(opt => (
                      <button key={String(opt.v)} type="button" disabled={readOnly}
                        onClick={() => setHasFirstPayment(opt.v)}
                        className={`flex-1 py-2 rounded-xl border-2 text-xs font-bold transition-all ${
                          hasFirstPayment === opt.v ? 'border-rose-400 bg-rose-50 text-rose-700' : 'border-slate-200 bg-white text-slate-500'
                        }`}>
                        {opt.l}
                      </button>
                    ))}
                  </div>
                </div>

                {/* الدفعة الأولى */}
                {hasFirstPayment && (
                  <PaymentEntriesList
                    entries={paymentEntries}
                    onChange={setPaymentEntries}
                    disabled={readOnly}
                    grandTotal={grandTotal}
                    fixedUsdRate={usdRate}
                requireCentralRate
                    label="الدفعة الأولى (الجزء المقدّم)"
                  />
                )}

                {/* جدول الأقساط */}
                <div>
                  <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-2">
                    جدول الأقساط
                    {hasFirstPayment && totalFirstPaymentSyp > 0 && (
                      <span className="mr-2 font-normal normal-case text-slate-500">
                        المبلغ المقسّط: {installableAmount.toLocaleString('ar-SY')} ل.س
                      </span>
                    )}
                  </p>
                  <InstallmentsSchedule
                    installableAmount={installableAmount}
                    initialInstallments={installments.length ? installments : undefined}
                    confirmed={installmentsConfirmed}
                    usdRate={usdRate}
                    usdRateSnapshot={usdRateSnapshot}
                    usdLinkEnabled={usdLinkEnabled}
                    onSave={handleSaveInstallments}
                    onConfirm={handleConfirmInstallments}
                    draftConfirmed={draftConfirmed}
                    onDraftChange={() => setConfirmedDraft(null)}
                    disabled={readOnly}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ══ موظف التسكير ══ */}
        <div className="space-y-1">
          <label className="block text-xs font-bold text-slate-600">
            موظف التسكير
            <span className="font-normal text-slate-400 mr-1 text-xs">{!readOnly && '(مطلوب عند الاعتماد)'}</span>
          </label>
          <Select
            value={closingEmployeeId}
            onChange={setClosingEmployeeId}
            disabled={readOnly}
            placeholder="— اختر الموظف —"
            ariaLabel="موظف التسكير"
            className="w-full"
            options={readOnly && initialData?.closingEmployeeId
              ? [{ value: String(initialData.closingEmployeeId), label: initialData.closingEmployeeName ?? '—' }]
              : employeeClosers.map(e => ({ value: String(e.id), label: e.name }))}
          />
        </div>

        {/* ══ ملاحظات الفاتورة ══ */}
        <div className="space-y-1">
          <label className="block text-xs font-bold text-slate-600">ملاحظات الفاتورة</label>
          <textarea value={invoiceNotes} onChange={e => setInvoiceNotes(e.target.value)}
            rows={2} disabled={readOnly} className={`${inp} resize-none`} placeholder="تفاصيل الفاتورة..." />
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-bold text-red-700">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />{error}
          </div>
        )}

        {!readOnly && needsDraftConfirmation && !draftConfirmed && (
          <p className="text-xs text-slate-600">أكّد جدول الأقساط أولاً لتتمكّن من اعتماد النتيجة.</p>
        )}
        {!readOnly && (
          <div className="flex gap-2 pt-1">
            {onBack && (
              <button type="button" onClick={onBack}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-bold text-slate-600 hover:bg-slate-50">
                <ArrowRight className="h-4 w-4" /> السابق
              </button>
            )}
            <button type="button" onClick={handleSave}
              disabled={saving || !finalDecision || (needsDraftConfirmation && !draftConfirmed) || (requiresDecisionReason && !decisionReasonId) || (follows && !refuseRemainder && !followUpExpectedDate)}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-rose-500 disabled:opacity-60 shadow-sm">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {saving ? 'جاري الحفظ...' : follows&&!refuseRemainder ? 'اعتماد ومتابعة' : 'اعتماد النتيجة'}
            </button>
          </div>
        )}
      </div>

    </Card>
  );
}
