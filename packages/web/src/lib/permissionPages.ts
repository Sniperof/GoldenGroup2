// Page-centric model of role permissions (owner decision 2026-12-22).
//
// The role screen is organised like the sidebar: section → page → «does the role
// open it / which records does it see / what does it do / what is sensitive /
// what does it see inside». This file is the catalogue that maps every permission
// key to those pages, plus the pure functions that read and change grants.
//
// Rules:
//  - A key missing from the catalogue is never hidden: it lands in «غير مصنّف».
//  - Nothing is widened silently. A key refusing the page's scope says so next to
//    its label, and quick fill skips it (except `fresh` keys: a new record has no
//    assignee yet, so those keys never accept «المسند إليه»).
//  - Reading a role never changes its grants.
import { isScopeSupported, scopeSupport, type Permission } from '@golden-crm/shared';

export type ScopeType = 'GLOBAL' | 'BRANCH' | 'ASSIGNED';
export type Grants = Readonly<Record<string, ScopeType>>;
export type EntryKind = 'gate' | 'file' | 'tab' | 'daily' | 'sensitive' | 'prop' | 'legacy';
export type Preset = 'view' | 'daily' | 'full';

export const SCOPE_LABELS: Record<ScopeType, string> = {
  GLOBAL: 'كل الفروع',
  BRANCH: 'فرعه',
  ASSIGNED: 'المسند إليه',
};
/** Narrowest first. */
export const SCOPES: ScopeType[] = ['ASSIGNED', 'BRANCH', 'GLOBAL'];
const rank = (s: ScopeType) => SCOPES.indexOf(s);
export const isWider = (a: ScopeType, b: ScopeType) => rank(a) > rank(b);

interface EntryOptions {
  /** Creates a new record, so it is granted at branch level even on an «assigned» page. */
  fresh?: boolean;
  /** Key that must be granted with this one; removing it removes this one. */
  requires?: string;
  /** One key that acts on several pages. */
  shared?: string;
}
type EntryDef = [key: string, label: string, options?: EntryOptions];

export interface PageDef {
  id: string;
  label: string;
  /** Noun used in «أي … يرى؟» and in the summary. */
  noun?: string;
  /** Keys that open the page. The first one shows it in the menu. */
  gate?: string[];
  /** Alternative gates; exactly one is chosen. */
  variants?: EntryDef[];
  variantQuestion?: string;
  /** Extra key the menu needs before it shows this page. */
  menuKey?: { key: string; pageLabel: string };
  file?: EntryDef;
  insideTitle?: string;
  tabs?: EntryDef[];
  daily?: EntryDef[];
  sensitive?: EntryDef[];
  props?: EntryDef[];
  legacy?: EntryDef[];
  note?: string;
}
export interface SectionDef { id: string; label: string; pages: PageDef[] }

export interface Entry extends EntryOptions {
  key: string;
  label: string;
  /** The name shown in «نطاقات الصلاحيات». */
  officialName: string;
  kind: EntryKind;
  pageId: string;
}
export interface Page extends PageDef {
  sectionId: string;
  entries: Entry[];
}
export interface Section { id: string; label: string; pages: Page[] }

const ALL_TASKS = 'مشترك: ينطبق على كل صفحات المهام';
/** The field team carries out its visits from «زياراتي», without opening the branch's visits page. */
const VISIT_WORK = 'مشترك بين «زياراتي» و«الزيارات الميدانية»، ويبقى إذا أُغلقت إحداهما';
const visitDaily: EntryDef[] = [
  ['field_visits.edit', 'ينفّذ الزيارة ويعدّلها', { shared: VISIT_WORK }],
  // The maintenance result is still saved under this older key.
  ['marketing_visits.update_result', 'يسجّل نتيجة الصيانة داخل الزيارة', { shared: VISIT_WORK }],
];
const taskDaily: EntryDef[] = [
  ['open_tasks.view', 'يفتح تفاصيل المهمة', { shared: ALL_TASKS }],
  ['open_tasks.edit', 'يعدّل المهمة ويسندها لفريق', { shared: ALL_TASKS }],
  ['tasks.results.record', 'يسجّل نتيجة المهمة', { shared: ALL_TASKS }],
];
const taskSensitive: EntryDef[] = [
  ['tasks.results.record_office', 'يسجّل النتيجة من المكتب دون زيارة', { shared: ALL_TASKS }],
];

function taskPage(id: string, label: string, noun: string, gate: string, create: EntryDef[], extra: Partial<PageDef> = {}): PageDef {
  return { id, label, noun, gate: [gate], ...extra, daily: [...create, ...taskDaily], sensitive: [...(extra.sensitive ?? []), ...taskSensitive] };
}

function requestPage(id: string, label: string, reviewLabel: string, extra: EntryDef[] = []): PageDef {
  return {
    id, label, noun: 'الطلبات', gate: [`${id}.view`],
    daily: [...extra, [`${id}.review`, reviewLabel]],
    sensitive: [[`${id}.decide`, 'يحسم الطلب'], [`${id}.resolve_escalation`, 'يفكّ التصعيد'], [`${id}.archive`, 'يؤرشف الطلب']],
  };
}

function viewManage(id: string, label: string, view: string, manage: string, manageLabel: string): PageDef {
  return { id, label, gate: [view], sensitive: [[manage, manageLabel]] };
}

function reportPage(id: string, label: string, reports: Array<[string, string]>): PageDef {
  return {
    id: `reports.${id}`, label, noun: 'البيانات', insideTitle: 'أي تقارير يفتح؟',
    tabs: reports.map(([key, name]) => [`reports.${id}.${key}.view`, name]),
    daily: reports.map(([key, name]) => [`reports.${id}.${key}.export`, `يصدّر «${name}»`, { requires: `reports.${id}.${key}.view` }]),
  };
}

