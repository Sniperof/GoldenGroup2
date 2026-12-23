// ============================================================
// VisitSurveyModal.tsx — DEC-007 D42/D43/D44 visit survey UI
// ============================================================
// 11 mandatory fields, or a skip reason (system_lists survey_skip_reasons).
// Area ratings come from area_evaluation_options, water sources from the same
// water_source list the client form uses. The three opinions are formatted text
// (HTML from the editor); everything else is saved as before.
// ============================================================

import { useEffect, useId, useState, type ReactNode } from 'react';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import { ClipboardCheck, Save, SkipForward } from '../ui/icons';
import { api } from '../../lib/api';
import Select from '../ui/Select';
import Input from '../ui/Input';
import Modal from '../ui/Modal';
import Button from '../ui/Button';

interface Props {
  visitId: number;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}

const EMPTY_FORM = {
  householdMembersCount: '',
  drinkingWaterSource: '',
  tdsTestResult: '',
  hardnessTestDrops: '',
  demoKitTdsResult: '',
  customerOpinionWaterSource: '',
  customerOpinionDemoKit: '',
  customerOpinionPurificationIdea: '',
  // No default: an answer nobody gave must not be saved as «نعم».
  customerPurchaseIntent: '',
  expectedPaymentMethod: '',
  areaEvaluation: '',
};
type Form = typeof EMPTY_FORM;
type FieldKey = keyof Form;

const FIELD_KEYS = Object.keys(EMPTY_FORM) as FieldKey[];
const NUMBER_FIELDS: FieldKey[] = ['householdMembersCount', 'tdsTestResult', 'hardnessTestDrops', 'demoKitTdsResult'];
const CHOICE_FIELDS: FieldKey[] = ['drinkingWaterSource', 'customerPurchaseIntent', 'areaEvaluation'];

const OPINION_FIELDS: FieldKey[] = ['customerOpinionWaterSource', 'customerOpinionDemoKit', 'customerOpinionPurificationIdea'];

/** An emptied editor still holds tags («<p><br></p>»): only its text counts. */
const plainText = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();

const EDITOR_MODULES = { toolbar: [['bold', 'underline'], [{ list: 'ordered' }, { list: 'bullet' }], ['clean']] };
const EDITOR_FORMATS = ['bold', 'underline', 'list', 'bullet'];
const EDITOR_CSS = `
.survey-editor .ql-toolbar { border: none; border-bottom: 1px solid #e2e8f0; background: #f8fafc; padding: 4px 8px; }
.survey-editor .ql-container { border: none; font-family: inherit; font-size: 0.875rem; }
.survey-editor .ql-editor { min-height: 5rem; max-height: 14rem; line-height: 1.8; text-align: right; direction: rtl; }
.survey-editor .ql-editor ol, .survey-editor .ql-editor ul { padding-left: 0; padding-right: 1.5em; }
.survey-editor .ql-editor li:not(.ql-direction-rtl) { padding-left: 0; }
.survey-editor .ql-editor li:not(.ql-direction-rtl)::before { margin-left: 0.3em; margin-right: -1.5em; text-align: left; }
`;

/** Whole numbers only (integer columns); Arabic digits are accepted. */
const digitsOnly = (value: string) => value
  .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/\D/g, '')
  .slice(0, 6);

function fieldError(key: FieldKey, form: Form): string | null {
  const value = OPINION_FIELDS.includes(key) ? plainText(form[key]) : form[key].trim();
  if (!value) {
    if (CHOICE_FIELDS.includes(key)) return 'اختر إجابة';
    return NUMBER_FIELDS.includes(key) ? 'اكتب الرقم' : 'اكتب الإجابة';
  }
  if (key === 'householdMembersCount' && Number(value) < 1) return 'أقل عدد هو 1';
  return null;
}

/** A saved answer stays selectable even if it later left the list. */
const toOptions = (list: string[], saved: string) =>
  (saved && !list.includes(saved) ? [saved, ...list] : list).map((value) => ({ value, label: value }));

