import { alertDialog, confirmDialog, promptDialog } from '../../lib/dialogs';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { CONTRACT_STATUS_LABELS, labelOf, usdFromSyp, sypFromUsd } from '@golden-crm/shared';
import { DeviceStatusBadge as SharedDeviceStatusBadge } from '../../components/devices/DeviceStatusBadge';
import Select from '../../components/ui/Select';
import DateField from '../../components/ui/DateField';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { usePermissions } from '../../hooks/usePermissions';
import ContractGiftsPanel from './ContractGiftsPanel';
import { getOpenTaskDetailPath } from '../../lib/taskRoutes';
import { ArrowRight, FileText } from 'lucide-react';
import { useContractPrintable } from '../../hooks/useContractPrintable';
import InstallmentCurrencyBadge from '../../components/contracts/InstallmentCurrencyBadge';
import {
  computeContractFinance,
  installmentDisplayStatus,
  installmentDueToday,
  type InstallmentDisplayStatus,
} from './contractDetailFinance';

const INSTALLMENT_STATUS_UI: Record<InstallmentDisplayStatus, { cls: string; label: string }> = {
  pending: { cls: 'bg-amber-100 text-amber-700',     label: 'معلق' },
  partial: { cls: 'bg-blue-100 text-blue-700',       label: 'جزئي' },
  paid:    { cls: 'bg-emerald-100 text-emerald-700', label: 'مدفوع' },
  overdue: { cls: 'bg-red-100 text-red-700',         label: 'متأخر' },
  voided:  { cls: 'bg-slate-100 text-slate-500',     label: 'مُبطل' },
  planned: { cls: 'bg-indigo-50 text-indigo-600',    label: 'مقترح' },
};

const PAYMENT_COLS = '2rem 7.5rem 6rem 1fr 1fr 1fr 6rem 5rem';

const WARRANTY_TYPE_LABELS: Record<string, string> = { contract: 'كفالة العقد', golden: 'كفالة ذهبية' };
const WARRANTY_STATUS_UI: Record<string, { cls: string; label: string }> = {
  pending:   { cls: 'bg-amber-100 text-amber-700',     label: 'بانتظار التشغيل' },
  active:    { cls: 'bg-emerald-100 text-emerald-700', label: 'سارية' },
  expired:   { cls: 'bg-slate-100 text-slate-500',     label: 'منتهية' },
  cancelled: { cls: 'bg-red-100 text-red-600',         label: 'ملغاة' },
};

// ── Lookup maps ───────────────────────────────────────────────────────────────

const PAYMENT_LABELS: Record<string, string> = { cash: 'نقدي', installment: 'أقساط' };
const MAINTENANCE_LABELS: Record<string, string> = {
  '3': '3 أشهر', '6': '6 أشهر', '12': 'سنة', '24': 'سنتان',
};

