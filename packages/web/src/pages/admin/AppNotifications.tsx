import { useEffect, useMemo, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Send, Users, BellRing, AlertTriangle } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import PageHeader from '../../components/ui/PageHeader';
import Select from '../../components/ui/Select';
import SmartTable from '../../components/SmartTable';
import type { ColumnDef } from '../../components/SmartTable';
import { GeoCascadeFields, useGeoCascade } from '../../components/filters/GeoCascadeFilter';
import { api } from '../../lib/api';
import { readErrorMessage, writeErrorMessage } from '../../lib/uiErrors';
import type {
  BroadcastAudienceInput, BroadcastAudiencePreview, BroadcastDestination, BroadcastRecipient, BroadcastRecord,
} from '../../lib/api';
import { useAuthStore } from '../../hooks/useAuthStore';
import { useBranchListScope } from '../../hooks/useBranchListScope';
import NotificationRecipientPicker from '../../components/appNotifications/NotificationRecipientPicker';

const DESTINATION_LABELS: Record<'none' | BroadcastDestination, string> = {
  none: 'بدون وجهة (يفتح قائمة الإشعارات)',
  service_request: 'طلب خدمة',
  device: 'جهاز مركّب لدى العميل',
  catalog_device: 'جهاز من كتالوج التطبيق',
  warranty: 'الكفالة',
  complaint: 'شكوى',
  visit: 'زيارة',
  service_request_form: 'نموذج تقديم طلب (يفتح النموذج لا الطلب)',
};

/**
 * `service_request` is deliberately absent from the picker.
 *
 * The app resolves it to `/service-request`, which is the intake form and casts
 * `state.extra` to `ServiceRequestArgs` — so a tap carrying a request id fails at
 * runtime. `visit` and `complaint` stay offered because the app does NOT know
 * them and falls back to the inbox harmlessly; this one is dangerous precisely
 * because it IS recognised. The API still accepts the value (it is a contract
 * destination, and mobile may build the screen) — we just do not hand an operator
 * a way to break the app. Restore it here once handoff §1.5 is answered.
 */
const HIDDEN_DESTINATIONS: BroadcastDestination[] = ['service_request'];

const DESTINATION_OPTIONS = (Object.keys(DESTINATION_LABELS) as ('none' | BroadcastDestination)[])
  .filter((value) => !HIDDEN_DESTINATIONS.includes(value as BroadcastDestination))
  .map((value) => ({ value, label: DESTINATION_LABELS[value] }));

/**
 * The mobile app resolves `warranty` without an id (§E.1 of the contract), so it
 * is the only destination that may be sent bare. Everything else needs the id of
 * the thing it opens, and the API rejects the half-configured case.
 */
const DESTINATIONS_NEEDING_ID: BroadcastDestination[] = [
  'service_request', 'device', 'catalog_device', 'complaint', 'visit', 'service_request_form',
];

/**
 * The one destination whose id is a request_type slug, picked from a list, rather
 * than a row id typed by hand. Kept separate so the numeric input never strips
 * the underscores out of `water_check`.
 */
const REQUEST_FORM_DESTINATION = 'service_request_form';

const MAX_TITLE = 150;
const MAX_MESSAGE = 2000;

/** Arabic count of app accounts: حساب واحد / حسابان / 3 حسابات / 11 حساباً. */
function accountsPhrase(n: number): string {
  if (n === 1) return 'حساب واحد';
  if (n === 2) return 'حسابان';
  if (n >= 3 && n <= 10) return `${n} حسابات`;
  return `${n} حساباً`;
}

