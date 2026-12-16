import { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { Navigate } from 'react-router-dom';
import { Settings, Database, Trash2, AlertTriangle, RefreshCw, CheckCircle2, Clock, Save } from '../components/ui/icons';
import { usePermissions } from '../hooks/usePermissions';
import { api } from '../lib/api';
import Button from '../components/ui/Button';
import PageHeader from '../components/ui/PageHeader';

const PERIODIC_STATUS_OPTIONS = [
    { value: 'open', label: 'مفتوحة' },
    { value: 'assigned', label: 'مسندة' },
    { value: 'in_scheduling', label: 'قيد الجدولة' },
    { value: 'scheduled', label: 'مجدولة' },
    { value: 'waiting_execution', label: 'بانتظار التنفيذ' },
];

const TEAM_SLOT_OPTIONS = [
    { value: 'SUPERVISOR', label: 'المشرف', description: 'المشرف الميداني للفريق' },
    { value: 'TECHNICIAN', label: 'الفني', description: 'الفني المنفذ للزيارات' },
    { value: 'TRAINEE', label: 'المتدرب', description: 'المتدرب المرافق للفريق' },
    { value: 'TELEMARKETER', label: 'التيلماركتر', description: 'موظف الاتصالات' },
] as const;

type TeamSlot = typeof TEAM_SLOT_OPTIONS[number]['value'];

function parseTeamSlots(raw: string): TeamSlot[] {
    const configured = new Set(raw.split(',').map(value => value.trim().toUpperCase()).filter(Boolean));
    return TEAM_SLOT_OPTIONS.map(option => option.value).filter(slot => configured.has(slot));
}

const DEFAULT_PERIODIC_SETTINGS = {
    periodic_auto_generate_enabled: 'true',
    periodic_manual_creation_enabled: 'true',
    periodic_default_interval_months: '6',
    periodic_attach_warning_days: '14',
    periodic_attach_allowed_statuses: '["open","assigned","in_scheduling","scheduled","waiting_execution"]',
    periodic_commitment_grace_days: '30',
};
const DEFAULT_NAME_NOMINATION_SETTINGS = {
    name_nomination_max_names_per_request: '50',
    name_nomination_daily_per_unverified_ip: '20',
};

const DAILY_IDENTITY_REQUEST_SETTINGS = [
    ['water_check_daily_per_identity', 'فحص المياه'],
    ['emergency_maintenance_daily_per_identity', 'الصيانة الطارئة'],
    ['device_request_daily_per_identity', 'طلب جهاز'],
    ['periodic_maintenance_daily_per_identity', 'الصيانة الدورية'],
    ['golden_warranty_daily_per_identity', 'الضمان الذهبي'],
    ['name_nomination_daily_per_identity', 'ترشيح الأسماء'],
    ['agent_license_daily_per_identity', 'ترخيص الوكيل'],
] as const;
type DailyIdentitySettingKey = typeof DAILY_IDENTITY_REQUEST_SETTINGS[number][0];
const DEFAULT_DAILY_IDENTITY_SETTINGS = Object.fromEntries(
    DAILY_IDENTITY_REQUEST_SETTINGS.map(([key]) => [key, '5']),
) as Record<DailyIdentitySettingKey, string>;

export default function SystemSettings() {
    const { hasPermission } = usePermissions();
    const [isClearing, setIsClearing] = useState(false);
    const [showConfirm, setShowConfirm] = useState(false);
    const canManageSettings = hasPermission('settings.manage');

    // Daily contact_target auto-close time (DEC-005 D26). Loaded from
    // system_settings; editable only with settings.manage.
    const [cleanupTime, setCleanupTime] = useState('');
    const [savedCleanupTime, setSavedCleanupTime] = useState('');
    const [cleanupLoading, setCleanupLoading] = useState(true);
    const [cleanupSaving, setCleanupSaving] = useState(false);
    const [cleanupMsg, setCleanupMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    const [periodicSettings, setPeriodicSettings] = useState(DEFAULT_PERIODIC_SETTINGS);
    const [savedPeriodicSettings, setSavedPeriodicSettings] = useState(DEFAULT_PERIODIC_SETTINGS);
    const [periodicSavingKey, setPeriodicSavingKey] = useState<string | null>(null);
    const [periodicMsg, setPeriodicMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    const [visitJobInterval, setVisitJobInterval] = useState('15');
    const [savedVisitJobInterval, setSavedVisitJobInterval] = useState('15');
    const [visitJobSaving, setVisitJobSaving] = useState(false);
    const [visitJobMsg, setVisitJobMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    const [fxRoundingUnit, setFxRoundingUnit] = useState('1000');
    const [savedFxRoundingUnit, setSavedFxRoundingUnit] = useState('1000');
    const [fxRoundingSaving, setFxRoundingSaving] = useState(false);
    const [fxRoundingMsg, setFxRoundingMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    const [editWindowHours, setEditWindowHours] = useState('48');
    const [savedEditWindowHours, setSavedEditWindowHours] = useState('48');
    const [editWindowSaving, setEditWindowSaving] = useState(false);
    const [editWindowMsg, setEditWindowMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    // Global USD-link switch for new installment schedules (migr 497).
    const [usdLinkEnabled, setUsdLinkEnabled] = useState(true);
    const [savedUsdLinkEnabled, setSavedUsdLinkEnabled] = useState(true);
    const [usdLinkSaving, setUsdLinkSaving] = useState(false);
    const [usdLinkMsg, setUsdLinkMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    const [webLoginSlots, setWebLoginSlots] = useState<TeamSlot[]>([]);
    const [savedWebLoginSlots, setSavedWebLoginSlots] = useState<TeamSlot[]>([]);
    const [webLoginSaving, setWebLoginSaving] = useState(false);
    const [webLoginMsg, setWebLoginMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
    const [showDeveloperSettings, setShowDeveloperSettings] = useState(false);
    const [nameNominationSettings, setNameNominationSettings] = useState(DEFAULT_NAME_NOMINATION_SETTINGS);
    const [savedNameNominationSettings, setSavedNameNominationSettings] = useState(DEFAULT_NAME_NOMINATION_SETTINGS);
    const [nameNominationSavingKey, setNameNominationSavingKey] = useState<string | null>(null);
    const [dailyIdentitySettings, setDailyIdentitySettings] = useState(DEFAULT_DAILY_IDENTITY_SETTINGS);
    const [savedDailyIdentitySettings, setSavedDailyIdentitySettings] = useState(DEFAULT_DAILY_IDENTITY_SETTINGS);
    const [dailyIdentitySavingKey, setDailyIdentitySavingKey] = useState<DailyIdentitySettingKey | null>(null);

    useEffect(() => {
        let cancelled = false;
        api.systemSettings.list()
            .then((res) => {
                if (cancelled) return;
                const row = res.settings.find((s) => s.key === 'contact_target_cleanup_time');
                const value = (row?.value ?? '22:00').slice(0, 5);
                setCleanupTime(value);
                setSavedCleanupTime(value);
                const nextPeriodic = { ...DEFAULT_PERIODIC_SETTINGS };
                for (const key of Object.keys(nextPeriodic) as Array<keyof typeof nextPeriodic>) {
                    nextPeriodic[key] = res.settings.find((s) => s.key === key)?.value ?? nextPeriodic[key];
                }
                setPeriodicSettings(nextPeriodic);
                setSavedPeriodicSettings(nextPeriodic);
                const visitInterval = res.settings.find((s) => s.key === 'visit_escalation_job_interval_minutes')?.value ?? '15';
                setVisitJobInterval(visitInterval);
                setSavedVisitJobInterval(visitInterval);
                const fxUnit = res.settings.find((s) => s.key === 'fx_collection_rounding_unit')?.value ?? '1000';
                setFxRoundingUnit(fxUnit);
                setSavedFxRoundingUnit(fxUnit);
                const windowHours = res.settings.find((s) => s.key === 'task_result_edit_window_hours')?.value ?? '48';
                setEditWindowHours(windowHours);
                setSavedEditWindowHours(windowHours);
                const usdLink = (res.settings.find((s) => s.key === 'fx_installments_usd_link_enabled')?.value ?? 'true') !== 'false';
                setUsdLinkEnabled(usdLink);
                setSavedUsdLinkEnabled(usdLink);
                const allowedWebSlots = parseTeamSlots(
                    res.settings.find((s) => s.key === 'web_login_allowed_team_slots')?.value ?? '',
                );
                setWebLoginSlots(allowedWebSlots);
                setSavedWebLoginSlots(allowedWebSlots);
                const nomination = { ...DEFAULT_NAME_NOMINATION_SETTINGS };
                for (const key of Object.keys(nomination) as Array<keyof typeof nomination>) {
                    nomination[key] = res.settings.find((s) => s.key === key)?.value ?? nomination[key];
                }
                setNameNominationSettings(nomination);
                setSavedNameNominationSettings(nomination);
                const dailyIdentity = { ...DEFAULT_DAILY_IDENTITY_SETTINGS };
                for (const key of Object.keys(dailyIdentity) as DailyIdentitySettingKey[]) {
                    dailyIdentity[key] = res.settings.find((s) => s.key === key)?.value ?? dailyIdentity[key];
                }
                setDailyIdentitySettings(dailyIdentity);
                setSavedDailyIdentitySettings(dailyIdentity);
            })
            .catch(() => { if (!cancelled) setCleanupMsg({ type: 'err', text: 'تعذّر تحميل الإعداد.' }); })
            .finally(() => { if (!cancelled) setCleanupLoading(false); });
        return () => { cancelled = true; };
    }, []);

    const handleSaveCleanupTime = async () => {
        setCleanupSaving(true);
        setCleanupMsg(null);
        try {
            const res = await api.systemSettings.setContactTargetCleanupTime(cleanupTime);
            setSavedCleanupTime(res.value);
            setCleanupTime(res.value);
            setCleanupMsg({ type: 'ok', text: 'تم الحفظ. سيُطبَّق على الكنس اليومي القادم.' });
        } catch (err: any) {
            setCleanupMsg({ type: 'err', text: err?.message ?? 'فشل الحفظ.' });
        } finally {
            setCleanupSaving(false);
        }
    };

    const updatePeriodicSetting = (key: keyof typeof DEFAULT_PERIODIC_SETTINGS, value: string) => {
        setPeriodicSettings(prev => ({ ...prev, [key]: value }));
    };

    const periodicStatuses = (() => {
        try {
            const parsed = JSON.parse(periodicSettings.periodic_attach_allowed_statuses);
            return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
        } catch {
            return [];
        }
    })();

    const setPeriodicStatus = (status: string, checked: boolean) => {
        const next = checked
            ? [...new Set([...periodicStatuses, status])]
            : periodicStatuses.filter(s => s !== status);
        updatePeriodicSetting('periodic_attach_allowed_statuses', JSON.stringify(next));
    };

    const savePeriodicSetting = async (key: keyof typeof DEFAULT_PERIODIC_SETTINGS) => {
        setPeriodicSavingKey(key);
        setPeriodicMsg(null);
        try {
            const raw = periodicSettings[key];
            const value = key === 'periodic_attach_allowed_statuses'
                ? JSON.parse(raw)
                : key.endsWith('_enabled')
                    ? raw === 'true'
                    : Number(raw);
            const res = await api.systemSettings.update(key, value);
            setPeriodicSettings(prev => ({ ...prev, [key]: res.value }));
            setSavedPeriodicSettings(prev => ({ ...prev, [key]: res.value }));
            setPeriodicMsg({ type: 'ok', text: 'تم حفظ إعدادات الصيانة الدورية.' });
        } catch (err: any) {
            setPeriodicMsg({ type: 'err', text: err?.message ?? 'فشل حفظ إعداد الصيانة الدورية.' });
        } finally {
            setPeriodicSavingKey(null);
        }
    };

    const saveVisitJobInterval = async () => {
        setVisitJobSaving(true);
        setVisitJobMsg(null);
        try {
            const res = await api.systemSettings.update('visit_escalation_job_interval_minutes', Number(visitJobInterval));
            setVisitJobInterval(res.value);
            setSavedVisitJobInterval(res.value);
            setVisitJobMsg({ type: 'ok', text: 'تم الحفظ، وستُقرأ القيمة تلقائياً بعد دورة الفحص الحالية.' });
        } catch (err: any) {
            setVisitJobMsg({ type: 'err', text: err?.message ?? 'فشل حفظ فترة الفحص.' });
        } finally {
            setVisitJobSaving(false);
        }
    };

    const saveFxRoundingUnit = async () => {
        setFxRoundingSaving(true);
        setFxRoundingMsg(null);
        try {
            const res = await api.systemSettings.update('fx_collection_rounding_unit', Number(fxRoundingUnit));
            setFxRoundingUnit(res.value);
            setSavedFxRoundingUnit(res.value);
            setFxRoundingMsg({ type: 'ok', text: 'تم الحفظ. يُطبَّق على التحصيلات خلال دقيقة.' });
        } catch (err: any) {
            setFxRoundingMsg({ type: 'err', text: err?.message ?? 'فشل الحفظ.' });
        } finally {
            setFxRoundingSaving(false);
        }
    };

    const saveEditWindowHours = async () => {
        setEditWindowSaving(true);
        setEditWindowMsg(null);
        try {
            const res = await api.systemSettings.update('task_result_edit_window_hours', Number(editWindowHours));
            setEditWindowHours(res.value);
            setSavedEditWindowHours(res.value);
            setEditWindowMsg({ type: 'ok', text: 'تم الحفظ. يُطبَّق على النتائج التي لم تنتهِ مهلتها بعد.' });
        } catch (err: any) {
            setEditWindowMsg({ type: 'err', text: err?.message ?? 'فشل الحفظ.' });
        } finally {
            setEditWindowSaving(false);
        }
    };

    const saveUsdLinkEnabled = async () => {
        setUsdLinkSaving(true);
        setUsdLinkMsg(null);
        try {
            const res = await api.systemSettings.update('fx_installments_usd_link_enabled', usdLinkEnabled);
            const v = res.value !== 'false';
            setUsdLinkEnabled(v);
            setSavedUsdLinkEnabled(v);
            setUsdLinkMsg({ type: 'ok', text: 'تم الحفظ. يُطبَّق على الجداول التي تُؤكَّد من الآن (خلال دقيقة).' });
        } catch (err: any) {
            setUsdLinkMsg({ type: 'err', text: err?.message ?? 'فشل الحفظ.' });
        } finally {
            setUsdLinkSaving(false);
        }
    };

    const saveNameNominationSetting = async (key: keyof typeof DEFAULT_NAME_NOMINATION_SETTINGS) => {
        setNameNominationSavingKey(key);
        try {
            const res = await api.systemSettings.update(key, Number(nameNominationSettings[key]));
            setNameNominationSettings((current) => ({ ...current, [key]: res.value }));
            setSavedNameNominationSettings((current) => ({ ...current, [key]: res.value }));
        } finally { setNameNominationSavingKey(null); }
    };

    const saveDailyIdentitySetting = async (key: DailyIdentitySettingKey) => {
        setDailyIdentitySavingKey(key);
        try {
            const res = await api.systemSettings.update(key, Number(dailyIdentitySettings[key]));
            setDailyIdentitySettings((current) => ({ ...current, [key]: res.value }));
            setSavedDailyIdentitySettings((current) => ({ ...current, [key]: res.value }));
        } finally {
            setDailyIdentitySavingKey(null);
        }
    };

    const setWebLoginSlot = (slot: TeamSlot, checked: boolean) => {
        setWebLoginMsg(null);
        setWebLoginSlots(current => {
            const selected = new Set(current);
            if (checked) selected.add(slot); else selected.delete(slot);
            return TEAM_SLOT_OPTIONS.map(option => option.value).filter(value => selected.has(value));
        });
    };

    const saveWebLoginSlots = async () => {
        setWebLoginSaving(true);
        setWebLoginMsg(null);
        try {
            const res = await api.systemSettings.update('web_login_allowed_team_slots', webLoginSlots);
            const normalized = parseTeamSlots(res.value);
            setWebLoginSlots(normalized);
            setSavedWebLoginSlots(normalized);
            setWebLoginMsg({
                type: 'ok',
                text: normalized.length === 0
                    ? 'تم إيقاف تقييد الدخول من الهاتف والجهاز اللوحي.'
                    : 'تم حفظ السياسة. ستُطبَّق على طلبات الويب التالية مباشرةً.',
            });
        } catch (err: any) {
            setWebLoginMsg({ type: 'err', text: err?.message ?? 'فشل حفظ سياسة أجهزة الدخول.' });
        } finally {
            setWebLoginSaving(false);
        }
    };

    if (!hasPermission('settings.view')) {
        return <Navigate to="/" replace />;
    }

    const handleClearData = () => {
        setIsClearing(true);
        setTimeout(() => {
            window.location.reload();
        }, 1000);
    };

    return (
        <div className="p-8 max-w-4xl mx-auto">
            <PageHeader
                className="mb-8"
                title="إعدادات النظام"
                subtitle="تحكم ببيانات النظام والخيارات المتقدمة"
                icon={
                    <button
                        type="button"
                        aria-label="تبديل إعدادات المطور"
                        aria-pressed={showDeveloperSettings}
                        onClick={() => setShowDeveloperSettings(visible => !visible)}
                        className="w-12 h-12 bg-slate-100 rounded-xl flex items-center justify-center"
                    >
                        <Settings className="w-6 h-6 text-slate-600" />
                    </button>
                }
            />

            <div className="space-y-6">
                {/* Telemarketing — daily contact-target auto-close time (DEC-005 D26) */}
                <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
                >
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Clock className="w-5 h-5 text-indigo-600" />
                        <h2 className="text-lg font-bold text-slate-800">إقفال جهات الاتصال التلقائي</h2>
                    </div>

                    <div className="p-6">
                        <p className="text-xs text-slate-500 leading-relaxed mb-5">
                            الوقت اليومي الذي يُغلق فيه النظام جهات الاتصال المفتوحة من الأيام السابقة تلقائياً
                            (ويعيد مهامها لقيد الانتظار). نظام 24 ساعة.
                        </p>

                        <div className="flex items-end gap-3 flex-wrap">
                            <div>
                                <label className="block text-xs font-bold text-slate-600 mb-1.5">وقت الإقفال اليومي</label>
                                <input
                                    type="time"
                                    value={cleanupTime}
                                    onChange={(e) => setCleanupTime(e.target.value)}
                                    disabled={!canManageSettings || cleanupLoading || cleanupSaving}
                                    className="px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-200 disabled:bg-slate-50 disabled:text-slate-400"
                                />
                            </div>
                            <Button
                                variant="primary"
                                icon={Save}
                                onClick={handleSaveCleanupTime}
                                loading={cleanupSaving}
                                disabled={!canManageSettings || cleanupLoading || !cleanupTime || cleanupTime === savedCleanupTime}
                            >
                                حفظ
                            </Button>
                        </div>

                        {cleanupMsg && (
                            <p className={`text-xs font-bold mt-3 ${cleanupMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {cleanupMsg.text}
                            </p>
                        )}
                        {!canManageSettings && (
                            <p className="text-xs text-slate-400 mt-3">للعرض فقط — تعديل الإعداد يحتاج صلاحية «تعديل إعدادات النظام».</p>
                        )}
                    </div>
                </motion.div>

                <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Settings className="w-5 h-5 text-sky-600" />
                        <div>
                            <h2 className="text-lg font-bold text-slate-800">سقوف طلبات الموبايل لكل هوية</h2>
                            <p className="text-xs text-slate-500 mt-1">عدد الطلبات المسموح به لكل نوع خلال نافذة متحركة مدتها 24 ساعة. القيمة 0 توقف السقف لهذا النوع.</p>
                        </div>
                    </div>
                    <div className="p-6 grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                        {DAILY_IDENTITY_REQUEST_SETTINGS.map(([key, label]) => (
                            <div key={key} className="border border-slate-100 rounded-xl p-4">
                                <label className="block text-xs font-bold text-slate-600 mb-2">{label}</label>
                                <div className="flex items-center gap-2">
                                    <input type="number" min={0} value={dailyIdentitySettings[key]}
                                        disabled={!canManageSettings || dailyIdentitySavingKey === key}
                                        onChange={(event) => setDailyIdentitySettings((current) => ({ ...current, [key]: event.target.value }))}
                                        className="w-24 px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold" />
                                    <Button variant="secondary" icon={Save} loading={dailyIdentitySavingKey === key}
                                        disabled={!canManageSettings || dailyIdentitySettings[key] === savedDailyIdentitySettings[key] || Number(dailyIdentitySettings[key]) < 0}
                                        onClick={() => saveDailyIdentitySetting(key)}>حفظ</Button>
                                </div>
                            </div>
                        ))}
                    </div>
                </motion.div>

                <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Settings className="w-5 h-5 text-violet-600" />
                        <h2 className="text-lg font-bold text-slate-800">إعدادات طلب ترشيح الأسماء</h2>
                    </div>
                    <div className="p-6 grid md:grid-cols-3 gap-4">
                        {([
                            ['name_nomination_max_names_per_request','الحد الأقصى للأسماء في الطلب',1],
                            ['name_nomination_daily_per_unverified_ip','السقف اليومي لكل IP غير موثق',0],
                        ] as const).map(([key,label,min])=><div key={key} className="border border-slate-100 rounded-xl p-4">
                            <label className="block text-xs font-bold text-slate-600 mb-2">{label}</label>
                            <div className="flex items-center gap-2"><input type="number" min={min}
                                value={nameNominationSettings[key]} disabled={!canManageSettings||nameNominationSavingKey===key}
                                onChange={(e)=>setNameNominationSettings((current)=>({...current,[key]:e.target.value}))}
                                className="w-24 px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold" />
                                <Button variant="secondary" icon={Save} loading={nameNominationSavingKey===key}
                                    disabled={!canManageSettings||nameNominationSettings[key]===savedNameNominationSettings[key]||Number(nameNominationSettings[key])<min}
                                    onClick={()=>saveNameNominationSetting(key)}>حفظ</Button></div>
                        </div>)}
                    </div>
                </motion.div>

                {/* Periodic maintenance operational settings */}
                <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
                >
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Clock className="w-5 h-5 text-amber-600" />
                        <h2 className="text-lg font-bold text-slate-800">فحص تنبيهات الزيارات</h2>
                    </div>
                    <div className="p-6">
                        <p className="text-xs text-slate-500 leading-relaxed mb-5">
                            عدد الدقائق بين دورات فحص الزيارات المعلقة قبل البدء والزيارات التي تنتظر التوثيق. المجال المسموح من دقيقة إلى 1440 دقيقة.
                        </p>
                        <div className="flex items-end gap-3 flex-wrap">
                            <div>
                                <label className="block text-xs font-bold text-slate-600 mb-1.5">فترة الفحص بالدقائق</label>
                                <input type="number" min={1} max={1440} value={visitJobInterval}
                                    onChange={(e) => setVisitJobInterval(e.target.value)}
                                    disabled={!canManageSettings || visitJobSaving}
                                    className="w-32 px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-200 disabled:bg-slate-50 disabled:text-slate-400" />
                            </div>
                            <Button variant="secondary" icon={Save} onClick={saveVisitJobInterval}
                                loading={visitJobSaving}
                                disabled={!canManageSettings || !visitJobInterval || visitJobInterval === savedVisitJobInterval}>
                                حفظ
                            </Button>
                        </div>
                        {visitJobMsg && (
                            <p className={`text-xs font-bold mt-3 ${visitJobMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {visitJobMsg.text}
                            </p>
                        )}
                    </div>
                </motion.div>

                {/* USD-linked installments (migr 493): rounding of the SYP due at collection */}
                <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
                >
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Clock className="w-5 h-5 text-blue-600" />
                        <h2 className="text-lg font-bold text-slate-800">الأقساط المربوطة بالدولار</h2>
                    </div>
                    <div className="p-6 border-b border-slate-100">
                        <div className="flex items-start justify-between gap-4 flex-wrap">
                            <div className="flex-1 min-w-[240px]">
                                <label htmlFor="usd-link-switch" className="text-sm font-bold text-slate-700">ربط جداول الأقساط الجديدة بالدولار</label>
                                <p className="text-xs text-slate-500 leading-relaxed mt-1">
                                    يشمل أقساط العقود وأقساط الصيانة. عند التشغيل يُثبَّت كل جدول جديد بالدولار لحظة تأكيده. عند الإيقاف تُثبَّت الجداول الجديدة بالليرة السورية فقط ولا تحتاج سعر صرف. الجداول المؤكدة سابقاً تبقى كما هي في الحالتين.
                                </p>
                            </div>
                            <div className="flex items-center gap-3">
                                <input id="usd-link-switch" type="checkbox" checked={usdLinkEnabled}
                                    disabled={!canManageSettings || usdLinkSaving}
                                    onChange={(e) => setUsdLinkEnabled(e.target.checked)}
                                    className="h-5 w-5 rounded border-slate-300 text-blue-600 focus:ring-blue-200" />
                                <Button variant="secondary" icon={Save} onClick={saveUsdLinkEnabled}
                                    loading={usdLinkSaving}
                                    disabled={!canManageSettings || usdLinkEnabled === savedUsdLinkEnabled}>
                                    حفظ
                                </Button>
                            </div>
                        </div>
                        {usdLinkMsg && (
                            <p className={`text-xs font-bold mt-3 ${usdLinkMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {usdLinkMsg.text}
                            </p>
                        )}
                    </div>
                    <div className="p-6">
                        <h3 className="text-sm font-bold text-slate-700 mb-2">تقريب التحصيل</h3>
                        <p className="text-xs text-slate-500 leading-relaxed mb-5">
                            المستحق اليوم = المتبقي بالدولار × سعر صرف يوم الدفع، مقرّباً لأقرب مضاعف لهذه القيمة بالليرة. القيمة صفر تعني التقريب لأقرب ليرة. سعر الصرف نفسه يُدار من صفحة «سعر الصرف».
                        </p>
                        <div className="flex items-end gap-3 flex-wrap">
                            <div>
                                <label className="block text-xs font-bold text-slate-600 mb-1.5">وحدة التقريب (ل.س)</label>
                                <input type="number" min={0} value={fxRoundingUnit}
                                    onChange={(e) => setFxRoundingUnit(e.target.value)}
                                    disabled={!canManageSettings || fxRoundingSaving}
                                    className="w-32 px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200 disabled:bg-slate-50 disabled:text-slate-400" />
                            </div>
                            <Button variant="secondary" icon={Save} onClick={saveFxRoundingUnit}
                                loading={fxRoundingSaving}
                                disabled={!canManageSettings || fxRoundingUnit === '' || fxRoundingUnit === savedFxRoundingUnit}>
                                حفظ
                            </Button>
                        </div>
                        {fxRoundingMsg && (
                            <p className={`text-xs font-bold mt-3 ${fxRoundingMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {fxRoundingMsg.text}
                            </p>
                        )}
                    </div>
                    <div className="p-6 border-t border-slate-100">
                        <h3 className="text-sm font-bold text-slate-700 mb-2">مهلة تصحيح نتيجة المهمة</h3>
                        <p className="text-xs text-slate-500 leading-relaxed mb-5">
                            المدة المسموحة لتصحيح نتيجة مسجّلة أو التراجع عنها. تبدأ من أول اكتمال للزيارة، أو من لحظة تسجيل النتيجة من المكتب، ولا يجددها التعديل. بعد انتهائها يُمنع التصحيح نهائياً.
                        </p>
                        <div className="flex items-end gap-3 flex-wrap">
                            <div>
                                <label htmlFor="edit-window-hours" className="block text-xs font-bold text-slate-600 mb-1.5">المهلة (ساعة)</label>
                                <input id="edit-window-hours" type="number" min={1} value={editWindowHours}
                                    onChange={(e) => setEditWindowHours(e.target.value)}
                                    disabled={!canManageSettings || editWindowSaving}
                                    className="w-32 px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200 disabled:bg-slate-50 disabled:text-slate-400" />
                            </div>
                            <Button variant="secondary" icon={Save} onClick={saveEditWindowHours}
                                loading={editWindowSaving}
                                disabled={!canManageSettings || !(Number(editWindowHours) >= 1) || editWindowHours === savedEditWindowHours}>
                                حفظ
                            </Button>
                        </div>
                        {editWindowMsg && (
                            <p className={`text-xs font-bold mt-3 ${editWindowMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {editWindowMsg.text}
                            </p>
                        )}
                    </div>
                </motion.div>

                {/* Periodic maintenance operational settings */}
                <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
                >
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Settings className="w-5 h-5 text-emerald-600" />
                        <h2 className="text-lg font-bold text-slate-800">إعدادات الصيانة الدورية</h2>
                    </div>

                    <div className="p-6 space-y-5">
                        <div className="grid md:grid-cols-2 gap-4">
                            {([
                                ['periodic_auto_generate_enabled', 'توليد الدوريات تلقائياً'],
                                ['periodic_manual_creation_enabled', 'السماح بالإنشاء اليدوي'],
                            ] as const).map(([key, label]) => (
                                <div key={key} className="border border-slate-100 rounded-xl p-4 flex items-center justify-between gap-3">
                                    <label className="text-sm font-bold text-slate-700">{label}</label>
                                    <div className="flex items-center gap-3">
                                        <input
                                            type="checkbox"
                                            checked={periodicSettings[key] === 'true'}
                                            disabled={!canManageSettings || periodicSavingKey === key}
                                            onChange={(e) => updatePeriodicSetting(key, e.target.checked ? 'true' : 'false')}
                                            className="h-5 w-5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-200"
                                        />
                                        <Button
                                            variant="secondary"
                                            icon={Save}
                                            onClick={() => savePeriodicSetting(key)}
                                            loading={periodicSavingKey === key}
                                            disabled={!canManageSettings || periodicSettings[key] === savedPeriodicSettings[key]}
                                        >
                                            حفظ
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>

                        <div className="grid md:grid-cols-2 gap-4">
                            {([
                                ['periodic_default_interval_months', 'الفترة الافتراضية بالأشهر', 1],
                                ['periodic_attach_warning_days', 'تنبيه الربط قبل عدد أيام', 0],
                                ['periodic_commitment_grace_days', 'أيام السماح قبل الاستحقاق وبعده (فترة الالتزام)', 0],
                            ] as const).map(([key, label, min]) => (
                                <div key={key} className="border border-slate-100 rounded-xl p-4">
                                    <label className="block text-xs font-bold text-slate-600 mb-1.5">{label}</label>
                                    <div className="flex items-center gap-3">
                                        <input
                                            type="number"
                                            min={min}
                                            value={periodicSettings[key]}
                                            onChange={(e) => updatePeriodicSetting(key, e.target.value)}
                                            disabled={!canManageSettings || periodicSavingKey === key}
                                            className="w-28 px-3 py-2 border border-slate-200 rounded-xl text-sm font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-200 disabled:bg-slate-50 disabled:text-slate-400"
                                        />
                                        <Button
                                            variant="secondary"
                                            icon={Save}
                                            onClick={() => savePeriodicSetting(key)}
                                            loading={periodicSavingKey === key}
                                            disabled={!canManageSettings || periodicSettings[key] === savedPeriodicSettings[key]}
                                        >
                                            حفظ
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>

                        <div className="border border-slate-100 rounded-xl p-4">
                            <div className="flex items-center justify-between gap-3 mb-3">
                                <label className="text-sm font-bold text-slate-700">حالات الدورية المسموح ربط البلاغ بها</label>
                                <Button
                                    variant="secondary"
                                    icon={Save}
                                    onClick={() => savePeriodicSetting('periodic_attach_allowed_statuses')}
                                    loading={periodicSavingKey === 'periodic_attach_allowed_statuses'}
                                    disabled={!canManageSettings || periodicSettings.periodic_attach_allowed_statuses === savedPeriodicSettings.periodic_attach_allowed_statuses || periodicStatuses.length === 0}
                                >
                                    حفظ
                                </Button>
                            </div>
                            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
                                {PERIODIC_STATUS_OPTIONS.map(opt => (
                                    <label key={opt.value} className="flex items-center gap-2 rounded-xl border border-slate-100 px-3 py-2 text-xs font-bold text-slate-600">
                                        <input
                                            type="checkbox"
                                            checked={periodicStatuses.includes(opt.value)}
                                            disabled={!canManageSettings || periodicSavingKey === 'periodic_attach_allowed_statuses'}
                                            onChange={(e) => setPeriodicStatus(opt.value, e.target.checked)}
                                            className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-200"
                                        />
                                        {opt.label}
                                    </label>
                                ))}
                            </div>
                        </div>

                        {periodicMsg && (
                            <p className={`text-xs font-bold ${periodicMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {periodicMsg.text}
                            </p>
                        )}
                        {!canManageSettings && (
                            <p className="text-xs text-slate-400">للعرض فقط — تعديل الإعداد يحتاج صلاحية «تعديل إعدادات النظام».</p>
                        )}
                    </div>
                </motion.div>

                {/* Web login device policy */}
                {showDeveloperSettings && <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
                >
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between gap-3 flex-wrap">
                        <div className="flex items-center gap-3">
                            <Settings className="w-5 h-5 text-sky-600" />
                            <div>
                                <h2 className="text-lg font-bold text-slate-800">الدخول إلى الويب من الهاتف والأجهزة اللوحية</h2>
                                <p className="text-xs text-slate-500 mt-1">الحاسوب مسموح دائماً؛ التقييد يخص الهاتف والجهاز اللوحي فقط.</p>
                            </div>
                        </div>
                        <span className={`px-2.5 py-1 rounded-full border text-xs font-bold ${webLoginSlots.length > 0
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                            {webLoginSlots.length > 0 ? 'التقييد مفعّل' : 'التقييد متوقف'}
                        </span>
                    </div>

                    <div className="p-6 space-y-5">
                        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex gap-3">
                            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                            <div className="text-xs text-amber-800 leading-relaxed">
                                <p className="font-bold mb-1">اختر خانات الفريق المسموح لها باستخدام الهاتف أو الجهاز اللوحي.</p>
                                <p>
                                    عند اختيار أي خانة سيُمنع جميع من لا يملكون إحدى الخانات المختارة، دون استثناء لمدير النظام.
                                    إزالة جميع الاختيارات توقف التقييد وتسمح بالدخول من كل الأجهزة.
                                </p>
                            </div>
                        </div>

                        <div className="grid sm:grid-cols-2 gap-3">
                            {TEAM_SLOT_OPTIONS.map(option => (
                                <label
                                    key={option.value}
                                    className={`flex items-start gap-3 rounded-xl border p-4 transition-colors ${webLoginSlots.includes(option.value)
                                        ? 'border-sky-200 bg-sky-50'
                                        : 'border-slate-200 bg-white hover:bg-slate-50'}`}
                                >
                                    <input
                                        type="checkbox"
                                        checked={webLoginSlots.includes(option.value)}
                                        disabled={!canManageSettings || cleanupLoading || webLoginSaving}
                                        onChange={(event) => setWebLoginSlot(option.value, event.target.checked)}
                                        className="h-4 w-4 mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-200"
                                    />
                                    <span>
                                        <span className="block text-sm font-bold text-slate-700">{option.label}</span>
                                        <span className="block text-xs text-slate-500 mt-0.5">{option.description}</span>
                                    </span>
                                </label>
                            ))}
                        </div>

                        <div className="flex items-center gap-3 flex-wrap">
                            <Button
                                variant="primary"
                                icon={Save}
                                onClick={saveWebLoginSlots}
                                loading={webLoginSaving}
                                disabled={
                                    !canManageSettings
                                    || cleanupLoading
                                    || webLoginSlots.join(',') === savedWebLoginSlots.join(',')
                                }
                            >
                                حفظ سياسة الدخول
                            </Button>
                            {webLoginSlots.length === 0 && (
                                <span className="text-xs font-bold text-slate-500">لا يوجد تقييد فعّال حالياً.</span>
                            )}
                        </div>

                        {webLoginMsg && (
                            <p className={`text-xs font-bold ${webLoginMsg.type === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}>
                                {webLoginMsg.text}
                            </p>
                        )}
                        {!canManageSettings && (
                            <p className="text-xs text-slate-400">للعرض فقط — تعديل السياسة يحتاج صلاحية «تعديل إعدادات النظام».</p>
                        )}
                    </div>
                </motion.div>}

                {/* Data Management Section */}
                <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
                >
                    <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center gap-3">
                        <Database className="w-5 h-5 text-sky-600" />
                        <h2 className="text-lg font-bold text-slate-800">إدارة البيانات</h2>
                    </div>

                    <div className="p-6">
                        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex gap-4 mb-6">
                            <AlertTriangle className="w-6 h-6 text-amber-600 shrink-0" />
                            <div>
                                <h3 className="text-base font-bold text-amber-800 mb-1">منطقة الخطر</h3>
                                <p className="text-xs text-amber-700 leading-relaxed">
                                    البيانات مخزنة في قاعدة البيانات. إعادة التحميل ستقوم بتحديث التطبيق وجلب أحدث البيانات من الخادم.
                                </p>
                            </div>
                        </div>

                        <div className="flex items-center justify-between p-4 border border-slate-100 rounded-xl bg-white hover:bg-slate-50 transition-colors">
                            <div>
                                <h3 className="text-base font-bold text-slate-800">إعادة ضبط المصنع (حذف الكل)</h3>
                                <p className="text-xs text-slate-500 mt-1">إعادة تحميل التطبيق</p>
                            </div>

                            {!showConfirm ? (
                                <Button
                                    variant="secondary"
                                    icon={Trash2}
                                    onClick={() => setShowConfirm(true)}
                                    disabled={!canManageSettings}
                                    className="text-red-600 border-red-200 hover:bg-red-50"
                                >
                                    حذف البيانات
                                </Button>
                            ) : (
                                <div className="flex items-center gap-2 animate-in fade-in slide-in-from-right-4 duration-300">
                                    <span className="text-xs text-red-600 font-bold">هل أنت متأكد؟</span>
                                    <Button
                                        variant="danger"
                                        icon={CheckCircle2}
                                        onClick={handleClearData}
                                        loading={isClearing}
                                        disabled={!canManageSettings}
                                    >
                                        تأكيد الحذف
                                    </Button>
                                    <Button variant="ghost" onClick={() => setShowConfirm(false)}>
                                        إلغاء
                                    </Button>
                                </div>
                            )}
                        </div>
                    </div>
                </motion.div>
            </div>
        </div>
    );
}