export const SECTION_DEFS: SectionDef[] = [
  { id: 'home', label: 'الرئيسية', pages: [
    { id: 'my_tasks', label: 'مهامي', noun: 'المهام', gate: ['tasks.my_customers.view'] },
    { id: 'my_visits', label: 'زياراتي', noun: 'الزيارات', gate: ['field_visits.my_visits.view'],
      daily: [
        ['field_visits.create_instant', 'ينشئ زيارة فورية'], ...visitDaily,
        ['tasks.results.record', 'يسجّل نتيجة المهمة', { shared: ALL_TASKS }],
      ] },
    { id: 'alerts', label: 'تنبيهات المتابعة', noun: 'التنبيهات', gate: ['tasks.supervisor_alerts.view'] },
  ] },
  { id: 'sales', label: 'المبيعات والزبائن', pages: [
    { id: 'clients', label: 'الزبائن', noun: 'الزبائن', gate: ['clients.view_list'], file: ['clients.view', 'يفتح ملف الزبون'],
      insideTitle: 'ماذا يرى داخل ملف الزبون؟',
      tabs: [
        ['clients.contacts.view', 'جهات التواصل'], ['clients.call_log.view', 'سجل الاتصالات'], ['clients.visits.view', 'الزيارات والمهام'],
        ['clients.devices.view', 'الأجهزة'], ['clients.device_warranties.view', 'كفالات الأجهزة'], ['clients.account_statement.view', 'كشف الحساب'],
        ['clients.purchase_history.view', 'سجل المشتريات'], ['clients.parts_stock.view', 'مخزون القطع عنده'], ['clients.pre_offers.view', 'العروض المسبقة'],
        ['clients.network.view', 'شبكة الإحالات'], ['clients.lifecycle.view', 'دورة الحياة'], ['clients.rating.view', 'تقييم الالتزام'],
        ['clients.ownership.view', 'الملكية وسجلها'], ['clients.activity_log.view', 'سجل التغييرات'],
      ],
      daily: [
        ['clients.create', 'يضيف زبوناً', { fresh: true }], ['clients.edit', 'يعدّل بيانات الزبون'],
        ['clients.contacts.edit', 'يعدّل جهات التواصل', { requires: 'clients.contacts.view' }], ['clients.call_log.create', 'يسجّل اتصالاً'],
        ['clients.rating.edit', 'يعدّل تقييم الالتزام', { requires: 'clients.rating.view' }],
      ],
      sensitive: [
        ['clients.delete', 'يحذف زبوناً'], ['clients.assignment.manage', 'ينقل ملكية الزبون لموظف آخر'], ['clients.cooldown_unlock', 'يفكّ فترة التهدئة'],
        ['clients.contact_control.edit', 'يغيّر حالة التواصل مع الزبون'], ['clients.call_log.edit', 'يعدّل اتصالاً مسجّلاً', { requires: 'clients.call_log.view' }],
      ],
      props: [['clients.can_be_assigned', 'يمكن إسناد زبائن إليه']] },
    { id: 'candidates', label: 'الأسماء المقترحة', noun: 'الأسماء', gate: ['candidates.view_list'], insideTitle: 'ماذا يرى أيضاً في الصفحة؟',
      tabs: [['candidates.name_lists.view_list', 'لوائح الأسماء']],
      daily: [
        ['candidates.create', 'يضيف اسماً', { fresh: true }], ['candidates.edit', 'يعدّل اسماً'],
        ['candidates.name_lists.create', 'ينشئ لائحة أسماء', { fresh: true, requires: 'candidates.name_lists.view_list' }],
        ['candidates.name_lists.edit', 'يعدّل لائحة أسماء', { requires: 'candidates.name_lists.view_list' }],
      ],
      sensitive: [
        ['candidates.delete', 'يحذف اسماً'], ['candidates.assignment.manage', 'يغيّر المسؤول عن الاسم'],
        ['candidates.name_lists.delete', 'يحذف لائحة أسماء', { requires: 'candidates.name_lists.view_list' }],
        ['candidates.name_lists.assignment.manage', 'يسند اللوائح للموظفين', { requires: 'candidates.name_lists.view_list' }],
      ],
      props: [['candidates.can_be_assigned', 'يمكن إسناد أسماء إليه'], ['candidates.name_lists.can_be_assigned', 'يمكن إسناد لوائح إليه']],
      legacy: [['candidates.link_restricted_lead', 'ربط مقيّد ضمن الفرع']] },
    { id: 'telemarketer', label: 'الاتصالات والمواعيد', noun: 'جهات الاتصال', variantQuestion: 'أي قوائم اتصال؟',
      variants: [['telemarketing.lists.view', 'كل القوائم'], ['telemarketing.lists.view_device_demo', 'عروض الأجهزة فقط']],
      daily: [['telemarketing.calls.create', 'يسجّل نتيجة اتصال'], ['telemarketing.appointments.book', 'يحجز موعد زيارة'], ['telemarketing.lists.generate', 'يولّد قائمة الاتصال اليومية']] },
    taskPage('demo', 'عروض الأجهزة', 'المهام', 'tasks.demo.view', [['tasks.create.device_demo', 'ينشئ مهمة عرض جهاز']]),
    { id: 'contracts', label: 'العقود', noun: 'العقود', gate: ['contracts.view_list'],
      daily: [['contracts.create', 'ينشئ عقداً', { fresh: true }], ['contracts.edit', 'يعدّل عقداً']],
      sensitive: [['contracts.close', 'يسكّر العقد ويعتمده'], ['contracts.assign_sale_owner', 'ينسب البيعة لموظف آخر'], ['contracts.delete', 'يحذف عقداً']] },
    taskPage('collection', 'تحصيل الذمم', 'المهام', 'tasks.collection.view', [['tasks.create.installment_collection', 'ينشئ مهمة تسديد ذمة']], {
      note: 'تفتح معها صفحة «ذمم بلا مهمة تحصيل».',
      sensitive: [['collections.record_office', 'يسجّل تحصيلاً من المكتب'], ['collections.reverse', 'يعكس تحصيلاً مسجّلاً']],
    }),
    { id: 'complaints', label: 'الشكاوى', noun: 'الشكاوى', gate: ['complaints.view_list'], file: ['complaints.view_details', 'يفتح تفاصيل الشكوى'],
      insideTitle: 'ماذا يرى داخل الشكوى؟',
      tabs: [
        ['complaints.view_attachments', 'الصور'], ['complaints.download_attachments', 'تنزيل الصور', { requires: 'complaints.view_attachments' }],
        ['complaints.view_audit', 'سجل التدقيق'], ['complaints.view_reports', 'تقارير الشكاوى'], ['complaints.export', 'تصدير الشكاوى'],
      ],
      daily: [
        ['complaints.create_internal', 'يسجّل شكوى', { fresh: true }], ['complaints.start_processing', 'يبدأ المعالجة'],
        ['complaints.request_information', 'يطلب معلومات من مقدّم الشكوى'], ['complaints.resume_processing', 'يستأنف المعالجة'],
        ['complaints.add_internal_note', 'يضيف ملاحظة داخلية'], ['complaints.link_visit', 'يربط زيارة'], ['complaints.link_device', 'يربط جهازاً'],
        ['complaints.link_target', 'يربط الجهة المشكو عليها'], ['complaints.link_operational_work', 'يربط عملاً تشغيلياً'],
        ['complaints.withdraw', 'يسجّل سحب الشكوى'], ['complaints.triage', 'يفرز الشكاوى'], ['complaints.change_type', 'يغيّر النوع'],
        ['complaints.change_priority', 'يغيّر الأولوية'], ['complaints.link_requester', 'يربط مقدّم الشكوى'], ['complaints.review_duplicates', 'يراجع المكرّر'],
      ],
      sensitive: [
        ['complaints.resolve', 'يحلّ الشكوى'], ['complaints.publish_update', 'ينشر تحديثاً لمقدّم الشكوى'], ['complaints.assign_handler', 'يعيّن المعالِج'],
        ['complaints.reassign_handler', 'يبدّل المعالِج'], ['complaints.assign_branch', 'يعيّن فرع المعالجة'], ['complaints.transfer_branch', 'ينقل الشكوى لفرع آخر'],
        ['complaints.close', 'يغلق الشكوى'], ['complaints.reject', 'يرفض الشكوى'], ['complaints.reopen', 'يعيد فتح الشكوى'],
        ['complaints.manage_duplicate_settings', 'يضبط قواعد التكرار'], ['complaints.manage_abuse_settings', 'يضبط حدود تقديم الشكاوى'],
      ] },
    requestPage('name_nomination', 'طلبات ترشيح الأسماء', 'يراجع الطلبات'),
    requestPage('agent_license', 'طلبات ترخيص الوكلاء', 'يراجع الطلبات ويربطها'),
  ] },
  { id: 'service', label: 'الخدمة الميدانية', pages: [
    { id: 'service_requests', label: 'طلبات الخدمة', noun: 'الطلبات', gate: ['service_requests.view'], note: 'تفتح معها صفحة «طلبات الأجهزة».',
      daily: [['service_requests.create', 'ينشئ طلب صيانة', { fresh: true }], ['service_requests.review', 'يراجع الطلبات ويفرزها']],
      sensitive: [
        ['service_requests.decide', 'يحسم الطلب'], ['service_requests.resolve_escalation', 'يفكّ التصعيد'], ['service_requests.archive', 'يؤرشف الطلب'],
        ['service_requests.override_active_emergency', 'يفتح صيانة طارئة رغم وجود مهمة نشطة'],
      ] },
    { id: 'planning', label: 'التخطيط والجدولة', noun: 'الخطط والفرق', gate: ['planning.view'], note: 'تشمل: ملخص الخطة، دراسة النطاقات، جدولة الفرق، تعيين المسارات.',
      insideTitle: 'ماذا يرى داخل التخطيط؟',
      tabs: [['planning.zone_study.view', 'دراسة النطاقات'], ['routes.assign.view', 'توزيع المسارات على الفرق']],
      daily: [
        ['planning.manage', 'يدير الجدولة والفرق'], ['routes.assign.manage', 'يوزّع المسارات على الفرق', { requires: 'routes.assign.view' }],
        ['planning.zone_study.manage', 'يعدّل دراسة النطاقات', { requires: 'planning.zone_study.view' }],
      ],
      props: [['planning.schedule.appear', 'يظهر في جدولة الفرق']] },
    { id: 'field_visits', label: 'الزيارات الميدانية', noun: 'الزيارات', gate: ['field_visits.view'], insideTitle: 'ماذا يرى أيضاً؟',
      tabs: [['marketing_visits.view', 'زيارات التسويق']],
      daily: visitDaily,
      sensitive: [['field_visits.reassign_team', 'يغيّر فريق الزيارة'], ['field_visits.edit_results', 'يتراجع عن نتائج الزيارة ويعيد إدخالها'], ['field_visits.reopen_closed', 'يفتح زيارة مُقفلة']] },
    taskPage('delivery', 'تسليم الأجهزة', 'المهام', 'tasks.delivery.view', [['tasks.create.device_delivery', 'ينشئ مهمة تسليم']]),
    taskPage('installation', 'تركيب الأجهزة', 'المهام', 'tasks.installation.view', [['tasks.create.device_installation', 'ينشئ مهمة تركيب']]),
    taskPage('activation', 'تشغيل الأجهزة', 'المهام', 'tasks.activation.view', [['tasks.create.device_activation', 'ينشئ مهمة تشغيل']]),
    taskPage('maintenance', 'الصيانة والأعطال', 'المهام', 'tasks.maintenance.view', [
      ['tasks.create.periodic_maintenance', 'ينشئ مهمة صيانة دورية'], ['tasks.create.emergency_maintenance', 'ينشئ مهمة صيانة طارئة'],
      ['emergency_tickets.create', 'يفتح بلاغ طوارئ', { fresh: true, requires: 'tasks.create.emergency_maintenance' }],
      ['tasks.create.device_checkup', 'ينشئ مهمة تشييك'],
    ]),
    taskPage('disconnection', 'فك الأجهزة', 'المهام', 'tasks.disconnection.view', [['tasks.create.device_disconnection', 'ينشئ مهمة فك']]),
    taskPage('after_sales', 'سحب وإرجاع ونقل الأجهزة', 'المهام', 'tasks.after_sales.view', [
      ['tasks.create.device_retrieval', 'ينشئ مهمة سحب'], ['tasks.create.device_return', 'ينشئ مهمة إرجاع'], ['tasks.create.device_transfer', 'ينشئ مهمة نقل'],
    ], { note: 'ثلاث صفحات في القائمة تفتح معاً: السحب والإرجاع والنقل.' }),
    taskPage('warranty', 'خدمات الكفالة', 'المهام', 'tasks.warranty.view', [
      ['tasks.create.golden_warranty_offer', 'ينشئ مهمة عرض كفالة ذهبية'], ['tasks.create.golden_warranty_card_delivery', 'ينشئ مهمة تسليم كرت كفالة'],
    ]),
    requestPage('periodic_maintenance', 'طلبات الصيانة الدورية', 'يراجع الطلبات ويربطها', [['periodic_maintenance.create', 'ينشئ طلباً من نتيجة اتصال', { fresh: true }]]),
    requestPage('water_check', 'طلبات فحص المياه', 'يراجع الطلبات ويفرزها', [['water_check.create', 'ينشئ طلباً عبر صفحة المحاكاة']]),
    requestPage('golden_warranty', 'طلبات الكفالة الذهبية', 'يراجع الطلبات ويربطها', [['golden_warranty.create', 'ينشئ طلباً من نتيجة اتصال', { fresh: true }]]),
  ] },
  { id: 'gifts', label: 'الهدايا', pages: [
    taskPage('gifts', 'الهدايا', 'مهام الهدايا', 'tasks.gifts.view', [
      ['tasks.create.gift_delivery', 'ينشئ مهمة تسليم هدية'],
      ['contract_gifts.create_delivery_task', 'ينشئ مهمة التسليم من سجل الهدية', { requires: 'contract_gifts.view' }],
      ['contract_gifts.manage', 'ينشئ وعود الهدايا ويعدّلها', { fresh: true, requires: 'contract_gifts.view' }],
      ['contract_gifts.verify_condition', 'يحدّث تحقق شرط الهدية', { requires: 'contract_gifts.view' }],
    ], {
      note: 'تفتح: سجل الهدايا، ومهام تسليم الهدايا.', insideTitle: 'ماذا يرى أيضاً؟', tabs: [['contract_gifts.view', 'سجلات الهدايا ووعودها']],
      sensitive: [
        ['contract_gifts.approve_delivery', 'يعتمد الهدية للتسليم', { requires: 'contract_gifts.view' }], ['contract_gifts.manual_delivery', 'يؤكّد تسليم هدية يدوياً', { requires: 'contract_gifts.view' }],
        ['contract_gifts.reopen_manual_delivery', 'يعيد فتح تسليم يدوي', { requires: 'contract_gifts.view' }], ['contract_gifts.cancel', 'يلغي سجل هدية', { requires: 'contract_gifts.view' }],
      ],
    }),
  ] },
  { id: 'devices', label: 'الأجهزة والمخزون', pages: [
    { id: 'device_catalog', label: 'دليل الأجهزة وقطع الغيار', gate: ['devices.nav'], insideTitle: 'ماذا يرى داخل الدليل؟',
      tabs: [
        ['device_models.lookup', 'تعريفات الأجهزة'], ['spare_parts.lookup', 'تعريفات قطع الغيار'], ['devices.prices.view', 'سجل أسعار الأجهزة'],
        ['devices.discounts.view', 'خصومات الأجهزة'], ['devices.department_availability.view', 'أجهزة الأقسام'],
      ],
      sensitive: [
        ['device_models.manage', 'يضيف موديلات الأجهزة ويعدّلها ويحذفها'], ['spare_parts.manage', 'يضيف قطع الغيار ويعدّلها ويحذفها'],
        ['devices.prices.manage', 'يغيّر أسعار الأجهزة'], ['spare_parts.prices.manage', 'يغيّر أسعار قطع الغيار'], ['devices.discounts.manage', 'يدير الخصومات'],
        ['devices.department_availability.manage', 'يخصّص الأجهزة للأقسام'], ['catalog.manage', 'يدير الكتالوج كاملاً: الأجهزة والقطع والأسعار'],
      ] },
    { id: 'installed_devices', label: 'الأجهزة المركّبة', noun: 'الأجهزة', gate: ['installed_devices.view'], insideTitle: 'ماذا يرى داخل صفحة الجهاز؟',
      tabs: [['installed_devices.lifecycle.view', 'دورة حياة الجهاز'], ['installed_devices.activity_log.view', 'سجل التغييرات'], ['installed_devices.possession.view', 'سجل الحيازة']],
      daily: [['installed_devices.update_service_data', 'يعدّل بيانات الخدمة'], ['installed_devices.edit_details', 'يعدّل بيانات الجهاز']],
      sensitive: [
        ['installed_devices.create_external', 'ينشئ جهازاً خارجياً بلا عقد'], ['installed_devices.delivery_suspension.manage', 'يعلّق تسليم الجهاز ويعيده'],
        ['installed_devices.possession.manage', 'يدير حيازة الجهاز', { requires: 'installed_devices.possession.view' }],
      ] },
    { id: 'periodic_tracking', label: 'متابعة الصيانة الدورية', noun: 'الأجهزة', gate: ['installed_devices.periodic_tracking.view'] },
  ] },
  { id: 'hr', label: 'الموارد البشرية', pages: [
    { id: 'employees', label: 'الموظفون', noun: 'الموظفين', gate: ['employees.nav', 'employees.view_list'],
      daily: [['employees.create', 'يضيف موظفاً'], ['employees.edit', 'يعدّل بيانات الموظف']],
      sensitive: [['employees.change_status', 'يغيّر حالة الموظف: إجازة، إيقاف، إنهاء خدمة'], ['employees.delete', 'يحذف موظفاً']],
      props: [['employees.direct_manager_eligible', 'يمكن اختياره مديراً مباشراً في قسمه'], ['employees.direct_manager_branch_fallback', 'يمكن اختياره مديراً بديلاً لأقسام الفرع']] },
    { id: 'departments', label: 'الأقسام', noun: 'الأقسام', gate: ['departments.view_list'], sensitive: [['departments.manage', 'يضيف الأقسام ويعدّلها ويحذفها']] },
    { id: 'vacancies', label: 'الشواغر', noun: 'الشواغر', gate: ['jobs.vacancies.view_list'], file: ['jobs.vacancies.view_detail', 'يفتح تفاصيل الشاغر'], note: 'تفتح معها «صفحة الوظائف العامة».',
      daily: [['jobs.vacancies.create', 'ينشئ شاغراً'], ['jobs.vacancies.edit', 'يعدّل الشاغر'], ['jobs.vacancies.change_status', 'يفتح الشاغر ويغلقه']] },
    { id: 'applications', label: 'طلبات التوظيف', noun: 'الطلبات', gate: ['jobs.applications.view_list'], file: ['jobs.applications.view_detail', 'يفتح ملف المتقدّم'], insideTitle: 'ماذا يرى داخل الطلب؟',
      tabs: [['jobs.applications.view_audit_logs', 'سجل التغييرات']],
      daily: [['jobs.applications.create', 'يضيف طلباً يدوياً'], ['jobs.applications.change_stage', 'ينقل الطلب بين المراحل'], ['jobs.applications.edit_notes', 'يعدّل الملاحظات'], ['jobs.applications.escalate', 'يصعّد الطلب للإدارة']],
      sensitive: [['jobs.applications.record_decision', 'يسجّل قرار القبول أو الرفض'], ['jobs.applications.hire', 'يؤكّد التعيين'], ['jobs.applications.resolve_escalation', 'يفكّ التصعيد'], ['jobs.applications.archive', 'يؤرشف الطلب']] },
    { id: 'interviews', label: 'المقابلات', noun: 'المقابلات', gate: ['jobs.interviews.view_list'], file: ['jobs.interviews.view_detail', 'يفتح تفاصيل المقابلة'], insideTitle: 'ماذا يرى أيضاً؟',
      tabs: [['jobs.interviews.view_eligible', 'المؤهلون للمقابلة']],
      daily: [['jobs.interviews.schedule', 'يحدّد موعد مقابلة'], ['jobs.interviews.edit', 'يعدّل المقابلة'], ['jobs.interviews.record_result', 'يسجّل نتيجة المقابلة']],
      props: [['jobs.interviews.conduct', 'يمكن اختياره لإجراء المقابلات']] },
    { id: 'training', label: 'الدورات التدريبية', noun: 'الدورات', gate: ['jobs.training.view_list'], file: ['jobs.training.view_detail', 'يفتح تفاصيل الدورة'], insideTitle: 'ماذا يرى أيضاً؟',
      tabs: [['jobs.training.view_eligible', 'المؤهلون للتدريب']],
      daily: [
        ['jobs.training.create', 'ينشئ دورة'], ['jobs.training.add_trainees', 'يضيف متدربين'], ['jobs.training.start', 'يبدأ الدورة'],
        ['jobs.training.record_attendance', 'يسجّل الحضور'], ['jobs.training.record_result', 'يسجّل نتائج المتدربين'], ['jobs.training.complete', 'ينهي الدورة'],
      ],
      props: [['jobs.training.be_trainer', 'يمكن اختياره مدرّباً']] },
  ] },
  { id: 'reports', label: 'التقارير', pages: [
    reportPage('daily_work', 'تقارير العمل اليومي', [['visits_log', 'سجل الزيارات اليومية'], ['sales_file', 'ملف البيعات اليومي'], ['temporary_contract', 'عقد مؤقت'], ['escalations', 'حالات التصعيد']]),
    reportPage('performance', 'تقارير الأداء', [
      ['geographic_portfolio', 'التوزيع الجغرافي للزبائن والأجهزة'], ['sales_follow_up_tasks', 'متابعة البيع لمهام العرض والخدمة'], ['sales_by_type', 'المبيعات حسب النوع'],
      ['department_results', 'نتائج حسب القسم'], ['sales_count', 'عدد المبيعات'], ['customer_calls', 'اتصالات الزبائن'], ['technician_work', 'عمل الفنيين'], ['supervisor_work', 'عمل المشرفات'],
    ]),
    reportPage('service', 'تقارير الخدمة', [['installed_devices', 'ملف الأجهزة وخدمة الزبائن'], ['dues', 'الاستحقاقات'], ['golden_warranty', 'الكفالة الذهبية']]),
    reportPage('work_files', 'ملفات العمل', [['geo_supervisors', 'ملف العمل الجغرافي للمشرفات'], ['names_file', 'ملف الأسماء']]),
  ] },
  { id: 'admin', label: 'الإدارة والإعدادات', pages: [
    { id: 'branches', label: 'الفروع', noun: 'الفروع', gate: ['branches.view'], daily: [['branches.edit', 'يعدّل بيانات الفرع']],
      sensitive: [['branches.manage', 'يضيف الفروع ويحذفها ويغيّر حالتها وتغطيتها']], legacy: [['branches.nav', 'إظهار الصفحة في القائمة فقط']] },
    { id: 'geo', label: 'المناطق الإدارية', noun: 'المناطق', gate: ['geo.view'], sensitive: [['geo.manage', 'يعدّل المناطق والمستويات']] },
    { id: 'routes', label: 'خطوط السير', noun: 'خطوط السير', gate: ['routes.view'], menuKey: { key: 'geo.view', pageLabel: 'المناطق الإدارية' },
      daily: [['routes.manage', 'ينشئ خطوط السير ويعدّلها ويحذفها']] },
    { id: 'users', label: 'المستخدمون', noun: 'المستخدمين', gate: ['admin.users.view_list'], insideTitle: 'ماذا يرى أيضاً؟',
      tabs: [['users.branch_assignments.view', 'الفروع المسموحة لكل مستخدم']],
      sensitive: [['admin.roles.users.manage', 'ينشئ الحسابات ويغيّر أدوارها'], ['users.branch_assignments.manage', 'يغيّر الفروع المسموحة للمستخدمين', { requires: 'users.branch_assignments.view' }]] },
    viewManage('roles', 'الأدوار والصلاحيات', 'admin.roles.view', 'admin.roles.manage', 'ينشئ الأدوار ويغيّر صلاحياتها'),
    requestPage('account_requests', 'طلبات إنشاء الحساب', 'يراجع الطلبات ويفرزها'),
    viewManage('system_lists', 'القوائم المرجعية', 'admin.system_lists.view', 'admin.system_lists.manage', 'يعدّل القوائم وعناصرها'),
    viewManage('task_types', 'أنواع المهام', 'admin.task_types.view', 'admin.task_types.manage', 'يغيّر إعدادات أنواع المهام'),
    { id: 'team_types', label: 'أنواع الفرق', gate: ['planning.team_types.manage'], note: 'فتح هذه الصفحة يسمح أيضاً بتعديل أنواع الفرق.' },
    viewManage('emergency_actions', 'أنواع إجراءات الطوارئ', 'admin.emergency_action_types.view', 'admin.emergency_action_types.manage', 'يغيّر أنواع الإجراءات'),
    viewManage('settings', 'إعدادات النظام', 'settings.view', 'settings.manage', 'يغيّر إعدادات النظام'),
    viewManage('exchange_rates', 'سعر الصرف', 'exchange_rates.view', 'exchange_rates.manage', 'يدخل سعر صرف جديداً'),
    { id: 'fx_differences', label: 'فروقات سعر الصرف', noun: 'الفروقات', gate: ['fx_differences.view'] },
    viewManage('app_home_banners', 'بانرات التطبيق', 'admin.app_home_banners.view', 'admin.app_home_banners.manage', 'يعدّل البانرات'),
    { id: 'app_accounts', label: 'مستخدمو تطبيق الزبائن', gate: ['app_accounts.view'],
      sensitive: [['app_accounts.create_direct', 'ينشئ حساباً مباشرة'], ['app_accounts.bulk_activate', 'يفعّل حسابات جماعياً'], ['app_accounts.suspend', 'يوقف حساباً'], ['app_accounts.reactivate', 'يعيد تفعيل حساب']] },
    { id: 'app_notifications', label: 'إشعارات التطبيق', noun: 'الإشعارات', gate: ['admin.app_notifications.view'], sensitive: [['admin.app_notifications.send', 'يرسل إشعاراً للزبائن']] },
    viewManage('app_contact_links', 'روابط التطبيق', 'admin.app_contact_links.view', 'admin.app_contact_links.manage', 'يعدّل الروابط'),
  ] },
  { id: 'other', label: 'خارج القائمة', pages: [
    { id: 'form_lookups', label: 'القوائم داخل النماذج', noun: 'الخيارات', note: 'تتيح اختيار القيم داخل النماذج فقط، ولا تفتح صفحات.', insideTitle: 'ماذا يختار داخل النماذج؟',
      tabs: [
        ['reference_data.lookup', 'القيم المرجعية'], ['geo_units.lookup', 'المناطق'], ['branches.lookup', 'الفروع'], ['departments.lookup', 'الأقسام'],
        ['employees.lookup', 'الموظفون'], ['employees.manager_lookup', 'المديرون المباشرون'], ['device_models.task_lookup', 'الأجهزة داخل المهام والعقود'],
        ['spare_parts.task_lookup', 'قطع الغيار داخل نتائج الصيانة'],
      ] },
    { id: 'inactive', label: 'لم تعد مؤثرة', note: 'لا يعتمد عليها أي جزء من النظام حالياً.',
      legacy: [['tasks.view_list', 'عرض قائمة المهام'], ['tasks.edit', 'تعديل مهمة'], ['tasks.delete', 'حذف مهمة']] },
  ] },
];

