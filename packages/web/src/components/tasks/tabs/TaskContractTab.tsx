// «العقد والجهاز» (task-detail-page.md §2.2, §2.3, §5): contract as a
// document card, the installed device with its life path, warranty as a time
// bar with its maintenance visits, financials, and the installation address.
// Reads the task's frozen contract/device snapshots.
// Constitution: components/contract-snapshot.md, components/device-snapshot.md
import { Award, Check, FileText, PackageCheck, Power, ShieldCheck, Wrench, type LucideIcon } from '../../ui/icons';
import { Link } from 'react-router-dom';
import { formatDate, formatMoney } from '../shared';
import { Avatar, Chip, Field, FieldGrid, SectionEmpty, SectionShell } from '../page/primitives';
import { AddressBlock } from './TaskClientTab';

const CONTRACT_STATUS_LABELS: Record<string, string> = {
  draft: 'مسودة', active: 'نشِط', pending: 'قيد المراجعة', completed: 'مكتمل', cancelled: 'ملغى',
  suspended: 'موقوف', closed: 'مُقفَل', discarded: 'مُهمَل',
};

const SALE_SUBTYPE_LABELS: Record<string, { label: string; cls: string }> = {
  definitive: { label: 'بيع قطعي', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  temporary: { label: 'بيع مؤقت', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  free: { label: 'مجاني / هبة', cls: 'bg-violet-50 text-violet-700 border-violet-200' },
};

const DEVICE_STATUS_LABELS: Record<string, { label: string; cls: string }> = {
  pending_delivery: { label: 'بانتظار التسليم', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  delivery_suspended: { label: 'معلّق', cls: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200' },
  delivered: { label: 'مُسلَّم', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  installed: { label: 'مُركَّب', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  active: { label: 'نَشِط', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  inactive: { label: 'مُعَطَّل', cls: 'bg-slate-50 text-slate-600 border-slate-200' },
  returned: { label: 'مُسترَجَع', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
};

const PAYMENT_TYPE_LABELS: Record<string, string> = { cash: 'كاش', installment: 'تقسيط' };

const DAY = 86_400_000;
const toTime = (d?: string | null) => (d ? new Date(d.length === 10 ? `${d}T12:00:00` : d).getTime() : NaN);

function ContractSection({ contract, task }: { contract: any; task: any }) {
  if (!contract) {
    return (
      <SectionShell id="contract" title="العقد" subtitle="العقد الذي تخدمه المهمة">
        <SectionEmpty icon={FileText} title="لا يوجد عقد مرتبط بهذه المهمة"
          description={task.taskType === 'emergency_maintenance' ? 'قد تكون مهمة صيانة على جهاز فقط.' : task.taskType === 'device_demo' ? 'لا يُنشأ العقد إلا بعد موافقة الزبون على العرض.' : undefined} />
      </SectionShell>
    );
  }
  const subtype = contract.saleSubtype ? SALE_SUBTYPE_LABELS[contract.saleSubtype] : null;
  const p = contract.parties ?? {};
  return (
    <SectionShell id="contract" title="العقد" subtitle="العقد الذي تخدمه المهمة">
      <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-gradient-to-bl from-white to-slate-50 p-5">
        <span className="absolute inset-y-0 right-0 w-1.5 bg-indigo-400" aria-hidden />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="flex h-12 w-10 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-400 shadow-sm"><FileText className="h-5 w-5" /></span>
            <div>
              <div className="text-[11px] font-bold text-slate-400">رقم العقد</div>
              <div className="font-mono text-2xl font-black text-slate-800" dir="ltr">{contract.contractNumber ?? '—'}</div>
              <div className="text-xs text-slate-500">{formatDate(contract.contractDate)}{contract.contractId ? ` · معرف #${contract.contractId}` : ''}</div>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Chip tone="bg-indigo-50 text-indigo-700 border-indigo-200">{contract.status ? CONTRACT_STATUS_LABELS[contract.status] ?? contract.status : '—'}</Chip>
            {subtype ? <Chip tone={subtype.cls}>{subtype.label}</Chip> : <Chip>نوع البيع —</Chip>}
            {p.branchName && <Chip>فرع {p.branchName}</Chip>}
          </div>
        </div>
        {/* BR §9.2 — a temporary sale must never read as a definitive one. */}
        {contract.policy?.isTemporary && (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">
            عقد مؤقت — يحتاج حسماً لاحقاً ولا يُعامَل كبيع قطعي.
          </div>
        )}
        <div className="mt-4 grid gap-3 border-t border-dashed border-slate-200 pt-4 sm:grid-cols-3">
          {[{ label: 'مُغلِق العقد', name: p.closingEmployeeName }, { label: 'منسوب البيعة', name: p.saleOwnerName }].map(person => (
            <div key={person.label} className="flex items-center gap-2.5">
              {person.name ? <Avatar name={person.name} size="sm" /> : <span className="h-7 w-7 rounded-full border border-dashed border-slate-300" />}
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-slate-400">{person.label}</div>
                <div className="truncate text-sm font-bold text-slate-800">{person.name || <span className="text-slate-300">—</span>}</div>
              </div>
            </div>
          ))}
          <Field label="مصدر البيع" value={contract.commercial?.saleSource} />
        </div>
      </div>
    </SectionShell>
  );
}

const LIFE_STEPS: Array<{ key: string; label: string; icon: LucideIcon; field: string }> = [
  { key: 'delivered', label: 'تم التسليم', icon: PackageCheck, field: 'deliveryDate' },
  { key: 'installed', label: 'مركّب', icon: Wrench, field: 'installationDate' },
  { key: 'active', label: 'نشط', icon: Power, field: 'activatedAt' },
];

function DeviceSection({ device, legacy }: { device: any; legacy: any }) {
  if (!device && !legacy) {
    return (
      <SectionShell id="device" title="الجهاز المركّب" subtitle="الجهاز الذي تخصه المهمة">
        <SectionEmpty icon={Wrench} title="لا يوجد جهاز مرتبط بهذه المهمة" />
      </SectionShell>
    );
  }
  const identity = device?.identity ?? legacy ?? {};
  const life = device?.lifecycle ?? {};
  const status = life.status ? DEVICE_STATUS_LABELS[life.status] ?? { label: life.status, cls: 'bg-slate-50 text-slate-600 border-slate-200' } : null;
  return (
    <SectionShell id="device" title="الجهاز المركّب" subtitle="الجهاز الذي تخصه المهمة ومراحل حياته"
      actions={device?.id ? <Link to={`/installed-devices/${device.id}`} className="text-xs font-bold text-sky-600 hover:underline">فتح الجهاز #{device.id}</Link> : undefined}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center gap-4">
          <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-sky-50 text-sky-600"><Wrench className="h-6 w-6" /></span>
          <div className="min-w-0">
            <div className="text-lg font-black text-slate-800">{identity.modelName || `موديل #${identity.modelId ?? '—'}`}</div>
            <div className="text-xs text-slate-500">التسلسلي: <span className="font-mono font-bold text-slate-700" dir="ltr">{identity.serialNumber || '—'}</span></div>
          </div>
          <div className="mr-auto flex flex-wrap gap-1.5">
            {status && <Chip tone={status.cls}>{status.label}</Chip>}
            <Chip>فرع الجهاز: {device?.branchName || '—'}</Chip>
          </div>
        </div>
        {device && (
          <ol className="flex items-center">
            {LIFE_STEPS.map((step, i) => {
              const date = life[step.field];
              const done = Boolean(date);
              const Icon = done ? Check : step.icon;
              return (
                <li key={step.key} className="flex min-w-0 flex-1 items-center last:flex-none">
                  <div className="flex flex-col items-center gap-1 text-center">
                    <span className={`flex h-9 w-9 items-center justify-center rounded-full border-2 ${done ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-slate-200 bg-white text-slate-300'}`}>
                      <Icon className="h-4 w-4" />
                    </span>
                    <span className={`whitespace-nowrap text-xs font-bold ${done ? 'text-slate-700' : 'text-slate-400'}`}>{step.label}</span>
                    <span className="text-[11px] text-slate-400">{done ? formatDate(date) : '—'}</span>
                  </div>
                  {i < LIFE_STEPS.length - 1 && <span className={`mx-2 mb-8 h-0.5 min-w-6 flex-1 ${life[LIFE_STEPS[i + 1].field] ? 'bg-emerald-400' : 'bg-slate-200'}`} />}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </SectionShell>
  );
}

function WarrantySection({ device }: { device: any }) {
  const w = device?.warranty;
  if (!w || !(w.warrantyMonths || w.contractWarrantyEndDate || w.goldenWarrantyEndDate)) {
    return (
      <SectionShell id="warranty" title="الكفالة ودورة الصيانة" subtitle="مدة الكفالة وزيارات الصيانة الدورية">
        <SectionEmpty icon={ShieldCheck} title="لا توجد بيانات كفالة" description="تظهر الكفالة عند ارتباط المهمة بجهاز له كفالة." />
      </SectionShell>
    );
  }
  const start = toTime(device?.lifecycle?.activatedAt);
  const end = toTime(w.contractWarrantyEndDate);
  const now = Date.now();
  const hasRange = Number.isFinite(start) && Number.isFinite(end) && end > start;
  const pct = hasRange ? Math.min(100, Math.max(0, ((now - start) / (end - start)) * 100)) : 0;
  const daysLeft = Number.isFinite(end) ? Math.ceil((end - now) / DAY) : null;
  const visits = Number(w.warrantyVisits) || 0;
  const cycleDays = w.warrantyMonths && visits ? Math.round((w.warrantyMonths * 30) / visits) : null;

  return (
    <SectionShell id="warranty" title="الكفالة ودورة الصيانة" subtitle="مدة الكفالة وزيارات الصيانة الدورية">
      <div className="space-y-5">
        <div>
          <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-sm font-black text-slate-800">كفالة العقد{w.warrantyMonths ? ` · ${w.warrantyMonths} شهر` : ''}</span>
            <span className={`text-xs font-bold ${daysLeft != null && daysLeft < 0 ? 'text-rose-600' : daysLeft != null && daysLeft <= 30 ? 'text-amber-600' : 'text-emerald-700'}`}>
              {daysLeft == null ? '—' : daysLeft < 0 ? 'منتهية' : `${daysLeft} يوماً متبقية`}
            </span>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
            <div className={`h-full rounded-full ${daysLeft != null && daysLeft < 0 ? 'bg-rose-400' : 'bg-emerald-500'}`} style={{ width: `${hasRange ? pct : 0}%` }} />
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-slate-400">
            <span>{Number.isFinite(start) ? `من ${formatDate(device.lifecycle.activatedAt)}` : 'تبدأ عند التشغيل'}</span>
            <span>{w.contractWarrantyEndDate ? `حتى ${formatDate(w.contractWarrantyEndDate)}` : '—'}</span>
          </div>
        </div>

        <div>
          <div className="mb-2 text-[11px] font-bold text-slate-400">
            زيارات الصيانة الدورية{visits ? ` · ${visits} زيارات` : ''}{cycleDays ? ` · كل ${cycleDays} يوماً` : ''}
          </div>
          {visits > 0 ? (
            <div className="flex flex-wrap gap-2">
              {Array.from({ length: visits }, (_, i) => {
                const due = Number.isFinite(start) && cycleDays ? start + (i + 1) * cycleDays * DAY : NaN;
                const past = Number.isFinite(due) && due < now;
                return (
                  <div key={i} title={Number.isFinite(due) ? formatDate(new Date(due).toISOString()) : undefined}
                    className={`flex h-11 w-11 flex-col items-center justify-center rounded-lg border text-[11px] font-bold ${past ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-slate-200 bg-white text-slate-400'}`}>
                    {past ? <Check className="h-3.5 w-3.5" /> : i + 1}
                  </div>
                );
              })}
            </div>
          ) : <span className="text-slate-300">—</span>}
          {visits > 0 && <div className="mt-1.5 text-[11px] text-slate-400">الأخضر: موعده حسب الدورة مضى · الأبيض: قادم</div>}
        </div>

        <div className={`flex items-center gap-3 rounded-xl border p-3 ${w.goldenWarrantyEndDate ? 'border-amber-200 bg-amber-50/60' : 'border-dashed border-slate-200'}`}>
          <Award className={`h-5 w-5 ${w.goldenWarrantyEndDate ? 'text-amber-500' : 'text-slate-300'}`} />
          <div className="text-sm">
            <span className="font-bold text-slate-700">الكفالة الذهبية: </span>
            {w.goldenWarrantyEndDate ? <span className="text-slate-700">حتى {formatDate(w.goldenWarrantyEndDate)}</span> : <span className="text-slate-400">لا توجد</span>}
          </div>
        </div>
      </div>
    </SectionShell>
  );
}

function FinancialSection({ contract, task }: { contract: any; task: any }) {
  const f = contract?.financials;
  if (!f) {
    return (
      <SectionShell id="financials" title="البيانات المالية" subtitle="قيمة العقد وطريقة الدفع">
        <SectionEmpty icon={FileText} title="لا توجد بيانات مالية" description="تظهر عند ارتباط المهمة بعقد." />
      </SectionShell>
    );
  }
  if (f.noFinancialObligations) {
    return (
      <SectionShell id="financials" title="البيانات المالية" subtitle="قيمة العقد وطريقة الدفع">
        <div className="rounded-xl border border-violet-200 bg-violet-50 p-4 text-sm font-bold text-violet-700">عقد مجاني / هبة — لا التزامات مالية</div>
      </SectionShell>
    );
  }
  const price = Number(f.finalPrice);
  const down = Number(f.downPayment) || 0;
  const downPct = price > 0 ? Math.min(100, (down / price) * 100) : 0;
  const usdDue = task.usdDue;
  return (
    <SectionShell id="financials" title="البيانات المالية" subtitle="قيمة العقد وطريقة الدفع">
      <div className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="text-[11px] font-bold text-slate-400">السعر النهائي</div>
            <div className="text-3xl font-black text-slate-800">{formatMoney(f.finalPrice, f.currency)}</div>
          </div>
          <Chip tone="bg-slate-100 text-slate-700 border-slate-200">{PAYMENT_TYPE_LABELS[f.paymentType] ?? f.paymentType ?? '—'}</Chip>
        </div>
        {price > 0 && (
          <div>
            <div className="flex h-3 overflow-hidden rounded-full bg-slate-100">
              <div className="h-full bg-emerald-500" style={{ width: `${downPct}%` }} />
              <div className="h-full flex-1 bg-sky-200" />
            </div>
            <div className="mt-1.5 flex flex-wrap gap-4 text-[11px] text-slate-500">
              <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-emerald-500" /> الدفعة الأولى {formatMoney(down, f.currency)}</span>
              <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-sky-200" /> على الأقساط {formatMoney(Math.max(0, price - down), f.currency)}</span>
            </div>
          </div>
        )}
        <FieldGrid framed>
          <Field label="عدد الأقساط" value={f.installmentsCount || null} />
          <Field label="سعر صرف العقد ($)" value={f.usdRateSnapshot != null ? `${Number(f.usdRateSnapshot).toLocaleString('en-US')} ل.س` : null} />
          {usdDue && (
            <>
              <Field label="المتبقي من القسط بالدولار" value={`$${Number(usdDue.remainingUsd).toLocaleString('en-US', { maximumFractionDigits: 2 })}`} />
              <Field label="المستحق اليوم" value={usdDue.dueTodaySyp != null ? `${Number(usdDue.dueTodaySyp).toLocaleString('en-US')} ل.س` : 'لا يوجد سعر صرف اليوم'} />
            </>
          )}
        </FieldGrid>
      </div>
    </SectionShell>
  );
}

function InstallationAddressSection({ device, contract }: { device: any; contract: any }) {
  const dLoc = device?.location ?? null;
  const cAddr = contract?.installationAddress ?? null;
  const geoPath = (Array.isArray(dLoc?.geoPath) && dLoc.geoPath.length > 0) ? dLoc.geoPath : (cAddr?.geoPath ?? null);
  const geoName = dLoc?.geoUnitName ?? cAddr?.geoUnitName ?? null;
  const path: string[] = Array.isArray(geoPath) && geoPath.length > 0 ? geoPath.map((g: any) => g.name).filter(Boolean) : (geoName ? [geoName] : []);
  const lat = dLoc?.lat ?? cAddr?.lat ?? null;
  const lng = dLoc?.lng ?? cAddr?.lng ?? null;
  return (
    <SectionShell id="installation-address" title="عنوان التركيب" subtitle="أين يوجد الجهاز">
      <AddressBlock path={path} detailed={dLoc?.addressText ?? cAddr?.addressText ?? null} lat={lat} lng={lng} mapTitle="موقع التركيب" />
    </SectionShell>
  );
}

export interface TaskContractTabProps {
  task: any;
}

export default function TaskContractTab({ task }: TaskContractTabProps) {
  const contract = task.contractSnapshot;
  const device = task.deviceSnapshot;
  // Legacy fallback — old snapshots embedded device fields under contract.device.
  const legacyDevice = contract?.device;

  if (!contract && !device && !legacyDevice) {
    return (
      <SectionShell id="contract-device" title="العقد والجهاز">
        <SectionEmpty icon={FileText} title="لا يوجد عقد أو جهاز مرتبط بهذه المهمة"
          description={task.taskType === 'device_demo'
            ? 'مهمة عرض الجهاز ما قبل البيع — لا يُنشأ العقد ولا الجهاز إلا بعد موافقة الزبون.'
            : 'هذه المهمة لا تتطلب عقداً أو جهازاً.'} />
      </SectionShell>
    );
  }

  return (
    <>
      <ContractSection contract={contract} task={task} />
      <DeviceSection device={device} legacy={legacyDevice} />
      <WarrantySection device={device} />
      <FinancialSection contract={contract} task={task} />
      <InstallationAddressSection device={device} contract={contract} />
    </>
  );
}