function maintenanceIntervalLabel(warrantyMonths?: number | null, warrantyVisits?: number | null, maintenancePlan?: string | null): string | null {
  if (warrantyMonths && warrantyVisits) {
    const days = Math.round((warrantyMonths * 30) / warrantyVisits);
    return `كل ${days} يوم (${warrantyVisits} زيارة / ${warrantyMonths} شهر)`;
  }
  if (maintenancePlan) return `كل ${labelOf(MAINTENANCE_LABELS, maintenancePlan)}`;
  return null;
}
const SALE_TYPE_LABELS: Record<string, string> = {
  tradein: 'استبدال', retention: 'احتفاظ', direct: 'بيع مباشر',
};
const OLD_DEVICE_CONDITION_LABELS: Record<string, string> = {
  good: 'جيد', damaged: 'تالف',
};
const SALE_SOURCE_LABELS: Record<string, string> = {
  device_demo_task: 'مهمة عرض جهاز', app: 'التطبيق', social_media: 'وسائل التواصل الاجتماعي',
};
const METHOD_LABELS: Record<string, string> = {
  cash: 'نقد', sham_cash: 'شام كاش', syriatel_cash: 'سيرياتيل كاش',
  mtn_cash: 'MTN كاش', alharam: 'الهرم', bank_transfer: 'حوالة بنكية',
  barter: 'مقايضة', usd_cash: 'دولار نقدي',
};
const AVATAR_BG: Record<string, string> = {
  Complete: 'bg-emerald-100 border-emerald-200',
  Partial:  'bg-amber-100 border-amber-200',
  Minimal:  'bg-red-100 border-red-200',
};
const AVATAR_ICON: Record<string, string> = {
  Complete: 'text-emerald-600',
  Partial:  'text-amber-600',
  Minimal:  'text-red-500',
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDate(d?: string | null) {
  if (!d) return '—';
  return String(d).slice(0, 10);
}

function fmtDateTime(d?: string | null) {
  if (!d) return '—';
  return String(d).slice(0, 16).replace('T', ' ');
}

function fmtMoney(n?: number | null) {
  if (n == null || isNaN(Number(n))) return '—';
  return Number(n).toLocaleString('en-US') + ' ل.س';
}

function contractTitle(type: string, subtype?: string | null) {
  if (type === 'maintenance_contract') return 'اتفاقية خدمة قديمة';
  if (subtype === 'temporary') return 'عقد مؤقت';
  if (subtype === 'free') return 'عقد هدية / تمليك بلا مقابل';
  return 'عقد بيع قطعي';
}

// البيانات القانونية التسع التي يشترطها البيع بالتقسيط. مصدر كل حقل مرتّب:
// ما ثُبِّت على العقد أولاً، ثم سجل الزبون. `contract` يعني حقل buyer_* على
// العقد، و`client` يعني عمود على clients.
const SETTLE_LEGAL_FIELDS = [
  { key: 'fatherName', label: 'اسم الأب', type: 'text', from: 'client', clientKey: 'fatherName' },
  { key: 'nationalId', label: 'الرقم الوطني', type: 'text', from: 'client', clientKey: 'nationalId' },
  { key: 'buyerMotherName', label: 'اسم الأم', type: 'text', from: 'both', contractKey: 'buyerMotherName', clientKey: 'motherName' },
  { key: 'buyerGender', label: 'الجنس', type: 'gender', from: 'both', contractKey: 'buyerGender', clientKey: 'gender' },
  { key: 'buyerBirthDate', label: 'تاريخ الميلاد', type: 'date', from: 'both', contractKey: 'buyerBirthDate', clientKey: 'birthDate' },
  { key: 'buyerNationalIdRegistry', label: 'القيد', type: 'text', from: 'both', contractKey: 'buyerNationalIdRegistry', clientKey: 'nationalIdRegistry' },
  { key: 'buyerNationalIdIssuedBy', label: 'أمانة السجل', type: 'text', from: 'both', contractKey: 'buyerNationalIdIssuedBy', clientKey: 'nationalIdIssuedBy' },
  { key: 'buyerNationalIdIssueDate', label: 'تاريخ منح الهوية', type: 'date', from: 'both', contractKey: 'buyerNationalIdIssueDate', clientKey: 'nationalIdIssueDate' },
  { key: 'buyerNationalIdBox', label: 'الخانة', type: 'text', from: 'both', contractKey: 'buyerNationalIdBox', clientKey: 'nationalIdBox' },
] as const;

/** التاريخ يصل أحياناً بصيغة ISO كاملة؛ حقول التاريخ تحتاج YYYY-MM-DD. */
function toDateInputValue(raw: unknown): string {
  if (!raw) return '';
  const s = String(raw);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
}

/** تعبئة أوّلية من العقد ثم الزبون، حتى يرى المستخدم المسجَّل فعلاً لا تخميناً. */
function seedSettleLegal(contract: any): Record<string, string> {
  const client = contract?.client ?? {};
  const seeded: Record<string, string> = {};
  for (const field of SETTLE_LEGAL_FIELDS) {
    const fromContract = 'contractKey' in field ? contract?.[field.contractKey] : null;
    const fromClient = 'clientKey' in field ? client?.[field.clientKey] : null;
    const raw = fromContract ?? fromClient ?? '';
    seeded[field.key] = field.type === 'date' ? toDateInputValue(raw) : (raw ? String(raw) : '');
  }
  return seeded;
}

/**
 * يعيد خريطة «مفتاح الحقل ← سبب الرفض» بنفس شروط الخادم، فيُبرز الحقل نفسه
 * ويُقرأ السبب في الملخّص من مصدر واحد.
 */
function settleLegalIssuesOf(values: Record<string, string>): Record<string, string> {
  const issues: Record<string, string> = {};
  for (const field of SETTLE_LEGAL_FIELDS) {
    const value = (values[field.key] ?? '').trim();
    // الاسم وحده — إضافة «مطلوب» تكسر المطابقة مع المؤنّث («الخانة مطلوب»)،
    // وصدر الرسالة «أكمل قبل التثبيت» يحمل المعنى أصلاً.
    if (!value) { issues[field.key] = field.label; continue; }
    if (field.key === 'nationalId' && !/^\d{11}$/.test(value)) {
      issues[field.key] = 'الرقم الوطني يجب أن يكون 11 رقماً بالضبط';
    }
  }
  return issues;
}

function saleSubtypeLabel(subtype: string) {
  const map: Record<string, string> = {
    definitive: 'عقد قطعي',
    temporary: 'عقد مؤقت',
    free: 'عقد مجاني',
  };
  return labelOf(map, subtype);
}

// ── UI Components ─────────────────────────────────────────────────────────────

function Card({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-white rounded-2xl shadow-sm border border-slate-100 p-5 ${className}`}>
      {children}
    </div>
  );
}

function CardTitle({ children }: { children: React.ReactNode }) {
  return <div className="text-base font-bold text-slate-800 mb-4">{children}</div>;
}

function Divider() {
  return <div className="h-px bg-slate-100 my-4"></div>;
}

function Chip({ children, cls }: { children: React.ReactNode; cls: string }) {
  return <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${cls}`}>{children}</span>;
}

function LabelVal({
  label, value, mono, valueCls,
}: {
  label: string; value?: React.ReactNode; mono?: boolean; valueCls?: string;
}) {
  return (
    <div>
      <span className="text-slate-400 text-xs">{label}:</span>
      {mono
        ? <span className={`font-mono text-slate-700 mr-1 ${valueCls ?? ''}`}>{value ?? '—'}</span>
        : <span className={`text-slate-700 mr-1 ${valueCls ?? ''}`}>{value ?? '—'}</span>}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, { cls: string; label: string }> = {
    draft:     { cls: 'bg-amber-100 text-amber-700',    label: CONTRACT_STATUS_LABELS.draft },
    active:    { cls: 'bg-emerald-100 text-emerald-700', label: CONTRACT_STATUS_LABELS.active },
    // «مكتمل» وحدها توحي بانتهاء كل شيء، بينما هي إغلاق مالي فقط والجهاز
    // قد يكون ما زال بانتظار التوصيل (DEC-CT-01).
    completed: { cls: 'bg-blue-100 text-blue-700',      label: 'مكتمل مالياً' },
    cancelled: { cls: 'bg-red-100 text-red-700',        label: CONTRACT_STATUS_LABELS.cancelled },
    discarded: { cls: 'bg-slate-200 text-slate-700',    label: CONTRACT_STATUS_LABELS.discarded },
  };
  const m = map[status] ?? { cls: 'bg-slate-100 text-slate-600', label: labelOf({}, status) };
  return <span className={`px-2.5 py-1 rounded-full text-xs font-bold ${m.cls}`}>{m.label}</span>;
}

// DEC-CT-03: the device status badge is now sourced from the shared
// components/devices/DeviceStatusBadge so the DevicesTab, DeviceProfilePage,
// and this legacy view stay in lockstep.
function DeviceStatusBadge({ status }: { status: string }) {
  return <SharedDeviceStatusBadge status={status} />;
}

function ClientAvatar({ dataQuality }: { dataQuality?: string | null }) {
  const bg   = AVATAR_BG[dataQuality ?? '']   ?? 'bg-slate-100 border-slate-200';
  const icon = AVATAR_ICON[dataQuality ?? ''] ?? 'text-slate-500';
  return (
    <div className={`w-12 h-12 rounded-full border-2 flex items-center justify-center shrink-0 ${bg}`}>
      <svg className={icon} width="28" height="28" viewBox="0 0 64 64">
        <circle cx="32" cy="20" r="12" className="fill-current" opacity="0.9" />
        <path d="M14 56c0-9.941 8.059-18 18-18s18 8.059 18 18H14z" className="fill-current" opacity="0.75" />
      </svg>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function ContractDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [showActivateModal, setShowActivateModal] = useState(false);
  const [activatePaymentType, setActivatePaymentType] = useState<'cash' | 'installment'>('cash');
  const [activateFinalPrice, setActivateFinalPrice] = useState<number>(0);
  const [activateDownPayment, setActivateDownPayment] = useState<number>(0);
  const [activateInstallmentsCount, setActivateInstallmentsCount] = useState<number>(6);
  // جدول أقساط قابل للتحرير سطراً سطراً، كنموذج العقد القطعي: التوليد يقترح
  // توزيعاً شهرياً متساوياً، ثم يعدّل المستخدم التواريخ والمبالغ كما اتُّفق.
  const [settleInstallments, setSettleInstallments] = useState<
    Array<{ installmentNumber: number; dueDate: string; amountSyp: string; amountUsd?: string }>
  >([]);
  // العقد غير قابل للتعديل بعد اعتماده، فالبيانات القانونية التي يشترطها
  // البيع بالتقسيط تُستكمل هنا وإلا تعذّر تثبيت البيعة نهائياً.
  const [settleLegal, setSettleLegal] = useState<Record<string, string>>({});
  const [actionLoading, setActionLoading] = useState(false);
  const [activationLoading, setActivationLoading] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelReasons, setCancelReasons] = useState<Array<{ value: string; label: string }>>([]);
  const [cancelReasonCode, setCancelReasonCode] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  // DEC-CT-01 follow-up: draft approve / reject workflow.
  const { hasPermission } = usePermissions();
  const [approvalLoading, setApprovalLoading] = useState<'approve' | 'reject' | null>(null);
  const [showApprovalModal, setShowApprovalModal] = useState(false);
  const [closers, setClosers] = useState<any[]>([]);
  const [approvalCloserId, setApprovalCloserId] = useState<number | ''>('');
  // Replaces window.alert() for approval/reject failures so the user gets a
  // styled, RTL-friendly dialog with per-field issues instead of a blocking
  // native popup.
  const [approvalError, setApprovalError] = useState<{
    title: string;
    intro: string;
    issues: string[];
    detail?: string;
  } | null>(null);
  const { openPrintable, printLoading, openAmendment, amendmentLoading } = useContractPrintable(data?.id ?? Number(id));
  const hasInstalledDevice = Boolean(data?.hasInstalledDevice || Number(data?.installedDeviceId) > 0);
  const isDraftDevicePlan = data?.status === 'draft' && !hasInstalledDevice;

  // عقد التجربة يُحفظ بقيمة صفر، فالسعر المقترح عند تثبيت البيعة يأتي من
  // مجموع بنود العقد (قيمة ما سُلّم فعلاً) لا من finalPrice.
  useEffect(() => {
    if (!data || activateFinalPrice !== 0) return;
    const stored = Number(data.finalPrice) || 0;
    if (stored > 0) { setActivateFinalPrice(stored); return; }
    const itemsTotal = (data.lineItems ?? []).reduce(
      (sum: number, item: any) => sum + (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0),
      0,
    );
    if (itemsTotal > 0) setActivateFinalPrice(itemsTotal);
  }, [data]);

  useEffect(() => {
    if (!id) return;
    api.contracts.get(Number(id))
      .then(setData)
      .catch(err => setError(err.message || 'فشل التحميل'))
      .finally(() => setLoading(false));
  }, [id]);

  // التسكير/الاعتماد is gated by the single contracts.close capability
  // (contracts.approve was retired in migration 299 — they were duplicates).
  const canApproveDraft = hasPermission('contracts.close');

  useEffect(() => {
    if (data?.status !== 'draft' || !canApproveDraft) return;
    api.employees.closers()
      .then((rows) => {
        setClosers(rows);
        if (data.closingEmployeeId) setApprovalCloserId(Number(data.closingEmployeeId));
      })
      .catch(() => setClosers([]));
  }, [data?.status, data?.closingEmployeeId, canApproveDraft]);

  const openCancelModal = () => {
    setCancelReasonCode('');
    setCancelError(null);
    setShowCancelModal(true);
    // تحميل كسول لقائمة أسباب الإلغاء المُدارة (contract_cancellation_reasons).
    if (cancelReasons.length === 0) {
      api.systemLists.list({ category: 'contract_cancellation_reasons', activeOnly: true })
        .then((rows: any[]) => setCancelReasons(
          (rows ?? []).map(r => ({ value: String(r.value), label: String(r.label ?? r.metadata?.label ?? r.value) })),
        ))
        .catch(() => setCancelReasons([]));
    }
  };

  const submitCancelContract = async () => {
    if (!cancelReasonCode) { setCancelError('اختر سبب الإلغاء'); return; }
    setActionLoading(true);
    setCancelError(null);
    try {
      await api.contracts.cancel(Number(id), { reasonCode: cancelReasonCode });
      const refreshed = await api.contracts.get(Number(id));
      setData(refreshed);
      setShowCancelModal(false);
    } catch (err: any) {
      // رسائل 409 من الخلفية (مستوفى / مهمة صيانة قيد التنفيذ) تُعرض كما هي.
      const raw = String(err?.message || err || '');
      const jsonStart = raw.indexOf('{');
      let msg = raw;
      if (jsonStart >= 0) { try { msg = JSON.parse(raw.slice(jsonStart)).error || raw; } catch { /* keep raw */ } }
      setCancelError(msg);
    } finally {
      setActionLoading(false);
    }
  };

  // DEC-CT-01 follow-up:
  // Approving a draft fires the materialization triggers DB-side (211)
  // and then refreshes the contract so the UI reflects the new active state.
  // Parses thrown Error messages of the form "API Error 400: {…json…}" into
  // a structured payload the dialog can render. Two distinct shapes from the
  // backend:
  //   • 400 with `issues[]` → field-level validation failures
  //   • 500 with `detail`   → unexpected runtime/server error
  const parseApprovalError = (err: any, title: string): NonNullable<typeof approvalError> => {
    // request() keeps only `error` in err.message and the full JSON body on
    // err.payload — read the body first so `issues`/`detail` aren't lost.
    const payload = err?.payload;
    if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.issues) && payload.issues.length > 0) {
        return {
          title,
          intro: payload.error || 'لا يمكن اعتماد العقد — البيانات المطلوبة غير مكتملة',
          issues: payload.issues,
        };
      }
      return {
        title,
        intro: payload.error || payload.message || title,
        issues: [],
        detail: payload.detail,
      };
    }
    const raw = String(err?.message || err || '');
    const jsonStart = raw.indexOf('{');
    if (jsonStart >= 0) {
      try {
        const parsed = JSON.parse(raw.slice(jsonStart));
        if (Array.isArray(parsed.issues) && parsed.issues.length > 0) {
          return {
            title,
            intro: parsed.error || 'لا يمكن اعتماد العقد — البيانات المطلوبة غير مكتملة',
            issues: parsed.issues,
          };
        }
        return {
          title,
          intro: parsed.error || title,
          issues: [],
          detail: parsed.detail,
        };
      } catch { /* fall through */ }
    }
    return { title, intro: title, issues: [], detail: raw };
  };

  const handleApprove = async () => {
    if (!data) return;
    const selectedCloserId = Number(approvalCloserId);
    if (Number.isInteger(selectedCloserId) && selectedCloserId > 0) {
      setApprovalLoading('approve');
      try {
        await api.contracts.approve(Number(id), { closingEmployeeId: selectedCloserId });
        const fresh = await api.contracts.get(Number(id));
        setData(fresh);
        setShowApprovalModal(false);
      } catch (err: any) {
        // Close the approval modal first so the error dialog isn't stacked on
        // top of another modal (two dimmed backdrops).
        setShowApprovalModal(false);
        setApprovalError(parseApprovalError(err, 'فشل اعتماد العقد'));
      } finally {
        setApprovalLoading(null);
      }
      return;
    }
    if (!approvalCloserId) {
      const ok = await confirmDialog(
        'لا يوجد موظف تسكير محدد على العقد. سيتم تسجيل المستخدم الحالي كموظف تسكير. متابعة؟',
      );
      if (!ok) return;
    } else if (!await confirmDialog('تأكيد الموافقة على العقد؟ سيتم إنشاء الجهاز ومهمة التوصيل.')) {
      return;
    }
    setApprovalLoading('approve');
    try {
      await api.contracts.approve(Number(id), { closingEmployeeId: Number(approvalCloserId) });
      const fresh = await api.contracts.get(Number(id));
      setData(fresh);
      setShowApprovalModal(false);
    } catch (err: any) {
      // Close the approval modal first so the error dialog isn't stacked on
      // top of another modal (two dimmed backdrops).
      setShowApprovalModal(false);
      setApprovalError(parseApprovalError(err, 'فشل اعتماد العقد'));
    } finally {
      setApprovalLoading(null);
    }
  };

  const handleReject = async () => {
    if (!data) return;
    const reason = (await promptDialog({ message: 'سبب الرفض (اختياري):', defaultValue: '' })) ?? '';
    if (!await confirmDialog({ message: 'تأكيد رفض العقد؟ لن يُحتسب بعد ذلك.', tone: 'danger' })) return;
    setApprovalLoading('reject');
    try {
      await api.contracts.reject(Number(id), { reason: reason.trim() || undefined });
      const fresh = await api.contracts.get(Number(id));
      setData(fresh);
    } catch (err: any) {
      setApprovalError(parseApprovalError(err, 'فشل رفض العقد'));
    } finally {
      setApprovalLoading(null);
    }
  };

  const settleInstallmentsTotal = settleInstallments.reduce(
    (sum, inst) => sum + (Number(inst.amountSyp) || 0),
    0,
  );
  const settleLegalIssues = settleLegalIssuesOf(settleLegal);
  const settleLegalMissing = Object.values(settleLegalIssues);

  // اقتراح أوّلي: توزيع متساوٍ شهرياً على المتبقّي بعد الدفعة الأولى، والباقي
  // من القسمة يُحمَّل على القسط الأخير. كل سطر بعدها قابل للتعديل.
  const generateSettleInstallments = () => {
    const remaining = activateFinalPrice - activateDownPayment;
    const count = activateInstallmentsCount;
    if (remaining <= 0 || count <= 0) {
      void alertDialog('أدخل السعر النهائي والدفعة الأولى أولاً.');
      return;
    }
    const base = Math.floor(remaining / count);
    const today = new Date();
    let distributed = 0;
    const rows = Array.from({ length: count }, (_, i) => {
      const due = new Date(today);
      due.setMonth(today.getMonth() + i + 1);
      const isLast = i === count - 1;
      const amount = isLast ? remaining - distributed : base;
      if (!isLast) distributed += base;
      return {
        installmentNumber: i + 1,
        dueDate: due.toISOString().slice(0, 10),
        amountSyp: String(amount),
      };
    });
    setSettleInstallments(rows);
  };

  // تُعبَّأ البيانات القانونية من المسجَّل فعلاً عند كل فتح، فما يراه المستخدم
  // هو حالة السجل لا صندوقاً فارغاً يخمّن ما بداخله.
  const openSettleModal = () => {
    setSettleLegal(seedSettleLegal(data));
    setShowActivateModal(true);
  };

  const handleActivatePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activateFinalPrice <= 0) { void alertDialog('الرجاء إدخال السعر النهائي'); return; }
    if (activatePaymentType === 'installment' && activateDownPayment >= activateFinalPrice) {
      void alertDialog('الدفعة الأولى يجب أن تكون أقل من السعر النهائي'); return;
    }
    if (activatePaymentType === 'installment') {
      if (settleInstallments.length === 0) {
        void alertDialog('ولّد جدول الأقساط أولاً ثم اضبط تواريخه ومبالغه.');
        return;
      }
      if (settleInstallments.some(i => !i.dueDate)) {
        void alertDialog('أدخل تاريخ استحقاق لكل قسط.');
        return;
      }
      if (Math.abs(settleInstallmentsTotal + activateDownPayment - activateFinalPrice) > 1) {
        void alertDialog(`مجموع الأقساط والدفعة الأولى (${settleInstallmentsTotal + activateDownPayment}) لا يساوي السعر النهائي (${activateFinalPrice}).`);
        return;
      }
      if (settleLegalMissing.length > 0) {
        void alertDialog('البيانات القانونية غير مكتملة:\n' + settleLegalMissing.join('\n'));
        return;
      }
    }
    setActivationLoading(true);
    try {
      const contractId = Number(id);
      const installments = activatePaymentType === 'installment'
        ? settleInstallments.map((inst, idx) => ({
          installmentNumber: idx + 1,
          dueDate: inst.dueDate,
          amountSyp: Number(inst.amountSyp) || 0,
        }))
        : [];
      // نداء واحد ذرّي بدل أربعة متتابعة: يثبّت المالية ويقلب النوع الفرعي
      // ويجمّد ملحق تثبيت البيعة معاً، فلا يبقى العقد نصف محوَّل عند أي فشل.
      await api.contracts.settle(contractId, {
        paymentType: activatePaymentType,
        finalPrice: activateFinalPrice,
        downPayment: activatePaymentType === 'cash' ? activateFinalPrice : activateDownPayment,
        installments,
        ...(activatePaymentType === 'installment' ? { legal: settleLegal } : {}),
      });
      const refreshed = await api.contracts.get(contractId);
      setData(refreshed);
      setShowActivateModal(false);
    } catch (err: any) {
      const issues = err?.issues ?? err?.data?.issues;
      void alertDialog('فشل تثبيت البيعة: ' + (Array.isArray(issues) && issues.length > 0
        ? issues.join('\n')
        : (err.message || err)));
    } finally {
      setActivationLoading(false);
    }
  };

  // إنهاء التجربة بلا شراء: إنشاء مهمة سحب الجهاز. العقد لا يُلغى الآن — بل
  // عند نجاح السحب فعلياً، فلا يُغلق عقد وجهاز الشركة ما زال عند الزبون.
  const handleTrialRetrieval = async () => {
    if (!await confirmDialog('سيتم إنشاء مهمة سحب لجهاز التجربة. يُلغى العقد تلقائياً عند نجاح السحب. متابعة؟')) return;
    setActionLoading(true);
    try {
      const contractId = Number(id);
      await api.contracts.trialRetrieval(contractId);
      const refreshed = await api.contracts.get(contractId);
      setData(refreshed);
    } catch (err: any) {
      void alertDialog('فشل إنشاء مهمة سحب الجهاز: ' + (err.message || err));
    } finally {
      setActionLoading(false);
    }
  };

  // ── Loading / Error ──────────────────────────────────────────────────────────

  if (loading) return (
    <div className="flex flex-col items-center justify-center gap-3 h-full text-slate-400">
      <svg className="animate-spin h-8 w-8 text-sky-500" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
      </svg>
      <span className="text-sm font-medium">جاري تحميل تفاصيل العقد...</span>
    </div>
  );

  if (error || !data) return (
    <div className="flex flex-col items-center justify-center gap-3 h-full">
      <p className="text-sm font-bold text-slate-500">{error || 'العقد غير موجود'}</p>
      <button onClick={() => navigate('/contracts')} className="text-sky-600 text-sm font-bold hover:underline">العودة للقائمة</button>
    </div>
  );

  // ── Derived values ───────────────────────────────────────────────────────────

  const tasks          = data.tasks          ?? [];
  // Linked tasks: open work first (newest first within each group), then a short
  // preview — the full history is one click away.
  const TASKS_PREVIEW  = 4;
  const isTaskDone     = (status: string) => ['completed', 'closed', 'cancelled'].includes(status);
  const activeTasksCount = tasks.filter((t: any) => !isTaskDone(t.status)).length;
  const sortedTasks    = [...tasks].sort((a: any, b: any) => Number(isTaskDone(a.status)) - Number(isTaskDone(b.status)));
  const visibleTasks   = showAllTasks ? sortedTasks : sortedTasks.slice(0, TASKS_PREVIEW);
  const paymentEntries = data.paymentEntries ?? [];
  const installments   = data.installments   ?? [];
  // USD link (migr 493): schedule confirmed under a contract rate.
  const usdLinkedSchedule = installments.some((i: any) => i.amountUsd != null);
  // Global USD-link switch (migr 497): a trial settled into installments now is
  // fixed in USD only while the switch is on.
  const settleUsd = data?.fx?.usdLinkEnabled !== false;
  const scheduleCols = usdLinkedSchedule ? '2rem 1fr 1fr 1fr 1fr 1fr 1fr 5rem' : '2rem 1fr 1fr 1fr 1fr 5rem';
  // D2: a draft whose confirmed schedule no longer adds up (price / discount changed).
  const scheduleMismatch = (() => {
    if (data.status !== 'draft' || data.paymentType !== 'installment') return null;
    if (!installments.some((i: any) => i.confirmed)) return null;
    const down = paymentEntries
      .filter((p: any) => p.installmentId == null && p.entryType !== 'refund')
      .reduce((s: number, p: any) => s + Number(p.amountSyp || 0), 0);
    const sum = down + installments.reduce((s: number, i: any) => s + Number(i.amountSyp || 0), 0);
    return Math.abs(sum - (Number(data.finalPrice) || 0)) > 1 ? { sum } : null;
  })();
  const lineItems      = data.lineItems      ?? [];

  const isMaintenance = data.contractType === 'maintenance_contract';
  const isFree        = !isMaintenance && data.saleSubtype === 'free';
  // ما دام الجهاز لم يخرج إلى الزبون فلا شيء يُسحب، ومخرج التجربة إلغاء مباشر.
  const trialDeviceAwaitingDelivery =
    ['registered', 'pending_delivery', 'delivery_suspended'].includes(String(data.deviceStatus ?? ''));

  const grandTotal = Number(data.finalPrice) || 0;
  const finance = computeContractFinance({
    status: data.status,
    paymentType: data.paymentType,
    basePrice: data.basePrice,
    finalPrice: data.finalPrice,
    downPayment: data.downPayment,
    installmentsCount: data.installmentsCount,
    discountAmount: data.discount?.amount ?? null,
    paymentEntries,
    installments,
  });
  const totalPaid  = finance.netPaid;
  const remaining  = finance.remaining.amount;
  const warranties: any[] = Array.isArray(data.warranties) ? data.warranties : [];
  const installmentTotals = installments.reduce(
    (acc: { amount: number; paid: number; remaining: number; dueToday: number }, inst: any) => ({
      amount: acc.amount + Number(inst.amountSyp || 0),
      paid: acc.paid + Number(inst.paidAmount || 0),
      remaining: acc.remaining + Math.max(0, Number(inst.remainingBalance || 0)),
      dueToday: acc.dueToday + installmentDueToday(inst),
    }),
    { amount: 0, paid: 0, remaining: 0, dueToday: 0 },
  );

  const installationGeoPath: string[] = data.installationGeoPath ?? [];
  const mapsUrl = data.installationLat && data.installationLng
    ? `https://maps.google.com/?q=${data.installationLat},${data.installationLng}`
    : null;

  const hasSourceOrClosing = data.sourceVisit || data.sourceOpenTaskId || data.sourceTaskOfferId
    || data.closingEmployeeName || data.closingDate;

  return (
    <div className="h-full overflow-y-auto bg-slate-50 pb-20">

      {/* ── Sticky Navbar ────────────────────────────────────────────────────── */}
      <div className="sticky top-0 z-50 bg-gradient-to-r from-sky-600 to-sky-500 shadow-md">
        <div className="max-w-5xl mx-auto px-4 py-3 grid grid-cols-1 sm:grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3">
          <div className="grid grid-cols-1 items-center gap-3 sm:contents">
            <button
              onClick={() => navigate('/contracts')}
              aria-label="العودة إلى العقود"
              title="العودة إلى العقود"
              className="hidden sm:inline-flex w-8 h-8 items-center justify-center text-white/80 hover:text-white border border-white/20 rounded-lg transition-colors shrink-0"
            >
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
            <h1 className="text-white font-bold text-lg text-center">تفاصيل العقد</h1>
          </div>
          <div className="w-full sm:w-auto flex items-center justify-center sm:justify-end gap-2">
            <button
              onClick={() => navigate('/contracts')}
              aria-label="العودة إلى العقود"
              title="العودة إلى العقود"
              className="sm:hidden w-8 h-8 inline-flex items-center justify-center text-white/80 hover:text-white border border-white/20 rounded-lg transition-colors shrink-0"
            >
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
            <Button
              variant="secondary"
              size="sm"
              icon={FileText}
              onClick={openPrintable}
              loading={printLoading}
              className="rounded-lg"
            >
              النسخة القانونية
            </Button>
            {/* Settled trial: the original stays the trial agreement; the
                definitive terms + financial section live in the amendment. */}
            {data.startedAsTemporary && data.saleSubtype !== 'temporary' && data.temporarySettledAt && (
              <Button
                variant="secondary"
                size="sm"
                icon={FileText}
                onClick={openAmendment}
                loading={amendmentLoading}
                className="rounded-lg"
              >
                ملحق تثبيت البيعة
              </Button>
            )}
            {data.status === 'active' && data.saleSubtype !== 'temporary' && canApproveDraft && (
              <Button
                variant="secondary"
                size="sm"
                disabled={actionLoading}
                onClick={openCancelModal}
                className="rounded-lg"
              >
                إلغاء العقد
              </Button>
            )}
            {data.status === 'draft' ? (
              <button onClick={() => navigate(`/contracts/${id}/edit`)}
                className="text-white/80 hover:text-white text-sm border border-white/30 rounded-lg px-3 py-1 transition-colors">
                تعديل
              </button>
            ) : (
              <span className="hidden sm:inline text-white/70 text-xs border border-white/20 rounded-lg px-3 py-1">
                غير قابل للتعديل
              </span>
            )}
          </div>
        </div>
      </div>

      {/* ── Draft approval banner (DEC-CT-01 follow-up) ──────────────────── */}
      {data.status === 'draft' && (
        <div className="max-w-5xl mx-auto px-4 pt-4">
          <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <p className="text-sm font-bold text-indigo-900">📝 العقد بحالة مسودة</p>
              <p className="text-xs text-indigo-700 mt-1 leading-relaxed">
                لا يوجد جهاز مُسجّل، ولا مهمة توصيل، ولا أثر مالي حتى اعتماد العقد من موظف التسكير.
                {data.closingEmployeeName
                  ? <> موظف التسكير المقترح: <span className="font-bold">{data.closingEmployeeName}</span>.</>
                  : <> لا يوجد موظف تسكير محدد بعد.</>}
              </p>
            </div>
            {canApproveDraft ? (
              <div className="flex items-center gap-3 shrink-0">
                <Button
                  size="sm"
                  disabled={approvalLoading !== null}
                  loading={approvalLoading === 'approve'}
                  onClick={() => setShowApprovalModal(true)}
                >
                  {approvalLoading === 'approve' ? 'جاري الاعتماد...' : '✓ موافقة واعتماد'}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={approvalLoading !== null}
                  loading={approvalLoading === 'reject'}
                  onClick={handleReject}
                >
                  {approvalLoading === 'reject' ? 'جاري الرفض...' : '✕ رفض'}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* ── Temporary Contract Banner ─────────────────────────────────────── */}
      {/* DEC-CT-01: `temporary` moved from status → saleSubtype */}
      {data.saleSubtype === 'temporary' && data.status === 'active' && (
        <div className="max-w-5xl mx-auto px-4 pt-4">
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <p className="text-sm font-bold text-amber-900">
                {trialDeviceAwaitingDelivery
                  ? '⏳ عقد تجربة — الجهاز لم يُسلَّم بعد'
                  : '⏳ عقد تجربة — الجهاز بحيازة الزبون بلا بيع'}
              </p>
              <p className="text-xs text-amber-700 mt-1 leading-relaxed">
                لا قيمة ولا ذمة على هذا العقد حتى يقرر الزبون الشراء. عند الشراء يُثبَّت السعر
                ويُصدَر ملحق تثبيت البيعة الموقّع.
                {trialDeviceAwaitingDelivery
                  ? ' وما دام الجهاز في الفرع، فإنهاء التجربة يكون بإلغاء العقد مباشرةً وتُلغى معه مهمة التسليم.'
                  : ' وإن لم يشترِ، يُسحب الجهاز ويُلغى العقد بنجاح السحب.'}
              </p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <Button variant="gold" size="sm" disabled={actionLoading} onClick={openSettleModal}>
                ⚡ تثبيت البيعة
              </Button>
              {trialDeviceAwaitingDelivery ? (
                <Button variant="secondary" size="sm" disabled={actionLoading} onClick={openCancelModal}>
                  إلغاء العقد
                </Button>
              ) : (
                <Button variant="secondary" size="sm" disabled={actionLoading} onClick={handleTrialRetrieval}>
                  {actionLoading ? 'جاري...' : 'سحب الجهاز'}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* عقد بدأ تجربةً ثم تحوّل إلى بيع قطعي — الأثر يبقى مرئياً بعد التحوّل. */}
      {data.startedAsTemporary && data.saleSubtype !== 'temporary' && (
        <div className="max-w-5xl mx-auto px-4 pt-4">
          <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4">
            <p className="text-sm font-bold text-emerald-900">✓ بيعة مثبَّتة بعد تجربة</p>
            <p className="text-xs text-emerald-700 mt-1">
              بدأ هذا العقد كعقد تجربة وثُبّتت بيعته
              {data.temporarySettledAt ? ` بتاريخ ${String(data.temporarySettledAt).slice(0, 10)}` : ''}.
              البنود المالية في ملحق تثبيت البيعة المرفق بالنسخة القانونية.
            </p>
            {data.temporarySettledAt && (
              <button
                type="button"
                onClick={openAmendment}
                disabled={amendmentLoading}
                className="mt-2 inline-flex items-center gap-1.5 text-xs font-bold text-emerald-800 underline underline-offset-2 hover:text-emerald-900 disabled:opacity-60"
              >
                <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                {amendmentLoading ? 'جارٍ فتح الملحق…' : 'عرض ملحق تثبيت البيعة'}
              </button>
            )}
          </div>
        </div>
      )}

      {isMaintenance && (
        <div className="max-w-5xl mx-auto px-4 pt-4">
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5">
            <p className="text-sm font-bold text-amber-900">هذا السجل من مسار عقود الصيانة القديم</p>
            <p className="text-xs text-amber-700 mt-1">
              المسار الحالي للأجهزة الخارجية أصبح عبر اتفاقيات الخدمة، وليس من شاشة العقود.
            </p>
          </div>
        </div>
      )}

      <div className="max-w-5xl mx-auto px-4 py-6 space-y-4">

        {/* ══ Group 1: رأس العقد ══════════════════════════════════════════════ */}
        <Card>
          <div className="text-sm font-mono text-sky-600 mb-2">{data.contractNumber ?? '—'}</div>
          <div className="flex items-center gap-3 flex-wrap mb-3">
            <h2 className="text-lg font-bold text-slate-800">
              {contractTitle(data.contractType, data.saleSubtype)}
            </h2>
            <StatusBadge status={data.status} />
            <InstallmentCurrencyBadge currency={data.installmentCurrency} />
            {data.branchName && (
              <Chip cls="bg-slate-100 text-slate-600">🏢 فرع التسجيل: {data.branchName}</Chip>
            )}
            {data.serviceBranchName && (
              <Chip cls="bg-sky-50 text-sky-700">🔧 فرع الخدمة: {data.serviceBranchName}</Chip>
            )}
          </div>
          <Divider />
          <div className="flex gap-6 text-sm text-slate-500 flex-wrap">
            <LabelVal label="تاريخ العقد" value={fmtDate(data.contractDate)} mono />
            <LabelVal label="تاريخ الإنشاء" value={fmtDateTime(data.createdAt)} mono />
            {data.createdByName && <LabelVal label="👤 منشئ العقد" value={data.createdByName} />}
            {/* لا سقوط إلى منشئ العقد: الإدخال ليس نسبة بيعة (DEC-CT-11). */}
            <LabelVal
              label="🏷️ صاحب البيعة"
              value={data.saleOwnerName || 'غير محدد'}
              valueCls={data.saleOwnerName ? '' : 'italic text-slate-400'}
            />
          </div>
        </Card>

        {/* ══ سجل الإلغاء ═════════════════════════════════════════════════════ */}
        {data.status === 'cancelled' && (
          <div className="bg-red-50 border border-red-200 rounded-2xl p-5">
            <p className="text-sm font-bold text-red-900">⛔ العقد ملغى</p>
            <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
              <LabelVal label="سبب الإلغاء" value={data.cancellation?.reasonLabel || 'غير محدد'} />
              <LabelVal label="تاريخ الإلغاء" value={fmtDateTime(data.cancellation?.cancelledAt)} mono />
              <LabelVal label="أُلغي بواسطة" value={data.cancellation?.cancelledByName || '—'} />
            </div>
            {finance.remaining.kind === 'voided' && finance.remaining.amount > 0 && (
              <p className="mt-3 text-xs text-red-800 leading-relaxed">
                أُبطل المتبقي ({fmtMoney(finance.remaining.amount)}) عند الإلغاء، فلم يعد ذمة على الزبون.
                الأقساط أدناه معروضة للتاريخ فقط.
              </p>
            )}
          </div>
        )}

        {/* ══ Groups 2+3: هوية المشتري + الجهاز ════════════════════════════ */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">

          {/* ── Group 2: هوية المشتري ──────────────────────────────────────── */}
          <Card>
            {/* الجزء أ: MiniSnapshot Header */}
            <div className="flex items-center gap-3">
              <ClientAvatar dataQuality={data.client?.dataQuality} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <button onClick={() => data.client && navigate(`/clients/${data.client.id}`)}
                    className="text-base font-bold text-slate-800 hover:text-sky-600 hover:underline transition-colors text-right">
                    {data.customerName ?? data.client?.name ?? '—'}
                    {data.client?.nickname ? ` (${data.client.nickname})` : ''}
                  </button>
                </div>
                <div className="text-sm text-slate-500 mt-0.5">
                  {data.client?.mobile && <span className="font-mono">{data.client.mobile}</span>}
                </div>
              </div>
            </div>

            <Divider />

            {/* الجزء ب: العنوان الكامل + المهنة */}
            {data.client?.geoPath?.length > 0 && (
              <div className="mb-4">
                <div className="text-xs font-medium text-slate-400 mb-1">📍 العنوان الكامل</div>
                <div className="text-sm text-slate-700">{data.client.geoPath.join(' → ')}</div>
                {data.client?.detailedAddress && (
                  <div className="text-sm text-slate-500 mt-0.5">{data.client.detailedAddress}</div>
                )}
                {data.client?.lat && data.client?.lng && (
                  <a href={`https://maps.google.com/?q=${data.client.lat},${data.client.lng}`}
                    target="_blank" rel="noopener noreferrer"
                    className="mt-2 text-xs text-sky-600 font-medium">🗺️ عرض على الخريطة</a>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
              <div>
                <div className="text-xs font-medium text-slate-400 mb-0.5">💼 المهنة</div>
                <div className={`text-sm ${data.client?.occupation ? 'text-slate-700' : 'text-slate-400 italic'}`}>
                  {data.client?.occupation || 'غير محدد'}
                </div>
              </div>
              <div>
                <div className="text-xs font-medium text-slate-400 mb-0.5">💼 مهنة الزوج/ة</div>
                <div className={`text-sm ${data.client?.spouseOccupation ? 'text-slate-700' : 'text-slate-400 italic'}`}>
                  {data.client?.spouseOccupation || 'غير محدد'}
                </div>
              </div>
            </div>

            <Divider />

            {/* الجزء ج: الهوية القانونية */}
            <div>
              <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wide">📋 الهوية القانونية</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-2 gap-x-4 text-sm">
                <LabelVal label="🆔 الرقم الوطني" value={data.client?.nationalId} mono />
                <LabelVal label="🎂 الميلاد" value={fmtDate(data.buyerBirthDate || data.client?.birthDate)} mono />
                <LabelVal label="👩‍👦 الأم" value={data.buyerMotherName || data.client?.motherName} />
                <LabelVal label="📋 السجل المدني" value={data.buyerNationalIdRegistry || data.client?.nationalIdRegistry} />
                <LabelVal label="🏛️ جهة الإصدار" value={data.buyerNationalIdIssuedBy || data.client?.nationalIdIssuedBy} />
                <LabelVal label="📅 تاريخ الإصدار" value={fmtDate(data.buyerNationalIdIssueDate || data.client?.nationalIdIssueDate)} mono />
                <LabelVal label="📦 الخانة" value={data.buyerNationalIdBox || data.client?.nationalIdBox} mono />
              </div>
            </div>

            {/* الجزء د: الملكية */}
            {data.ownershipDisplay && (
              <>
                <Divider />
                <div className="flex items-center justify-between text-sm flex-wrap gap-2">
                  <LabelVal label="المسؤول" value={data.ownershipDisplay} />
                </div>
              </>
            )}

            {/* الجزء هـ: وسطاء العقد */}
            {Array.isArray(data.contractReferrers) && data.contractReferrers.length > 0 && (
              <>
                <Divider />
                <div>
                  <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wide">🤝 وسيط البيعة</div>
                  <div className="flex flex-wrap gap-2">
                    {data.contractReferrers.map((referrer: any) => {
                      // Case-insensitive — stored values may be capitalized ("Client").
                      const t = String(referrer.referrerType || '').toLowerCase();
                      const typeLabel = t === 'client' || t === 'customer' ? 'زبون'
                        : t === 'employee' ? 'موظف'
                        : t === 'personal' ? 'شخصي'
                        : t === 'unknown' ? 'غير معروف'
                        : referrer.referrerType;
                      return (
                        <div key={referrer.id || referrer.referrerName} className="inline-flex items-center gap-2 rounded-full border border-sky-200 bg-sky-50 px-3 py-1 text-sm">
                          <span className="text-slate-700 font-medium">{referrer.referrerName}</span>
                          {referrer.referrerType && (
                            <span className="text-xs text-slate-400">({typeLabel})</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </Card>

          {/* ── Group 3: الجهاز والصيانة ───────────────────────────────────── */}
          <Card>
            <CardTitle>
              🖥️ {isDraftDevicePlan ? 'بيانات الجهاز المخطط' : 'الجهاز والصيانة'}
            </CardTitle>
            <div className="space-y-3">
              {isDraftDevicePlan && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800">
                  هذه بيانات مخططة ضمن مسودة العقد فقط. لم يُنشأ جهاز مركب للزبون، وسيتم إنشاء سجل الجهاز عند اعتماد العقد.
                </div>
              )}
              {data.deviceModelName && (
                <div className="flex justify-between items-center">
                  <span className="text-sm text-slate-500">الموديل:</span>
                  <span className="text-sm font-bold text-slate-800">{data.deviceModelName}</span>
                </div>
              )}
              {data.code && (
                <div className="flex justify-between items-center">
                  <span className="text-sm text-slate-500">الرمز:</span>
                  <span className="text-sm font-mono text-slate-700">{data.code}</span>
                </div>
              )}
              {data.serialNumber && (
                <div className="flex justify-between items-center">
                  <span className="text-sm text-slate-500">
                    {isDraftDevicePlan ? 'الرقم التسلسلي المخطط:' : 'الرقم التسلسلي:'}
                  </span>
                  <span className="text-sm font-mono text-slate-700">{data.serialNumber}</span>
                </div>
              )}
              {(data.maintenancePlan || data.warrantyMonths || data.deviceStatus) && <div className="h-px bg-slate-100"></div>}
              <div className="grid grid-cols-2 gap-3">
                {maintenanceIntervalLabel(data.warrantyMonths, data.warrantyVisits, data.maintenancePlan) && (
                  <div>
                    <span className="text-xs text-slate-400 block mb-1">دورة الصيانة</span>
                    <span className="text-sm text-slate-700">
                      {maintenanceIntervalLabel(data.warrantyMonths, data.warrantyVisits, data.maintenancePlan)}
                    </span>
                  </div>
                )}
                {data.deviceStatus && (
                  <div>
                    <span className="text-xs text-slate-400 block mb-1">
                      {isDraftDevicePlan ? 'الحالة المخططة عند الاعتماد' : 'حالة الجهاز'}
                    </span>
                    <DeviceStatusBadge status={data.deviceStatus} />
                  </div>
                )}
              </div>

              {/* ── الكفالات (DEC-CT-16): كفالة العقد ثم الذهبيات بالتسلسل ── */}
              {!isDraftDevicePlan && (
                <>
                  <div className="h-px bg-slate-100"></div>
                  <div>
                    <span className="text-xs text-slate-400 block mb-2">🛡️ الكفالات</span>
                    {warranties.length === 0 ? (
                      data.contractWarrantyEndDate ? (
                        <div className="flex items-center justify-between gap-2 text-sm text-slate-700">
                          <span>كفالة العقد حتى <span className="font-mono">{fmtDate(data.contractWarrantyEndDate)}</span></span>
                          {data.status === 'cancelled' && <Chip cls={WARRANTY_STATUS_UI.cancelled.cls}>ملغاة بإلغاء العقد</Chip>}
                        </div>
                      ) : data.warrantyMonths ? (
                        <div className="text-sm text-slate-700">
                          كفالة العقد {data.warrantyMonths} شهر
                          <span className="text-xs text-slate-400 mr-1">— تبدأ عند تشغيل الجهاز</span>
                        </div>
                      ) : (
                        <div className="text-sm text-slate-400 italic">لا توجد كفالة مسجلة</div>
                      )
                    ) : (
                      <div className="space-y-2">
                        {warranties.map((w: any) => {
                          const st = WARRANTY_STATUS_UI[w.status] ?? { cls: 'bg-slate-100 text-slate-500', label: labelOf({}, w.status) };
                          return (
                            <div key={w.id} className="flex items-center justify-between gap-2 text-sm">
                              <div className="min-w-0">
                                <span className={`font-bold ${w.warrantyType === 'golden' ? 'text-amber-700' : 'text-sky-700'}`}>
                                  {labelOf(WARRANTY_TYPE_LABELS, w.warrantyType)}
                                </span>
                                <span className="text-slate-500 font-mono text-xs mr-2">
                                  {w.startDate || w.endDate
                                    ? `${fmtDate(w.startDate)} ← ${fmtDate(w.endDate)}`
                                    : w.months ? `${w.months} شهر (تبدأ عند التشغيل)` : ''}
                                </span>
                              </div>
                              <Chip cls={st.cls}>{st.label}</Chip>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </Card>
        </div>

        {/* ══ Group 4: الملخص المالي ══════════════════════════════════════════ */}
        {!isMaintenance && !isFree && (
          <Card>
            <CardTitle>💰 الملخص المالي</CardTitle>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4 text-sm">
              {data.saleType && <LabelVal label="نوع البيع" value={labelOf(SALE_TYPE_LABELS, data.saleType)} />}
              {data.saleType === 'tradein' && data.oldContractNumber && (
                <LabelVal label="رقم العقد القديم" value={data.oldContractNumber} mono />
              )}
              {data.saleType === 'tradein' && data.oldDeviceCondition && (
                <LabelVal
                  label="حالة الجهاز القديم"
                  value={labelOf(OLD_DEVICE_CONDITION_LABELS, data.oldDeviceCondition)}
                />
              )}
              {data.saleSubtype && <LabelVal label="الفئة" value={saleSubtypeLabel(data.saleSubtype)} />}
              {data.saleSource && <LabelVal label="المصدر" value={labelOf(SALE_SOURCE_LABELS, data.saleSource)} />}
              {data.saleReferenceNumber && <LabelVal label="المرجع" value={data.saleReferenceNumber} mono />}
            </div>

            <Divider />

            <div className="space-y-2">
              {data.basePrice && (
                <div className="flex justify-between text-sm">
                  <span className="text-slate-500">السعر الأساسي</span>
                  <span className={`font-mono ${data.finalPrice && data.finalPrice < data.basePrice ? 'text-slate-400 line-through' : 'text-slate-700'}`}>
                    {fmtMoney(data.basePrice)}
                  </span>
                </div>
              )}
              {data.discount && data.discount.amount > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-slate-500">الخصم ({data.discount.percentage}%)</span>
                  <span className="font-mono text-red-600">-{fmtMoney(data.discount.amount)}</span>
                </div>
              )}
              {finance.extras > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-slate-500">رسوم وإضافات (من بنود العقد)</span>
                  <span className="font-mono text-slate-700">+{fmtMoney(finance.extras)}</span>
                </div>
              )}
              <div className="h-px bg-slate-200 my-2"></div>
              <div className="flex justify-between">
                <span className="text-slate-800 font-bold">السعر النهائي</span>
                <span className="font-mono text-slate-800 font-black text-lg">{fmtMoney(grandTotal)}</span>
              </div>
            </div>

            <Divider />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
              <LabelVal label="طريقة الدفع" value={
                <span className="inline-flex items-center gap-1.5 flex-wrap">
                  {labelOf(PAYMENT_LABELS, data.paymentType) ?? '—'}
                  <InstallmentCurrencyBadge currency={data.installmentCurrency} compact />
                </span>
              } />
              {finance.downPaymentShown != null && (
                <LabelVal label="الدفعة الأولى" value={fmtMoney(finance.downPaymentShown)} mono />
              )}
              {finance.installmentsSummary && (
                <LabelVal label="الأقساط" value={finance.installmentsSummary} mono />
              )}
            </div>

            <Divider />

            <div className="flex justify-between items-center text-sm flex-wrap gap-3">
              <div className="flex gap-6 flex-wrap">
                <LabelVal label="المدفوع (صافي)" value={fmtMoney(totalPaid)} valueCls="text-emerald-700 font-bold" mono />
                {finance.remaining.kind === 'voided' ? (
                  <LabelVal label="المتبقي" value={`0 ل.س — أُبطل ${fmtMoney(remaining)}`} valueCls="text-slate-500 font-bold" mono />
                ) : (
                  <LabelVal
                    label={finance.remaining.kind === 'planned' ? 'المتبقي (مخطط — غير مستحق قبل الاعتماد)' : 'المتبقي'}
                    value={fmtMoney(remaining)}
                    valueCls={remaining > 0 ? 'text-amber-700 font-bold' : 'text-emerald-700 font-bold'}
                    mono
                  />
                )}
              </div>
              {data.receiptNumber && <LabelVal label="رقم الإيصال" value={data.receiptNumber} mono />}
            </div>
            {usdLinkedSchedule && finance.remaining.kind === 'live' && remaining > 0 && (
              <p className="mt-2 text-xs text-blue-700">المتبقي محسوب بسعر صرف اليوم للأقساط المرتبطة بالدولار.</p>
            )}
            {finance.mismatch && (
              <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800 leading-relaxed">
                {finance.mismatch.kind === 'schedule'
                  ? `الأرقام المسجّلة لا تتطابق: الدفعة الأولى + الأقساط = ${fmtMoney(finance.mismatch.recorded)} بينما السعر النهائي ${fmtMoney(grandTotal)}. راجع كشف حساب الزبون قبل الاعتماد على المتبقي.`
                  : 'العقد مكتمل مالياً لكن الأرقام المسجّلة ما زالت تُظهر رصيداً — غالباً بيانات مهاجرة غير متطابقة. راجع كشف حساب الزبون.'}
              </div>
            )}
          </Card>
        )}

        {/* ══ Group 5: التسليم والتركيب ═══════════════════════════════════════ */}
        <Card>
          <CardTitle>📍 التسليم والتركيب</CardTitle>
          <div className="grid grid-cols-2 gap-4 mb-4">
            <LabelVal label="📅 تاريخ التسليم المتوقع" value={fmtDate(data.deliveryDate)} mono />
            <LabelVal label="🔧 تاريخ التركيب المتوقع" value={fmtDate(data.installationDate)} mono />
          </div>

          {(installationGeoPath.length > 0 || data.installationAddressText || mapsUrl) && (
            <>
              <Divider />
              <div>
                <div className="text-xs text-slate-400 block mb-1">📍 عنوان التركيب</div>
                {installationGeoPath.length > 0 && (
                  <div className="text-sm text-slate-700">{installationGeoPath.join(' → ')}</div>
                )}
                {data.installationAddressText && (
                  <div className="text-sm text-slate-500 mt-0.5">{data.installationAddressText}</div>
                )}
                {mapsUrl && (
                  <a href={mapsUrl} target="_blank" rel="noopener noreferrer"
                    className="mt-2 text-xs text-sky-600 font-medium hover:text-sky-700 flex items-center gap-1">
                    🗺️ عرض على الخريطة
                  </a>
                )}
              </div>
            </>
          )}
        </Card>

        {/* ══ Group 6: مصدر العقد وإغلاقه ════════════════════════════════════ */}
        {hasSourceOrClosing && (
          <Card>
            <CardTitle>🔗 مصدر العقد وإغلاقه</CardTitle>
            <div className="space-y-2 mb-4">
              {data.sourceVisit && (
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-slate-400">📌 مصدر الزيارة:</span>
                  <button onClick={() => navigate(`/field-visits/${data.sourceVisit}`)}
                    className="text-sky-600 font-mono hover:underline">#{data.sourceVisit}</button>
                </div>
              )}
              {data.sourceOpenTaskId && (
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-slate-400">📋 المهمة المفتوحة:</span>
                  <button
                    onClick={() => navigate(
                      (data.sourceOpenTaskType && getOpenTaskDetailPath(data.sourceOpenTaskType, data.sourceOpenTaskId))
                        || '/tasks/open',
                    )}
                    className="text-sky-600 font-mono hover:underline">#{data.sourceOpenTaskId}</button>
                </div>
              )}
              {data.sourceTaskOfferId && (
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-slate-400">💼 عرض المهمة:</span>
                  <span className="text-sky-600 font-mono">#{data.sourceTaskOfferId}</span>
                </div>
              )}
            </div>
            {(data.closingEmployeeName || data.closingDate || data.noClosingReasonName) && (
              <>
                <Divider />
                <div className="grid grid-cols-2 gap-4 text-sm">
                  {data.closingEmployeeName && <LabelVal label="👤 موظف الإغلاق" value={data.closingEmployeeName} />}
                  {data.closingDate && <LabelVal label="📅 تاريخ الإغلاق" value={fmtDate(data.closingDate)} mono />}
                  {!data.closingEmployeeName && data.noClosingReasonName && (
                    <div>
                      <span className="text-xs text-slate-400 block mb-1">سبب عدم الإغلاق</span>
                      <Chip cls="bg-red-100 text-red-600">{data.noClosingReasonName}</Chip>
                    </div>
                  )}
                </div>
              </>
            )}
          </Card>
        )}

        {/* ══ Group 7: بنود العقد ══════════════════════════════════════════════ */}
        {lineItems.length > 0 && (
          <Card className="!p-0 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100">
              <span className="text-base font-bold text-slate-800">📦 بنود العقد ({lineItems.length})</span>
            </div>
            <div className="grid gap-x-3 px-5 py-2.5 bg-slate-50 border-b border-slate-100 text-xs font-bold text-slate-400"
              style={{ gridTemplateColumns: '2rem 2fr 4rem 1fr 1fr' }}>
              <span>#</span><span>البيان</span><span>الكمية</span><span>سعر الوحدة</span><span>الإجمالي</span>
            </div>
            {lineItems.map((item: any, i: number) => (
              <div key={item.id ?? i}
                className="grid gap-x-3 px-5 py-3 border-b border-slate-50 hover:bg-slate-50/60 text-sm items-center"
                style={{ gridTemplateColumns: '2rem 2fr 4rem 1fr 1fr' }}>
                <span className="font-mono text-xs text-slate-400">{i + 1}</span>
                <span className="text-slate-700">{item.description ?? '—'}</span>
                <span className="text-slate-600">{item.quantity}</span>
                <span className="font-mono text-slate-600">{fmtMoney(item.unitPrice)}</span>
                <span className="font-mono font-bold text-slate-800">{fmtMoney(item.totalPrice)}</span>
              </div>
            ))}
            <div className="grid gap-x-3 px-5 py-3 bg-slate-50 text-xs font-bold text-slate-500"
              style={{ gridTemplateColumns: '2rem 2fr 4rem 1fr 1fr' }}>
              <span></span><span>المجموع</span><span></span><span></span>
              <span className="font-mono text-slate-800">
                {fmtMoney(lineItems.reduce((s: number, i: any) => s + Number(i.totalPrice), 0))}
              </span>
            </div>
          </Card>
        )}

        {/* ══ Group 8: دفعات العقد ════════════════════════════════════════════ */}
        <Card className="!p-0 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100">
            <span className="text-base font-bold text-slate-800">💳 دفعات العقد ({paymentEntries.length})</span>
          </div>
          {paymentEntries.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-slate-400">لا توجد دفعات مسجلة</div>
          ) : (
            <>
              <div className="overflow-x-auto">
              <div className="min-w-[760px]">
              <div className="grid gap-x-3 px-5 py-2.5 bg-slate-50 border-b border-slate-100 text-xs font-bold text-slate-400"
                style={{ gridTemplateColumns: PAYMENT_COLS }}>
                <span>#</span><span>التاريخ</span><span>النوع</span><span>الطريقة</span><span>المبلغ</span><span>المكافئ ل.س</span><span>المستلم</span><span>مرجع</span>
              </div>
              {paymentEntries.map((e: any, i: number) => {
                const isRefund = e.entryType === 'refund';
                const kind = isRefund
                  ? (e.reversesEntryId ? 'عكس تحصيل' : 'مرتجع')
                  : e.installmentId != null
                    ? `سداد قسط${e.installmentNumber ? ` #${e.installmentNumber}` : ''}`
                    : 'دفعة توقيع';
                return (
                  <div key={e.id ?? i}
                    className={`grid gap-x-3 px-5 py-3 border-b border-slate-50 hover:bg-slate-50/60 text-sm items-center ${isRefund ? 'bg-red-50/40' : ''}`}
                    style={{ gridTemplateColumns: PAYMENT_COLS }}>
                    <span className="font-mono text-xs text-slate-400">{i + 1}</span>
                    <span className="font-mono text-xs text-slate-600">{fmtDateTime(e.receivedAt)}</span>
                    <span className={`text-xs font-bold ${isRefund ? 'text-red-600' : 'text-slate-600'}`}>{kind}</span>
                    <span className="text-slate-700">{labelOf(METHOD_LABELS, e.method)}</span>
                    <span className="font-mono text-slate-700">
                      {e.method === 'barter'
                        ? <span className="text-purple-600 text-xs">{e.barterName}</span>
                        : `${Number(e.amountValue).toLocaleString('en-US')} ${e.currency === 'USD' ? '$' : 'ل.س'}`}
                    </span>
                    <span className={`font-mono font-bold ${isRefund ? 'text-red-600' : 'text-slate-800'}`}>
                      {isRefund ? '−' : ''}{fmtMoney(Number(e.amountSyp))}
                    </span>
                    <span className="text-xs text-slate-500 truncate">{e.receivedByName ?? '—'}</span>
                    <span className="font-mono text-slate-400 text-xs truncate">{e.referenceNumber ?? '—'}</span>
                  </div>
                );
              })}
              <div className="grid gap-x-3 px-5 py-3 bg-slate-50 text-xs font-bold text-slate-500"
                style={{ gridTemplateColumns: PAYMENT_COLS }}>
                <span></span><span>الصافي</span><span></span><span></span><span></span>
                <span className="font-mono text-emerald-700">{fmtMoney(totalPaid)}</span>
                <span></span><span></span>
              </div>
              </div>
              </div>
            </>
          )}
        </Card>

        {/* ══ Group 9: جدول الأقساط ═══════════════════════════════════════════
            جدول واحد يحمل الاستحقاق والمدفوع والمتبقي والمستحق اليوم. القسم
            المنفصل «الأقساط المفتوحة» كان تكراراً لصفوفه بتسميات الذمم القديمة. */}
        {data.paymentType === 'installment' && (
          <Card className="!p-0 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100">
              <span className="text-base font-bold text-slate-800">
                📆 {data.status === 'draft' ? 'جدول الأقساط المقترح' : 'جدول الأقساط'} ({installments.length})
              </span>
              <InstallmentCurrencyBadge currency={data.installmentCurrency} className="mr-2 align-middle" />
              {data.fx?.snapshotRate != null && (
                <div className="mt-1 text-xs text-blue-700">
                  مربوط بالدولار — سعر العقد: <b>{fmtMoney(Number(data.fx.snapshotRate))} / $</b>
                  {data.fx.currentRate != null && <> · سعر اليوم: <b>{fmtMoney(Number(data.fx.currentRate))} / $</b></>}
                  <span className="text-slate-400"> · تُحصَّل الأقساط بالليرة بسعر صرف يوم الدفع</span>
                </div>
              )}
              {data.status === 'draft' && (
                <div className="mt-1 text-xs text-indigo-700">الجدول مقترح ضمن المسودة ولا يصبح ذمة قبل اعتماد العقد.</div>
              )}
              {data.status === 'cancelled' && installmentTotals.remaining > 0 && (
                <div className="mt-1 text-xs text-slate-500">أرصدة الأقساط غير المسددة أُبطلت عند إلغاء العقد.</div>
              )}
              {scheduleMismatch && (
                <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">
                  الدفعة الأولى + الأقساط ({fmtMoney(scheduleMismatch.sum)}) لا تساوي سعر العقد ({fmtMoney(grandTotal)}) — الجدول مؤكَّد:
                  افتح العقد للتعديل، اضغط «إلغاء تأكيد الجدول»، عدّل الأقساط ثم أكّده من جديد.
                </div>
              )}
            </div>
            {installments.length === 0 ? (
              <div className="px-5 py-8 text-center text-sm text-slate-400">لا توجد أقساط مسجلة</div>
            ) : (
              <div className="overflow-x-auto">
                <div className={usdLinkedSchedule ? 'min-w-[820px]' : 'min-w-[620px]'}>
                  <div className="grid gap-x-3 px-5 py-2.5 bg-slate-50 border-b border-slate-100 text-xs font-bold text-slate-400"
                    style={{ gridTemplateColumns: scheduleCols }}>
                    <span>#</span><span>تاريخ الاستحقاق</span><span>المبلغ</span><span>المدفوع</span><span>المتبقي</span>
                    {usdLinkedSchedule && <><span>بالدولار</span><span>المستحق اليوم</span></>}
                    <span>الحالة</span>
                  </div>
                  {installments.map((inst: any, i: number) => {
                    const displayStatus = installmentDisplayStatus(inst, data.status);
                    const sm = INSTALLMENT_STATUS_UI[displayStatus];
                    const voided = displayStatus === 'voided';
                    return (
                      <div key={inst.id ?? i}
                        className={`grid gap-x-3 px-5 py-3 border-b border-slate-50 hover:bg-slate-50/60 text-sm items-center ${displayStatus === 'overdue' ? 'bg-red-50/30' : ''}`}
                        style={{ gridTemplateColumns: scheduleCols }}>
                        <span className="font-mono text-xs text-slate-400">{inst.installmentNumber}</span>
                        <span className="font-mono text-slate-600">{fmtDate(inst.dueDate)}</span>
                        <span className="font-mono font-bold text-slate-800">{fmtMoney(Number(inst.amountSyp))}</span>
                        <span className="font-mono text-emerald-700">{fmtMoney(Number(inst.paidAmount))}</span>
                        <span className={`font-mono ${voided ? 'text-slate-400 line-through' : 'text-amber-700'}`}>
                          {fmtMoney(Number(inst.remainingBalance))}
                        </span>
                        {usdLinkedSchedule && (
                          <>
                            <span className="font-mono text-blue-700" dir="ltr">
                              {inst.amountUsd != null ? '$' + Number(inst.amountUsd).toFixed(2) : '—'}
                              {inst.remainingUsd != null && Number(inst.remainingBalance) > 0 && Number(inst.remainingUsd) < Number(inst.amountUsd) && (
                                <span className="block text-xs text-slate-400">متبقٍ {'$' + Number(inst.remainingUsd).toFixed(2)}</span>
                              )}
                            </span>
                            <span className="font-mono text-blue-800">
                              {inst.usdDue && Number(inst.remainingBalance) > 0 && !voided
                                ? (inst.usdDue.dueTodaySyp != null ? fmtMoney(Number(inst.usdDue.dueTodaySyp)) : 'لا سعر')
                                : '—'}
                            </span>
                          </>
                        )}
                        <span><Chip cls={sm.cls}>{sm.label}</Chip></span>
                      </div>
                    );
                  })}
                  <div className="grid gap-x-3 px-5 py-3 bg-slate-50 text-xs font-bold text-slate-500"
                    style={{ gridTemplateColumns: scheduleCols }}>
                    <span></span><span>المجموع</span>
                    <span className="font-mono text-slate-800">{fmtMoney(installmentTotals.amount)}</span>
                    <span className="font-mono text-emerald-700">{fmtMoney(installmentTotals.paid)}</span>
                    <span className={`font-mono ${data.status === 'cancelled' ? 'text-slate-400 line-through' : 'text-amber-700'}`}>
                      {fmtMoney(installmentTotals.remaining)}
                    </span>
                    {usdLinkedSchedule && (
                      <>
                        <span></span>
                        <span className="font-mono text-blue-800">
                          {data.status === 'cancelled' ? '—' : fmtMoney(installmentTotals.dueToday)}
                        </span>
                      </>
                    )}
                    <span></span>
                  </div>
                </div>
              </div>
            )}
          </Card>
        )}

        {/* ══ Group 11: المهام المرتبطة ════════════════════════════════════════ */}
        <Card className="!p-0 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100">
            <span className="text-base font-bold text-slate-800">📋 المهام المرتبطة ({tasks.length})</span>
            {activeTasksCount > 0 && (
              <span className="ms-2 text-xs font-bold text-sky-700 bg-sky-50 rounded-full px-2 py-0.5">{activeTasksCount} جارية</span>
            )}
          </div>
          {tasks.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-slate-400">لا توجد مهام مرتبطة بهذا العقد</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {visibleTasks.map((t: any) => {
                const taskStatusMap: Record<string, { cls: string; label: string }> = {
                  open:          { cls: 'bg-sky-100 text-sky-700',      label: 'مفتوحة' },
                  assigned:      { cls: 'bg-violet-100 text-violet-700', label: 'مسندة' },
                  in_scheduling: { cls: 'bg-indigo-100 text-indigo-700', label: 'قيد الجدولة' },
                  scheduled:     { cls: 'bg-teal-100 text-teal-700',    label: 'مجدولة' },
                  in_execution:  { cls: 'bg-amber-100 text-amber-700',  label: 'قيد التنفيذ' },
                  completed:     { cls: 'bg-emerald-100 text-emerald-700', label: 'مكتملة' },
                  closed:        { cls: 'bg-slate-100 text-slate-600',  label: 'مغلقة' },
                  cancelled:     { cls: 'bg-red-100 text-red-600',      label: 'ملغاة' },
                };
                const ts = taskStatusMap[t.status] ?? { cls: 'bg-slate-100 text-slate-500', label: labelOf({}, t.status) };
                const isEmergency = t.taskFamily === 'emergency' || t.taskType === 'emergency_maintenance';
                const path = getOpenTaskDetailPath(t.taskType, t.id) ?? '/tasks/group/maintenance';
                return (
                  <div key={t.id} className="flex items-center justify-between gap-4 px-5 py-3.5 hover:bg-slate-50/60">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${isEmergency ? 'bg-rose-100 text-rose-500' : 'bg-sky-100 text-sky-500'}`}>
                        {isEmergency ? '⚡' : '🔧'}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-700 truncate">{t.taskLabel ?? t.taskType}</p>
                        {t.dueDate && <p className="text-xs text-slate-400 font-mono">{fmtDate(t.dueDate)}</p>}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Chip cls={ts.cls}>{ts.label}</Chip>
                      <button onClick={() => navigate(path)} className="text-xs text-sky-600 hover:underline font-mono">#{t.id}</button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {tasks.length > TASKS_PREVIEW && (
            <button
              onClick={() => setShowAllTasks(v => !v)}
              className="w-full px-5 py-3 border-t border-slate-100 text-sm font-bold text-sky-600 hover:bg-slate-50"
            >
              {showAllTasks ? 'عرض أقل' : `عرض كل المهام (${tasks.length - TASKS_PREVIEW} أخرى)`}
            </button>
          )}
        </Card>

        {/* الهدايا بعد المال والمهام: لوحة ثانوية كانت تحتل المرتبة الثانية
            بمساحة كبيرة حتى وهي فارغة، فتدفع بيانات الصفقة إلى الأسفل. */}
        <ContractGiftsPanel contract={data} />

        {/* ══ Group 12: ملاحظات الفاتورة ══════════════════════════════════════ */}
        {data.invoiceNotes && (
          <Card>
            <CardTitle>📝 ملاحظات الفاتورة</CardTitle>
            <div className="bg-slate-50 rounded-xl p-3 text-sm text-slate-700 min-h-[3rem] whitespace-pre-line">
              {data.invoiceNotes}
            </div>
          </Card>
        )}

      </div>

      {/* ══ Activation Modal ════════════════════════════════════════════════════ */}
      <Modal
        isOpen={showApprovalModal}
        onClose={() => setShowApprovalModal(false)}
        size="md"
        title="اعتماد العقد"
        footer={
          <div className="w-full flex gap-3">
            <Button fullWidth disabled={approvalLoading !== null || !approvalCloserId} loading={approvalLoading === 'approve'} onClick={handleApprove}>
              {approvalLoading === 'approve' ? 'جاري الاعتماد...' : 'موافقة واعتماد'}
            </Button>
            <Button variant="secondary" fullWidth onClick={() => setShowApprovalModal(false)}>
              إلغاء
            </Button>
          </div>
        }
      >
            <div className="p-6 space-y-4">
              {/* USD link (migr 493): no recomputation at approval — warn only. */}
              {data.fx?.snapshotRate != null && data.fx?.currentRate != null
                && Number(data.fx.snapshotRate) !== Number(data.fx.currentRate) && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-800 space-y-1">
                  <div className="font-bold">تنبيه: تغيّر سعر الصرف منذ تأكيد جدول الأقساط</div>
                  <div>
                    سعر العقد: <b>{fmtMoney(Number(data.fx.snapshotRate))}</b> ل.س / $ · سعر اليوم: <b>{fmtMoney(Number(data.fx.currentRate))}</b> ل.س / $
                    {data.fx.changePct != null && <> · التغيّر: <b dir="ltr">{data.fx.changePct > 0 ? '+' : ''}{data.fx.changePct}%</b></>}
                  </div>
                  <div>الأقساط تبقى على سعر العقد. يمكنك الاعتماد كما هو، أو إعادة العقد لتعديل الجدول وتأكيده من جديد.</div>
                </div>
              )}
              {data.paymentType === 'installment' && data.fx?.snapshotRate == null && data.fx?.usdLinkEnabled !== false
                && installments.some((i: any) => i.confirmed) && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
                  جدول الأقساط أُكّد قبل ربط الأقساط بالدولار — سيُعتمد العقد بالليرة فقط (غير مربوط بالدولار).
                  لربطه بالدولار: افتح العقد للتعديل، ألغِ تأكيد الجدول ثم أكّده من جديد.
                </div>
              )}
              <div>
                <label className="text-xs font-bold text-slate-500 mb-1 block">موظف التسكير</label>
                <Select<string>
                  value={approvalCloserId === '' ? '' : String(approvalCloserId)}
                  onChange={(v) => setApprovalCloserId(v ? Number(v) : '')}
                  options={[
                    { value: '', label: 'اختر موظف التسكير...' },
                    ...closers.map((closer: any) => ({
                      value: String(closer.id),
                      label: `${closer.name}${closer.roleDisplayName ? ` - ${closer.roleDisplayName}` : ''}`,
                    })),
                  ]}
                  className="w-full"
                />
                {closers.length === 0 && (
                  <p className="text-xs text-amber-600 mt-2">لا يوجد موظفو تسكير متاحون ضمن صلاحيات هذا الفرع.</p>
                )}
              </div>
              <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-3 text-xs text-emerald-800 leading-relaxed">
                عند الاعتماد سيتم تحويل العقد إلى نشط وإنشاء سجل الجهاز ومهمة التوصيل.
              </div>
            </div>
      </Modal>

      <Modal
        isOpen={!!approvalError}
        onClose={() => setApprovalError(null)}
        size="md"
        hideCloseButton
        className="border-t-4 border-rose-500"
        footer={approvalError && (
          <div className="w-full flex gap-2">
            {approvalError.issues.length > 0 && (
              <Button fullWidth onClick={() => { setApprovalError(null); setShowApprovalModal(false); navigate(`/contracts/${id}/edit`); }}>
                فتح العقد لإكمال البيانات
              </Button>
            )}
            <Button variant="secondary" fullWidth onClick={() => setApprovalError(null)}>
              حسناً
            </Button>
          </div>
        )}
      >
            {approvalError && (<div className="p-6">
            <div className="flex items-start gap-3 mb-4">
              <div className="w-10 h-10 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center text-lg font-bold shrink-0">!</div>
              <div className="flex-1">
                <h3 className="text-base font-bold text-slate-800 leading-tight">{approvalError.title}</h3>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">{approvalError.intro}</p>
              </div>
            </div>

            {approvalError.issues.length > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 mb-4">
                <p className="text-xs font-bold text-amber-800 mb-2">الحقول التي تحتاج إكمال:</p>
                <ul className="text-base text-amber-900 space-y-1 list-disc pr-5 leading-relaxed">
                  {approvalError.issues.map((issue, i) => (
                    <li key={i}>{issue}</li>
                  ))}
                </ul>
              </div>
            )}

            {approvalError.detail && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 mb-4">
                <p className="text-xs font-bold text-slate-500 mb-1">التفاصيل الفنية</p>
                <p className="text-xs text-slate-700 font-mono break-all leading-relaxed">{approvalError.detail}</p>
              </div>
            )}

            </div>)}
      </Modal>

      <Modal
        isOpen={showActivateModal}
        onClose={() => setShowActivateModal(false)}
        size="5xl"
        title="تثبيت البيعة"
      >
            <form onSubmit={handleActivatePayment} className="p-6 space-y-5">
              <div className="bg-sky-50 border border-sky-200 rounded-xl px-4 py-3">
                <p className="text-xs text-sky-800 leading-relaxed">
                  ستتحول التجربة إلى بيع قطعي على العقد نفسه، ويُجمَّد ملحق تثبيت البيعة حاملاً
                  هذه البنود المالية ليوقّعه الزبون. عقد الحيازة المؤقتة الأصلي يبقى بلا تعديل.
                </p>
              </div>

              {/* شروط السداد في صف واحد — الحقول قصيرة ولا تستحق عموداً لكلٍّ منها. */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-500 mb-1 block">طريقة الدفع</label>
                  <div className="grid grid-cols-2 gap-2">
                    {(['cash', 'installment'] as const).map(m => (
                      <button type="button" key={m}
                        onClick={() => { setActivatePaymentType(m); if (m === 'cash') setSettleInstallments([]); }}
                        className={`py-2.5 rounded-xl text-sm font-bold border transition-colors ${activatePaymentType === m ? 'bg-sky-600 text-white border-sky-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
                        {m === 'cash' ? 'نقدي' : 'أقساط'}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-500 mb-1 block">السعر النهائي (ل.س)</label>
                  <input type="number" value={activateFinalPrice} onChange={e => setActivateFinalPrice(Number(e.target.value))}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-sky-500" required />
                </div>
                {activatePaymentType === 'installment' && (
                  <>
                    <div>
                      <label className="text-xs font-bold text-slate-500 mb-1 block">الدفعة الأولى (ل.س)</label>
                      <input type="number" value={activateDownPayment} onChange={e => setActivateDownPayment(Number(e.target.value))}
                        className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-sky-500" />
                    </div>
                    <div className="grid grid-cols-2 gap-2 items-end">
                      <div>
                        <label className="text-xs font-bold text-slate-500 mb-1 block">عدد الأقساط</label>
                        <input type="number" min="1" max="60" value={activateInstallmentsCount} onChange={e => setActivateInstallmentsCount(Number(e.target.value))}
                          className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-sky-500" />
                      </div>
                      <button type="button" onClick={generateSettleInstallments}
                        className="w-full py-2.5 rounded-xl border-2 border-dashed border-amber-300 text-amber-600 hover:bg-amber-50 text-xs font-bold transition-colors">
                        توليد الجدول
                      </button>
                    </div>
                  </>
                )}
              </div>

              {activatePaymentType === 'installment' && (
                /* الجدول والبيانات القانونية جنباً إلى جنب على الشاشات الواسعة. */
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
                  <div className="space-y-3">
                  {settleInstallments.length === 0 && (
                    <div className="rounded-xl border-2 border-dashed border-slate-200 px-4 py-8 text-center">
                      <p className="text-xs text-slate-400 leading-relaxed">
                        لا يوجد جدول أقساط بعد.<br />
                        أدخل السعر والدفعة الأولى ثم اضغط «توليد الجدول»، أو أضف الأقساط يدوياً.
                      </p>
                    </div>
                  )}
                  {settleInstallments.length > 0 && (
                    <div className="rounded-xl border border-slate-200 overflow-hidden">
                      <div className="bg-slate-50 px-3 py-2 flex items-center justify-between border-b border-slate-100">
                        <span className="text-xs font-bold text-slate-700">جدول الأقساط</span>
                        <span className="text-xs text-slate-400">{settleInstallments.length} قسط</span>
                      </div>
                      {/* USD link (migr 493): settling into installments snapshots today's rate —
                          unless management switched the link off (migr 497). */}
                      <div className={'px-3 py-1.5 text-[11px] border-b ' + (!settleUsd ? 'bg-slate-50 text-slate-600 border-slate-100' : data.fx?.currentRate != null ? 'bg-blue-50 text-blue-700 border-blue-100' : 'bg-rose-50 text-rose-700 border-rose-100')}>
                        {!settleUsd
                          ? <>ربط الأقساط بالدولار موقوف حالياً من الإدارة — تُثبَّت الأقساط بالليرة السورية فقط.</>
                          : data.fx?.currentRate != null
                          ? <>يُثبَّت سعر صرف اليوم ({fmtMoney(Number(data.fx.currentRate))} ل.س / $) على العقد، ويُحسب لكل قسط مبلغه بالدولار.</>
                          : <>لا يوجد سعر صرف معتمد اليوم — سيُرفض التثبيت بالتقسيط حتى تُدخل الإدارة السعر.</>}
                      </div>
                      <table className="w-full text-sm">
                        <thead className="bg-slate-50 text-[11px] font-bold text-slate-500">
                          <tr>
                            <th className="px-2 py-1.5 text-right">#</th>
                            <th className="px-2 py-1.5 text-right">تاريخ الاستحقاق</th>
                            <th className="px-2 py-1.5 text-right">المبلغ ل.س</th>
                            {settleUsd && <th className="px-2 py-1.5 text-right">$</th>}
                            <th className="px-2 py-1.5" />
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-50">
                          {settleInstallments.map((inst, idx) => (
                            <tr key={idx} className="hover:bg-slate-50/40">
                              <td className="px-2 py-1.5 text-slate-400 text-xs">{idx + 1}</td>
                              <td className="px-2 py-1.5">
                                <DateField
                                  value={inst.dueDate}
                                  onChange={v => setSettleInstallments(prev => prev.map((d, i) => i === idx ? { ...d, dueDate: v } : d))}
                                  className="text-xs border border-slate-200 rounded pl-2 py-1 focus:outline-none focus:border-sky-400"
                                />
                              </td>
                              <td className="px-2 py-1.5">
                                <input type="number" min={0} value={inst.amountSyp} dir="ltr"
                                  onChange={e => setSettleInstallments(prev => prev.map((d, i) => i === idx ? { ...d, amountSyp: e.target.value, amountUsd: undefined } : d))}
                                  className="w-24 text-xs border border-slate-200 rounded px-2 py-1 font-mono focus:outline-none focus:border-sky-400" />
                              </td>
                              {settleUsd && <td className="px-2 py-1.5 text-xs font-mono text-blue-700" dir="ltr">
                                {/* Dual entry: USD typed → SYP = USD × today's central rate (server re-snapshots). */}
                                {data.fx?.currentRate ? (
                                  <input type="number" min={0} step="0.01" dir="ltr"
                                    value={inst.amountUsd ?? String(usdFromSyp(Number(inst.amountSyp) || 0, Number(data.fx.currentRate)))}
                                    onChange={e => {
                                      const v = e.target.value;
                                      const rate = Number(data.fx.currentRate);
                                      setSettleInstallments(prev => prev.map((d, i) => i === idx
                                        ? { ...d, amountUsd: v, amountSyp: v !== '' ? String(sypFromUsd(Number(v) || 0, rate)) : d.amountSyp }
                                        : d));
                                    }}
                                    className="w-20 text-xs border border-blue-200 rounded px-2 py-1 font-mono focus:outline-none focus:border-blue-400" />
                                ) : '—'}
                              </td>}
                              <td className="px-2 py-1.5">
                                <button type="button" aria-label="حذف القسط"
                                  onClick={() => setSettleInstallments(prev => prev.filter((_, i) => i !== idx))}
                                  className="text-red-400 hover:text-red-600 text-xs font-bold">✕</button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot className="bg-slate-50 border-t border-slate-200 text-xs font-bold">
                          <tr>
                            <td colSpan={2} className="px-2 py-1.5 text-slate-500">المجموع مع الدفعة الأولى</td>
                            <td className="px-2 py-1.5 font-mono text-slate-800">
                              {settleInstallmentsTotal + activateDownPayment}
                            </td>
                            {settleUsd && <td />}
                            <td />
                          </tr>
                        </tfoot>
                      </table>
                      <div className="px-3 py-2 bg-slate-50 border-t border-slate-200">
                        <button type="button"
                          onClick={() => setSettleInstallments(prev => [...prev, {
                            installmentNumber: prev.length + 1,
                            dueDate: '',
                            amountSyp: '0',
                          }])}
                          className="w-full py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 text-xs font-bold hover:bg-slate-50">
                          + إضافة قسط
                        </button>
                      </div>
                    </div>
                  )}

                  {settleInstallments.length > 0
                    && Math.abs(settleInstallmentsTotal + activateDownPayment - activateFinalPrice) > 1 && (
                    <div className="bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-xs text-red-700">
                      مجموع الأقساط والدفعة الأولى ({settleInstallmentsTotal + activateDownPayment}) لا يساوي
                      السعر النهائي ({activateFinalPrice})
                    </div>
                  )}
                  </div>

                  <div className="rounded-xl border border-slate-200 p-4">
                    <div className="mb-3 flex items-start justify-between gap-3">
                      <div>
                        <p className="text-xs font-bold text-slate-600">البيانات القانونية للمشتري</p>
                        <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                          إلزامية في البيع بالتقسيط. المسجَّل مسبقاً معبّأ ويمكن تصحيحه.
                        </p>
                      </div>
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold border ${
                        settleLegalMissing.length === 0
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-red-50 text-red-700 border-red-200'}`}>
                        {settleLegalMissing.length === 0
                          ? 'مكتملة'
                          : `ينقص ${settleLegalMissing.length}`}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      {SETTLE_LEGAL_FIELDS.map(field => {
                        const value = settleLegal[field.key] ?? '';
                        const issue = settleLegalIssues[field.key];
                        const isMissing = Boolean(issue);
                        const ring = isMissing
                          ? 'border-red-300 bg-red-50/40 focus:ring-red-400'
                          : 'border-slate-200 focus:ring-sky-500';
                        return (
                          <div key={field.key}>
                            <label className="text-[11px] font-bold text-slate-500 mb-1 flex items-center gap-1">
                              {field.label}
                              {isMissing && <span className="text-red-500">*</span>}
                            </label>
                            {field.type === 'date' ? (
                              <DateField
                                value={value}
                                onChange={v => setSettleLegal(prev => ({ ...prev, [field.key]: v }))}
                                className={`w-full bg-white border rounded-lg pr-8 pl-2 py-1.5 text-xs text-slate-800 text-right focus:outline-none focus:ring-2 ${ring}`}
                              />
                            ) : field.type === 'gender' ? (
                              <select
                                value={value}
                                onChange={e => setSettleLegal(prev => ({ ...prev, [field.key]: e.target.value }))}
                                className={`w-full border rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 ${ring}`}
                              >
                                <option value="">— اختر —</option>
                                <option value="male">ذكر</option>
                                <option value="female">أنثى</option>
                              </select>
                            ) : (
                              <input
                                type="text"
                                inputMode={field.key === 'nationalId' ? 'numeric' : undefined}
                                dir={field.key === 'nationalId' ? 'ltr' : undefined}
                                value={value}
                                onChange={e => setSettleLegal(prev => ({ ...prev, [field.key]: e.target.value }))}
                                className={`w-full border rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 ${ring} ${field.key === 'nationalId' ? 'font-mono text-left' : ''}`}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {settleLegalMissing.length > 0 && (
                      <div className="mt-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-[11px] leading-relaxed text-red-700">
                        أكمل قبل التثبيت: {settleLegalMissing.join('، ')}
                      </div>
                    )}
                  </div>
                </div>
              )}
              <div className="flex gap-3 pt-2 border-t border-slate-100">
                <Button type="submit" className="flex-1 mt-3" loading={activationLoading}>
                  {activationLoading ? 'جاري التثبيت...' : 'تأكيد تثبيت البيعة'}
                </Button>
                <Button variant="secondary" className="flex-1 mt-3" onClick={() => setShowActivateModal(false)}>
                  إلغاء
                </Button>
              </div>
            </form>
      </Modal>

      <Modal
        isOpen={showCancelModal}
        onClose={() => setShowCancelModal(false)}
        size="md"
        title="إلغاء العقد"
      >
        <div className="p-6 space-y-4">
          <p className="text-xs text-slate-600 leading-relaxed bg-amber-50 border border-amber-200 rounded-xl p-3">
            سيتم إلغاء مهام تسديد الذمم وإبطال الأقساط غير المدفوعة، وإخراج جهاز العقد من الصيانة الدورية،
            وإلغاء كفالة العقد. وإذا كان الجهاز لدى الزبون تُفتح مهمة سحب تعيده إلى الشركة.
            لا يمكن إلغاء عقد مستوفى المبالغ بالكامل.
          </p>
          <div>
            <label className="text-xs font-bold text-slate-500 mb-1 block">سبب الإلغاء</label>
            <select
              value={cancelReasonCode}
              onChange={e => { setCancelReasonCode(e.target.value); setCancelError(null); }}
              className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
            >
              <option value="">— اختر السبب —</option>
              {cancelReasons.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </div>
          {cancelError && <p className="text-sm text-rose-600">{cancelError}</p>}
          <div className="flex gap-3 pt-2">
            <Button fullWidth variant="danger" loading={actionLoading} disabled={actionLoading} onClick={submitCancelContract}>
              {actionLoading ? 'جاري الإلغاء...' : 'تأكيد الإلغاء'}
            </Button>
            <Button variant="secondary" fullWidth disabled={actionLoading} onClick={() => setShowCancelModal(false)}>
              تراجع
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
