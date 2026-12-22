import { labelOf } from '@golden-crm/shared';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowRight,
  BadgeCheck,
  Briefcase,
  Building2,
  CalendarDays,
  FileText,
  Gift,
  GraduationCap,
  ListChecks,
  Loader2,
  Lock,
  MapPin,
  MessageSquare,
  Phone,
  PackageCheck,
  Save,
  RefreshCw,
  History,
  ShieldCheck,
  UserCircle2,
  UserRound,
  UserRoundCog,
  Users,
} from '../components/ui/icons';
import { api } from '../lib/api';
import type { EmployeeDetail as EmployeeDetailType } from '../lib/types';
import { usePermissions } from '../hooks/usePermissions';
import { useRoleStore } from '../hooks/useRoleStore';
import { useAuthStore } from '../hooks/useAuthStore';
import { useBranchContextStore } from '../hooks/useBranchContextStore';
import { useBranchStore } from '../hooks/useBranchStore';
import EmployeeFormModal, { type EmployeeFormInitialValues } from '../components/employees/EmployeeFormModal';
import EmployeeStatusModal from '../components/employees/EmployeeStatusModal';
import EmployeeActivityTimeline from '../components/employees/EmployeeActivityTimeline';
import Button from '../components/ui/Button';
import Select from '../components/ui/Select';
import Checkbox from '../components/ui/Checkbox';
import { useSystemListsStore } from '../hooks/useSystemLists';
import { getUnifiedApplicationState, getUnifiedApplicationStateClasses } from '../lib/applicationState';
import GiftRecordsTable from '../components/gifts/GiftRecordsTable';
import type { GiftRecord } from '../data/gifts';

// ── Constants ────────────────────────────────────────────────────────────────

