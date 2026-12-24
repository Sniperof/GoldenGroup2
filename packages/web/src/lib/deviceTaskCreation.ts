// What can be created on an installed device from its page: the task types in
// their three groups, whether each one fits the device now, and the reasons
// offered in its form. Rules live in the shared eligibility check; the server
// applies them again on create.
import { evaluateDeviceTaskEligibility } from '@golden-crm/shared';

export type DeviceTaskType =
  | 'emergency_maintenance'
  | 'periodic_maintenance'
  | 'device_checkup'
  | 'device_disconnection'
  | 'device_retrieval'
  | 'device_transfer'
  | 'device_return'
  | 'device_delivery'
  | 'device_installation'
  | 'device_activation';

export type CreationReasonOption = {
  value: string;
  label: string;
  systemReason?: string | null;
};

interface DeviceTaskConfig {
  /** Short label on the page button. */
  label: string;
  /** Full name, used in the form title and the messages. */
  name: string;
  /** Reference list of creation reasons; null when the type has none. */
  reasonList: string | null;
  /** Used only when the reference list could not be loaded. */
  fallbackReasons: CreationReasonOption[];
}

const reason = (label: string, systemReason?: string): CreationReasonOption => ({ value: label, label, systemReason });

export const DEVICE_TASK_CONFIG: Record<DeviceTaskType, DeviceTaskConfig> = {
  emergency_maintenance: { label: 'صيانة طارئة', name: 'صيانة طارئة', reasonList: null, fallbackReasons: [] },
  periodic_maintenance: {
    label: 'صيانة دورية', name: 'صيانة دورية',
    reasonList: 'periodic_manual_creation_reasons',
    fallbackReasons: [
      reason('جدولة أول دورية لجهاز قائم'),
      reason('تصحيح جدول الصيانة'),
      reason('طلب زيارة خارج الدورة'),
      reason('أخرى'),
    ],
  },
  device_checkup: {
    label: 'تشييك', name: 'تشييك',
    reasonList: 'device_checkup_creation_reasons',
    fallbackReasons: [
      reason('تشييك فني للجهاز', 'device_checkup'),
      reason('طلب الزبون', 'manual_checkup'),
      reason('إنشاء يدوي', 'other'),
    ],
  },
  device_disconnection: {
    label: 'فك', name: 'فك',
    reasonList: 'device_disconnection_creation_reasons',
    fallbackReasons: [
      reason('طلب الزبون', 'customer_request'),
      reason('إلغاء عقد', 'contract_cancelled'),
      reason('إيقاف مؤقت', 'temporary_stop'),
      reason('سلامة فنية', 'technical_safety'),
      reason('تحضير تبديل', 'replacement_preparation'),
      reason('تحضير صيانة', 'maintenance_preparation'),
      reason('إنشاء يدوي', 'other'),
    ],
  },
  device_retrieval: {
    label: 'سحب', name: 'سحب',
    reasonList: 'device_retrieval_creation_reasons',
    fallbackReasons: [
      reason('سحب الجهاز للصيانة', 'device_retrieval_maintenance'),
      reason('سحب الجهاز للتبديل', 'device_retrieval_replacement'),
      reason('إنشاء يدوي', 'other'),
    ],
  },
  device_transfer: {
    label: 'نقل', name: 'نقل',
    reasonList: 'device_transfer_creation_reasons',
    fallbackReasons: [
      reason('نقل إلى عنوان جديد لنفس الزبون', 'device_transfer_same_customer_new_address'),
      reason('نقل إلى زبون آخر', 'device_transfer_another_customer'),
      reason('إنشاء يدوي', 'other'),
    ],
  },
  device_return: {
    label: 'إرجاع', name: 'إرجاع',
    reasonList: 'device_return_creation_reasons',
    fallbackReasons: [
      reason('إرجاع الجهاز بعد الصيانة', 'device_return_after_maintenance'),
      reason('إرجاع يدوي', 'other'),
    ],
  },
  device_delivery: {
    label: 'تسليم', name: 'تسليم',
    reasonList: 'device_delivery_creation_reasons',
    fallbackReasons: [
      reason('تسليم جهاز بعد البيع', 'sale_delivery'),
      reason('إرجاع جهاز بعد الصيانة', 'post_maintenance_return'),
      reason('تسليم جهاز تبديل مؤقت', 'temporary_swap_delivery'),
      reason('تسليم جهاز بديل', 'replacement_delivery'),
      reason('إنشاء يدوي', 'manual_delivery'),
    ],
  },
  device_installation: {
    label: 'تركيب', name: 'تركيب',
    reasonList: 'device_installation_creation_reasons',
    fallbackReasons: [
      reason('إنشاء يدوي من حالة الجهاز', 'other'),
      reason('تركيب بعد نجاح التسليم', 'service_request'),
      reason('متابعة ما بعد البيع', 'service_request'),
      reason('تصحيح بيانات التركيب', 'other'),
    ],
  },
  device_activation: { label: 'تشغيل', name: 'تشغيل', reasonList: null, fallbackReasons: [] },
};