/**
 * Pickers the API requires inside a form. Granted with the action when missing,
 * never below «فرعه» because the pickers resolve against a branch.
 */
const NEEDS_LOOKUP: Record<string, string[]> = {
  'clients.create': ['geo_units.lookup', 'reference_data.lookup'],
  'clients.edit': ['geo_units.lookup', 'reference_data.lookup'],
  'candidates.create': ['geo_units.lookup', 'reference_data.lookup'],
  'candidates.edit': ['geo_units.lookup', 'reference_data.lookup'],
  'contracts.create': ['geo_units.lookup', 'device_models.task_lookup'],
  'contracts.edit': ['geo_units.lookup', 'device_models.task_lookup'],
};
export const LOOKUP_KEYS = new Set(Object.values(NEEDS_LOOKUP).flat());
export const usesLookups = (page: Page) => page.entries.some(e => e.key in NEEDS_LOOKUP);

type CatalogPermission = Pick<Permission, 'key' | 'displayName' | 'allowedScopes'>;

export interface Catalog {
  sections: Section[];
  pages: Page[];
  /** First entry of each key; shared keys appear on several pages. */
  entries: Map<string, Entry>;
  /** Scopes that may be given: allowed on the scopes page AND applied by the server code. */
  scopesOf(key: string): ScopeType[];
  /** Scopes the server accepts when saving, whether or not they do anything. */
  acceptedScopesOf(key: string): ScopeType[];
}

