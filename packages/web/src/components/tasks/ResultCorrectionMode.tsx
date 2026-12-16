// DEC-023 D17, phase 2 (owner decision 2026-12-02): a result window opened in
// correction mode shows the result as recorded with everything locked except
// the D17 fields, and saves through the correction route with the reason chosen
// beforehand. Shared by the delivery and installation windows.
import { Lock } from '../ui/icons';
import { api, type ResultReasonInput } from '../../lib/api';

/** The recorded result (GET /open-tasks/:id/results/:resultId/correction → saved). */
export interface SavedDetailResult {
  decision: string;
  /** visit_task_results.reason_code as stored. */
  reasonCode: string | null;
  /** Label of the first *_reason_id set on the detail row. */
  reasonLabel: string | null;
  /** Label of each *_reason_id set on the detail row, by column. */
  reasonLabels: Record<string, string>;
  /** The type's detail row as stored (the first one), or null for types without a table. */
  detail: Record<string, any> | null;
  /** Every detail row (a gift result has one per gift). */
  details: Array<Record<string, any>>;
  /** The type's effects journal: what the result did (cards, golden offer, demo offers). */
  journal: Record<string, any> | null;
  /** Golden offer: the terms of each warranty the activation created. */
  warranties?: ActivatedWarranty[];
}

export interface ActivatedWarranty {
  warrantyId: number;
  deviceId: number;
  startDate: string | null;
  endDate: string | null;
  months: number | null;
  totalValue: number | null;
  paymentType: string | null;
  installmentsCount: number | null;
  status: string | null;
  payments: Array<{ method: string; currency: string | null; amountValue: number | null; amountSyp: number | null; barterName: string | null }>;
}

export interface DetailCorrection {
  openTaskId: number;
  resultId: number;
  /** Where the result was recorded: 'field_visit', 'office' or 'customer_self'. */
  channel: string;
  reason: ResultReasonInput;
  reasonLabel: string;
  saved: SavedDetailResult;
  /** The current value of each correctable field, by key. */
  fields: Record<string, string | null>;
  /** The technical reading this result created (activation, checkup), camelCase keys. */
  reading: { id: number; values: Record<string, unknown> } | null;
}

export function CorrectionNotice({ reasonLabel, open }: { reasonLabel: string; open: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
      <Lock className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <div className="font-bold">النتيجة كما سُجّلت. الحقول المقفلة تُعدَّل بالتراجع عن النتيجة، ويبقى مفتوحاً: {open}.</div>
        <div className="text-xs text-sky-700">سبب التصحيح: {reasonLabel}</div>
      </div>
    </div>
  );
}

/**
 * Sends only the fields that changed, and the reading when it changed (camelCase
 * payload, as buildTechnicalStatePayload builds it); throws «لا يوجد تغيير» when nothing did.
 */
export async function saveCorrection(
  correction: DetailCorrection, values: Record<string, string>, reading: Record<string, unknown> | null = null,
) {
  const changes = Object.fromEntries(Object.entries(values)
    .filter(([key, value]) => value.trim() !== (correction.fields[key] ?? '').trim()));
  // Numbers compare as numbers: the database may return '5.00' where the form sends 5.
  const same = (a: unknown, b: unknown) => {
    const x = String(a ?? '').trim();
    const y = String(b ?? '').trim();
    return x === y || (x !== '' && y !== '' && Number.isFinite(Number(x)) && Number(x) === Number(y));
  };
  const readingChanged = reading != null && correction.reading != null && Object.entries(reading)
    .some(([key, value]) => !same(value, correction.reading!.values[key]));
  if (Object.keys(changes).length === 0 && !readingChanged) throw new Error('لا يوجد تغيير للحفظ');
  await api.openTasks.correctResult(correction.openTaskId, correction.resultId, {
    ...correction.reason, changes, reading: readingChanged ? reading : null,
  });
}

/**
 * The follow-up date and time the result set on the task (journal openTask.after):
 * the detail rows keep the reschedule date at most, never the time.
 */
export function savedFollowUp(correction?: DetailCorrection | null): { date: string; time: string } {
  const after = correction?.saved.journal?.openTask?.after ?? null;
  return {
    date: after?.expected_date ? String(after.expected_date).slice(0, 10) : '',
    time: after?.expected_time ? String(after.expected_time).slice(0, 5) : '',
  };
}

/** The saved reading as the TechnicalStateFields form expects it (flat strings). */
export const readingForm = (reading: DetailCorrection['reading']): Record<string, string> => Object.fromEntries(
  Object.entries(reading?.values ?? {}).map(([key, value]) => [key, value == null ? '' : String(value)]),
);

export const savedPosition = (lat: unknown, lng: unknown): [number, number] | null => (
  lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
    ? [Number(lat), Number(lng)] : null
);