export const DEVICE_TASK_GROUPS: Array<{ key: string; label: string; types: DeviceTaskType[] }> = [
  { key: 'maintenance', label: 'الصيانة والفحص', types: ['emergency_maintenance', 'periodic_maintenance', 'device_checkup'] },
  { key: 'movement', label: 'فك ونقل الجهاز', types: ['device_disconnection', 'device_retrieval', 'device_transfer', 'device_return'] },
  { key: 'handover', label: 'التسليم والتشغيل', types: ['device_delivery', 'device_installation', 'device_activation'] },
];

const TERMINAL_STATUSES = ['completed', 'closed', 'cancelled'];

const isTerminal = (task: any) => TERMINAL_STATUSES.includes(String(task?.status));
export const isOpenDeviceTask = (task: any) => !isTerminal(task);
const lastDecision = (task: any) => String(task?.lastAttempt?.finalDecision ?? task?.latestFinalDecision ?? '');

export type DeviceTaskState =
  | { kind: 'available' }
  | { kind: 'open'; taskId: number }
  | { kind: 'unavailable'; reason: string };

/** Whether a task of this type can be created on the device now. */
export function deviceTaskState(type: DeviceTaskType, device: any, tasks: any[], canCreate: boolean): DeviceTaskState {
  const own = tasks.filter(task => task?.deviceId != null && Number(task.deviceId) === Number(device?.id));
  const open = own.find(task => task.taskType === type && !isTerminal(task));
  if (open) return { kind: 'open', taskId: Number(open.id) };

  const result = evaluateDeviceTaskEligibility({
    taskType: type,
    deviceStatus: device?.status,
    hasContract: Number(device?.contractId) > 0,
    hasActiveServiceAgreement: Number(device?.activeServiceAgreementId) > 0,
    hasActiveTask: false,
    hasSuccessfulDisconnection: own.some(task => (
      task.taskType === 'device_disconnection' && isTerminal(task)
      && ['disconnected_successfully', 'requires_retrieval'].includes(lastDecision(task))
    )),
    hasSuccessfulMaintenanceRetrieval: own.some(task => (
      task.taskType === 'device_retrieval' && isTerminal(task)
      && lastDecision(task) === 'retrieved_successfully'
      && String(task.retrievalPurpose ?? task.retrieval_purpose ?? '') === 'maintenance'
    )),
  });
  if (!result.allowed) return { kind: 'unavailable', reason: result.reason };
  if (!canCreate) return { kind: 'unavailable', reason: `إنشاء مهمة ${DEVICE_TASK_CONFIG[type].name} يحتاج صلاحية` };
  return { kind: 'available' };
}

/**
 * The admin's reference list is the source of truth: an empty result means
 * every reason was disabled, and creation is blocked with a clear message.
 */
export function normalizeCreationReasons(rows: any): CreationReasonOption[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row: any) => row?.isActive !== false)
    .map((row: any) => ({
      value: String(row.value ?? '').trim(),
      label: String(row.metadata?.label ?? row.value ?? '').trim(),
      systemReason: row.metadata?.systemReason ? String(row.metadata.systemReason).trim() : null,
    }))
    .filter((item: CreationReasonOption) => item.value && item.label);
}

/** The reasons that fit a purpose; all of them when none is tied to it. */
export function creationOptionsFor(reasonCode: string | null, items: CreationReasonOption[]) {
  if (!reasonCode) return items;
  const matching = items.filter(item => !item.systemReason || item.systemReason === reasonCode);
  return matching.length > 0 ? matching : items;
}