function buildPage(def: PageDef, sectionId: string, officialNameOf: (key: string) => string | undefined): Page | null {
  const entries: Entry[] = [];
  const add = (kind: EntryKind, [key, label, options]: EntryDef) => {
    const officialName = officialNameOf(key);
    if (officialName !== undefined) entries.push({ key, label, officialName, kind, pageId: def.id, ...options });
  };
  def.gate?.forEach(key => add('gate', [key, `يفتح «${def.label}»`]));
  def.variants?.forEach(entry => add('gate', entry));
  if (def.file) add('file', def.file);
  const fileKey = def.file && officialNameOf(def.file[0]) !== undefined ? def.file[0] : undefined;
  def.tabs?.forEach(([key, label, options]) => add('tab', [key, label, { requires: fileKey, ...options }]));
  def.daily?.forEach(entry => add('daily', entry));
  def.sensitive?.forEach(entry => add('sensitive', entry));
  def.props?.forEach(entry => add('prop', entry));
  def.legacy?.forEach(entry => add('legacy', entry));
  return entries.length ? { ...def, sectionId, entries } : null;
}

export function buildCatalog(permissions: readonly CatalogPermission[]): Catalog {
  const byKey = new Map(permissions.map(p => [p.key, p]));
  const officialNameOf = (key: string) => { const p = byKey.get(key); return p && (p.displayName || p.key); };
  const sections: Section[] = SECTION_DEFS.map(section => ({
    id: section.id,
    label: section.label,
    pages: section.pages.map(page => buildPage(page, section.id, officialNameOf)).filter((p): p is Page => p !== null),
  }));
  const entries = new Map<string, Entry>();
  for (const page of sections.flatMap(s => s.pages)) for (const e of page.entries) if (!entries.has(e.key)) entries.set(e.key, e);

  const unmapped = permissions.filter(p => !entries.has(p.key));
  if (unmapped.length) {
    const page = buildPage(
      { id: 'unmapped', label: 'غير مصنّف', note: 'صلاحيات لم تُربط بصفحة بعد.', daily: unmapped.map(p => [p.key, p.displayName || p.key]) },
      'other', officialNameOf,
    )!;
    sections.find(s => s.id === 'other')!.pages.push(page);
    page.entries.forEach(e => entries.set(e.key, e));
  }
  const visible = sections.filter(s => s.pages.length > 0);
  const acceptedScopesOf = (key: string) => {
    const allowed = byKey.get(key)?.allowedScopes;
    return allowed?.length ? SCOPES.filter(s => allowed.includes(s)) : SCOPES;
  };
  return {
    sections: visible,
    pages: visible.flatMap(s => s.pages),
    entries,
    scopesOf(key) {
      const accepted = acceptedScopesOf(key);
      const usable = accepted.filter(s => isScopeSupported(key, s));
      return usable.length ? usable : accepted;
    },
    acceptedScopesOf,
  };
}