const listValues = async (category: string) =>
  (await api.systemLists.list({ category, activeOnly: true })).map((item: { value: string }) => item.value);

export default function VisitSurveyModal({ visitId, open, onClose, onSaved }: Props) {
  const [areaRatings, setAreaRatings] = useState<string[]>([]);
  const [waterSources, setWaterSources] = useState<string[]>([]);
  const [skipReasons, setSkipReasons] = useState<string[]>([]);
  const [skipMode, setSkipMode] = useState(false);
  const [skipReason, setSkipReason] = useState('');
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [showErrors, setShowErrors] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Lists and the saved survey load together, so nothing typed is overwritten later.
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    setError(null);
    setShowErrors(false);
    void (async () => {
      try {
        const [areas, waters, reasons, existing] = await Promise.all([
          listValues('area_evaluation_options'),
          listValues('water_source'),
          listValues('survey_skip_reasons'),
          api.fieldVisits.getSurvey(visitId),
        ]);
        if (!active) return;
        setAreaRatings(areas);
        setWaterSources(waters);
        setSkipReasons(reasons);
        setSkipMode(Boolean(existing?.isSkipped));
        setSkipReason(existing?.isSkipped ? existing.skipReason ?? '' : '');
        setForm(existing && !existing.isSkipped ? {
          householdMembersCount: String(existing.householdMembersCount ?? ''),
          drinkingWaterSource: existing.drinkingWaterSource ?? '',
          tdsTestResult: String(existing.tdsTestResult ?? ''),
          hardnessTestDrops: String(existing.hardnessTestDrops ?? ''),
          demoKitTdsResult: String(existing.demoKitTdsResult ?? ''),
          customerOpinionWaterSource: existing.customerOpinionWaterSource ?? '',
          customerOpinionDemoKit: existing.customerOpinionDemoKit ?? '',
          customerOpinionPurificationIdea: existing.customerOpinionPurificationIdea ?? '',
          customerPurchaseIntent: existing.customerPurchaseIntent ? 'yes' : 'no',
          expectedPaymentMethod: existing.expectedPaymentMethod ?? '',
          areaEvaluation: existing.areaEvaluation ?? '',
        } : EMPTY_FORM);
      } catch (e: any) {
        if (active) setLoadError(e?.message ?? 'تعذّر تحميل الاستبيان');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [open, visitId]);

  const remaining = FIELD_KEYS.filter((key) => fieldError(key, form)).length;
  const errorOf = (key: FieldKey) => (showErrors ? fieldError(key, form) : null);
  const setField = (key: FieldKey, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  async function save() {
    setError(null);
    if (skipMode ? !skipReason.trim() : remaining > 0) {
      setShowErrors(true);
      return;
    }
    setBusy(true);
    try {
      if (skipMode) {
        await api.fieldVisits.skipSurvey(visitId, skipReason.trim());
      } else {
        await api.fieldVisits.saveSurvey(visitId, {
          householdMembersCount: Number(form.householdMembersCount),
          drinkingWaterSource: form.drinkingWaterSource.trim(),
          tdsTestResult: Number(form.tdsTestResult),
          hardnessTestDrops: Number(form.hardnessTestDrops),
          demoKitTdsResult: Number(form.demoKitTdsResult),
          customerOpinionWaterSource: form.customerOpinionWaterSource.trim(),
          customerOpinionDemoKit: form.customerOpinionDemoKit.trim(),
          customerOpinionPurificationIdea: form.customerOpinionPurificationIdea.trim(),
          customerPurchaseIntent: form.customerPurchaseIntent === 'yes',
          expectedPaymentMethod: form.expectedPaymentMethod.trim(),
          areaEvaluation: form.areaEvaluation,
        });
      }
      onSaved();
      onClose();
    } catch (e: any) {
      setError(e?.message ?? (skipMode ? 'فشل حفظ التخطي' : 'فشل حفظ الاستبيان'));
    } finally {
      setBusy(false);
    }
  }

  const input = (key: FieldKey, label: string, options: { unit?: string; placeholder?: string } = {}) => {
    const isNumber = NUMBER_FIELDS.includes(key);
    const problem = errorOf(key);
    return (
      <Field label={label} error={problem}>
        {(id) => (
          <Input
            id={id}
            value={form[key]}
            onChange={(e) => setField(key, isNumber ? digitsOnly(e.target.value) : e.target.value)}
            inputMode={isNumber ? 'numeric' : undefined}
            autoComplete="off"
            placeholder={options.placeholder}
            trailing={options.unit ? <span className="text-xs text-slate-500">{options.unit}</span> : undefined}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${id}-error` : undefined}
            className={problem ? '!border-red-400' : ''}
          />
        )}
      </Field>
    );
  };

  const editor = (key: FieldKey, label: string) => {
    const problem = errorOf(key);
    return (
      <Field label={label} error={problem} group>
        {() => (
          <div role="group" aria-label={label}
            className={`survey-editor overflow-hidden rounded-xl border bg-white focus-within:border-sky-500 ${problem ? 'border-red-400' : 'border-slate-200'}`}>
            <ReactQuill theme="snow" value={form[key]} onChange={(value) => setField(key, value)}
              modules={EDITOR_MODULES} formats={EDITOR_FORMATS} />
          </div>
        )}
      </Field>
    );
  };

  const ready = !loading && !loadError;

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      size="4xl"
      // A click outside must not throw away a half-filled survey.
      closeOnBackdrop={false}
      closeOnEsc={!busy}
      title={
        <span className="flex items-center gap-2">
          <ClipboardCheck className="h-5 w-5 text-sky-500" />
          استبيان الزيارة
        </span>
      }
      footer={
        <>
          {ready && !skipMode && (
            <span className="me-auto text-xs text-slate-500">
              {remaining > 0 ? `أُجيب عن ${FIELD_KEYS.length - remaining} من ${FIELD_KEYS.length}` : 'كل الإجابات مكتملة'}
            </span>
          )}
          <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>إلغاء</Button>
          <Button size="sm" icon={skipMode ? SkipForward : Save} onClick={() => void save()} loading={busy} disabled={!ready}>
            {skipMode ? 'تأكيد التخطي' : 'حفظ الاستبيان'}
          </Button>
        </>
      }
    >
      <style>{EDITOR_CSS}</style>
      <div className="space-y-5 px-5 py-4">
        {(error || loadError) && (
          <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm font-semibold text-red-700">
            {error ?? loadError}
          </div>
        )}
        {loading && <p role="status" className="py-10 text-center text-sm text-slate-500">جارٍ تحميل الاستبيان…</p>}

        {ready && (
          <Choices
            label="طريقة التسجيل"
            value={skipMode ? 'skip' : 'fill'}
            onChange={(value) => { setSkipMode(value === 'skip'); setShowErrors(false); setError(null); }}
            options={[{ value: 'fill', label: 'تعبئة الاستبيان' }, { value: 'skip', label: 'تخطّي الاستبيان' }]}
          />
        )}

        {ready && skipMode && (
          <Field label="سبب التخطّي" error={showErrors && !skipReason.trim() ? 'اختر سبباً' : null}>
            {(id) => (
              <Select
                id={id}
                value={skipReason}
                onChange={setSkipReason}
                placeholder="اختر سبباً"
                className="w-full"
                options={toOptions(skipReasons, skipReason)}
              />
            )}
          </Field>
        )}

        {ready && !skipMode && (
          <>
            <Group title="العائلة ومياه الشرب" columns="sm:grid-cols-2">
              {input('householdMembersCount', 'عدد أفراد العائلة')}
              <Field label="مصدر مياه الشرب" error={errorOf('drinkingWaterSource')}>
                {(id) => (
                  <Select
                    id={id}
                    value={form.drinkingWaterSource}
                    onChange={(value) => setField('drinkingWaterSource', value)}
                    placeholder="اختر المصدر"
                    className="w-full"
                    options={toOptions(waterSources, form.drinkingWaterSource)}
                  />
                )}
              </Field>
            </Group>

            <Group title="نتائج الفحص" columns="sm:grid-cols-3">
              {input('tdsTestResult', 'فحص TDS', { unit: 'ppm' })}
              {input('hardnessTestDrops', 'فحص الكلس', { unit: 'نقطة' })}
              {input('demoKitTdsResult', 'نتيجة Demo Kit', { unit: 'ppm' })}
            </Group>

            <Group title="رأي الزبون" columns="grid-cols-1">
              {editor('customerOpinionWaterSource', 'رأيه بمصدر مياهه')}
              {editor('customerOpinionDemoKit', 'رأيه بنتيجة Demo Kit')}
              {editor('customerOpinionPurificationIdea', 'تقييمه لفكرة أجهزة التنقية')}
            </Group>

            <Group title="الشراء والمنطقة" columns="sm:grid-cols-2">
              <Field label="هل يرغب بالشراء؟" error={errorOf('customerPurchaseIntent')} group>
                {() => (
                  <Choices
                    label="هل يرغب بالشراء؟"
                    value={form.customerPurchaseIntent}
                    onChange={(value) => setField('customerPurchaseIntent', value)}
                    options={[{ value: 'yes', label: 'نعم' }, { value: 'no', label: 'لا' }]}
                  />
                )}
              </Field>
              {input('expectedPaymentMethod', 'طريقة الدفع المتوقعة', { placeholder: 'مثال: نقداً أو تقسيط' })}
              <div className="sm:col-span-2">
                <Field label="تقييم المنطقة" error={errorOf('areaEvaluation')} group>
                  {() => (
                    <Choices
                      label="تقييم المنطقة"
                      value={form.areaEvaluation}
                      onChange={(value) => setField('areaEvaluation', value)}
                      options={toOptions(areaRatings, form.areaEvaluation)}
                    />
                  )}
                </Field>
              </div>
            </Group>
          </>
        )}
      </div>
    </Modal>
  );
}

function Group({ title, columns, children }: { title: string; columns: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="mb-2.5 border-b border-slate-100 pb-1.5 text-sm font-bold text-sky-700">{title}</h4>
      <div className={`grid items-start gap-x-4 gap-y-3 ${columns}`}>{children}</div>
    </section>
  );
}

/** Same label size for every control; the error sits under its own field. */
function Field({ label, error, group, children }: {
  label: string; error: string | null; group?: boolean; children: (id: string) => ReactNode;
}) {
  const id = useId();
  const labelClass = `mb-1.5 block text-sm font-semibold ${error ? 'text-red-600' : 'text-slate-700'}`;
  return (
    <div>
      {group
        ? <span aria-hidden className={labelClass}>{label}</span>
        : <label htmlFor={id} className={labelClass}>{label}</label>}
      {children(id)}
      {error && <p id={`${id}-error`} className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}

function Choices({ label, value, onChange, options }: {
  label: string; value: string; onChange: (value: string) => void; options: Array<{ value: string; label: string }>;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((option) => (
        <label
          key={option.value}
          className={`relative flex h-[39px] min-w-[4.5rem] flex-1 cursor-pointer items-center justify-center whitespace-nowrap rounded-full border px-4 text-sm font-semibold transition-colors focus-within:ring-2 focus-within:ring-sky-300 ${
            option.value === value ? 'border-sky-500 bg-sky-50 text-sky-700' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'}`}
        >
          <input type="radio" name={name} className="sr-only" checked={option.value === value} onChange={() => onChange(option.value)} />
          {option.label}
        </label>
      ))}
    </div>
  );
}
