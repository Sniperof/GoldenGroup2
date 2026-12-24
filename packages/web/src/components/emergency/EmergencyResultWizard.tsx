import { summarizeMaintenanceProblems } from '@golden-crm/shared';
import { useEffect, useState, useMemo } from 'react';
import { CheckCircle2, ChevronRight, Loader2 } from '../ui/icons';
import { api, type EmergencyResultContext, type ResultReasonInput } from '../../lib/api';
import TechStateForm from './result-phases/TechStateForm';
import MaintenanceActionsForm from './result-phases/MaintenanceActionsForm';
import CostsForm from './result-phases/CostsForm';
import EmergencyProblemsSection from './EmergencyProblemsSection';

// ── Phase config ──────────────────────────────────────────────────────────────

const PHASES = [
  { key: 'preState',  label: 'الحالة الفنية قبل الصيانة', step: 1 },
  { key: 'actions',   label: 'إجراء الصيانة',              step: 2 },
  { key: 'postState', label: 'الحالة الفنية بعد الصيانة',  step: 3 },
  { key: 'costs',     label: 'تكاليف الصيانة والقرار',     step: 4 },
] as const;

type PhaseKey = typeof PHASES[number]['key'];
type MaintenanceKind = 'emergency' | 'periodic';

// DEC-CT-17: colour the maintenance flow by the device's ACTIVE warranty.
// DEC-CT-16: covered costs default to zero, but the technician can override.
type WarrantyKind = 'contract' | 'golden';
const WARRANTY_THEME: Record<WarrantyKind, { banner: string; label: string }> = {
  contract: { banner: 'border-sky-300 bg-sky-50 text-sky-800',     label: 'كفالة عقد' },
  golden:   { banner: 'border-amber-300 bg-amber-50 text-amber-800', label: 'كفالة ذهبية' },
};

function coverageText(warranty: { type: WarrantyKind; endDate?: string | null } | null, maintenanceKind: MaintenanceKind) {
  if (!warranty) return null;
  if (warranty.type === 'golden') return 'التكلفة معدومة افتراضياً للطارئة والدورية — ويمكن إدخال قيمة عند الحاجة';
  if (maintenanceKind === 'emergency') return 'قطع الطوارئ معدومة التكلفة افتراضياً ضمن كفالة العقد — ويمكن إدخال قيمة عند الحاجة';
  return 'كفالة العقد لا تغطي قطع الدورية؛ الدورية تبقى مدفوعة افتراضياً';
}

// ── Component ─────────────────────────────────────────────────────────────────

interface Props {
  taskId: number;
  visitId?: number | null;
  visitTaskId?: number | null;
  contractId?: number | null;
  maintenanceKind?: MaintenanceKind;
  readOnly?: boolean;
  /** Fires after the final phase (costs) saves successfully. */
  onCostsSaved?: () => void;
  /** After the visit completed, every save carries the editor's reason. */
  editReason?: ResultReasonInput | null;
}