// ── Reading ─────────────────────────────────────────────────────────────────

export const entriesOf = (page: Page, ...kinds: EntryKind[]) => page.entries.filter(e => kinds.includes(e.kind));
/** A page without gate keys (reports, pickers) is open once anything in it is granted. */
export const hasGate = (page: Page) => page.entries.some(e => e.kind === 'gate');

export function activeGate(page: Page, grants: Grants): string | undefined {
  const gates = entriesOf(page, 'gate');
  return page.variants ? gates.find(e => grants[e.key])?.key : gates[0] && grants[gates[0].key] ? gates[0].key : undefined;
}
export function isPageOpen(page: Page, grants: Grants): boolean {
  return hasGate(page) ? activeGate(page, grants) !== undefined : page.entries.some(e => grants[e.key]);
}
/** Gate keys still missing on an open page: it shows in the menu but does not load. */
export function missingGates(page: Page, grants: Grants): string[] {
  if (page.variants || !activeGate(page, grants)) return [];
  return entriesOf(page, 'gate').filter(e => !grants[e.key]).map(e => e.key);
}

export function pageScopes(catalog: Catalog, page: Page): ScopeType[] {
  const gates = entriesOf(page, 'gate');
  const keys = (gates.length ? gates : page.entries).map(e => e.key);
  return SCOPES.filter(s => (gates.length ? keys.every(k => catalog.scopesOf(k).includes(s)) : keys.some(k => catalog.scopesOf(k).includes(s))));
}

