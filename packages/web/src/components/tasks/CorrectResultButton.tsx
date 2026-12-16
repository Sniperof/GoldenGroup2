// DEC-023 D17: «تصحيح» — correct the fields of a recorded result that move
// nothing (notes, receiver name, delivery condition, the reading this result
// created), without a revert. The server decides which fields, and whether it
// is allowed now (permission, window); the form shows only those. The reason
// is chosen first, in its own window, from the admin-managed list (migr 521).
import { useState, type ComponentType } from 'react';
import { PencilLine } from '../ui/icons';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Select from '../ui/Select';
import { api, type ResultReasonInput } from '../../lib/api';
import ResultReasonModal from './ResultReasonModal';
import InstallmentCollectionResultModal, {
  type SavedCollectionResult,
} from '../../taskTypes/installment_collection/InstallmentCollectionResultModal';
import DeviceDeliveryResultModal from '../../taskTypes/device_delivery/DeviceDeliveryResultModal';
import DeviceInstallationResultModal from '../../taskTypes/device_delivery/DeviceInstallationResultModal';
import DeviceActivationResultModal from '../../taskTypes/device_delivery/DeviceActivationResultModal';
import DeviceCheckupResultModal from '../../taskTypes/device_delivery/DeviceCheckupResultModal';
import DeviceDisconnectionResultModal from '../../taskTypes/device_delivery/DeviceDisconnectionResultModal';
import DeviceRetrievalResultModal from '../../taskTypes/device_delivery/DeviceRetrievalResultModal';
import DeviceReturnResultModal from '../../taskTypes/device_delivery/DeviceReturnResultModal';
import DeviceTransferResultModal from '../../taskTypes/device_delivery/DeviceTransferResultModal';
import GiftDeliveryResultModal from '../../taskTypes/gift_delivery/GiftDeliveryResultModal';
import GoldenWarrantyCardDeliveryModal from '../../taskTypes/golden_warranty_card_delivery/GoldenWarrantyCardDeliveryModal';
import GoldenWarrantyOfferModal from '../../taskTypes/golden_warranty_offer/GoldenWarrantyOfferModal';
import DeviceDemoResultModal from '../../taskTypes/device_demo/DeviceDemoResultModal';
import type { DetailCorrection, SavedDetailResult } from './ResultCorrectionMode';

/** Result windows that open in correction mode (they take a correction prop). */
const CORRECTION_WINDOWS: Record<string, ComponentType<any>> = {
  device_delivery: DeviceDeliveryResultModal,
  device_installation: DeviceInstallationResultModal,
  device_activation: DeviceActivationResultModal,
  device_checkup: DeviceCheckupResultModal,
  device_disconnection: DeviceDisconnectionResultModal,
  device_retrieval: DeviceRetrievalResultModal,
  device_return: DeviceReturnResultModal,
  device_transfer: DeviceTransferResultModal,
  gift_delivery: GiftDeliveryResultModal,
  golden_warranty_card_delivery: GoldenWarrantyCardDeliveryModal,
  golden_warranty_offer: GoldenWarrantyOfferModal,
  device_demo: DeviceDemoResultModal,
};
import {
  buildTechnicalStatePayload, TechnicalStateFields, type TechStateForm,
} from '../devices/TechnicalStateFields';

type Description = Awaited<ReturnType<typeof api.openTasks.resultCorrection>>;

const inp = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:border-sky-400 focus:ring-2 focus:ring-sky-400/20 bg-white';

const toForm = (values: Record<string, unknown>): TechStateForm => Object.fromEntries(
  Object.entries(values).map(([key, value]) => [key, value == null ? '' : String(value)]),
);