const STATUS_META: Record<EmployeeDetailType['status'], { label: string; className: string }> = {
  active:     { label: 'نشط',           className: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  vacation:   { label: 'إجازة',         className: 'bg-amber-50 text-amber-700 border border-amber-200' },
  suspended:  { label: 'موقوف',         className: 'bg-orange-50 text-orange-700 border border-orange-200' },
  terminated: { label: 'منتهي الخدمة',  className: 'bg-slate-100 text-slate-600 border border-slate-200' },
};

const STAGE_LABELS: Record<string, string> = {
  Submitted:        'استلام الطلب',
  Shortlisted:      'القائمة القصيرة',
  Interview:        'المقابلة',
  Training:         'التدريب',
  'Final Decision': 'القرار النهائي',
};

const DECISION_LABELS: Record<string, string> = {
  Qualified:   'مؤهل',
  Approved:    'معتمد',
  Passed:      'اجتاز',
  Hired:       'تم التوظيف',
  Rejected:    'مرفوض',
  Failed:      'راسب',
  Retraining:  'إعادة تدريب',
  Retreated:   'منسحب',
};

const SOURCE_LABELS: Record<string, string> = {
  'Mobile App':          'تطبيق الجوال',
  Website:               'الموقع الإلكتروني',
  'External Platforms':  'منصات خارجية',
  Internal:              'داخلي',
};

const REFERRER_TYPE_LABELS: Record<string, string> = {
  Personal:  'شخصي',
  Employee:  'موظف',
  Client:    'زبون',
  Unknown:   'مجهول',
};

const SOURCE_CHANNEL_LABELS: Record<string, string> = {
  Acquaintance: 'معرفة شخصية',
  PhoneCall:    'مكالمة هاتفية',
  SocialMedia:  'سوشال ميديا',
  App:          'سوشال ميديا',
  Campaign:     'حملة إعلانية',
};

const INTERVIEW_STATUS_LABELS: Record<string, string> = {
  'Interview Scheduled': 'مجدولة',
  'Interview Completed': 'مكتملة',
  'Interview Failed':    'مرفوضة',
};

const TRAINING_RESULT_LABELS: Record<string, string> = {
  Passed:      'اجتاز',
  Retraining:  'إعادة تدريب',
  Rejected:    'مرفوض',
  Retreated:   'منسحب',
};

// ── Tab definition ────────────────────────────────────────────────────────────

type TabKey = 'profile' | 'qualifications' | 'employment' | 'jobTasks' | 'gifts' | 'system' | 'hiring' | 'activity';

interface TabDef {
  key: TabKey;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const TABS: TabDef[] = [
  { key: 'profile',        label: 'الشخصية والتواصل', icon: UserRound     },
  { key: 'qualifications', label: 'المؤهلات',          icon: GraduationCap },
  { key: 'employment',     label: 'الوظيفة',            icon: Briefcase     },
  { key: 'jobTasks',       label: 'المهام الوظيفية',    icon: ListChecks    },
  { key: 'gifts',          label: 'الهدايا',            icon: Gift          },
  { key: 'system',         label: 'حساب النظام',        icon: Lock          },
  { key: 'hiring',         label: 'ملف التوظيف',        icon: FileText      },
  { key: 'activity',       label: 'السجل',              icon: History       },
];

// ── Form types ────────────────────────────────────────────────────────────────

type AccountForm = {
  username: string;
  password: string;
  roleId: string;
  isActive: boolean;
};

// ── Utility formatters ────────────────────────────────────────────────────────

function formatDate(value?: string | null) {
  return value ? new Date(value).toLocaleDateString('ar-IQ') : '—';
}
function formatGender(value?: string | null) {
  if (value === 'male') return 'ذكر';
  if (value === 'female') return 'أنثى';
  return value || '—';
}
function formatDrivingLicense(value?: boolean | null) {
  if (value === true) return 'نعم';
  if (value === false) return 'لا';
  return '—';
}
function formatContactType(value?: string | null) {
  if (value === 'mobile') return 'موبايل';
  if (value === 'landline') return 'هاتف ثابت';
  if (value === 'other') return 'آخر';
  return value || '—';
}
function formatContactStatus(value?: string | null) {
  if (value === 'active') return 'فعال';
  if (value === 'preferred') return 'مفضل';
  if (value === 'out-of-coverage') return 'خارج التغطية';
  if (value === 'unused') return 'غير مستخدم';
  return value || '—';
}

// ── Initial-values builder ────────────────────────────────────────────────────

function buildEmployeeInitialValues(detail: EmployeeDetailType): EmployeeFormInitialValues {
  return {
    employeeNumber:    detail.employeeNumber ?? null,
    firstName:         detail.firstName ?? '',
    fatherName:        detail.fatherName ?? '',
    lastName:          detail.lastName ?? '',
    birthDate:         detail.birthDate ?? '',
    gender:            detail.gender ?? '',
    maritalStatus:     detail.maritalStatus ?? '',
    militaryService:   detail.militaryService ?? '',
    residenceGovernorateId:  detail.residenceGovernorateId ?? null,
    residenceRegionId:       detail.residenceRegionId ?? null,
    residenceSubAreaId:      detail.residenceSubAreaId ?? null,
    residenceNeighborhoodId: detail.residenceNeighborhoodId ?? null,
    detailedAddress:   detail.detailedAddress ?? '',
    contacts:          detail.contacts ?? [],
    academicQualification: detail.academicQualification ?? '',
    specialization:    detail.specialization ?? '',
    yearsOfExperience: detail.yearsOfExperience != null ? String(detail.yearsOfExperience) : '',
    drivingLicense:    detail.drivingLicense === true ? 'yes' : detail.drivingLicense === false ? 'no' : '',
    hasCar:            detail.hasCar === true ? 'yes' : detail.hasCar === false ? 'no' : '',
    jobSkills:         detail.jobSkills ?? '',
    foreignLanguages:  detail.foreignLanguages ?? [],
    status:            detail.status,
    hireDate:          detail.hireDate ?? '',
    startWorkDate:     detail.startWorkDate ?? '',
    branchId:          detail.branchId ?? null,
    departmentId:      detail.departmentId ?? null,
    contractType:      detail.contractType ?? '',
    workType:          detail.workType ?? '',
    previousEmployment: detail.previousEmployment ?? '',
    directManagerId:   detail.directManagerId ?? null,
    jobTitle:          detail.jobTitle ?? '',
    referrerType:      detail.referrerType ? String(detail.referrerType) : '',
    sourceChannel:     detail.sourceChannel ? String(detail.sourceChannel) : '',
    referrerName:      detail.referrerName ?? '',
    referralNotes:     detail.referralNotes ?? '',
  };
}

// ── Shared UI components ──────────────────────────────────────────────────────

/** A horizontal label → value row. Renders nothing when value is empty. */
function InfoRow({ label, children, span }: { label: string; children: React.ReactNode; span?: boolean }) {
  return (
    <div className={`flex items-start gap-3 py-2 border-b border-slate-100 last:border-0 ${span ? 'col-span-2' : ''}`}>
      <span className="w-32 shrink-0 text-sm font-medium text-slate-500 leading-5">{label}</span>
      <span className="flex-1 text-sm font-semibold text-slate-800 leading-5 min-w-0">{children || '—'}</span>
    </div>
  );
}

function SectionCard({
  title,
  icon,
  accent = 'sky',
  children,
}: {
  title: string;
  icon: React.ReactNode;
  accent?: 'sky' | 'violet' | 'emerald' | 'amber' | 'rose';
  children: React.ReactNode;
}) {
  const colors: Record<string, string> = {
    sky:     'bg-sky-50 text-sky-600 border-sky-100',
    violet:  'bg-violet-50 text-violet-600 border-violet-100',
    emerald: 'bg-emerald-50 text-emerald-600 border-emerald-100',
    amber:   'bg-amber-50 text-amber-600 border-amber-100',
    rose:    'bg-rose-50 text-rose-600 border-rose-100',
  };
  return (
    <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
      <div className="flex items-center gap-2.5 px-4 py-2 border-b border-slate-100 bg-slate-50/60">
        <div className={`flex h-7 w-7 items-center justify-center rounded-lg border ${colors[accent]}`}>
          {icon}
        </div>
        <h4 className="text-sm font-bold text-slate-800">{title}</h4>
      </div>
      <div className="px-4">{children}</div>
    </div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

export default function EmployeeDetail() {
  const navigate = useNavigate();
  const { id }   = useParams();
  const employeeId = Number(id);

  const { roles, fetchRoles }   = useRoleStore();
  const { lists, fetchLists }   = useSystemListsStore();
  const { user }                = useAuthStore();
  const { branchId: contextBranchId } = useBranchContextStore();
  const { branches, fetchBranches } = useBranchStore();
  const { hasPermission }       = usePermissions();

  const canEditEmployee     = hasPermission('employees.edit');
  const canChangeStatus     = hasPermission('employees.change_status');
  const canManageSystemAccess = hasPermission('admin.roles.users.manage');
  const isSuperAdmin        = user?.isSuperAdmin === true;

  const [detail, setDetail]       = useState<EmployeeDetailType | null>(null);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState('');
  const [profileMessage, setProfileMessage] = useState('');
  const [accountMessage, setAccountMessage] = useState('');
  const [showEditModal, setShowEditModal]   = useState(false);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [showStatusModal, setShowStatusModal]     = useState(false);
  const [activityToken, setActivityToken] = useState(0);
  const [transferBranchId, setTransferBranchId]   = useState<number | ''>('');
  const [transferNote, setTransferNote]           = useState('');
  const [transferring, setTransferring]           = useState(false);
  const [transferError, setTransferError]         = useState('');
  // Extra branches the transfer would end; confirming with them shown accepts it.
  const [transferDrops, setTransferDrops]         = useState<string[]>([]);
  const [savingProfile, setSavingProfile]   = useState(false);
  const [savingAccount, setSavingAccount]   = useState(false);
  const [activeTab, setActiveTab]           = useState<TabKey>('profile');
  const [giftRecords, setGiftRecords]       = useState<GiftRecord[]>([]);
  const [giftRecordsError, setGiftRecordsError] = useState<string | null>(null);
  const [giftReloadToken, setGiftReloadToken]   = useState(0);

  const [profileForm, setProfileForm] = useState({
    name: '', mobile: '', branch: '', residence: '', jobTitle: '',
    status: 'active' as EmployeeDetailType['status'],
  });
  const [accountForm, setAccountForm] = useState<AccountForm>({
    username: '', password: '', roleId: '', isActive: true,
  });

  // ── Load employee ──────────────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;

    async function loadEmployee() {
      if (!employeeId) { setError('تعذر تحديد الموظف المطلوب'); setLoading(false); return; }
      setLoading(true);
      setError('');
      try {
        const data = await api.employees.get(employeeId) as EmployeeDetailType;
        if (cancelled) return;
        setDetail(data);
        setProfileForm({
          name: data.name, mobile: data.mobile,
          branch: data.branch ?? '', residence: data.residence ?? '',
          jobTitle: data.jobTitle ?? '', status: data.status,
        });
        setAccountForm({
          username: data.systemAccount?.username ?? '',
          password: '',
          roleId: data.systemAccount?.roleId ? String(data.systemAccount.roleId) : '',
          isActive: data.systemAccount?.isActive ?? true,
        });
      } catch (err: any) {
        if (!cancelled) setError(err.message ?? 'تعذر تحميل بيانات الموظف');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadEmployee();
    return () => { cancelled = true; };
  }, [employeeId]);

  useEffect(() => { if (canManageSystemAccess) fetchRoles(); }, [canManageSystemAccess, fetchRoles]);
  useEffect(() => { fetchLists({ category: 'job_title', activeOnly: true }); }, [fetchLists]);

  useEffect(() => {
    if (activeTab !== 'gifts' || !detail?.id) return;
    let cancelled = false;
    setGiftRecordsError(null);
    api.gifts.records.list({ employeeId: detail.id })
      .then(rows => { if (!cancelled) setGiftRecords(rows); })
      .catch((err: any) => {
        if (cancelled) return;
        setGiftRecords([]);
        setGiftRecordsError(err?.message ?? 'تعذر تحميل هدايا الموظف من الخادم');
      });
    return () => { cancelled = true; };
  }, [activeTab, detail?.id, giftReloadToken]);

  // ── Derived ────────────────────────────────────────────────────────────────

  const jobTitleOptions = lists
    .filter((item) => item.category === 'job_title' && item.isActive)
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .map((item) => ({ value: item.value, label: item.value, linkedRoleName: item.linkedRoleName }));

  const employeeInitialValues = useMemo(
    () => (detail ? buildEmployeeInitialValues(detail) : undefined),
    [detail],
  );

  const fixedBranchId   = !isSuperAdmin ? (user?.branchId ?? detail?.branchId ?? null) : (contextBranchId ?? null);
  const fixedBranchName = detail?.branch ?? (fixedBranchId != null ? `#${fixedBranchId}` : null);

  const activeRoles = roles.filter(
    (role) => role.isTemplate && role.templateId == null && (role.isActive || role.id === detail?.systemAccount?.roleId),
  );

  // ── Handlers ───────────────────────────────────────────────────────────────

  function openTransferModal() {
    void fetchBranches();
    setTransferBranchId('');
    setTransferNote('');
    setTransferError('');
    setTransferDrops([]);
    setShowTransferModal(true);
  }

  async function handleTransferBranch() {
    if (!detail || transferBranchId === '') return;
    setTransferring(true);
    setTransferError('');
    try {
      await api.employees.transferBranch(detail.id, {
        toBranchId: Number(transferBranchId),
        note: transferNote.trim() || null,
        confirmDropExtraBranches: transferDrops.length > 0,
      });
      const refreshed = await api.employees.get(detail.id) as EmployeeDetailType;
      setDetail(refreshed);
      setShowTransferModal(false);
      setActivityToken((t) => t + 1);
      setProfileMessage('تم نقل الموظف إلى الفرع الجديد.');
    } catch (err: any) {
      if (err?.payload?.code === 'EXTRA_BRANCHES') setTransferDrops(err.payload.extraBranches);
      else setTransferError(err?.message ?? 'تعذر نقل الموظف');
    } finally {
      setTransferring(false);
    }
  }

  async function handleSaveProfile(payload?: Record<string, unknown>) {
    if (!detail) return;
    setSavingProfile(true);
    setProfileMessage('');
    setError('');
    try {
      await api.employees.update(detail.id, payload ?? profileForm);
      const refreshed = await api.employees.get(detail.id) as EmployeeDetailType;
      setDetail(refreshed);
      setProfileForm({ name: refreshed.name, mobile: refreshed.mobile, branch: refreshed.branch ?? '',
        residence: refreshed.residence ?? '', jobTitle: refreshed.jobTitle ?? '', status: refreshed.status });
      setShowEditModal(false);
      setActivityToken((t) => t + 1);
      setProfileMessage('تم حفظ بيانات الموظف بنجاح');
    } catch (err: any) {
      setError(err.message ?? 'تعذر حفظ بيانات الموظف');
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleSaveSystemAccount() {
    if (!detail) return;
    setSavingAccount(true);
    setAccountMessage('');
    setError('');
    try {
      await api.employees.upsertSystemAccount(detail.id, {
        username:  accountForm.username,
        password:  accountForm.password,
        roleId:    Number(accountForm.roleId),
        isActive:  accountForm.isActive,
      });
      const refreshed = await api.employees.get(detail.id) as EmployeeDetailType;
      setDetail(refreshed);
      setAccountForm((cur) => ({ ...cur, password: '' }));
      setAccountMessage(detail.systemAccount ? 'تم تحديث حساب النظام والدور' : 'تم إنشاء حساب النظام وربطه بالموظف');
    } catch (err: any) {
      setError(err.message ?? 'تعذر حفظ حساب النظام');
    } finally {
      setSavingAccount(false);
    }
  }

  // ── Loading / error states ─────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="flex items-center gap-3 text-slate-500">
          <Loader2 className="w-5 h-5 animate-spin" />
          جاري تحميل ملف الموظف...
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center max-w-md w-full">
          <div className="w-14 h-14 rounded-2xl bg-rose-50 text-rose-500 flex items-center justify-center mx-auto mb-4">
            <UserRoundCog className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-800 mb-2">تعذر فتح ملف الموظف</h2>
          <p className="text-sm text-slate-500 leading-relaxed mb-5">
            {error || 'الموظف المطلوب غير موجود أو لا يمكن الوصول إليه.'}
          </p>
          <Button icon={ArrowRight} onClick={() => navigate('/employees')}>
            العودة إلى السجلات
          </Button>
        </div>
      </div>
    );
  }

  const statusMeta = STATUS_META[detail.status];
  const hiringState = detail.hiringApplication
    ? getUnifiedApplicationState({
        currentStage:         detail.hiringApplication.currentStage,
        applicationStatus:    detail.hiringApplication.applicationStatus,
        stageStatus:          detail.hiringApplication.stageStatus,
        decision:             detail.hiringApplication.decision,
        hasScheduledInterview: detail.hiringApplication.interviews.some(
          (i) => i.interviewStatus === 'Interview Scheduled',
        ),
      })
    : null;

  // ── Tab content renderers ──────────────────────────────────────────────────

  function renderProfile() {
    const statusColors: Record<string, string> = {
      active:           'bg-emerald-50 text-emerald-700 border-emerald-200',
      preferred:        'bg-sky-50 text-sky-700 border-sky-200',
      'out-of-coverage': 'bg-amber-50 text-amber-700 border-amber-200',
      unused:           'bg-slate-100 text-slate-500 border-slate-200',
    };
    return (
      <div className="grid gap-3 lg:grid-cols-2 items-start">
        {/* Identity */}
        <SectionCard title="البيانات الشخصية" icon={<UserRound className="h-3.5 w-3.5" />} accent="sky">
          <InfoRow label="رقم الموظف">{detail!.employeeNumber ? `#${detail!.employeeNumber}` : '—'}</InfoRow>
          <InfoRow label="الاسم الكامل">{detail!.name}</InfoRow>
          <InfoRow label="الاسم الأول">{detail!.firstName}</InfoRow>
          <InfoRow label="اسم الأب">{detail!.fatherName}</InfoRow>
          <InfoRow label="الكنية">{detail!.lastName}</InfoRow>
          <InfoRow label="تاريخ الميلاد">{formatDate(detail!.birthDate)}</InfoRow>
          <InfoRow label="الجنس">{formatGender(detail!.gender)}</InfoRow>
          <InfoRow label="الحالة الاجتماعية">{detail!.maritalStatus}</InfoRow>
          <InfoRow label="الخدمة العسكرية">{detail!.militaryService}</InfoRow>
        </SectionCard>

        <div className="space-y-3">
          {/* Contacts */}
          <SectionCard title="وسائل التواصل" icon={<Phone className="h-3.5 w-3.5" />} accent="emerald">
            {(!detail!.contacts || detail!.contacts.length === 0) ? (
              <p className="py-3 text-sm text-slate-400">لا توجد وسائل تواصل مسجلة.</p>
            ) : (
              detail!.contacts.map((contact, idx) => {
                const statusCls = statusColors[contact.status ?? 'active'] ?? statusColors.active;
                return (
                  <InfoRow key={contact.id || idx} label={`${formatContactType(contact.type)} #${idx + 1}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span dir="ltr" className="tracking-wide">
                        {contact.type === 'mobile' ? '+963 ' : (contact.areaCode ? `${contact.areaCode} ` : '')}
                        {contact.number || '—'}
                      </span>
                      <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${statusCls}`}>
                        {formatContactStatus(contact.status)}
                      </span>
                      {contact.hasWhatsApp && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-xs text-emerald-700 font-medium">
                          <MessageSquare className="h-3 w-3" /> واتساب
                        </span>
                      )}
                      {contact.label && (
                        <span className="rounded-full bg-slate-50 border border-slate-200 px-2 py-0.5 text-xs font-medium text-slate-500">{contact.label}</span>
                      )}
                    </div>
                  </InfoRow>
                );
              })
            )}
          </SectionCard>

          {/* Address */}
          <SectionCard title="عنوان الإقامة" icon={<MapPin className="h-3.5 w-3.5" />} accent="violet">
            <InfoRow label="المحافظة">{detail!.residenceGovernorate}</InfoRow>
            <InfoRow label="المنطقة">{detail!.residenceRegion}</InfoRow>
            <InfoRow label="الناحية">{detail!.residenceSubArea}</InfoRow>
            <InfoRow label="الحي">{detail!.residenceNeighborhood}</InfoRow>
            <InfoRow label="العنوان المختصر">{detail!.residenceShort || detail!.residence}</InfoRow>
            <InfoRow label="تفاصيل العنوان">{detail!.detailedAddress}</InfoRow>
          </SectionCard>
        </div>

        {/* Referral */}
        <div className="lg:col-span-2">
          <SectionCard title="الوسيط ومصدر التوظيف" icon={<Users className="h-3.5 w-3.5" />} accent="amber">
            <div className="grid md:grid-cols-3 md:gap-x-6">
              <InfoRow label="نوع الوسيط">{detail!.referrerType ? (labelOf(REFERRER_TYPE_LABELS, detail!.referrerType)) : undefined}</InfoRow>
              <InfoRow label="نوع التواصل">{detail!.sourceChannel ? (labelOf(SOURCE_CHANNEL_LABELS, detail!.sourceChannel)) : undefined}</InfoRow>
              <InfoRow label="اسم الوسيط">{detail!.referrerName}</InfoRow>
            </div>
            {detail!.referralNotes && (
              <div className="border-t border-slate-100">
                <InfoRow label="ملاحظات">{detail!.referralNotes}</InfoRow>
              </div>
            )}
          </SectionCard>
        </div>
      </div>
    );
  }

  function renderQualifications() {
    return (
      <div className="grid gap-3 lg:grid-cols-2 items-start">
        <SectionCard title="التعليم والخبرة" icon={<GraduationCap className="h-3.5 w-3.5" />} accent="violet">
          <InfoRow label="الشهادة العلمية">{detail!.academicQualification}</InfoRow>
          <InfoRow label="الاختصاص">{detail!.specialization}</InfoRow>
          <InfoRow label="سنوات الخبرة">
            {detail!.yearsOfExperience != null ? `${detail!.yearsOfExperience} سنة` : undefined}
          </InfoRow>
          <InfoRow label="رخصة القيادة">{formatDrivingLicense(detail!.drivingLicense)}</InfoRow>
          <InfoRow label="امتلاك سيارة">{formatDrivingLicense(detail!.hasCar)}</InfoRow>
          <InfoRow label="العمل السابق">{detail!.previousEmployment}</InfoRow>
        </SectionCard>

        <div className="space-y-3">
          <SectionCard title="اللغات الأجنبية" icon={<BadgeCheck className="h-3.5 w-3.5" />} accent="sky">
            {!detail!.foreignLanguages || detail!.foreignLanguages.length === 0 ? (
              <p className="py-3 text-sm text-slate-400">لم تُحدَّد لغات أجنبية.</p>
            ) : (
              <div className="flex flex-wrap gap-2 py-3">
                {detail!.foreignLanguages.map((lang) => (
                  <span key={lang} className="rounded-xl border border-sky-200 bg-sky-50 px-3 py-1 text-sm font-semibold text-sky-700">
                    {lang}
                  </span>
                ))}
              </div>
            )}
          </SectionCard>

          <SectionCard title="المهارات الوظيفية" icon={<ShieldCheck className="h-3.5 w-3.5" />} accent="emerald">
            {detail!.jobSkills ? (
              <p className="py-3 text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">{detail!.jobSkills}</p>
            ) : (
              <p className="py-3 text-sm text-slate-400">لم تُسجَّل مهارات.</p>
            )}
          </SectionCard>
        </div>
      </div>
    );
  }

  function renderEmployment() {
    return (
      <div className="grid gap-3 lg:grid-cols-2 items-start">
        <SectionCard title="بيانات التعيين" icon={<Briefcase className="h-3.5 w-3.5" />} accent="sky">
          <InfoRow label="الفرع">{detail!.branch}</InfoRow>
          <InfoRow label="القسم">{detail!.departmentName}</InfoRow>
          <InfoRow label="المسمى الوظيفي">{detail!.jobTitle}</InfoRow>
          <InfoRow label="المدير المباشر">{detail!.directManagerName}</InfoRow>
          <InfoRow label="نوع العقد">{detail!.contractType}</InfoRow>
          <InfoRow label="نوع العمل">{detail!.workType}</InfoRow>
          {canEditEmployee && (
            <div className="pt-3">
              <Button variant="secondary" size="sm" onClick={openTransferModal}>
                <ArrowRight className="h-3.5 w-3.5" />
                نقل إلى فرع آخر
              </Button>
            </div>
          )}
        </SectionCard>

        <SectionCard title="التواريخ" icon={<CalendarDays className="h-3.5 w-3.5" />} accent="emerald">
          <InfoRow label="تاريخ التوظيف">{formatDate(detail!.hireDate)}</InfoRow>
          <InfoRow label="تاريخ بدء العمل">{formatDate(detail!.startWorkDate)}</InfoRow>
          {detail!.endOfServiceDate ? (
            <InfoRow label="تاريخ إيقاف الخدمة">{formatDate(detail!.endOfServiceDate)}</InfoRow>
          ) : null}
          <InfoRow label="تاريخ إنشاء السجل">{formatDate(detail!.createdAt)}</InfoRow>
        </SectionCard>

      </div>
    );
  }

  function renderJobTasks() {
    const roleName = detail!.systemAccount?.roleDisplayName;
    const tasks = detail!.jobTasks ?? [];

    if (!detail!.systemAccount) {
      return (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50 px-5 py-8 text-center">
          <ListChecks className="w-8 h-8 text-slate-300 mx-auto mb-3" />
          <div className="text-sm font-semibold text-slate-600">لا يوجد دور مسند لهذا الموظف بعد</div>
          <p className="text-xs text-slate-400 mt-1">تظهر المهام الوظيفية هنا بعد إنشاء حساب نظام وإسناد دور للموظف.</p>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <div className="rounded-2xl border border-emerald-100 bg-emerald-50 px-4 py-2.5 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-emerald-600 mb-1">الدور المسند</div>
            <div className="text-sm font-bold text-emerald-900">{roleName || '—'}</div>
          </div>
          <span className="rounded-full border border-emerald-200 bg-white px-3 py-1 text-xs font-bold text-emerald-700">
            {tasks.length} مهمة
          </span>
        </div>

        {tasks.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50 px-5 py-8 text-center">
            <ListChecks className="w-8 h-8 text-slate-300 mx-auto mb-3" />
            <div className="text-sm font-semibold text-slate-600">لا توجد مهام معرفة لهذا الدور</div>
            <p className="text-xs text-slate-400 mt-1">يمكن إضافتها من إدارة الأدوار ثم زر المهام الخاص بالدور.</p>
          </div>
        ) : (
          <div className="grid gap-3">
            {tasks.map((task, index) => (
              <div key={task.id} className="rounded-2xl border border-slate-200 bg-white px-4 py-2.5 flex gap-4">
                <div className="w-8 h-8 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-700 flex items-center justify-center text-xs font-black shrink-0">
                  {index + 1}
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-bold text-slate-900">{task.title}</div>
                  {task.description && (
                    <p className="mt-1 text-sm text-slate-500 leading-relaxed whitespace-pre-wrap">{task.description}</p>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  function renderGifts() {
    const records = giftRecords;
    const promisedCount = records.filter(record => record.status === 'promised').length;
    const readyCount = records.filter(record => record.status === 'approved_for_delivery' || record.status === 'delivery_task_created').length;
    const doneCount = records.filter(record => record.status === 'delivered' || record.status === 'delivered_manually').length;

    return (
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="rounded-2xl border border-amber-100 bg-amber-50 px-4 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-amber-700">وعود مفتوحة</div>
                <div className="mt-1 text-xl font-black text-slate-900">{promisedCount}</div>
              </div>
              <Gift className="h-6 w-6 text-amber-600" />
            </div>
          </div>
          <div className="rounded-2xl border border-sky-100 bg-sky-50 px-4 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-sky-700">جاهزة للتسليم</div>
                <div className="mt-1 text-xl font-black text-slate-900">{readyCount}</div>
              </div>
              <PackageCheck className="h-6 w-6 text-sky-600" />
            </div>
          </div>
          <div className="rounded-2xl border border-emerald-100 bg-emerald-50 px-4 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-emerald-700">تم تأكيدها يدوياً</div>
                <div className="mt-1 text-xl font-black text-slate-900">{doneCount}</div>
              </div>
              <ShieldCheck className="h-6 w-6 text-emerald-600" />
            </div>
          </div>
        </div>

        <SectionCard title="هدايا الموظف" icon={<Gift className="h-3.5 w-3.5" />} accent="amber">
          <div className="py-3">
            <p className="mb-2 text-xs leading-6 text-slate-500">
              يعرض هذا التبويب وعود الهدايا التي يكون الموظف مستفيدا منها كوسيط داخلي. هذه السجلات لا تنشئ مهمة تسليم ميدانية، ويتم تأكيد التسليم يدويا.
            </p>
            {giftRecordsError && (
              <div className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">
                {giftRecordsError}
              </div>
            )}
            <GiftRecordsTable records={records} compact onChanged={() => setGiftReloadToken(t => t + 1)} />
          </div>
        </SectionCard>
      </div>
    );
  }

  function renderSystemAccount() {
    return (
      <div className="max-w-xl space-y-3">
        {/* Current account status */}
        <div className={`rounded-2xl border p-4 flex items-start gap-4 ${detail!.systemAccount ? 'border-emerald-200 bg-emerald-50' : 'border-dashed border-slate-200 bg-slate-50'}`}>
          <div className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl ${detail!.systemAccount ? 'bg-emerald-500 text-white' : 'bg-slate-200 text-slate-500'}`}>
            <Lock className="h-4 w-4" />
          </div>
          <div className="flex-1">
            <div className="text-sm font-bold text-slate-900">
              {detail!.systemAccount ? 'الحساب مرتبط بهذا الموظف' : 'لا يوجد حساب نظام مرتبط بعد'}
            </div>
            <div className="mt-1 text-xs text-slate-500 leading-relaxed">
              {detail!.systemAccount
                ? `اسم الدخول: ${detail!.systemAccount.username} · الدور: ${detail!.systemAccount.roleDisplayName || '—'}`
                : 'يمكنك إنشاء حساب نظام لهذا الموظف وتحديد دوره مباشرة من هنا.'}
            </div>
          </div>
          {detail!.systemAccount && (
            <span className={`rounded-full border px-2.5 py-1 text-xs font-bold shrink-0 ${detail!.systemAccount.isActive ? 'bg-emerald-100 text-emerald-700 border-emerald-200' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
              {detail!.systemAccount.isActive ? 'مفعّل' : 'موقوف'}
            </span>
          )}
        </div>

        {canManageSystemAccess ? (
          <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100 overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50/60">
              <h4 className="text-sm font-bold text-slate-800">إعدادات الحساب</h4>
            </div>
            <div className="p-4 space-y-3">
              <label className="block">
                <span className="block text-xs font-semibold text-slate-500 mb-2">اسم الدخول</span>
                <input
                  value={accountForm.username}
                  onChange={(e) => setAccountForm((c) => ({ ...c, username: e.target.value }))}
                  placeholder="مثال: ahmed.ali"
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
              </label>

              <label className="block">
                <span className="block text-xs font-semibold text-slate-500 mb-2">
                  {detail!.systemAccount ? 'كلمة مرور جديدة (اتركها فارغة للإبقاء)' : 'كلمة المرور الأولية'}
                </span>
                <input
                  type="password"
                  value={accountForm.password}
                  onChange={(e) => setAccountForm((c) => ({ ...c, password: e.target.value }))}
                  placeholder={detail!.systemAccount ? '••••••••' : 'كلمة مرور قوية'}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
              </label>

              <label className="block">
                <span className="block text-xs font-semibold text-slate-500 mb-2">الدور الإداري</span>
                <Select<string>
                  value={accountForm.roleId}
                  onChange={(v) => setAccountForm((c) => ({ ...c, roleId: v }))}
                  options={[
                    { value: '', label: 'اختر دورًا' },
                    ...activeRoles.map((role) => ({ value: String(role.id), label: role.displayName })),
                  ]}
                  className="w-full"
                />
              </label>

              <label className="flex items-center justify-between rounded-xl border border-slate-200 px-3 py-2 cursor-pointer hover:bg-slate-50 transition-colors">
                <div>
                  <div className="text-sm font-semibold text-slate-800">تفعيل الحساب</div>
                  <div className="text-xs text-slate-500 mt-0.5">إيقاف الوصول بدون حذف الربط</div>
                </div>
                <Checkbox
                  bare
                  checked={accountForm.isActive}
                  onCheckedChange={(v) => setAccountForm((c) => ({ ...c, isActive: v }))}
                />
              </label>
            </div>

            <div className="flex items-center justify-between px-4 py-2.5 bg-slate-50/60">
              {accountMessage ? (
                <span className="text-sm text-emerald-600 font-medium">{accountMessage}</span>
              ) : <span />}
              <Button
                icon={Save}
                loading={savingAccount}
                disabled={savingAccount}
                onClick={handleSaveSystemAccount}
              >
                {detail!.systemAccount ? 'حفظ الدور والحساب' : 'إنشاء حساب وربط الدور'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-500 leading-relaxed">
            عرض فقط — تحتاج إلى صلاحية إدارة الأدوار لتعديل حساب النظام.
          </div>
        )}
      </div>
    );
  }

  function renderHiring() {
    const app = detail!.hiringApplication;
    if (!app) {
      return (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50 px-5 py-8 text-center">
          <FileText className="w-8 h-8 text-slate-300 mx-auto mb-3" />
          <div className="text-sm font-semibold text-slate-600">لا توجد بيانات توظيف مرتبطة</div>
          <p className="text-xs text-slate-400 mt-1">هذا السجل لم يُنشأ من طلب توظيف، أو لم يتم ربط الطلب به بعد.</p>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        {/* Summary chips */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[
            { label: 'رقم الطلب', value: `#${app.id}` },
            { label: 'المصدر', value: labelOf(SOURCE_LABELS, app.applicationSource)},
            { label: 'المرحلة', value: labelOf(STAGE_LABELS, app.currentStage)},
            { label: 'الحالة', value: (
              <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-bold ${getUnifiedApplicationStateClasses(hiringState?.tone || 'default')}`}>
                {hiringState?.label || '—'}
              </span>
            ) },
          ].map((chip) => (
            <div key={chip.label} className="rounded-2xl border border-slate-200 bg-white px-3 py-2">
              <div className="text-xs text-slate-400 mb-0.5">{chip.label}</div>
              <div className="text-sm font-bold text-slate-900">{chip.value}</div>
            </div>
          ))}
        </div>

        <div className="grid gap-3 lg:grid-cols-2 items-start">
          {/* Applicant */}
          <SectionCard title="بيانات المتقدم" icon={<UserRound className="h-3.5 w-3.5" />} accent="sky">
            <InfoRow label="الاسم">
              {[app.applicant?.firstName, app.applicant?.lastName].filter(Boolean).join(' ')}
            </InfoRow>
            <InfoRow label="الجوال">{app.applicant?.mobileNumber}</InfoRow>
            <InfoRow label="المؤهل">{app.applicant?.academicQualification}</InfoRow>
            <InfoRow label="الاختصاص">{app.applicant?.specialization}</InfoRow>
            <InfoRow label="سنوات الخبرة">
              {app.applicant?.yearsOfExperience != null ? `${app.applicant.yearsOfExperience} سنة` : undefined}
            </InfoRow>
            <InfoRow label="الموقع">{app.applicant?.cityOrArea || app.applicant?.governorate}</InfoRow>
          </SectionCard>

          {/* Vacancy */}
          <SectionCard title="بيانات الشاغر" icon={<Briefcase className="h-3.5 w-3.5" />} accent="violet">
            <InfoRow label="الشاغر">{app.vacancy?.title}</InfoRow>
            <InfoRow label="الفرع">{app.vacancy?.branch}</InfoRow>
            <InfoRow label="نوع العمل">{app.vacancy?.workType}</InfoRow>
            <InfoRow label="الموقع">{app.vacancy?.cityOrArea || app.vacancy?.governorate}</InfoRow>
            <InfoRow label="المؤهل المطلوب">{app.vacancy?.requiredCertificate}</InfoRow>
            <InfoRow label="الاختصاص المطلوب">{app.vacancy?.requiredMajor}</InfoRow>
          </SectionCard>

          {/* Interviews */}
          <SectionCard title="سجل المقابلات" icon={<CalendarDays className="h-3.5 w-3.5" />} accent="emerald">
            {app.interviews.length === 0 ? (
              <p className="py-3 text-sm text-slate-400">لا توجد مقابلات مسجلة.</p>
            ) : (
              <div className="space-y-2 py-2">
                {app.interviews.map((interview) => (
                  <div key={interview.id} className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-800">{interview.interviewerName}</span>
                      <span className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-xs font-bold text-slate-700">
                        {labelOf(INTERVIEW_STATUS_LABELS, interview.interviewStatus)}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 mt-1.5 text-xs text-slate-500">
                      <span>{interview.interviewType}</span>
                      <span>{formatDate(interview.interviewDate)}</span>
                      {interview.interviewTime && <span>{interview.interviewTime}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>

          {/* Training */}
          <SectionCard title="سجل التدريب" icon={<GraduationCap className="h-3.5 w-3.5" />} accent="amber">
            {app.trainings.length === 0 ? (
              <p className="py-3 text-sm text-slate-400">لا توجد دورات تدريب مرتبطة.</p>
            ) : (
              <div className="space-y-2 py-2">
                {app.trainings.map((training) => (
                  <div key={training.id} className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-800">{training.trainingName}</span>
                      <span className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-xs font-bold text-slate-700">
                        {training.result ? (labelOf(TRAINING_RESULT_LABELS, training.result)) : 'بدون نتيجة'}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 mt-1.5 text-xs text-slate-500">
                      {training.trainer && <span>{training.trainer}</span>}
                      {training.branch && <span>{training.branch}</span>}
                      <span>{formatDate(training.startDate)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>

        {/* Decision notes */}
        <SectionCard title="قرارات وملاحظات التوظيف" icon={<BadgeCheck className="h-3.5 w-3.5" />} accent="rose">
          <div className="grid md:grid-cols-3">
            <InfoRow label="القرار">{app.decision ? (labelOf(DECISION_LABELS, app.decision)) : undefined}</InfoRow>
            <InfoRow label="تاريخ الطلب">{formatDate(app.createdAt)}</InfoRow>
            <InfoRow label="التصعيد">{app.isEscalated ? 'مصعد للإدارة' : 'غير مصعد'}</InfoRow>
          </div>
          {app.internalNotes && (
            <div className="mt-1 mb-3 rounded-xl bg-slate-50 border border-slate-100 px-4 py-3">
              <div className="text-xs text-slate-400 mb-1.5">الملاحظات الداخلية</div>
              <p className="text-sm text-slate-700 whitespace-pre-wrap leading-relaxed">{app.internalNotes}</p>
            </div>
          )}
        </SectionCard>
      </div>
    );
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="h-full overflow-y-auto bg-slate-50" dir="rtl">
      <div className="px-4 py-3 space-y-3">

        {/* ── Hero card ───────────────────────────────────────────────────── */}
        <div className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          {/* Decorative top bar */}
          <div className="h-1 bg-gradient-to-l from-sky-400 via-sky-500 to-indigo-500" />

          <div className="px-4 py-3">
            <div className="flex flex-col gap-3 md:flex-row md:items-start">
              {/* Back + avatar */}
              <div className="flex items-start gap-3">
                <button
                  onClick={() => navigate('/employees')}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-xl border border-slate-200 bg-white text-slate-400 hover:text-sky-600 hover:border-sky-200 transition-colors shrink-0"
                  title="العودة إلى الموظفين"
                >
                  <ArrowRight className="w-4 h-4" />
                </button>
                <div className="relative shrink-0">
                  <div className="w-12 h-12 rounded-xl overflow-hidden border-2 border-slate-200 bg-white shadow-sm">
                    {detail.avatar ? (
                      <img src={detail.avatar} alt={detail.name} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center bg-sky-50 text-sky-500">
                        <UserCircle2 className="w-6 h-6" />
                      </div>
                    )}
                  </div>
                  {/* Online-ish status dot */}
                  <span className={`absolute -bottom-1 -left-1 w-3.5 h-3.5 rounded-full border-2 border-white ${detail.status === 'active' ? 'bg-emerald-400' : detail.status === 'vacation' ? 'bg-amber-400' : detail.status === 'suspended' ? 'bg-orange-400' : 'bg-slate-300'}`} />
                </div>
              </div>

              {/* Identity */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h1 className="text-xl font-bold text-slate-800 leading-tight">{detail.name}</h1>
                  <span className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${statusMeta.className}`}>
                    {statusMeta.label}
                  </span>
                  {detail.systemAccount && (
                    <span className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${detail.systemAccount.isActive ? 'bg-violet-50 text-violet-700 border-violet-200' : 'bg-slate-100 text-slate-500 border-slate-200'}`}>
                      {detail.systemAccount.isActive ? '● متصل بالنظام' : '○ موقوف'}
                    </span>
                  )}
                </div>

                <p className="mt-0.5 text-sm font-medium text-sky-600">{detail.jobTitle || '—'}</p>

                {/* Quick info pills */}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {detail.branch && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                      <Building2 className="h-3.5 w-3.5 text-slate-400" /> {detail.branch}
                    </span>
                  )}
                  {detail.departmentName && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                      <Briefcase className="h-3.5 w-3.5 text-slate-400" /> {detail.departmentName}
                    </span>
                  )}
                  {detail.mobile && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                      <Phone className="h-3.5 w-3.5 text-slate-400" /> {detail.mobile}
                    </span>
                  )}
                  {detail.directManagerName && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                      <UserRoundCog className="h-3.5 w-3.5 text-slate-400" /> {detail.directManagerName}
                    </span>
                  )}
                  {detail.residenceShort && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                      <MapPin className="h-3.5 w-3.5 text-slate-400" /> {detail.residenceShort}
                    </span>
                  )}
                </div>
              </div>

              {/* Action + linked hiring badge */}
              <div className="flex flex-wrap items-center gap-2 md:shrink-0">
                {canEditEmployee && (
                  <Button
                    size="sm"
                    icon={Save}
                    onClick={() => { setProfileMessage(''); setError(''); setShowEditModal(true); }}
                  >
                    تعديل البيانات
                  </Button>
                )}
                {canChangeStatus && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={RefreshCw}
                    onClick={() => { setProfileMessage(''); setShowStatusModal(true); }}
                  >
                    تغيير الحالة
                  </Button>
                )}
                {detail.hiringApplication && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={FileText}
                    onClick={() => navigate(`/jobs/applications/${detail.hiringApplication!.id}`)}
                  >
                    طلب التوظيف
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* Hiring application linked notice */}
          {detail.hiringApplication && (
            <div className="mx-4 mb-3 rounded-xl border border-sky-100 bg-sky-50 px-3 py-2 text-xs text-sky-700 font-medium">
              هذا السجل مرتبط بطلب توظيف — يمكنك مراجعة المقابلات والتدريب في تبويب "ملف التوظيف".
            </div>
          )}
        </div>

        {/* ── Error banner ─────────────────────────────────────────────────── */}
        {error && (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {error}
          </div>
        )}
        {profileMessage && (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700 font-medium">
            {profileMessage}
          </div>
        )}

        {/* ── Tab bar ──────────────────────────────────────────────────────── */}
        <div className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div>
            <div className="flex flex-wrap gap-1 border-b border-[#E3E7EC] px-2">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.key;
                // Show a dot on the hiring tab when there's linked application
                const hasDot = tab.key === 'hiring' && Boolean(detail.hiringApplication);
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setActiveTab(tab.key)}
                    className={`relative flex items-center gap-1.5 px-3 py-2.5 text-sm font-semibold transition-colors whitespace-nowrap ${
                      isActive
                        ? 'text-sky-600 after:absolute after:inset-x-2 after:-bottom-px after:h-[2.5px] after:bg-sky-600 after:rounded-t'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Icon className={`h-4 w-4 ${isActive ? 'text-sky-500' : 'text-slate-400'}`} />
                    {tab.label}
                    {hasDot && (
                      <span className="ml-0.5 h-2 w-2 rounded-full bg-sky-400" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Tab body */}
          <div className="p-3">
            {activeTab === 'profile'        && renderProfile()}
            {activeTab === 'qualifications' && renderQualifications()}
            {activeTab === 'employment'     && renderEmployment()}
            {activeTab === 'jobTasks'       && renderJobTasks()}
            {activeTab === 'gifts'          && renderGifts()}
            {activeTab === 'system'         && renderSystemAccount()}
            {activeTab === 'hiring'         && renderHiring()}
            {activeTab === 'activity'       && <EmployeeActivityTimeline employeeId={detail.id} reloadToken={activityToken} />}
          </div>
        </div>
      </div>

      {/* ── Edit modal ─────────────────────────────────────────────────────── */}
      <EmployeeFormModal
        isOpen={showEditModal}
        title="تعديل بيانات الموظف"
        description="يمكنك استكمال أو تعديل جميع بيانات الموظف من نفس النموذج الموحد."
        submitLabel="حفظ بيانات الموظف"
        submitting={savingProfile}
        error={error}
        initialValues={employeeInitialValues}
        fixedBranchId={fixedBranchId}
        fixedBranchName={fixedBranchName}
        branchLocked={!isSuperAdmin || contextBranchId != null}
        onClose={() => { if (savingProfile) return; setShowEditModal(false); }}
        onSubmit={handleSaveProfile}
        hideStatus
      />

      {/* ── Status change (migration 479) ──────────────────────────────────── */}
      <EmployeeStatusModal
        open={showStatusModal}
        employeeId={detail.id}
        currentStatus={detail.status}
        onClose={() => setShowStatusModal(false)}
        onDone={async () => {
          setShowStatusModal(false);
          const refreshed = await api.employees.get(detail.id) as EmployeeDetailType;
          setDetail(refreshed);
          setActivityToken((t) => t + 1);
          setProfileMessage('تم تغيير حالة الموظف.');
        }}
      />

      {/* ── Branch transfer modal ──────────────────────────────────────────── */}
      {showTransferModal && detail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white shadow-xl">
            <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-2.5">
              <ArrowRight className="h-4 w-4 text-sky-600" />
              <h3 className="text-sm font-bold text-slate-800">نقل الموظف إلى فرع آخر</h3>
            </div>
            <div className="space-y-4 px-4 py-2.5">
              <p className="text-xs leading-relaxed text-slate-500">
                سيُنقل سجل الموظف وحسابه إلى الفرع الجديد. يبقى ما أنشأه أو يملكه (عقود/عملاء/مهام سابقة) في الفرع الحالي،
                وتُصفَّر روابط المدير المباشر. لا يمكن النقل إذا كانت لديه مهام أو زيارات مفتوحة خارج الفرع الهدف.
              </p>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-600">الفرع الهدف</label>
                <Select
                  value={transferBranchId}
                  onChange={(v) => { setTransferBranchId(v); setTransferDrops([]); }}
                  placeholder="اختر الفرع"
                  options={branches
                    .filter((b) => b.id !== detail.branchId)
                    .map((b) => ({ value: b.id, label: b.name }))}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-600">ملاحظة (اختياري)</label>
                <textarea
                  value={transferNote}
                  onChange={(e) => setTransferNote(e.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm focus:border-sky-400 focus:outline-none"
                  placeholder="سبب النقل"
                />
              </div>
              {transferDrops.length > 0 && (
                <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-semibold leading-relaxed text-amber-800">
                  {`يعمل هذا الموظف أيضاً في: ${transferDrops.join('، ')}. النقل يُلغي وصوله إلى هذه الفروع، ويمكن إضافتها من جديد بعده.`}
                </p>
              )}
              {transferError && (
                <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">{transferError}</p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-slate-100 px-4 py-2.5">
              <Button variant="ghost" size="sm" onClick={() => { if (!transferring) setShowTransferModal(false); }} disabled={transferring}>
                إلغاء
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handleTransferBranch()} disabled={transferring || transferBranchId === ''}>
                {transferring ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRight className="h-3.5 w-3.5" />}
                {transferDrops.length > 0 ? 'انقل وألغِ الفروع الإضافية' : 'تأكيد النقل'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