/** The scope the page works under: its gate's scope, else the most common one, else a default. */
export function pageScope(catalog: Catalog, page: Page, grants: Grants, chosen?: ScopeType): ScopeType {
  const gate = activeGate(page, grants);
  if (gate) return grants[gate];
  if (!hasGate(page)) {
    if (chosen) return chosen;
    const counts = SCOPES.map(s => page.entries.filter(e => grants[e.key] === s).length);
    const top = Math.max(...counts);
    if (top > 0) return SCOPES[counts.indexOf(top)];
  }
  const options = pageScopes(catalog, page);
  if (chosen && options.includes(chosen)) return chosen;
  return options.includes('BRANCH') ? 'BRANCH' : options[0] ?? 'BRANCH';
}

/** `scope` when the key accepts it, else the nearest wider one, else its widest. */
export function fitScope(catalog: Catalog, key: string, scope: ScopeType): ScopeType {
  const allowed = catalog.scopesOf(key);
  return allowed.includes(scope) ? scope : allowed.find(s => isWider(s, scope)) ?? allowed[allowed.length - 1];
}

/** Would granting the key from a page under `scope` reach further than the page? Never, for a key whose scope is not read. */
export function reachesFurther(catalog: Catalog, key: string, scope: ScopeType): boolean {
  const fitted = fitScope(catalog, key, scope);
  return isWider(fitted, scope) && scopeSupport(key, fitted) !== 'unread';
}