export default function CorrectResultButton({ openTaskId, resultId, onDone, className = '' }: {
  openTaskId: number;
  resultId: number;
  onDone: () => void;
  className?: string;
}) {
  const [description, setDescription] = useState<Description | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [reading, setReading] = useState<TechStateForm | null>(null);
  const [reason, setReason] = useState<ResultReasonInput | null>(null);
  const [reasonLabel, setReasonLabel] = useState('');
  const [choosingReason, setChoosingReason] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const open = async () => {
    setLoading(true); setError('');
    try {
      const next = await api.openTasks.resultCorrection(openTaskId, resultId);
      setDescription(next);
      setValues(Object.fromEntries(next.fields.map(field => [field.key, field.value ?? ''])));
      setReading(next.reading ? toForm(next.reading.values) : null);
      setReason(null);
      // Allowed → the reason comes first; blocked → the form shows why.
      setChoosingReason(next.allowed);
    } catch (e: any) {
      setDescription(null);
      setError(e?.message ?? 'فشل تحميل حقول التصحيح');
    } finally { setLoading(false); }
  };

  // Phase 2: the type opens its own result window, locked except the D17 fields.
  const opensOwnWindow = Boolean(description?.allowed && description.saved
    && (description.taskType === 'installment_collection' || description.taskType in CORRECTION_WINDOWS));

  const close = () => { setDescription(null); setError(''); setReason(null); setChoosingReason(false); };

  const save = async () => {
    if (!description) return;
    if (!reason) { setChoosingReason(true); return; }
    // Only what changed goes to the server.
    const changes = Object.fromEntries(description.fields
      .filter(field => (values[field.key] ?? '').trim() !== (field.value ?? '').trim())
      .map(field => [field.key, values[field.key] ?? '']));
    const readingChanged = reading && description.reading
      && JSON.stringify(reading) !== JSON.stringify(toForm(description.reading.values));
    if (Object.keys(changes).length === 0 && !readingChanged) { setError('لا يوجد تغيير للحفظ'); return; }
    setSaving(true); setError('');
    try {
      await api.openTasks.correctResult(openTaskId, resultId, {
        ...reason,
        changes,
        reading: readingChanged && reading ? buildTechnicalStatePayload(reading) : null,
      });
      close();
      onDone();
    } catch (e: any) {
      setError(e?.message ?? 'فشل حفظ التصحيح');
    } finally { setSaving(false); }
  };

  return (
    <>
      <button type="button" onClick={() => void open()} disabled={loading}
        className={`inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-bold text-sky-800 hover:bg-sky-100 disabled:opacity-60 ${className}`}>
        <PencilLine className="h-3.5 w-3.5" /> تصحيح
      </button>
      {error && !description && <span className="text-xs font-bold text-rose-700">{error}</span>}
      <ResultReasonModal isOpen={description != null && choosingReason} kind="correction" title="سبب التصحيح"
        description="اختر سبب التصحيح أولاً. بعدها تُفتح الحقول التي يمكن تصحيحها دون تراجع."
        confirmLabel="متابعة" onCancel={close}
        onConfirm={(chosen, label) => { setReason(chosen); setReasonLabel(label); setChoosingReason(false); }} />
      {/* Phase 2: these types open their own result window, locked except the D17 fields. */}
      {opensOwnWindow && description && reason && !choosingReason && (
        description.taskType === 'installment_collection' ? (
          <InstallmentCollectionResultModal taskId={openTaskId} task={{}} onClose={close}
            onSaved={() => { close(); onDone(); }}
            correction={{
              openTaskId, resultId, reason, reasonLabel,
              saved: description.saved as SavedCollectionResult,
              notes: description.fields.find(field => field.key === 'notes')?.value ?? null,
            }} />
        ) : (() => {
          const correction: DetailCorrection = {
            openTaskId, resultId, reason, reasonLabel, channel: description.channel,
            saved: description.saved as SavedDetailResult,
            fields: Object.fromEntries(description.fields.map(field => [field.key, field.value])),
            reading: description.reading,
          };
          const Window = CORRECTION_WINDOWS[description.taskType];
          return <Window visitId={null} taskId={openTaskId} task={{}} onClose={close} onSaved={() => { close(); onDone(); }} correction={correction} />;
        })()
      )}
      <Modal isOpen={description != null && !choosingReason && !opensOwnWindow} onClose={close} size={description?.reading ? '3xl' : 'lg'}
        title="تصحيح النتيجة"
        subtitle="تصحيح بسيط دون تراجع: يبقى كل ما فعلته النتيجة كما هو، وتُحفظ النسخة السابقة في السجل"
        footer={description?.allowed ? (
          <div className="flex gap-2">
            <Button variant="secondary" onClick={close} disabled={saving}>إلغاء</Button>
            <Button onClick={() => void save()} loading={saving}>حفظ التصحيح</Button>
          </div>
        ) : <Button variant="secondary" onClick={close}>إغلاق</Button>}>
        {description && (
          <div className="space-y-4">
            {!description.allowed && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800">
                {description.blockedReason}
              </div>
            )}
            <fieldset disabled={!description.allowed || saving} className="space-y-3">
              {description.fields.map(field => (
                <label key={field.key} className="block space-y-1.5">
                  <span className="text-xs font-bold text-slate-500">
                    {field.label}{field.kind === 'required_text' && ' *'}
                  </span>
                  {field.kind === 'choice' ? (
                    <Select value={values[field.key] ?? ''} ariaLabel={field.label} className="w-full"
                      onChange={value => setValues({ ...values, [field.key]: value })}
                      options={[{ value: '', label: '— غير محدد —' }, ...(field.options ?? [])]} />
                  ) : field.kind === 'required_text' ? (
                    <input value={values[field.key] ?? ''} className={inp}
                      onChange={e => setValues({ ...values, [field.key]: e.target.value })} />
                  ) : (
                    <textarea value={values[field.key] ?? ''} rows={2} className={inp}
                      onChange={e => setValues({ ...values, [field.key]: e.target.value })} />
                  )}
                </label>
              ))}
              {reading && (
                <div className="space-y-2 rounded-xl border border-slate-200 p-3">
                  <p className="text-xs font-bold text-slate-500">القراءة الفنية التي سجّلتها هذه النتيجة</p>
                  <TechnicalStateFields value={reading} onChange={setReading} />
                </div>
              )}
            </fieldset>
            <p className="text-xs text-slate-400">
              القرار والتواريخ والمال والجهاز والعنوان وإقرار الزبون لا تُصحَّح من هنا، بل بالتراجع عن النتيجة.
            </p>
            {error && <div className="text-xs font-bold text-rose-700">{error}</div>}
          </div>
        )}
      </Modal>
    </>
  );
}