export default function AppNotifications() {
  const { user, hasPermission } = useAuthStore();
  const canView = user?.isSuperAdmin === true || hasPermission('admin.app_notifications.view');
  const canSend = user?.isSuperAdmin === true || hasPermission('admin.app_notifications.send');
  const branchScope = useBranchListScope();

  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [locale, setLocale] = useState<'ar' | 'en'>('ar');
  const [destination, setDestination] = useState<'none' | BroadcastDestination>('none');
  const [destinationId, setDestinationId] = useState('');
  // One specific recipient (optional) — picked from active app-account holders.
  const [recipient, setRecipient] = useState<BroadcastRecipient | null>(null);

  const geo = useGeoCascade({ branchId: branchScope.effectiveBranchId ?? null });

  const [preview, setPreview] = useState<BroadcastAudiencePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [history, setHistory] = useState<BroadcastRecord[]>([]);

  const audience: BroadcastAudienceInput = useMemo(() => ({
    branchId: branchScope.effectiveBranchId ?? null,
    geoIds: geo.geoIdsCsv ? geo.geoIdsCsv.split(',') : [],
    clientId: recipient?.clientId ?? null,
  }), [branchScope.effectiveBranchId, geo.geoIdsCsv, recipient]);

  /**
   * Any change to the audience discards the preview. A stale count is the one
   * thing worse than no count: the operator would confirm a number that no
   * longer describes who receives this.
   */
  useEffect(() => { setPreview(null); }, [audience]);

  const loadHistory = () => {
    api.admin.appNotifications.history()
      .then((res) => setHistory(res.items))
      .catch(() => setHistory([]));
  };
  useEffect(() => { if (canView) loadHistory(); }, [canView]);

  // Options for the intake-form destination. Typing the slug by hand would invite
  // a silent dead tap, so the operator picks from what the app can actually open.
  // Declared with the other hooks, ABOVE the permission redirect below: a hook
  // after an early return runs conditionally and breaks the hook order.
  const [requestTypes, setRequestTypes] = useState<{ requestType: string; labelAr: string }[]>([]);
  const [catalogDevices, setCatalogDevices] = useState<{
    id: number; nameAr: string; category: string | null;
  }[]>([]);
  useEffect(() => {
    if (!canSend) return;
    api.admin.appNotifications.requestTypes()
      .then((result) => setRequestTypes(result.items))
      .catch(() => setRequestTypes([]));
    api.admin.appNotifications.catalogDevices()
      .then((result) => setCatalogDevices(result.items))
      .catch(() => setCatalogDevices([]));
  }, [canSend]);

  if (!canView && !canSend) return <Navigate to="/" replace />;

  const trimmedTitle = title.trim();
  const trimmedMessage = message.trim();
  // Shown under the recipient count in the confirm dialog.
  const audienceScopeLabel = geo.active && geo.chipLabel ? `في المنطقة: ${geo.chipLabel}` : null;
  const needsId = destination !== 'none'
    && DESTINATIONS_NEEDING_ID.includes(destination as BroadcastDestination);
  const textReady = trimmedTitle.length > 0 && trimmedMessage.length > 0
    && trimmedTitle.length <= MAX_TITLE && trimmedMessage.length <= MAX_MESSAGE;
  const destinationReady = !needsId || destinationId.trim().length > 0;
  const composeReady = textReady && destinationReady;

  const runPreview = async () => {
    setError(null);
    setPreviewing(true);
    try {
      setPreview(await api.admin.appNotifications.audiencePreview(audience));
    } catch (err: any) {
      setError(readErrorMessage(err, 'تعذّر حساب عدد المستلمين.'));
    } finally {
      setPreviewing(false);
    }
  };

  const doSend = async () => {
    setSending(true);
    setError(null);
    try {
      const res = await api.admin.appNotifications.send({
        title: trimmedTitle,
        message: trimmedMessage,
        locale,
        destination: destination === 'none' ? null : destination,
        destinationId: needsId ? destinationId.trim() : null,
        audience,
        previewedCount: preview?.accounts ?? null,
      });
      setResult(`تم إرسال الإشعار إلى ${res.notificationCount} حساب في التطبيق.`);
      setTitle('');
      setMessage('');
      setDestination('none');
      setDestinationId('');
      setPreview(null);
      loadHistory();
    } catch (err: any) {
      setError(writeErrorMessage(err, 'تعذّر إرسال الإشعار.', 'تعذّر التأكد من إرسال الإشعار. راجع سجل الإرسال قبل إعادة الإرسال.'));
    } finally {
      setSending(false);
      setConfirmOpen(false);
    }
  };

  const columns: ColumnDef<BroadcastRecord>[] = [
    { key: 'createdAt', label: 'التاريخ', render: (r) => new Date(r.createdAt).toLocaleString('ar') },
    { key: 'title', label: 'العنوان', render: (r) => r.title },
    { key: 'message', label: 'النص', render: (r) => r.message },
    {
      key: 'audience',
      label: 'الجمهور',
      render: (r) => {
        const parts: string[] = [];
        if (r.branchName) parts.push(`فرع ${r.branchName}`);
        if (r.audience?.geoIds?.length) parts.push('منطقة محددة');
        if (r.audience?.clientId) parts.push(`عميل ${r.audience.clientId}`);
        return parts.length > 0 ? parts.join(' — ') : 'كل العملاء';
      },
    },
    {
      key: 'notificationCount',
      label: 'المستقبلون',
      // Both numbers, deliberately: the gap between what was previewed and what
      // was written is the audit question worth answering at a glance.
      render: (r) => (r.previewedCount != null && r.previewedCount !== r.notificationCount
        ? `${r.notificationCount} (المعاينة ${r.previewedCount})`
        : String(r.notificationCount)),
    },
    { key: 'sentBy', label: 'أرسله', render: (r) => r.sentBy ?? '—' },
  ];

  return (
    <div className="space-y-6">
      <PageHeader title="إشعارات التطبيق" subtitle="إرسال إشعار حر لعملاء التطبيق وسجل الإرسالات" />

      {canSend && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
          <h3 className="font-semibold text-slate-800 flex items-center gap-2">
            <BellRing className="w-5 h-5 text-sky-600" /> إشعار جديد
          </h3>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="block text-sm text-slate-600 mb-1">العنوان</label>
              <input
                className="w-full border border-slate-300 rounded-lg px-3 py-2"
                value={title}
                maxLength={MAX_TITLE}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="انقطاع خدمة"
              />
            </div>
            <div>
              <label className="block text-sm text-slate-600 mb-1">اللغة</label>
              <Select
                value={locale}
                onChange={(value) => setLocale(value)}
                options={[
                  { value: 'ar', label: 'العربية' },
                  { value: 'en', label: 'English' },
                ]}
              />
            </div>
          </div>

          <div>
            <label className="block text-sm text-slate-600 mb-1">
              النص <span className="text-slate-400">({trimmedMessage.length}/{MAX_MESSAGE})</span>
            </label>
            <textarea
              className="w-full border border-slate-300 rounded-lg px-3 py-2 min-h-24"
              value={message}
              maxLength={MAX_MESSAGE}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="نعتذر عن انقطاع الخدمة في منطقتكم اليوم"
            />
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="block text-sm text-slate-600 mb-1">الوجهة عند النقر</label>
              <Select
                value={destination}
                onChange={(value) => {
                  setDestination(value);
                  setDestinationId('');
                }}
                options={DESTINATION_OPTIONS}
              />
            </div>
            {needsId && destination === REQUEST_FORM_DESTINATION && (
              <div>
                <label className="block text-sm text-slate-600 mb-1">نوع الطلب</label>
                <Select
                  value={destinationId}
                  onChange={(value) => setDestinationId(value)}
                  placeholder="اختر نوع الطلب"
                  options={requestTypes.map((t) => ({ value: t.requestType, label: t.labelAr }))}
                />
                <p className="text-xs text-slate-500 mt-1">
                  يفتح نموذج تقديم هذا الطلب في التطبيق — لا طلباً قائماً.
                </p>
              </div>
            )}
            {needsId && destination === 'catalog_device' && (
              <div>
                <label className="block text-sm text-slate-600 mb-1">جهاز الكتالوج</label>
                <Select
                  value={destinationId}
                  onChange={(value) => setDestinationId(String(value))}
                  placeholder="اختر جهازاً من كتالوج التطبيق"
                  options={catalogDevices.map((device) => ({
                    value: String(device.id),
                    label: device.category ? `${device.nameAr} — ${device.category}` : device.nameAr,
                  }))}
                />
                <p className="text-xs text-slate-500 mt-1">
                  يفتح صفحة الجهاز العامة في كتالوج التطبيق، وليس جهازاً مركّباً لدى عميل.
                </p>
              </div>
            )}
            {needsId && destination !== REQUEST_FORM_DESTINATION && destination !== 'catalog_device' && (
              <div>
                <label className="block text-sm text-slate-600 mb-1">معرّف الوجهة</label>
                <input
                  className="w-full border border-slate-300 rounded-lg px-3 py-2"
                  value={destinationId}
                  onChange={(e) => setDestinationId(e.target.value.replace(/\D/g, ''))}
                  placeholder="رقم الطلب / الجهاز / الشكوى"
                />
              </div>
            )}
          </div>

          <div className="border-t border-slate-200 pt-4 space-y-3">
            <h4 className="text-sm font-semibold text-slate-700 flex items-center gap-2">
              <Users className="w-4 h-4" /> الجمهور
            </h4>
            {!branchScope.isSuperAdmin && (
              <p className="text-xs text-slate-500">
                الإرسال محصور بفرعك — لا يمكن مخاطبة عملاء فرع آخر.
              </p>
            )}
            <GeoCascadeFields cascade={geo} />
            <div className="md:w-1/2">
              <label className="block text-sm text-slate-600 mb-1">عميل محدد (اختياري)</label>
              <NotificationRecipientPicker
                value={recipient}
                onChange={setRecipient}
                branchId={branchScope.effectiveBranchId ?? null}
              />
            </div>
          </div>

          {error && (
            <div className="flex items-start gap-2 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {result && (
            <div className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-3">
              {result}
            </div>
          )}

          {preview && (
            <div className="text-sm bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1">
              <div>سيصل الإشعار إلى <strong>{preview.accounts}</strong> حساب في التطبيق.</div>
            </div>
          )}

          <div className="flex gap-2">
            <Button variant="secondary" onClick={runPreview} disabled={previewing}>
              {previewing ? 'جارٍ الحساب…' : 'معاينة عدد المستقبلين'}
            </Button>
            {/* Sending is gated on a fresh preview, not merely offered next to it. */}
            <Button onClick={() => setConfirmOpen(true)} disabled={!composeReady || !preview || sending}>
              <Send className="w-4 h-4 ml-1" /> إرسال
            </Button>
          </div>
          {!preview && composeReady && (
            <p className="text-xs text-slate-500">المعاينة مطلوبة قبل الإرسال.</p>
          )}
        </div>
      )}

      <SmartTable
        title="سجل الإرسالات"
        icon={BellRing}
        data={history}
        columns={columns}
        getId={(r) => r.id}
        emptyIcon={BellRing}
        emptyMessage="لا توجد إرسالات بعد"
        defaultSortKey="createdAt"
        defaultSortDir="desc"
      />

      <Modal
        isOpen={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title="تأكيد إرسال الإشعار"
        subtitle="راجع الإشعار قبل إرساله"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmOpen(false)} disabled={sending}>
              إلغاء
            </Button>
            <Button onClick={doSend} disabled={sending}>
              <span className="inline-flex items-center gap-2">
                <Send className="w-4 h-4" />
                {sending ? 'جارٍ الإرسال…' : 'إرسال الآن'}
              </span>
            </Button>
          </>
        }
      >
        <div className="space-y-4 p-5">
          {/* Who receives it */}
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sky-50 text-sky-600">
              <Users className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-400">المستلمون</div>
              {recipient ? (
                <>
                  <div className="truncate text-sm font-bold text-slate-800">{recipient.clientName}</div>
                  <div className="text-xs text-slate-500" dir="ltr">{recipient.primaryMobile || '—'}</div>
                </>
              ) : (
                <>
                  <div className="text-sm font-bold text-slate-800">{accountsPhrase(preview?.accounts ?? 0)} في التطبيق</div>
                  {audienceScopeLabel && <div className="text-xs text-slate-500">{audienceScopeLabel}</div>}
                </>
              )}
            </div>
          </div>

          {/* What it looks like — a phone-notification style card */}
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3.5">
            <div className="mb-2 flex items-center gap-2 text-[11px] text-slate-400">
              <span className="flex h-5 w-5 items-center justify-center rounded-md bg-amber-500 text-white">
                <BellRing className="h-3 w-3" />
              </span>
              <span className="font-semibold text-slate-500">Golden Group</span>
              <span>· الآن</span>
            </div>
            <div className="text-sm font-bold text-slate-800 break-words">{trimmedTitle}</div>
            <div className="mt-0.5 text-sm text-slate-600 whitespace-pre-wrap break-words">{trimmedMessage}</div>
          </div>

          {destination !== 'none' && (
            <div className="text-xs text-slate-500">
              عند الضغط عليه يفتح: <span className="font-semibold text-slate-700">{DESTINATION_LABELS[destination]}</span>
            </div>
          )}

          <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            لا يمكن التراجع عن الإرسال بعد التأكيد.
          </div>
        </div>
      </Modal>
    </div>
  );
}