/** Scope a key would get if granted from a page working under `scope`. */
export function scopeFor(catalog: Catalog, entry: Entry, scope: ScopeType): ScopeType {
  // «يظهر لزملائه» says who may pick this person, so it follows the branch, not the person's own records.
  return fitScope(catalog, entry.key, entry.kind === 'prop' && scope === 'ASSIGNED' ? 'BRANCH' : scope);
}

/** Granted keys stored with a scope the key no longer accepts. The API ignores them and refuses to save them. */
export function invalidGrants(catalog: Catalog, grants: Grants): string[] {
  return Object.keys(grants).filter(k => catalog.entries.has(k) && !catalog.acceptedScopesOf(k).includes(grants[k]));
}

/** Granted keys whose stored scope is accepted but not applied: they act wider than it says, or not at all. */
export function ineffectiveGrants(catalog: Catalog, grants: Grants): string[] {
  return Object.keys(grants).filter(k => catalog.entries.has(k)
    && catalog.acceptedScopesOf(k).includes(grants[k]) && !isScopeSupported(k, grants[k]));
}

/** Every grant moved to a scope its key can really carry. Never narrows. */
export function fitGrants(catalog: Catalog, grants: Grants, keys: readonly string[] = Object.keys(grants)): Grants {
  const next = { ...grants };
  for (const k of keys) if (catalog.entries.has(k)) next[k] = fitScope(catalog, k, grants[k]);
  return next;
}

/** What to know about a scope of a key before picking it, or null when it does what its name says. */
export function scopeNote(key: string, scope: ScopeType): string | null {
  switch (scopeSupport(key, scope)) {
    case 'full': return null;
    case 'partial': return scope === 'ASSIGNED' ? 'يُطبَّق في بعض الشاشات، وفي غيرها يشمل الفرع أو أكثر' : 'بعض الشاشات لا تتحقق من الفرع';
    case 'branch-wide': return 'تعمل على الفرع كله، لا على المسند إليه وحده';
    case 'unlimited': return 'تعمل على كل الفروع مهما كان النطاق';
    case 'refused': return 'النظام يرفض هذا النطاق دائماً';
    case 'unread': return 'النظام لا يقرأ نطاقها، يكفي أن تكون ممنوحة';
    case 'personal': return 'تعمل على ما يخص المستخدم نفسه مهما كان النطاق';
    case 'company': return 'تخص بيانات الشركة كلها';
    case 'unlisted': return 'لم يُفحص دعم هذا النطاق بعد';
  }
}

/** How a granted key's scope compares with its page, when the difference is worth showing. */
export function scopeMismatch(catalog: Catalog, entry: Entry, grants: Grants, scope: ScopeType): 'wider' | 'narrower' | null {
  const own = grants[entry.key];
  if (!own || own === scope || entry.kind === 'prop' || entry.kind === 'gate' || entry.kind === 'legacy') return null;
  if (isWider(own, scope) && own === fitScope(catalog, entry.key, scope) && !reachesFurther(catalog, entry.key, scope)) return null;
  if (isWider(own, scope)) return entry.fresh && own === fitScope(catalog, entry.key, scope) ? null : 'wider';
  return 'narrower';
}