export default function EmergencyResultWizard({ taskId, visitId = null, visitTaskId = null, contractId, maintenanceKind = 'emergency', readOnly = false, onCostsSaved, editReason = null }: Props) {
  const [result, setResult]       = useState<any>(null);
  const [loading, setLoading]     = useState(true);
  const [activePhase, setActive]  = useState<PhaseKey>('preState');
  const [activeWarranty, setActiveWarranty] = useState<{ type: WarrantyKind; endDate?: string | null } | null>(null);
  // The warranty decides whether a part is free. When it cannot be read, the
  // device is NOT assumed to be out of warranty: parts pricing waits.
  const [warrantyUnverified, setWarrantyUnverified] = useState(false);
  const draft = useMemo<Record<string, any>>(()=>({parts:[],actions:{newProblems:[],problemsStatusUpdates:[]}}),[visitTaskId, taskId]);
  const refresh=()=>setResult((r:any)=>({...r}));
  const resultContext: EmergencyResultContext | null = visitId && visitTaskId
    ? { visitId, visitTaskId, editReason, draft }
    : null;

  const load = () => {
    setLoading(true);
    api.emergencyResult.get(taskId, visitTaskId)
      .then(r => {
        setResult(r);
        // Auto-advance to first incomplete phase
        if(!readOnly){setActive("preState");}
        const first = PHASES.find(p => !r.completedPhases[p.key]);
        if(!readOnly) setActive("preState"); else if (first) setActive(first.key);
        else setActive('costs'); // all done, show costs

        // Resolve the device's active warranty to colour the flow (DEC-CT-17).
        const deviceId = r?.taskMeta?.installedDeviceId;
        if (deviceId) {
          api.deviceWarranties.list(Number(deviceId))
            .then((ws: any[]) => {
              const active = Array.isArray(ws) ? ws.find(w => w.status === 'active') : null;
              setActiveWarranty(active ? { type: active.warrantyType, endDate: active.endDate } : null);
              setWarrantyUnverified(false);
            })
            .catch(() => {
              setActiveWarranty(null);
              setWarrantyUnverified(true);
            });
        } else {
          setActiveWarranty(null);
          setWarrantyUnverified(false);
        }
      })
      .catch(() => setResult(null))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, [taskId,visitTaskId]);

  if (loading) return (
    <div className="flex justify-center py-12">
      <Loader2 className="h-6 w-6 animate-spin text-rose-500" />
    </div>
  );

  const completed = readOnly ? result?.completedPhases ?? {} : draft;
  const phases = readOnly ? result?.phases ?? {} : draft;
  const problemServiceRequestId = result?.taskMeta?.problemServiceRequestId ?? result?.taskMeta?.sourceServiceRequestId ?? null;

  const warrantyTheme = activeWarranty ? WARRANTY_THEME[activeWarranty.type] : null;
  const warrantyCoverageText = coverageText(activeWarranty, maintenanceKind);

  return (
    <div className="space-y-5">
      {/* Active-warranty banner — colour-coded coverage (DEC-CT-17) */}
      {warrantyTheme && (
        <div className={`rounded-xl border px-4 py-2.5 text-sm font-bold flex items-center justify-between ${warrantyTheme.banner}`}>
          <span>
            الجهاز ضمن {warrantyTheme.label}
            {activeWarranty?.endDate ? ` · حتى ${activeWarranty.endDate}` : ''}
          </span>
          <span className="text-xs font-normal">{warrantyCoverageText}</span>
        </div>
      )}

      {warrantyUnverified && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-bold text-amber-800">
          تعذّر التحقق من كفالة الجهاز، فلا يمكن تحديد إن كانت القطع مشمولة بها. إضافة القطع وتسعيرها موقوفة حتى تُحل المشكلة؛ راجع صلاحية «عرض كفالات الأجهزة» أو أعد تحميل الصفحة.
        </div>
      )}

      {!readOnly && <p className="text-sm text-amber-800">مسودة لهذه المحاولة فقط. احفظ كل مرحلة قبل مغادرتها. لا تُعتمد التغييرات حتى اعتماد النتيجة النهائية. الأعطال الجديدة في المسودة {draft.actions.newProblems.length}</p>}
      {!!result?.attempts?.length && <details className="rounded-xl border p-3 text-sm">
        <summary className="cursor-pointer font-bold">المحاولات المعتمدة · إجمالي المهمة {Number(result.phases?.costs?.totalCost??0).toLocaleString('ar-SY')} ل.س</summary>
        {result.attempts.map((a:any)=><section className="mt-2 border-t pt-2" key={a.visitTaskId}>
          <div>الزيارة #{a.visitId} · القطع {a.parts??0} · النقل {a.transport??0} · أجور الخدمة والتركيب {a.assembly??0} · الخصم {a.discount??0}</div>
          <div>صافي المحاولة {a.total} · التحصيل عند التنفيذ {a.paid} {a.usdRate && ' · سعر الدولار '+a.usdRate}</div>
          {a.refusal && <div>رفض المتبقي · {a.refusal}</div>}
          {a.preState && <details><summary>القراءات الفنية عند اعتماد المحاولة</summary>
            {(['pre','post'] as const).map(phase=><TechStateForm key={phase} taskId={taskId} phase={phase} initialData={a[phase+'State']} resultContext={null} readOnly onSaved={()=>{}}/>)}
          </details>}
        </section>)}
      </details>}
      {/* Progress strip */}
      <div className="flex items-center gap-0">
        {PHASES.map((p, i) => {
          const done   = completed[p.key];
          const active = activePhase === p.key;
          return (
            <button key={p.key} type="button"
              onClick={() => setActive(p.key)}
              className={`flex-1 flex flex-col items-center gap-1.5 py-3 px-2 border-b-2 transition-all text-center ${
                active ? 'border-rose-500 bg-rose-50/50'
                : done  ? 'border-emerald-400 bg-emerald-50/30 hover:bg-emerald-50'
                :         'border-slate-200 hover:bg-slate-50'
              }`}>
              <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-black border-2 transition-colors ${
                active ? 'bg-rose-600 text-white border-rose-600'
                : done  ? 'bg-emerald-500 text-white border-emerald-500'
                :         'bg-white text-slate-400 border-slate-200'
              }`}>
                {done && !active ? <CheckCircle2 className="h-4 w-4" /> : p.step}
              </div>
              <span className={`text-xs font-bold leading-tight ${
                active ? 'text-rose-700' : done ? 'text-emerald-700' : 'text-slate-400'
              }`}>
                {p.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* Phase content */}
      {activePhase === 'preState' && (
        <TechStateForm
          phase="pre"
          taskId={taskId}
          resultContext={resultContext}
          initialData={phases.preState}
          readOnly={readOnly}
          onSaved={refresh}
          onNext={() => setActive('actions')}
        />
      )}
      {activePhase === 'actions' && (
        <>
          {/* Every maintenance task has a faults list; an old approved result without faults shows none. */}
          {result && (!readOnly || problemServiceRequestId || result.problems?.length > 0) && (
            <EmergencyProblemsSection
              installedDeviceId={result.taskMeta.installedDeviceId ?? null}
              fieldCrew={result.fieldCrew ?? null}
              problems={result.problems ?? []}
              derivedOutcome={result.derivedOutcome ?? null}
              readOnly={readOnly}
              onChanged={(change:any)=>{
                if(change.problemId) draft.actions.problemsStatusUpdates.push(change);
                else {
                  const temporaryId = -(draft.actions.newProblems.length + 1);
                  change = { ...change, temporaryId };
                  draft.actions.newProblems.push(change);
                }
                setResult((r:any)=>{
                  const problems = change.problemId
                    ? r.problems.map((p:any)=>Number(p.id)===change.problemId
                      ? {...p,...change,noResolveReason:change.reason ?? null,
                          repairedByEmployeeName: change.repairedByEmployeeId
                            ? r.fieldCrew?.members.find((m:any)=>m.id===change.repairedByEmployeeId)?.name
                            : p.repairedByEmployeeName}
                      : p)
                    : [...(r.problems ?? []),{
                        id:change.temporaryId, installedDeviceId:change.installedDeviceId,
                        problemTypeId:change.problemTypeId,details:change.details,
                        status:'reported',addedDuringPhase:'field_discovery',
                        repairedByEmployeeId:null,resolutionNotes:null,noResolveReason:null
                      }];
                  return {...r,problems,derivedOutcome:summarizeMaintenanceProblems(problems)};
                });
              }}
            />
          )}
          <MaintenanceActionsForm
            taskId={taskId}
            resultContext={resultContext}
            initialData={phases.actions}
            maintenanceKind={maintenanceKind}
            activeWarranty={activeWarranty}
            warrantyUnverified={warrantyUnverified}
            readOnly={readOnly}
            onSaved={refresh}
            onNext={() => setActive('postState')}
            onBack={() => setActive('preState')}
          />
        </>
      )}
      {activePhase === 'postState' && (
        <TechStateForm
          phase="post"
          taskId={taskId}
          resultContext={resultContext}
          initialData={phases.postState}
          preData={phases.preState}
          readOnly={readOnly}
          onSaved={refresh}
          onNext={() => setActive('costs')}
          onBack={() => setActive('actions')}
        />
      )}
      {activePhase === 'costs' && (
        <CostsForm
          taskId={taskId}
          resultContext={resultContext}
          employeeClosers={result.employeeClosers ?? []}
          initialData={phases.costs}
          maintenanceKind={maintenanceKind}
          readOnly={readOnly}
          onSaved={() => {
            if(!onCostsSaved)load();
            if (onCostsSaved) onCostsSaved();
          }}
          onBack={() => setActive('postState')}
          // Phase 6c.2 — new-path props
          sourceServiceRequestId={readOnly?problemServiceRequestId:null}
          derivedOutcome={result?.derivedOutcome ?? null}
          periodicAttachmentCandidate={result?.periodicAttachmentCandidate ?? null}
          serviceAgreementCoverage={result?.taskMeta?.serviceAgreementCoverage ?? null}
          installedDeviceId={result?.taskMeta?.installedDeviceId ?? null}
          directWorkshopRetrieval={result?.directWorkshopRetrieval ?? null}
        />
      )}
    </div>
  );
}