// ── Changing (all return a new map) ─────────────────────────────────────────

export function grantKey(catalog: Catalog, grants: Grants, entry: Entry, scope: ScopeType): Grants {
  let next: Record<string, ScopeType> = { ...grants };
  if (entry.requires && !next[entry.requires]) {
    const required = catalog.entries.get(entry.requires);
    if (required) next = { ...grantKey(catalog, next, required, scope) };
  }
  next[entry.key] ??= scopeFor(catalog, entry, scope);
  for (const key of NEEDS_LOOKUP[entry.key] ?? []) {
    if (catalog.entries.has(key)) next[key] ??= fitScope(catalog, key, scope === 'ASSIGNED' ? 'BRANCH' : scope);
  }
  return next;
}

export function dropKey(catalog: Catalog, grants: Grants, key: string): Grants {
  const next = { ...grants };
  const drop = (k: string) => {
    delete next[k];
    for (const e of catalog.entries.values()) if (e.requires === k && next[e.key]) drop(e.key);
  };
  drop(key);
  return next;
}

export function openPage(catalog: Catalog, grants: Grants, page: Page, scope: ScopeType): Grants {
  const gates = entriesOf(page, 'gate');
  return [...(page.variants ? gates.slice(0, 1) : gates), ...entriesOf(page, 'file')]
    .reduce((g, e) => grantKey(catalog, g, e, scope), grants);
}

/** Removes everything the page owns. Shared keys stay: other pages rely on them. */
export function closePage(catalog: Catalog, grants: Grants, page: Page): Grants {
  return page.entries.filter(e => !e.shared).reduce((g, e) => dropKey(catalog, g, e.key), grants);
}

export function chooseVariant(grants: Grants, page: Page, key: string, scope: ScopeType): Grants {
  const next = { ...grants };
  for (const e of entriesOf(page, 'gate')) delete next[e.key];
  next[key] = scope;
  return next;
}

/** One key on its own terms: an exact scope, or null to remove it. */
export function setKeyScope(catalog: Catalog, grants: Grants, page: Page, entry: Entry, scope: ScopeType | null): Grants {
  if (!scope) return dropKey(catalog, grants, entry.key);
  if (entry.kind === 'gate' && page.variants) return chooseVariant(grants, page, entry.key, scope);
  return { ...grantKey(catalog, grants, entry, scope), [entry.key]: scope };
}

/** Moves the page to another scope; keys deliberately set apart from it keep their own. */
export function changePageScope(catalog: Catalog, grants: Grants, page: Page, from: ScopeType, to: ScopeType): Grants {
  const next = { ...grants };
  for (const e of page.entries) {
    const own = next[e.key];
    if (!own || e.shared || e.kind === 'legacy') continue;
    if (e.kind === 'gate' || own === from || own === scopeFor(catalog, e, from)) next[e.key] = scopeFor(catalog, e, to);
  }
  return next;
}

const PRESET_KINDS: Record<Preset, EntryKind[]> = {
  view: ['tab'],
  daily: ['tab', 'daily'],
  full: ['tab', 'daily', 'sensitive'],
};

export function presetPlan(catalog: Catalog, page: Page, preset: Preset, scope: ScopeType): { grant: Entry[]; skipped: Entry[] } {
  const wanted = entriesOf(page, ...PRESET_KINDS[preset]);
  const fits = (e: Entry) => e.fresh || !reachesFurther(catalog, e.key, scope);
  return { grant: wanted.filter(fits), skipped: wanted.filter(e => !fits(e)) };
}

export function applyPreset(catalog: Catalog, grants: Grants, page: Page, preset: Preset, scope: ScopeType): Grants {
  const { grant } = presetPlan(catalog, page, preset, scope);
  const keep = new Set(grant.map(e => e.key));
  let next = hasGate(page) ? openPage(catalog, grants, page, scope) : grants;
  if (page.variants) next = grants; // the chosen list type stays as it is
  for (const e of entriesOf(page, 'tab', 'daily', 'sensitive')) if (!keep.has(e.key) && !e.shared) next = dropKey(catalog, next, e.key);
  return grant.reduce((g, e) => grantKey(catalog, g, e, scope), next);
}

export function activePreset(catalog: Catalog, grants: Grants, page: Page, scope: ScopeType): Preset | null {
  const own = entriesOf(page, 'tab', 'daily', 'sensitive').filter(e => !e.shared && grants[e.key]).map(e => e.key);
  for (const preset of ['view', 'daily', 'full'] as const) {
    const { grant } = presetPlan(catalog, page, preset, scope);
    if (!grant.every(e => grants[e.key])) continue;
    if (grant.filter(e => !e.shared).length === own.length) return preset;
  }
  return null;
}

// ── Comparing ───────────────────────────────────────────────────────────────

export interface GrantDiff { added: string[]; removed: string[]; rescoped: string[] }

export function diffGrants(before: Grants, after: Grants): GrantDiff {
  const diff: GrantDiff = { added: [], removed: [], rescoped: [] };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] === after[key]) continue;
    if (!before[key]) diff.added.push(key);
    else if (!after[key]) diff.removed.push(key);
    else diff.rescoped.push(key);
  }
  return diff;
}
export const diffSize = (d: GrantDiff) => d.added.length + d.removed.length + d.rescoped.length;

/** Sensitive keys that became stronger: newly granted, or moved to a wider scope. */
export function riskyChanges(catalog: Catalog, before: Grants, after: Grants): string[] {
  const d = diffGrants(before, after);
  return [...d.added, ...d.rescoped.filter(k => isWider(after[k], before[k]))]
    .filter(k => catalog.entries.get(k)?.kind === 'sensitive');
}

// ── Arabic wording ──────────────────────────────────────────────────────────

export function countLabel(n: number, one: string, two: string, few: string, many: string): string {
  if (n === 1) return one;
  if (n === 2) return two;
  const tail = n % 100;
  return tail >= 3 && tail <= 10 ? `${n} ${few}` : `${n} ${many}`;
}

/** Search text without diacritics, hamza forms or the article. */
export function normalizeArabic(text: string): string {
  return text.replace(/[ً-ْ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/(^|\s|«)ال/g, '$1').trim().toLowerCase();
}
