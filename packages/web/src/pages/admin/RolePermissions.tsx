import { useEffect, useState, useMemo } from 'react';
import { Navigate, useParams, useNavigate } from 'react-router-dom';
import { useRoleStore } from '../../hooks/useRoleStore';
import type { Permission, RolePermissionGrant } from '../../hooks/useRoleStore';
import { trpc } from '../../lib/trpc';
import { usePermissions } from '../../hooks/usePermissions';
import Select from '../../components/ui/Select';
import Card from '../../components/ui/Card';
import {
  getPermissionModuleLabel,
  getPermissionSubmoduleLabel,
} from '../../lib/permissionDisplay';
import { confirmDialog } from '../../lib/dialogs';
import {
  PERMISSION_SECTIONS, LEVEL_LABELS, SCOPE_LABELS, SCOPE_ORDER,
  allowsScope, applyGroupLevel, availableLevels, availableLevelsForScope, choiceItems, getActionLevel, nearestWiderScope,
  buildPermissionGroups, buildProfileWarnings, groupScopeOptions,
  ladderPermissions, pickGroupScope, readGroupState, scopeExcludedPermissions,
} from '../../lib/permissionLadder';
import type { GroupState, LadderLevel, LadderPermission, PermissionGroup } from '../../lib/permissionLadder';
import {
  ShieldCheck, ChevronRight, Save, Loader2, AlertTriangle,
  Key, Eye, Plus, Pencil, Trash2,
  ToggleRight, Award, Users, BookOpen, ClipboardList,
  Briefcase, GraduationCap, Settings, ListChecks, CheckCheck,
  UserCheck, Calendar, FileText, AlertCircle, BarChart2, ChevronDown,
  Check, Search, Undo2, Info, Lock,
} from '../../components/ui/icons';

type ScopeType = RolePermissionGrant['scopeType'];

const ALL_SCOPE_OPTIONS: Array<{ value: ScopeType; label: string }> = [
  { value: 'GLOBAL', label: 'كل الفروع' },
  { value: 'BRANCH', label: 'فرع المستخدم' },
  { value: 'ASSIGNED', label: 'السجلات المسندة' },
];

const ACTION_LABELS: Record<string, string> = {
  view_list: 'عرض القائمة',
  view_detail: 'عرض التفاصيل',
  view_eligible: 'عرض المؤهلين',
  view_audit_logs: 'عرض سجل التغييرات',
  view_history: 'عرض السجل',
  lookup: 'عرض القوائم المرجعية',
  create: 'إنشاء',
  add_trainees: 'إضافة متدربين',
  edit: 'تعديل',
  delete: 'حذف',
  edit_notes: 'تعديل الملاحظات',
  change_status: 'تغيير الحالة',
  change_stage: 'تغيير المرحلة',
  record_decision: 'تسجيل قرار',
  record_result: 'تسجيل نتيجة',
  record_attendance: 'تسجيل حضور',
  hire: 'تعيين',
  schedule: 'جدولة',
  appear: 'الظهور',
  escalate: 'تصعيد',
  archive: 'أرشفة',
  start: 'بدء',
  complete: 'إتمام',
  view: 'عرض',
  manage: 'إدارة',
  generate: 'توليد',
  book: 'حجز',
  update_result: 'تسجيل نتيجة',
  can_be_assigned: 'قابل للإسناد',
  direct_manager_eligible: 'مؤهل كمدير قسم',
  direct_manager_branch_fallback: 'مدير بديل للفرع',
  conduct: 'إجراء',
  be_trainer: 'التدريب كمدرب',
  review: 'مراجعة',
  reject: 'رفض',
  promote: 'ترحيل',
  reopen_closed: 'إعادة فتح',
};

function isLegacyPermission(perm: Permission): boolean {
  return perm.key.startsWith('referral_sheets.') || ((perm as any).module ?? '') === 'referral_sheets';
}

function getActionLabel(action?: string | null): string {
  if (!action) return 'إجراء';
  return ACTION_LABELS[action] ?? 'إجراء مخصص';
}

/** Return the allowed scope options for a given permission, filtering by allowed_scopes if present. */
function getScopeOptions(perm: Permission): Array<{ value: ScopeType; label: string }> {
  const allowedScopes = perm.allowedScopes;
  if (!allowedScopes || allowedScopes.length === 0) return ALL_SCOPE_OPTIONS;
  return ALL_SCOPE_OPTIONS.filter(opt => allowedScopes.includes(opt.value));
}

/** Return the default scope for a permission — the first allowed scope, preferring BRANCH if available. */
function getDefaultScope(perm: Permission): ScopeType {
  const allowedScopes = perm.allowedScopes;
  if (!allowedScopes || allowedScopes.length === 0) return 'BRANCH';
  // Prefer BRANCH if allowed, otherwise GLOBAL, otherwise first in list
  if (allowedScopes.includes('BRANCH')) return 'BRANCH';
  if (allowedScopes.includes('GLOBAL')) return 'GLOBAL';
  return allowedScopes[0] as ScopeType;
}

// ── Human-readable labels & descriptions ─────────────────────────────────────
const PERM_LABELS: Record<string, { label: string; desc: string }> = {
  // Jobs - Vacancies
  'jobs.vacancies.view_list':       { label: 'عرض قائمة الشواغر',         desc: 'رؤية جميع الوظائف الشاغرة في النظام' },
  'jobs.vacancies.view_detail':     { label: 'عرض تفاصيل الشاغر',         desc: 'الدخول إلى صفحة تفاصيل أي شاغر وظيفي' },
  'jobs.vacancies.create':          { label: 'إنشاء شاغر وظيفي جديد',      desc: 'إضافة وظيفة شاغرة جديدة إلى النظام' },
  'jobs.vacancies.edit':            { label: 'تعديل بيانات الشاغر',        desc: 'تحديث معلومات الشاغر الوظيفي' },
  'jobs.vacancies.change_status':   { label: 'تغيير حالة الشاغر',          desc: 'فتح أو إغلاق أو تعليق الشاغر الوظيفي' },

  // Jobs - Applications
  'jobs.applications.view_list':        { label: 'عرض قائمة طلبات التوظيف',   desc: 'رؤية جميع الطلبات المقدمة في النظام' },
  'jobs.applications.view_detail':      { label: 'عرض تفاصيل الطلب',           desc: 'الدخول إلى ملف المتقدم والاطلاع على بياناته' },
  'jobs.applications.create':           { label: 'إضافة طلب يدوياً',            desc: 'إدخال طلب توظيف جديد بشكل يدوي' },
  'jobs.applications.change_stage':     { label: 'تحريك الطلب بين المراحل',     desc: 'نقل الطلب من مرحلة إلى أخرى في مسار التوظيف' },
  'jobs.applications.record_decision':  { label: 'تسجيل قرار على الطلب',        desc: 'قبول أو رفض أو تأجيل الطلب' },
  'jobs.applications.hire':             { label: 'تأكيد التعيين النهائي',        desc: 'إصدار قرار التعيين الرسمي للمتقدم' },
  'jobs.applications.escalate':         { label: 'تصعيد الطلب للإدارة',         desc: 'إحالة الطلب إلى جهة أعلى للبت فيه' },
  'jobs.applications.archive':          { label: 'أرشفة الطلبات',               desc: 'نقل الطلبات المنتهية إلى الأرشيف' },
  'jobs.applications.edit_notes':       { label: 'تعديل ملاحظات الطلب',         desc: 'إضافة أو تحديث الملاحظات الداخلية للطلب' },
  'jobs.applications.view_audit_logs':  { label: 'عرض سجل التغييرات',           desc: 'الاطلاع على تاريخ كامل التعديلات والإجراءات على الطلب' },

  // Jobs - Interviews
  'jobs.interviews.view_list':      { label: 'عرض قائمة المقابلات',        desc: 'رؤية جميع المقابلات المجدولة في النظام' },
  'jobs.interviews.view_detail':    { label: 'عرض تفاصيل المقابلة',        desc: 'الاطلاع على بيانات مقابلة محددة' },
  'jobs.interviews.view_eligible':  { label: 'عرض المرشحين للمقابلة',      desc: 'رؤية قائمة المتقدمين المؤهلين لإجراء المقابلة' },
  'jobs.interviews.schedule':       { label: 'جدولة موعد مقابلة',          desc: 'تحديد تاريخ ووقت إجراء المقابلة' },
  'jobs.interviews.conduct':        { label: 'إجراء المقابلات',            desc: 'التأهل للظهور كمقابِل داخل فرع الطلب' },
  'jobs.interviews.edit':           { label: 'تعديل بيانات المقابلة',       desc: 'تحديث تفاصيل مقابلة مجدولة' },
  'jobs.interviews.record_result':  { label: 'تسجيل نتيجة المقابلة',       desc: 'إدخال تقييم ونتيجة المقابلة بعد إجرائها' },

  // Jobs - Training
  'jobs.training.view_list':          { label: 'عرض قائمة الدورات التدريبية', desc: 'رؤية جميع الدورات التدريبية في النظام' },
  'jobs.training.view_detail':        { label: 'عرض تفاصيل الدورة',           desc: 'الاطلاع على بيانات دورة تدريبية محددة' },
  'jobs.training.view_eligible':      { label: 'عرض المرشحين للتدريب',         desc: 'رؤية قائمة المتقدمين المؤهلين للالتحاق بالتدريب' },
  'jobs.training.create':             { label: 'إنشاء دورة تدريبية',            desc: 'إضافة برنامج تدريبي جديد' },
  'jobs.training.start':              { label: 'بدء تنفيذ الدورة',              desc: 'تغيير حالة الدورة إلى "جارية"' },
  'jobs.training.complete':           { label: 'إنهاء الدورة التدريبية',         desc: 'إغلاق الدورة وتسجيلها كمنتهية' },
  'jobs.training.record_attendance':  { label: 'تسجيل حضور المتدربين',          desc: 'إدخال سجل حضور وغياب المتدربين' },
  'jobs.training.record_result':      { label: 'تسجيل نتائج التدريب',           desc: 'رصد درجات ونتائج المتدربين بعد انتهاء الدورة' },
  'jobs.training.add_trainees':       { label: 'إضافة متدربين للدورة',          desc: 'إلحاق متقدمين جدد بدورة تدريبية قائمة' },

  // Admin
  'admin.roles.view':             { label: 'عرض الأدوار الوظيفية',         desc: 'الاطلاع على قائمة الأدوار وصلاحياتها' },
  'admin.roles.manage':           { label: 'إدارة الأدوار والصلاحيات',     desc: 'إنشاء وتعديل وحذف الأدوار وتعديل شجرة صلاحياتها' },
  'admin.roles.users.manage':     { label: 'إسناد الأدوار للمستخدمين',     desc: 'إنشاء حسابات النظام وتغيير دور المستخدمين ضمن النطاق المسموح' },
  'admin.system_lists.view':      { label: 'عرض القوائم النظامية',          desc: 'الاطلاع على القوائم والتصنيفات المستخدمة في النظام' },
  'admin.system_lists.manage':    { label: 'إدارة القوائم النظامية',        desc: 'إضافة وتعديل وحذف عناصر القوائم النظامية' },
  'reference_data.lookup':        { label: 'قراءة القيم المرجعية داخل الحقول', desc: 'إظهار القيم الفعالة داخل النماذج بدون فتح إدارة القوائم أو تعديلها' },

  // Clients
  'clients.view_list':    { label: 'عرض قائمة الزبائن',     desc: 'الاطلاع على جميع سجلات الزبائن في النظام' },
  'clients.view':         { label: 'عرض ملف الزبون',        desc: 'الدخول إلى الصفحة التفصيلية لكل زبون' },
  'clients.view_detail':  { label: 'عرض ملف الزبون',        desc: 'الدخول إلى الصفحة التفصيلية لكل زبون' },
  'clients.create':       { label: 'إضافة زبون جديد',        desc: 'إنشاء سجل زبون جديد في النظام' },
  'clients.edit':         { label: 'تعديل بيانات الزبون',    desc: 'تحديث معلومات الزبون الموجود' },
  'clients.delete':       { label: 'حذف الزبون',             desc: 'حذف سجل زبون من النظام' },

  // Candidates
  'candidates.view_list': { label: 'عرض الأسماء المقترحة',   desc: 'الاطلاع على قائمة الأسماء المقترحة للتوظيف' },
  'candidates.assignment.manage': { label: 'إدارة مسؤولي الأسماء المقترحة', desc: 'إسناد الاسم لموظف مؤهل أو تحويل ملكيته إلى الفرع' },
  'candidates.create':    { label: 'إضافة اسم مقترح',        desc: 'إدخال اسم مقترح جديد يدوياً أو عبر الاستيراد' },
  'candidates.edit':      { label: 'تعديل الاسم المقترح',    desc: 'تحديث بيانات الاسم المقترح' },
  'candidates.link_restricted_lead': { label: 'ربط مقيّد ضمن الفرع (لم تعد مستخدمة)', desc: 'منذ 2026-10-21 يربط الاسمَ المكرر كلُّ من يملك صلاحية إضافة زبون على هذا الاسم؛ هذه الصلاحية لا تؤثر.' },
  'candidates.name_lists.view_list': { label: 'عرض لوائح الأسماء',  desc: 'الاطلاع على لوائح الأسماء ضمن سجل الأسماء المقترحة' },
  'candidates.name_lists.create':    { label: 'إنشاء لائحة أسماء', desc: 'إنشاء لائحة أسماء جديدة وإسنادها للمتابعة' },
  'candidates.name_lists.edit':      { label: 'تعديل لائحة أسماء', desc: 'تحديث بيانات لائحة الأسماء وحالتها' },
  'candidates.name_lists.delete':    { label: 'حذف لائحة أسماء',   desc: 'حذف لائحة أسماء من سجل الأسماء المقترحة' },

  // Employees
  'employees.nav':        { label: 'إظهار سجلات الموظفين',      desc: 'إظهار صفحة سجلات الموظفين في الدروار' },
  'employees.lookup':     { label: 'قراءة الموظفين داخل الحقول', desc: 'إظهار الموظفين كخيارات داخل النماذج بدون فتح السجل الكامل' },
  'employees.manager_lookup': { label: 'قراءة المديرين المباشرين', desc: 'إظهار المرشحين لحقل المدير المباشر ضمن فرع وقسم الموظف' },
  'employees.direct_manager_eligible': {
    label: 'مؤهل كمدير مباشر للقسم',
    desc: 'يجعل أصحاب الدور خيارات للمدير المباشر داخل قسم الموظف نفسه',
  },
  'employees.direct_manager_branch_fallback': {
    label: 'مدير مباشر بديل على مستوى الفرع',
    desc: 'يجعل أصحاب الدور خيارات بديلة لجميع أقسام الفرع بعد مديري القسم',
  },
  'employees.view_list':  { label: 'عرض قائمة الموظفين',     desc: 'الاطلاع على سجلات الموظفين الميدانيين' },
  'employees.create':     { label: 'إضافة موظف جديد',        desc: 'إضافة موظف جديد أو إنشاء سجل موظف من طلب توظيف مقبول' },
  'employees.edit':       { label: 'تعديل بيانات الموظف',    desc: 'تحديث معلومات الموظف' },
  'employees.delete':     { label: 'حذف موظف',              desc: 'حذف سجل موظف من النظام' },

  // Contracts
  'contracts.view_list':  { label: 'عرض قائمة العقود',       desc: 'الاطلاع على جميع العقود المسجلة' },
  'contracts.create':     { label: 'إنشاء عقد جديد',          desc: 'إضافة عقد خدمة جديد للزبائن' },
  'contracts.edit':       { label: 'تعديل العقد',             desc: 'تحديث بنود وتفاصيل عقد موجود' },

  // Devices
  'devices.nav':    { label: 'إظهار قسم الأجهزة وقطع الغيار', desc: 'إظهار صفحة الأجهزة وقطع الغيار في الدروار' },
  'devices.view':   { label: 'عرض الأجهزة وقطع الغيار',       desc: 'الاطلاع على تعريفات الأجهزة وقطع الغيار' },
  'devices.manage': { label: 'إدارة الأجهزة وقطع الغيار',      desc: 'إضافة وتعديل وحذف الأجهزة وقطع الغيار' },
  'device_models.lookup': { label: 'قراءة تعريفات الأجهزة', desc: 'استخدام الأجهزة كخيارات داخل النماذج' },
  'spare_parts.lookup': { label: 'قراءة تعريفات قطع الغيار', desc: 'استخدام قطع الغيار كخيارات داخل النماذج' },
  'device_models.manage': { label: 'إدارة تعريفات الأجهزة', desc: 'إضافة وتعديل وحذف موديلات الأجهزة' },
  'spare_parts.manage': { label: 'إدارة تعريفات قطع الغيار', desc: 'إضافة وتعديل وحذف قطع الغيار' },
  'devices.discounts.view': { label: 'عرض خصومات الأجهزة', desc: 'الاطلاع على خصومات الأجهزة الحالية والتاريخية' },
  'devices.discounts.manage': { label: 'إدارة خصومات الأجهزة', desc: 'إضافة وتعديل وحذف خصومات الأجهزة' },
  'devices.department_availability.view': { label: 'عرض أجهزة الأقسام', desc: 'رؤية الأجهزة المخصصة للأقسام' },
  'devices.department_availability.manage': { label: 'إدارة أجهزة الأقسام', desc: 'تخصيص الأجهزة لأقسام الفروع' },
  'device_models.task_lookup': { label: 'قراءة أجهزة العمليات', desc: 'إظهار الأجهزة المسموحة داخل المهام والعقود' },
  'spare_parts.task_lookup': { label: 'قراءة قطع غيار العمليات', desc: 'إظهار قطع الغيار المسموحة داخل نتائج الصيانة' },

  // Tasks
  'open_tasks.view': { label: 'عرض المهام والعمليات',        desc: 'الاطلاع على مهام اليوم والطوارئ والصيانة والمتابعة' },
  'open_tasks.edit': { label: 'إدارة المهام وتحديث حالاتها', desc: 'تغيير حالة المهام وتعيينها للفرق' },
  // DEC-032: tasks.create.<type> keys take their label from the DB display_name
  // («إنشاء مهمة: <النوع>»); only the keys needing a description are listed.
  'tasks.create.periodic_maintenance': { label: 'إنشاء مهمة: صيانة دورية', desc: 'يكفي وحده لإنشاء دورية يدوية من صفحة الجهاز. في الإنشاء العام يحتاج معه «إدارة المهام وتحديث حالاتها»' },
  'emergency_tickets.create': { label: 'فتح بلاغ طوارئ', desc: 'فتح بلاغ طوارئ ينشئ مهمة صيانة طارئة، ويحتاج معه «إنشاء مهمة: صيانة طارئة»' },

  // Planning
  'planning.view':   { label: 'عرض خطط وجداول الفرع',      desc: 'الاطلاع على ملخص الخطة وجداول الفرق' },
  'planning.manage': { label: 'إدارة الجدولة وتعيين المسارات', desc: 'إنشاء الجداول وتعيين مسارات العمل للفرق' },
  'planning.schedule.appear': { label: 'الظهور في جدولة الفرق', desc: 'يسمح للموظفين بهذا الدور بدخول جدولة الفرق، ويكتمل ظهورهم ضمن القوائم بعد تحديد خانة الفريق لهذا الدور' },

  // Telemarketer
  'telemarketer.view':   { label: 'عرض إدارة المواعيد',       desc: 'الاطلاع على المواعيد والعملاء المحتملين' },
  'telemarketer.manage': { label: 'إدارة المواعيد والعملاء',  desc: 'إضافة وتعديل المواعيد وتتبع العملاء المحتملين' },

  // Geo
  'geo.view':   { label: 'عرض المناطق الجغرافية',      desc: 'الاطلاع على المستويات الإدارية والمناطق' },
  'geo.manage': { label: 'إدارة المناطق والمستويات',   desc: 'إضافة وتعديل وتنظيم المناطق الجغرافية' },

  // Routes (خطوط السير) — branch-operational, separate from the national geo tree
  'routes.view':   { label: 'عرض خطوط السير',   desc: 'الاطلاع على المسارات ضمن نطاق تغطية الفرع' },
  'routes.manage': { label: 'إدارة خطوط السير', desc: 'إنشاء وتعديل وحذف المسارات ضمن نطاق تغطية الفرع' },
  'routes.assign.view':   { label: 'عرض توزيع المسارات',   desc: 'الاطلاع على توزيع المسارات على فرق الفرع اليومية' },
  'routes.assign.manage': { label: 'إدارة توزيع المسارات', desc: 'تعيين مسارات ومناطق الفرق اليومية ضمن الفرع' },

  // Branches
  'branches.nav':    { label: 'إظهار إدارة الفروع والأقسام', desc: 'إظهار صفحة الفروع والأقسام في الدروار' },
  'branches.lookup': { label: 'قراءة الفروع داخل الحقول', desc: 'إظهار الفروع المسموحة كخيارات داخل النماذج بدون فتح الإدارة' },
  'branches.view':   { label: 'عرض الفروع',    desc: 'الاطلاع على قائمة الفروع وبياناتها' },
  'branches.edit':   { label: 'تعديل بيانات الفرع', desc: 'تعديل البيانات التعريفية للفرع دون القرارات الحساسة' },
  'branches.manage': { label: 'إدارة الفروع',  desc: 'إضافة الفروع وتعديل حالتها ونطاق تغطيتها وحذفها' },
  'departments.lookup': { label: 'قراءة الأقسام داخل الحقول', desc: 'إظهار أقسام الفروع المسموحة كخيارات داخل النماذج' },
  'departments.view_list': { label: 'عرض أقسام الفروع', desc: 'عرض قائمة الأقسام ضمن الفروع المسموحة' },
  'departments.manage': { label: 'إدارة الأقسام', desc: 'إضافة وتعديل وحذف الأقسام داخل الفرع' },

  // Settings
  'settings.view':   { label: 'عرض إعدادات النظام',   desc: 'الاطلاع على إعدادات وتكوينات النظام' },
  'settings.manage': { label: 'تعديل إعدادات النظام', desc: 'تغيير إعدادات النظام وتخصيص العمل' },
};

// ── Action icon map ───────────────────────────────────────────────────────────
function ActionBadge({ action }: { action: string }) {
  const map: Record<string, { icon: React.ReactNode; color: string; text: string }> = {
    view_list:        { icon: <Eye className="w-3 h-3" />,          color: 'bg-blue-50 text-blue-600',     text: 'عرض' },
    view_detail:      { icon: <Eye className="w-3 h-3" />,          color: 'bg-blue-50 text-blue-600',     text: 'تفاصيل' },
    view_eligible:    { icon: <Users className="w-3 h-3" />,        color: 'bg-blue-50 text-blue-600',     text: 'استعراض' },
    view_audit_logs:  { icon: <BookOpen className="w-3 h-3" />,     color: 'bg-slate-100 text-slate-600',  text: 'سجلات' },
    create:           { icon: <Plus className="w-3 h-3" />,         color: 'bg-emerald-50 text-emerald-600', text: 'إنشاء' },
    add_trainees:     { icon: <Plus className="w-3 h-3" />,         color: 'bg-emerald-50 text-emerald-600', text: 'إضافة' },
    edit:             { icon: <Pencil className="w-3 h-3" />,       color: 'bg-amber-50 text-amber-600',   text: 'تعديل' },
    delete:           { icon: <Trash2 className="w-3 h-3" />,       color: 'bg-rose-50 text-rose-600',     text: 'حذف' },
    edit_notes:       { icon: <Pencil className="w-3 h-3" />,       color: 'bg-amber-50 text-amber-600',   text: 'تعديل' },
    change_status:    { icon: <ToggleRight className="w-3 h-3" />,  color: 'bg-amber-50 text-amber-600',   text: 'تغيير' },
    change_stage:     { icon: <ToggleRight className="w-3 h-3" />,  color: 'bg-amber-50 text-amber-600',   text: 'تحريك' },
    record_decision:  { icon: <CheckCheck className="w-3 h-3" />,   color: 'bg-purple-50 text-purple-600', text: 'قرار' },
    record_result:    { icon: <Award className="w-3 h-3" />,        color: 'bg-purple-50 text-purple-600', text: 'نتيجة' },
    record_attendance:{ icon: <UserCheck className="w-3 h-3" />,    color: 'bg-purple-50 text-purple-600', text: 'حضور' },
    hire:             { icon: <CheckCheck className="w-3 h-3" />,   color: 'bg-emerald-100 text-emerald-700', text: 'تعيين' },
    schedule:         { icon: <Calendar className="w-3 h-3" />,     color: 'bg-sky-50 text-sky-600',       text: 'جدولة' },
    appear:           { icon: <Eye className="w-3 h-3" />,          color: 'bg-cyan-50 text-cyan-600',     text: 'ظهور' },
    escalate:         { icon: <AlertCircle className="w-3 h-3" />,  color: 'bg-rose-50 text-rose-600',     text: 'تصعيد' },
    archive:          { icon: <FileText className="w-3 h-3" />,     color: 'bg-slate-100 text-slate-500',  text: 'أرشفة' },
    start:            { icon: <ToggleRight className="w-3 h-3" />,  color: 'bg-emerald-50 text-emerald-600', text: 'بدء' },
    complete:         { icon: <CheckCheck className="w-3 h-3" />,   color: 'bg-emerald-100 text-emerald-700', text: 'إتمام' },
    view:             { icon: <Eye className="w-3 h-3" />,          color: 'bg-blue-50 text-blue-600',     text: 'عرض' },
    manage:           { icon: <Settings className="w-3 h-3" />,     color: 'bg-rose-50 text-rose-600',     text: 'إدارة' },
  };
  const cfg = map[action] ?? { icon: <Key className="w-3 h-3" />, color: 'bg-slate-100 text-slate-500', text: getActionLabel(action) };
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full ${cfg.color}`}>
      {cfg.icon}{cfg.text}
    </span>
  );
}

// ── Module config ─────────────────────────────────────────────────────────────
const MODULE_CONFIG: Record<string, { label: string; icon: React.ReactNode; color: string }> = {
  jobs:         { label: 'إدارة التوظيف',              icon: <Briefcase className="w-4 h-4" />,    color: 'text-sky-600 bg-sky-50' },
  clients:      { label: 'سجلات الزبائن',              icon: <Users className="w-4 h-4" />,        color: 'text-violet-600 bg-violet-50' },
  candidates:   { label: 'الأسماء المقترحة',            icon: <UserCheck className="w-4 h-4" />,    color: 'text-indigo-600 bg-indigo-50' },
  employees:    { label: 'سجلات الموظفين',              icon: <Users className="w-4 h-4" />,        color: 'text-emerald-600 bg-emerald-50' },
  contracts:    { label: 'العقود',                      icon: <FileText className="w-4 h-4" />,     color: 'text-amber-600 bg-amber-50' },
  devices:      { label: 'الأجهزة وقطع الغيار',         icon: <BarChart2 className="w-4 h-4" />,    color: 'text-cyan-600 bg-cyan-50' },
  tasks:        { label: 'المهام والعمليات',             icon: <ClipboardList className="w-4 h-4" />, color: 'text-orange-600 bg-orange-50' },
  planning:     { label: 'تخطيط عمل الفرع',             icon: <Calendar className="w-4 h-4" />,     color: 'text-teal-600 bg-teal-50' },
  routes:       { label: 'خطوط السير وتوزيعها',          icon: <Calendar className="w-4 h-4" />,     color: 'text-teal-600 bg-teal-50' },
  catalog:      { label: 'كتالوج الأجهزة والأسعار',      icon: <BarChart2 className="w-4 h-4" />,    color: 'text-cyan-600 bg-cyan-50' },
  sales:        { label: 'المبيعات',                     icon: <FileText className="w-4 h-4" />,     color: 'text-amber-600 bg-amber-50' },
  telemarketer: { label: 'إدارة المواعيد',              icon: <AlertCircle className="w-4 h-4" />,  color: 'text-pink-600 bg-pink-50' },
  geo:          { label: 'المناطق الجغرافية',           icon: <BookOpen className="w-4 h-4" />,     color: 'text-lime-600 bg-lime-50' },
  branches:     { label: 'الفروع',                      icon: <Users className="w-4 h-4" />,        color: 'text-fuchsia-600 bg-fuchsia-50' },
  settings:     { label: 'إعدادات النظام',              icon: <Settings className="w-4 h-4" />,     color: 'text-slate-600 bg-slate-100' },
  admin:        { label: 'إدارة النظام والصلاحيات',     icon: <Settings className="w-4 h-4" />,     color: 'text-rose-600 bg-rose-50' },
  users:        { label: 'المستخدمون',                   icon: <Users className="w-4 h-4" />,        color: 'text-indigo-600 bg-indigo-50' },
  departments:  { label: 'الأقسام',                      icon: <ListChecks className="w-4 h-4" />,   color: 'text-slate-600 bg-slate-100' },
  marketing_visits: { label: 'الزيارات التسويقية',       icon: <Calendar className="w-4 h-4" />,     color: 'text-emerald-600 bg-emerald-50' },
  telemarketing: { label: 'التيلماركتنغ',                icon: <AlertCircle className="w-4 h-4" />,  color: 'text-pink-600 bg-pink-50' },
  field_visits: { label: 'الزيارات الميدانية',           icon: <Calendar className="w-4 h-4" />,     color: 'text-teal-600 bg-teal-50' },
  open_tasks:   { label: 'المهام المفتوحة',              icon: <ClipboardList className="w-4 h-4" />, color: 'text-orange-600 bg-orange-50' },
  service_requests: { label: 'طلبات الخدمة والصيانة',    icon: <FileText className="w-4 h-4" />,     color: 'text-cyan-600 bg-cyan-50' },
  periodic_maintenance: { label: 'طلبات الصيانة الدورية', icon: <FileText className="w-4 h-4" />, color: 'text-emerald-700 bg-emerald-50' },
  reference_data: { label: 'القوائم المرجعية', icon: <ListChecks className="w-4 h-4" />, color: 'text-slate-600 bg-slate-100' },
};

function getModuleConfig(module: string) {
  const configured = MODULE_CONFIG[module];
  return {
    label: getPermissionModuleLabel(module),
    icon: configured?.icon ?? <Calendar className="w-4 h-4" />,
    color: configured?.color ?? 'text-slate-600 bg-slate-100',
  };
}

function getSubModuleLabel(subModule: string): string {
  return getPermissionSubmoduleLabel(subModule);
}

function getPermissionGrouping(perm: Permission): { module: string; subModule: string } {
  if (perm.key === 'reference_data.lookup') {
    return { module: 'admin', subModule: 'system_lists' };
  }
  return {
    module: (perm as any).module ?? 'other',
    subModule: (perm as any).sub_module ?? (perm as any).subModule ?? 'general',
  };
}

// ── Helper to get display name safely (snake_case & camelCase) ────────────────
function getPermLabel(perm: Permission): string {
  const known = PERM_LABELS[perm.key];
  if (known) return known.label;
  // Fallback: API may return display_name (snake_case)
  const raw = (perm as any).display_name ?? perm.displayName;
  if (raw && raw !== perm.key) return raw;
  const action = getActionLabel((perm as any).action);
  const sub = getSubModuleLabel((perm as any).sub_module ?? (perm as any).subModule ?? '');
  return `${action} - ${sub}`;
}

function getPermDesc(perm: Permission): string | null {
  return PERM_LABELS[perm.key]?.desc ?? null;
}


// ── Ladder adapters ───────────────────────────────────────────────────────────
function toLadderPermission(perm: Permission): LadderPermission {
  const { module, subModule } = getPermissionGrouping(perm);
  return {
    id: perm.id,
    key: perm.key,
    module,
    subModule,
    action: perm.action ?? '',
    allowedScopes: (perm.allowedScopes ?? []) as ScopeType[],
    displayOrder: perm.displayOrder ?? 0,
  };
}

function sameGrants(a: ReadonlyMap<number, ScopeType>, b: ReadonlyMap<number, ScopeType>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, scope] of a) if (b.get(id) !== scope) return false;
  return true;
}

const LEVEL_VERBS: Record<1 | 2 | 3, string> = { 3: 'يدير', 2: 'يعدّل وينشئ', 1: 'يرى' };

const DETAIL_COLUMNS: Array<{ key: string; level: 1 | 2 | 3 | null; label: string; className: string; tileOn: string; dotOn: string }> = [
  { key: 'view', level: 1, label: 'عرض', className: 'bg-sky-100 text-sky-700', tileOn: 'border-sky-300', dotOn: 'bg-sky-500' },
  { key: 'edit', level: 2, label: 'تعديل', className: 'bg-amber-100 text-amber-800', tileOn: 'border-amber-300', dotOn: 'bg-amber-500' },
  { key: 'manage', level: 3, label: 'إدارة', className: 'bg-rose-100 text-rose-700', tileOn: 'border-rose-300', dotOn: 'bg-rose-500' },
  { key: 'extras', level: null, label: 'خصائص إضافية', className: 'bg-slate-200 text-slate-700', tileOn: 'border-slate-400', dotOn: 'bg-slate-500' },
];

const LEVEL_BAR_CLASS: Record<1 | 2 | 3, string> = { 1: 'bg-sky-300', 2: 'bg-amber-300', 3: 'bg-rose-300' };

const LEVEL_ACTIVE_CLASS: Record<LadderLevel, string> = {
  0: 'bg-slate-200 text-slate-700',
  1: 'bg-sky-100 text-sky-700',
  2: 'bg-amber-100 text-amber-800',
  3: 'bg-rose-100 text-rose-700',
};

// ── Main Page ─────────────────────────────────────────────────────────────────
export default function RolePermissions() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const roleId = Number(id);
  const { hasPermission } = usePermissions();

  const { roles, allPermissions, fetchRoles, fetchPermissions, updateRolePermissions } = useRoleStore();
  const role = roles.find(r => r.id === roleId);
  const canManageRolePermissions = hasPermission('admin.roles.manage');
  const isProtectedRole = !!(role?.isSystem || role?.isProtected);
  const readOnly = !canManageRolePermissions || isProtectedRole;

  const [assigned, setAssigned] = useState<Map<number, ScopeType>>(new Map());
  const [savedAssigned, setSavedAssigned] = useState<Map<number, ScopeType>>(new Map());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [defaultScope, setDefaultScope] = useState<ScopeType>('BRANCH');
  const [groupScopes, setGroupScopes] = useState<Map<string, ScopeType>>(new Map());
  const [activeSection, setActiveSection] = useState(PERMISSION_SECTIONS[0].key);
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [templateRoleId, setTemplateRoleId] = useState<number>(0);
  const [highlightGroup, setHighlightGroup] = useState<string | null>(null);
  const [warningsOpen, setWarningsOpen] = useState(false);
  const [openProfileSections, setOpenProfileSections] = useState<Set<string>>(new Set([PERMISSION_SECTIONS[0].key]));

  useEffect(() => {
    setOpenProfileSections(prev => (prev.has(activeSection) ? prev : new Set(prev).add(activeSection)));
  }, [activeSection]);

  function toggleProfileSection(key: string) {
    setOpenProfileSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  useEffect(() => {
    Promise.all([fetchRoles(), fetchPermissions()]).then(() => setLoading(false));
  }, [fetchRoles, fetchPermissions]);

  useEffect(() => {
    if (!roleId) return;
    trpc.roles.getPermissions.query({ id: roleId })
      .then((perms: RolePermissionGrant[]) => {
        const map = new Map<number, ScopeType>(perms.map(p => [p.id, p.scopeType ?? getDefaultScope(p)]));
        setAssigned(map);
        setSavedAssigned(new Map(map));
      })
      .catch(() => {});
  }, [roleId]);

  const permById = useMemo(() => new Map(allPermissions.map(p => [p.id, p])), [allPermissions]);

  const groups = useMemo(
    () => buildPermissionGroups(allPermissions.filter(p => !isLegacyPermission(p)).map(toLadderPermission)),
    [allPermissions],
  );

  const groupsBySection = useMemo(() => {
    const map = new Map<string, PermissionGroup[]>();
    for (const g of groups) {
      const list = map.get(g.sectionKey) ?? [];
      list.push(g);
      map.set(g.sectionKey, list);
    }
    return map;
  }, [groups]);

  const states = useMemo(
    () => new Map(groups.map(g => [g.id, readGroupState(g, assigned)])),
    [groups, assigned],
  );
  const warnings = useMemo(() => buildProfileWarnings(groups, assigned), [groups, assigned]);
  const dirty = useMemo(() => !sameGrants(assigned, savedAssigned), [assigned, savedAssigned]);

  function labelOf(p: LadderPermission): string {
    const perm = permById.get(p.id);
    return perm ? getPermLabel(perm) : p.key;
  }

  function groupLabel(g: PermissionGroup): string {
    return getSubModuleLabel(g.subModule);
  }

  function isGroupOn(g: PermissionGroup): boolean {
    const s = states.get(g.id);
    if (!s) return false;
    if (s.kind === 'custom') return true;
    if (s.kind === 'choices') return s.granted.length > 0;
    return s.level > 0 || g.extras.some(p => assigned.has(p.id));
  }

  function scopeFor(g: PermissionGroup): ScopeType {
    const s = states.get(g.id);
    if (s?.kind === 'level' && s.scope) return s.scope;
    const chosen = groupScopes.get(g.id);
    if (s?.kind === 'choices') {
      if (chosen) return chosen;
      const counts = new Map<ScopeType, number>();
      for (const p of s.granted) {
        const sc = assigned.get(p.id)!;
        if (allowsScope(p, sc)) counts.set(sc, (counts.get(sc) ?? 0) + 1);
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (top) return top[0];
    }
    const grantedExtra = g.extras.find(p => assigned.has(p.id));
    if (grantedExtra) return assigned.get(grantedExtra.id)!;
    return chosen ?? pickGroupScope(g, defaultScope);
  }

  function setLevel(g: PermissionGroup, level: LadderLevel) {
    if (readOnly) return;
    const scope = scopeFor(g);
    setAssigned(prev => applyGroupLevel(g, prev, level, scope).assigned);
  }

  function changeGroupScope(g: PermissionGroup, scope: ScopeType) {
    if (readOnly) return;
    setGroupScopes(prev => new Map(prev).set(g.id, scope));
    const s = states.get(g.id);
    if (s?.kind === 'choices') {
      setAssigned(prev => {
        const next = new Map(prev);
        for (const p of g.all) if (next.has(p.id) && allowsScope(p, scope)) next.set(p.id, scope);
        return next;
      });
      return;
    }
    const current = s?.kind === 'level' ? s.level : 0;
    const plus = s?.kind === 'level' ? s.plus : [];
    const levels = availableLevelsForScope(g, scope);
    const level = ([...levels].reverse().find(l => l <= current) ?? 0) as LadderLevel;
    setAssigned(prev => {
      const next = applyGroupLevel(g, prev, level, scope).assigned;
      for (const p of plus) {
        if (allowsScope(p, scope)) next.set(p.id, scope);
        else if (prev.get(p.id) === nearestWiderScope(p, scope)) next.set(p.id, prev.get(p.id)!);
      }
      return next;
    });
  }

  function toggleKey(g: PermissionGroup, p: LadderPermission) {
    if (readOnly) return;
    const scope = scopeFor(g);
    setAssigned(prev => {
      const next = new Map(prev);
      if (next.has(p.id)) next.delete(p.id);
      else if (allowsScope(p, scope)) next.set(p.id, scope);
      return next;
    });
  }

  /** «زر منح صريح»: grants one refused key at the nearest wider scope it accepts. */
  function grantExplicit(p: LadderPermission, scope: ScopeType) {
    if (readOnly) return;
    setAssigned(prev => new Map(prev).set(p.id, scope));
  }

  /** Choice item: dependent keys (export) need the base key (view); removing the base removes the item. */
  function toggleChoice(g: PermissionGroup, keys: LadderPermission[], p: LadderPermission) {
    if (readOnly) return;
    const scope = scopeFor(g);
    const base = keys[0];
    setAssigned(prev => {
      const next = new Map(prev);
      if (next.has(p.id)) {
        if (p.id === base.id) keys.forEach(k => next.delete(k.id));
        else next.delete(p.id);
        return next;
      }
      if (!allowsScope(p, scope)) return prev;
      next.set(p.id, scope);
      if (p.id !== base.id && !next.has(base.id) && allowsScope(base, scope)) next.set(base.id, scope);
      return next;
    });
  }

  function setChoiceAll(g: PermissionGroup, on: boolean) {
    if (readOnly) return;
    const scope = scopeFor(g);
    setAssigned(prev => {
      const next = new Map(prev);
      for (const p of g.all) {
        if (!on) next.delete(p.id);
        else if (!next.has(p.id) && allowsScope(p, scope)) next.set(p.id, scope);
      }
      return next;
    });
  }

  function choiceKeyLabel(p: LadderPermission): string {
    if (p.action === 'export') return 'تصدير';
    if (p.action === 'download') return 'تنزيل';
    const level = getActionLevel(p.action);
    return level ? LEVEL_LABELS[level] : labelOf(p);
  }

  function toggleDetails(groupKey: string) {
    setOpenDetails(prev => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  function jumpTo(g: PermissionGroup) {
    setSearch('');
    setActiveSection(g.sectionKey);
    setHighlightGroup(g.id);
    window.setTimeout(() => {
      document.getElementById(`perm-group-${g.id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 50);
    window.setTimeout(() => setHighlightGroup(current => (current === g.id ? null : current)), 2500);
  }

  async function copyFromRole(sourceId: number) {
    if (readOnly || !sourceId) return;
    const source = roles.find(r => r.id === sourceId);
    const ok = await confirmDialog({
      title: 'البدء من دور قائم',
      message: `ستحلّ صلاحيات «${source?.displayName ?? sourceId}» محلّ صلاحيات هذا الدور على الشاشة. لا يُحفظ شيء حتى تضغط «حفظ التغييرات».`,
      confirmText: 'نسخ الصلاحيات',
    });
    if (!ok) {
      setTemplateRoleId(0);
      return;
    }
    try {
      const grants = await trpc.roles.getPermissions.query({ id: sourceId });
      setAssigned(new Map(grants.map((p: RolePermissionGrant) => [p.id, p.scopeType ?? getDefaultScope(p)])));
      setGroupScopes(new Map());
      setError('');
    } catch (e: any) {
      setError(e?.message ?? 'تعذّر تحميل صلاحيات الدور');
    } finally {
      setTemplateRoleId(0);
    }
  }

  async function handleSave() {
    if (readOnly) return;
    setSaving(true);
    setError('');
    setSuccess(false);
    try {
      await updateRolePermissions(
        roleId,
        [...assigned.entries()].map(([permissionId, scopeType]) => ({ permissionId, scopeType })),
      );
      setSavedAssigned(new Map(assigned));
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    } catch (e: any) {
      setError(e.message ?? 'حدث خطأ أثناء الحفظ');
    } finally {
      setSaving(false);
    }
  }

  // ── Role profile («ملامح الدور») ──────────────────────────────────────────
  const profile = useMemo(() => {
    return PERMISSION_SECTIONS.map(section => {
      const list = groupsBySection.get(section.key) ?? [];
      const items: Array<{ group: PermissionGroup; level: 1 | 2 | 3; scope: ScopeType; plus: number; exceptions: number }> = [];
      const choices: Array<{ group: PermissionGroup; granted: number; total: number }> = [];
      const extras: Array<{ group: PermissionGroup; permission: LadderPermission }> = [];
      const custom: PermissionGroup[] = [];
      for (const g of list) {
        const s = states.get(g.id);
        if (!s) continue;
        if (s.kind === 'custom') custom.push(g);
        else if (s.kind === 'choices') {
          if (s.granted.length) choices.push({ group: g, granted: s.granted.length, total: s.total });
          continue;
        } else if (s.level > 0 && s.scope) {
          items.push({ group: g, level: s.level as 1 | 2 | 3, scope: s.scope, plus: s.plus.length, exceptions: s.exceptions.length });
        }
        for (const p of g.extras) if (assigned.has(p.id)) extras.push({ group: g, permission: p });
      }
      items.sort((a, b) => b.level - a.level);
      const counts = { 3: 0, 2: 0, 1: 0 } as Record<1 | 2 | 3, number>;
      for (const item of items) counts[item.level]++;
      return { section, total: list.length, items, choices, extras, custom, counts };
    });
  }, [groupsBySection, states, assigned]);

  const reachedSections = profile.filter(s => s.items.length || s.choices.length || s.extras.length || s.custom.length);
  const unreachedSections = profile.filter(s => s.total > 0 && !s.items.length && !s.choices.length && !s.extras.length && !s.custom.length);

  const totals = reachedSections.reduce(
    (acc, s) => ({
      3: acc[3] + s.counts[3],
      2: acc[2] + s.counts[2],
      1: acc[1] + s.counts[1],
      extras: acc.extras + s.extras.length,
      custom: acc.custom + s.custom.length,
    }),
    { 3: 0, 2: 0, 1: 0, extras: 0, custom: 0 },
  );

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-sky-400" />
      </div>
    );
  }

  if (!hasPermission('admin.roles.view')) {
    return <Navigate to="/" replace />;
  }

  if (!role) {
    return <Navigate to="/admin/roles" replace />;
  }

  const enabledGroups = groups.filter(isGroupOn).length;
  const scopeSelectOptions = SCOPE_ORDER.map(s => ({ value: s, label: SCOPE_LABELS[s] }));
  const templateOptions = [
    { value: 0, label: 'البدء من دور قائم…' },
    ...roles.filter(r => r.id !== roleId).map(r => ({ value: r.id, label: r.displayName })),
  ];

  const query = search.trim();
  const visibleGroups: PermissionGroup[] = query
    ? groups.filter(g => {
        const haystack = [groupLabel(g), getModuleConfig(g.module).label, ...g.all.map(labelOf)].join(' ');
        return haystack.includes(query);
      })
    : groupsBySection.get(activeSection) ?? [];

  const visibleByModule: Array<[string, PermissionGroup[]]> = [];
  for (const g of visibleGroups) {
    const existing = visibleByModule.find(([m]) => m === g.module);
    if (existing) existing[1].push(g);
    else visibleByModule.push([g.module, [g]]);
  }

  function renderKeyTile(g: PermissionGroup, p: LadderPermission, scope: ScopeType, tone: { tileOn: string; dotOn: string }, label = labelOf(p)) {
    const perm = permById.get(p.id);
    const on = assigned.has(p.id);
    const allowed = on || allowsScope(p, scope);
    const desc = perm ? getPermDesc(perm) : null;
    const keyScope = assigned.get(p.id);
    const wider = allowed ? null : nearestWiderScope(p, scope);
    if (!allowed) {
      return (
        <div key={p.id} className="w-full flex items-start gap-2 rounded-lg border border-dashed border-slate-200 px-2.5 py-2">
          <span className="mt-0.5 w-4 h-4 shrink-0 rounded-full flex items-center justify-center text-slate-300">
            <Lock className="w-3 h-3" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-medium leading-snug text-slate-400">{label}</span>
            <span className="mt-0.5 block text-[11px] text-amber-600">لا يقبل «{SCOPE_LABELS[scope]}»</span>
            {wider && !readOnly && (
              <button
                type="button"
                onClick={() => grantExplicit(p, wider)}
                className="mt-1 inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100"
              >
                <Plus className="w-3 h-3" />
                امنحه بنطاق «{SCOPE_LABELS[wider]}»
              </button>
            )}
          </span>
        </div>
      );
    }
    return (
      <button
        key={p.id}
        type="button"
        role="switch"
        aria-checked={on}
        disabled={readOnly}
        onClick={() => toggleKey(g, p)}
        className={`w-full flex items-start gap-2 rounded-lg border px-2.5 py-2 text-right transition-colors ${
          on ? `${tone.tileOn} bg-white` : 'border-slate-200 bg-white hover:border-slate-300'
        } ${readOnly ? 'cursor-default' : ''}`}
      >
        <span className={`mt-0.5 w-4 h-4 shrink-0 rounded-full flex items-center justify-center ${on ? tone.dotOn : 'border border-slate-300'}`}>
          {on && <Check className="w-3 h-3 text-white" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className={`block text-xs font-medium leading-snug ${on ? 'text-slate-800' : 'text-slate-600'}`}>{label}</span>
          {desc && <span className="block text-[11px] text-slate-400 leading-relaxed line-clamp-2">{desc}</span>}
          {on && keyScope && keyScope !== scope && (
            <span className="mt-1 inline-block rounded bg-amber-50 px-1.5 text-[11px] text-amber-800">بنطاق «{SCOPE_LABELS[keyScope]}»</span>
          )}
        </span>
      </button>
    );
  }

  function renderScopeControl(g: PermissionGroup, scope: ScopeType) {
    const scopeOptions = groupScopeOptions(g);
    if (scopeOptions.length > 1) {
      return (
        <Select<ScopeType>
          value={scope}
          onChange={v => changeGroupScope(g, v)}
          disabled={readOnly}
          ariaLabel={`نطاق ${groupLabel(g)}`}
          size="sm"
          options={scopeOptions.map(s => ({ value: s, label: SCOPE_LABELS[s] }))}
        />
      );
    }
    if (scopeOptions.length === 1) {
      return (
        <span className="inline-block rounded-lg border border-slate-100 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-500">
          {SCOPE_LABELS[scopeOptions[0]]} فقط
        </span>
      );
    }
    return null;
  }

  function renderChoiceGroup(g: PermissionGroup, state: Extract<GroupState, { kind: 'choices' }>) {
    const scope = scopeFor(g);
    const items = choiceItems(g);
    const allOn = g.all.every(p => assigned.has(p.id) || !allowsScope(p, scope));
    return (
      <div
        key={g.id}
        id={`perm-group-${g.id}`}
        className={`px-4 py-3 transition-colors ${highlightGroup === g.id ? 'bg-amber-50' : ''}`}
      >
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto_auto] gap-3 md:items-center">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-slate-800">{groupLabel(g)}</span>
              <span className="rounded-full bg-slate-100 text-slate-600 px-2 py-0.5 text-xs font-medium">
                {state.granted.length} من {state.total}
              </span>
              {query && (
                <span className="rounded-full bg-slate-100 text-slate-500 px-2 py-0.5 text-xs">{getModuleConfig(g.module).label}</span>
              )}
            </div>
            <p className="text-xs mt-0.5 text-slate-400">اختيارات مستقلة: فعّل ما يحتاجه الدور منها</p>
          </div>
          {!readOnly ? (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setChoiceAll(g, !allOn)}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                {allOn ? 'إلغاء الكل' : 'تحديد الكل'}
              </button>
            </div>
          ) : <span />}
          <div className="shrink-0 w-32">{renderScopeControl(g, scope)}</div>
        </div>

        <div className="mt-2 grid gap-1.5 sm:grid-cols-2 2xl:grid-cols-3">
          {items.map(item => {
            if (item.keys.length === 1) {
              return renderKeyTile(g, item.keys[0], scope, { tileOn: 'border-sky-300', dotOn: 'bg-sky-500' });
            }
            const base = item.keys[0];
            const baseOn = assigned.has(base.id);
            return (
              <div
                key={item.id}
                className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 ${baseOn ? 'border-sky-300 bg-white' : 'border-slate-200 bg-white'}`}
              >
                <span className={`min-w-0 flex-1 text-xs font-medium leading-snug ${baseOn ? 'text-slate-800' : 'text-slate-600'}`}>
                  {labelOf(base).replace(/^عرض\s+/, '')}
                </span>
                {item.keys.map(p => {
                  const on = assigned.has(p.id);
                  const allowed = on || allowsScope(p, scope);
                  const keyScope = assigned.get(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="switch"
                      aria-checked={on}
                      aria-label={`${choiceKeyLabel(p)} ${labelOf(base)}`}
                      disabled={readOnly || !allowed}
                      title={allowed ? (keyScope && keyScope !== scope ? `بنطاق «${SCOPE_LABELS[keyScope]}»` : undefined) : `لا يقبل «${SCOPE_LABELS[scope]}»`}
                      onClick={() => toggleChoice(g, item.keys, p)}
                      className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        on
                          ? 'border-sky-200 bg-sky-50 text-sky-700'
                          : allowed
                            ? 'border-slate-200 text-slate-500 hover:bg-slate-50'
                            : 'border-dashed border-slate-200 text-slate-300 cursor-not-allowed'
                      }`}
                    >
                      {on ? <Check className="w-3 h-3" /> : allowed ? <Plus className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                      {choiceKeyLabel(p)}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  function renderGroup(g: PermissionGroup) {
    const state: GroupState = states.get(g.id) ?? { kind: 'level', level: 0, scope: null, plus: [], exceptions: [] };
    if (state.kind === 'choices') return renderChoiceGroup(g, state);
    const isCustom = state.kind === 'custom';
    const scope = scopeFor(g);
    const levelsForScope = availableLevelsForScope(g, scope);
    const excluded = scopeExcludedPermissions(g, state, assigned);
    const currentLevel = state.kind === 'level' ? state.level : null;
    const plus = state.kind === 'level' ? state.plus : [];
    const exceptions = state.kind === 'level' ? state.exceptions : [];
    const grantedLadder = ladderPermissions(g).filter(p => assigned.has(p.id));
    const showDetails = isCustom || openDetails.has(g.id);
    const hasLadder = availableLevels(g).length > 0;

    const plusText = ([2, 3] as const)
      .map(l => {
        const keys = plus.filter(p => getActionLevel(p.action) === l);
        return keys.length ? `+ من ${LEVEL_LABELS[l]}: ${keys.map(labelOf).join('، ')}` : '';
      })
      .filter(Boolean)
      .join(' ');

    const description = isCustom
      ? `منح مخصّص لا يطابق درجة (${grantedLadder.length} من ${ladderPermissions(g).length}) — يبقى كما هو حتى تختار درجة`
      : currentLevel
        ? `${LEVEL_LABELS[currentLevel]} كامل${plusText ? ` ${plusText}` : ''}`
        : hasLadder ? 'لا يصل إليها' : 'خصائص فقط';

    return (
      <div
        key={g.id}
        id={`perm-group-${g.id}`}
        className={`px-4 py-3 transition-colors ${highlightGroup === g.id ? 'bg-amber-50' : ''}`}
      >
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto_auto] gap-3 md:items-center">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-slate-800">{groupLabel(g)}</span>
              {isCustom && (
                <span className="rounded-full bg-violet-50 text-violet-700 px-2 py-0.5 text-xs font-medium">مخصّص</span>
              )}
              {query && (
                <span className="rounded-full bg-slate-100 text-slate-500 px-2 py-0.5 text-xs">{getModuleConfig(g.module).label}</span>
              )}
            </div>
            <p className={`text-xs mt-0.5 line-clamp-2 ${isCustom ? 'text-violet-600' : currentLevel ? 'text-slate-500' : 'text-slate-400'}`}>
              {description}
            </p>
            {exceptions.length > 0 && (
              <p className="text-[11px] mt-0.5 text-amber-700">
                {exceptions.map(p => `${labelOf(p)} بنطاق «${SCOPE_LABELS[assigned.get(p.id)!]}»`).join('، ')}
              </p>
            )}
          </div>

          {hasLadder ? (
            <div className="inline-flex rounded-xl border border-slate-200 bg-white p-0.5 shrink-0" role="radiogroup" aria-label={`درجة ${groupLabel(g)}`}>
              {([0, 1, 2, 3] as LadderLevel[]).map(level => {
                const exists = level === 0 || g.levels[level as 1 | 2 | 3].length > 0;
                const allowed = level === 0 || levelsForScope.includes(level as 1 | 2 | 3);
                const active = currentLevel === level;
                const plusCount = level > 0 ? plus.filter(p => getActionLevel(p.action) === level).length : 0;
                const title = level === 0
                  ? 'إزالة كل درجات المجموعة'
                  : !exists
                    ? 'لا توجد صلاحيات بهذه الدرجة'
                    : !allowed
                      ? `لا تقبل نطاق «${SCOPE_LABELS[scope]}»`
                      : g.levels[level as 1 | 2 | 3].map(labelOf).join('، ');
                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    title={plusCount ? `${title} — ممنوح منها ${plusCount}` : title}
                    disabled={readOnly || !exists || !allowed}
                    onClick={() => setLevel(g, level)}
                    className={`relative min-w-[3.75rem] px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      active
                        ? LEVEL_ACTIVE_CLASS[level]
                        : plusCount
                          ? 'text-slate-600 bg-slate-50 hover:bg-slate-100'
                          : exists && allowed
                            ? 'text-slate-500 hover:bg-slate-50'
                            : 'text-slate-300 cursor-not-allowed'
                    } ${readOnly && !active ? 'cursor-default' : ''}`}
                  >
                    {LEVEL_LABELS[level]}
                    {plusCount > 0 && (
                      <span className={`absolute -top-1.5 -left-1 rounded-full px-1 text-[10px] leading-4 font-bold ${LEVEL_ACTIVE_CLASS[level]}`}>
                        +{plusCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : <span />}

          <div className="shrink-0 w-32">{!isCustom && renderScopeControl(g, scope)}</div>
        </div>

        {excluded.length > 0 && state.kind === 'level' && state.scope && (
          <div className="mt-2 flex items-start gap-1.5 text-xs text-amber-700 flex-wrap">
            <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>لم يُمنح لأنه لا يقبل نطاق «{SCOPE_LABELS[state.scope]}»:</span>
            {excluded.map(p => {
              const wider = nearestWiderScope(p, state.scope!);
              return (
                <span key={p.id} className="inline-flex items-center gap-1">
                  <span className="font-medium">{labelOf(p)}</span>
                  {wider && !readOnly && (
                    <button
                      type="button"
                      onClick={() => grantExplicit(p, wider)}
                      className="rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100"
                    >
                      امنحه بنطاق «{SCOPE_LABELS[wider]}»
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        )}

        <div className="mt-2 flex items-center gap-1.5 flex-wrap">
          {g.extras.map(p => {
            const on = assigned.has(p.id);
            const allowed = on || allowsScope(p, scope);
            return (
              <button
                key={p.id}
                type="button"
                disabled={readOnly || !allowed}
                title={allowed ? undefined : `لا تقبل نطاق «${SCOPE_LABELS[scope]}»`}
                onClick={() => toggleKey(g, p)}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors ${
                  on
                    ? 'border-sky-200 bg-sky-50 text-sky-700'
                    : allowed
                      ? 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                      : 'border-slate-100 bg-white text-slate-300 cursor-not-allowed'
                }`}
              >
                {on ? <Check className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
                {labelOf(p)}
              </button>
            );
          })}
          {!isCustom && (
            <button
              type="button"
              onClick={() => toggleDetails(g.id)}
              className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-sky-600 px-1"
            >
              <ChevronDown className={`w-3 h-3 transition-transform ${showDetails ? 'rotate-180' : ''}`} />
              المفاتيح ({g.all.length})
            </button>
          )}
        </div>

        {showDetails && (
          <div className="mt-2 grid gap-2 sm:grid-cols-2 2xl:grid-cols-4">
            {DETAIL_COLUMNS.map(column => {
              const keys = column.level ? g.levels[column.level] : g.extras;
              if (keys.length === 0) return null;
              const grantedCount = keys.filter(p => assigned.has(p.id)).length;
              return (
                <div key={column.key} className="rounded-xl bg-slate-50/70 p-2">
                  <div className="flex items-center justify-between px-1 pb-1.5">
                    <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${column.className}`}>{column.label}</span>
                    <span className="text-[11px] text-slate-400">{grantedCount}/{keys.length}</span>
                  </div>
                  <div className="space-y-1.5">
                    {keys.map(p => renderKeyTile(g, p, scope, column))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <div className="w-full px-4 lg:px-6 py-5 space-y-4">

        {/* Header */}
        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={() => navigate('/admin/roles')}
            className="p-2 rounded-xl hover:bg-slate-200 text-slate-500 transition-colors"
            aria-label="رجوع إلى الأدوار"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
          <div className="w-10 h-10 rounded-xl bg-sky-500 flex items-center justify-center shrink-0">
            <Key className="w-5 h-5 text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <h1 className="text-xl font-bold text-slate-800 truncate">
              صلاحيات دور: <span className="text-sky-600">{role.displayName}</span>
            </h1>
            <p className="text-xs text-slate-500">
              {enabledGroups} مجموعة مفعّلة من {groups.length} · {assigned.size} مفتاح ممنوح
              {dirty && <span className="text-amber-600"> · تغييرات غير محفوظة</span>}
            </p>
          </div>
          {dirty && !readOnly && (
            <button
              onClick={() => setAssigned(new Map(savedAssigned))}
              className="flex items-center gap-1.5 text-sm text-slate-600 px-3 py-2.5 rounded-xl hover:bg-slate-200 transition-colors"
            >
              <Undo2 className="w-4 h-4" />
              تراجع
            </button>
          )}
          <button
            onClick={handleSave}
            disabled={saving || readOnly || !dirty}
            className="flex items-center gap-2 bg-sky-500 hover:bg-sky-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl transition-colors disabled:opacity-50 shrink-0"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            حفظ التغييرات
          </button>
        </div>

        {/* Toolbar */}
        <Card padding="sm">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 right-3" />
              <input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="ابحث عن صلاحية أو مجموعة"
                className="w-full rounded-xl border border-slate-200 bg-white pr-9 pl-3 py-2 text-sm focus:outline-none focus:border-sky-300"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500 whitespace-nowrap">النطاق الافتراضي</span>
              <div className="w-36">
                <Select<ScopeType>
                  value={defaultScope}
                  onChange={setDefaultScope}
                  disabled={readOnly}
                  ariaLabel="النطاق الافتراضي للمجموعات الجديدة"
                  size="sm"
                  options={scopeSelectOptions}
                />
              </div>
            </div>
            {!readOnly && (
              <div className="w-56">
                <Select<number>
                  value={templateRoleId}
                  onChange={v => { setTemplateRoleId(v); void copyFromRole(v); }}
                  ariaLabel="البدء من دور قائم"
                  size="sm"
                  options={templateOptions}
                />
              </div>
            )}
          </div>
          <p className="text-[11px] text-slate-400 mt-2 flex items-center gap-1">
            <Info className="w-3 h-3" />
            كل درجة تشمل ما قبلها. النطاق الافتراضي يُطبَّق على المجموعات التي تفعّلها من الآن، ويمكن تغييره لكل مجموعة.
          </p>
        </Card>

        {/* Feedback */}
        {error && (
          <div className="flex items-center gap-2 text-sm text-red-600 bg-red-50 rounded-xl p-4">
            <AlertTriangle className="w-4 h-4 shrink-0" />{error}
          </div>
        )}
        {success && (
          <div className="flex items-center gap-2 text-sm text-emerald-600 bg-emerald-50 rounded-xl p-4">
            <ShieldCheck className="w-4 h-4 shrink-0" />تم حفظ الصلاحيات
          </div>
        )}
        {isProtectedRole && (
          <div className="flex items-center gap-2 text-sm text-amber-700 bg-amber-50 rounded-xl p-4">
            <AlertTriangle className="w-4 h-4 shrink-0" />هذا الدور محمي ولا يمكن تعديل صلاحياته من الواجهة الإدارية العادية
          </div>
        )}

        <div className="grid gap-4 grid-cols-1 lg:grid-cols-[230px_minmax(0,1fr)] xl:grid-cols-[230px_minmax(0,1fr)_380px] 2xl:grid-cols-[250px_minmax(0,1fr)_440px] items-start">

          {/* Sections */}
          <Card padding="sm" className="lg:sticky lg:top-4">
            <nav className="space-y-0.5" aria-label="أقسام الصلاحيات">
              {PERMISSION_SECTIONS.map(section => {
                const list = groupsBySection.get(section.key) ?? [];
                if (list.length === 0) return null;
                const on = list.filter(isGroupOn).length;
                const active = !query && activeSection === section.key;
                return (
                  <button
                    key={section.key}
                    type="button"
                    onClick={() => { setSearch(''); setActiveSection(section.key); }}
                    aria-current={active ? 'true' : undefined}
                    className={`w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm transition-colors ${
                      active ? 'bg-sky-50 text-sky-700 font-semibold' : 'text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <span className="truncate">{section.label}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] ${
                      on > 0 ? 'bg-sky-100 text-sky-700' : 'bg-slate-100 text-slate-400'
                    }`}>
                      {on}/{list.length}
                    </span>
                  </button>
                );
              })}
            </nav>
          </Card>

          {/* Groups */}
          <div className="space-y-4 min-w-0">
            {visibleByModule.map(([module, list]) => {
              const cfg = getModuleConfig(module);
              return (
                <div key={module} className="bg-white rounded-2xl border border-slate-100 overflow-hidden">
                  <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-100 bg-slate-50/60">
                    <span className={`w-6 h-6 rounded-lg flex items-center justify-center ${cfg.color}`}>{cfg.icon}</span>
                    <span className="text-sm font-bold text-slate-700">{cfg.label}</span>
                    <span className="text-xs text-slate-400">{list.filter(isGroupOn).length}/{list.length}</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {list.map(renderGroup)}
                  </div>
                </div>
              );
            })}
            {visibleGroups.length === 0 && (
              <div className="text-center py-16 text-slate-400">
                <Key className="w-12 h-12 mx-auto mb-3 opacity-30" />
                <p className="text-sm">{query ? 'لا توجد صلاحية بهذا الاسم' : 'لا توجد صلاحيات في هذا القسم'}</p>
              </div>
            )}
          </div>

          {/* Role profile */}
          <Card padding="sm" className="lg:col-span-2 xl:col-span-1 xl:sticky xl:top-4 xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto">
            <div className="flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-sky-600" />
              <h2 className="text-sm font-bold text-slate-800">ملامح الدور</h2>
            </div>
            <p className="text-xs text-slate-400 mt-0.5 mb-3">ما يستطيع صاحب هذا الدور فعله، كما سيُحفظ</p>

            {/* Totals */}
            <div className="grid grid-cols-4 gap-1.5">
              {([3, 2, 1] as const).map(level => (
                <div key={level} className={`rounded-xl px-2 py-2 text-center ${totals[level] ? LEVEL_ACTIVE_CLASS[level] : 'bg-slate-50 text-slate-400'}`}>
                  <div className="text-lg font-bold leading-none">{totals[level]}</div>
                  <div className="text-[11px] mt-1">{LEVEL_VERBS[level]}</div>
                </div>
              ))}
              <div className={`rounded-xl px-2 py-2 text-center ${totals.extras ? 'bg-slate-100 text-slate-700' : 'bg-slate-50 text-slate-400'}`}>
                <div className="text-lg font-bold leading-none">{totals.extras}</div>
                <div className="text-[11px] mt-1">خصائص</div>
              </div>
            </div>

            {/* Warnings */}
            {warnings.length > 0 && (
              <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50/60">
                <button
                  type="button"
                  onClick={() => setWarningsOpen(v => !v)}
                  aria-expanded={warningsOpen}
                  className="w-full flex items-center gap-2 px-3 py-2 text-xs font-bold text-amber-800"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span className="flex-1 text-right">{warnings.length} تنبيه يحتاج مراجعة</span>
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${warningsOpen ? 'rotate-180' : ''}`} />
                </button>
                {warningsOpen && (
                  <div className="px-2 pb-2 space-y-1">
                    {warnings.map((w, i) => {
                      if (w.kind === 'custom') {
                        return (
                          <div key={`custom-${i}`} className="rounded-lg bg-white px-2.5 py-1.5 text-xs text-violet-700">
                            {w.groups.length} مجموعة منحُها لا يطابق درجة، وتُحفظ كما هي
                          </div>
                        );
                      }
                      const text = w.kind === 'scope_excluded'
                        ? `${groupLabel(w.group)}: ${w.permissions.length} مفتاح لا يقبل نطاق «${SCOPE_LABELS[w.scope]}» ولم يُمنح`
                        : w.kind === 'without_main'
                          ? `${groupLabel(w.group)} مفعّلة دون «${groupLabel(w.main)}»`
                          : `${groupLabel(w.group)} بنطاق «${SCOPE_LABELS[w.scope]}» أوسع من «${groupLabel(w.main)}» (${SCOPE_LABELS[w.mainScope]})`;
                      return (
                        <button
                          key={`${w.kind}-${w.group.id}`}
                          type="button"
                          onClick={() => jumpTo(w.group)}
                          className="w-full text-right rounded-lg bg-white px-2.5 py-1.5 text-xs text-amber-800 hover:bg-amber-100"
                        >
                          {text}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Sections */}
            {reachedSections.length === 0 ? (
              <p className="mt-4 text-xs text-slate-400">لم يُمنح هذا الدور أي صلاحية بعد. اختر درجة لأي مجموعة لتظهر ملامحه هنا.</p>
            ) : (
              <div className="mt-3 space-y-2">
                {reachedSections.map(({ section, total, items, choices, extras, custom, counts }) => {
                  const open = openProfileSections.has(section.key);
                  const reached = items.length + choices.length + custom.length;
                  return (
                    <div key={section.key} className="rounded-xl border border-slate-100">
                      <button
                        type="button"
                        onClick={() => toggleProfileSection(section.key)}
                        aria-expanded={open}
                        className="w-full px-3 py-2.5 text-right"
                      >
                        <div className="flex items-center gap-2">
                          <ChevronDown className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
                          <span className="flex-1 text-sm font-bold text-slate-700">{section.label}</span>
                          <span className="text-[11px] text-slate-400">{reached} من {total}</span>
                        </div>
                        <div className="mt-1.5 flex h-1.5 rounded-full overflow-hidden bg-slate-100" aria-hidden="true">
                          {([3, 2, 1] as const).map(level => counts[level] > 0 && (
                            <div key={level} className={LEVEL_BAR_CLASS[level]} style={{ width: `${(counts[level] / total) * 100}%` }} />
                          ))}
                          {custom.length > 0 && <div className="bg-violet-300" style={{ width: `${(custom.length / total) * 100}%` }} />}
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                          {([3, 2, 1] as const).map(level => counts[level] > 0 && (
                            <span key={level}>{LEVEL_VERBS[level]} {counts[level]}</span>
                          ))}
                          {choices.length > 0 && <span>اختيارات {choices.length}</span>}
                          {extras.length > 0 && <span>خصائص {extras.length}</span>}
                          {custom.length > 0 && <span className="text-violet-600">مخصّص {custom.length}</span>}
                        </div>
                      </button>

                      {open && (
                        <div className="border-t border-slate-100 px-3 py-2 space-y-0.5">
                          {items.map(({ group, level, scope, plus, exceptions }) => (
                            <button
                              key={group.id}
                              type="button"
                              onClick={() => jumpTo(group)}
                              className="w-full flex items-center gap-2 rounded-lg px-1.5 py-1 text-right hover:bg-slate-50"
                            >
                              <span className={`shrink-0 w-[4.5rem] text-center rounded-md py-0.5 text-[11px] font-semibold ${LEVEL_ACTIVE_CLASS[level]}`}>
                                {LEVEL_VERBS[level]}
                              </span>
                              <span className="flex-1 min-w-0 truncate text-xs text-slate-700">
                                {groupLabel(group)}
                                {plus > 0 && <span className="text-slate-400"> +{plus}</span>}
                                {exceptions > 0 && <span className="text-amber-600"> · {exceptions} بنطاق أوسع</span>}
                              </span>
                              <span className={`shrink-0 text-[11px] ${scope === defaultScope ? 'text-slate-300' : 'text-slate-500 font-medium'}`}>
                                {SCOPE_LABELS[scope]}
                              </span>
                            </button>
                          ))}
                          {choices.map(({ group, granted, total: count }) => (
                            <button
                              key={group.id}
                              type="button"
                              onClick={() => jumpTo(group)}
                              className="w-full flex items-center gap-2 rounded-lg px-1.5 py-1 text-right hover:bg-slate-50"
                            >
                              <span className="shrink-0 w-[4.5rem] text-center rounded-md py-0.5 text-[11px] font-semibold bg-slate-100 text-slate-600">
                                اختيارات
                              </span>
                              <span className="flex-1 min-w-0 truncate text-xs text-slate-700">{groupLabel(group)}</span>
                              <span className="shrink-0 text-[11px] text-slate-500">{granted} من {count}</span>
                            </button>
                          ))}
                          {custom.map(group => (
                            <button
                              key={group.id}
                              type="button"
                              onClick={() => jumpTo(group)}
                              className="w-full flex items-center gap-2 rounded-lg px-1.5 py-1 text-right hover:bg-slate-50"
                            >
                              <span className="shrink-0 w-[4.5rem] text-center rounded-md py-0.5 text-[11px] font-semibold bg-violet-50 text-violet-700">
                                مخصّص
                              </span>
                              <span className="flex-1 min-w-0 truncate text-xs text-slate-700">{groupLabel(group)}</span>
                            </button>
                          ))}
                          {extras.length > 0 && (
                            <div className="pt-1.5 flex flex-wrap gap-1">
                              {extras.map(({ group, permission }) => (
                                <button
                                  key={permission.id}
                                  type="button"
                                  onClick={() => jumpTo(group)}
                                  className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-200"
                                >
                                  {labelOf(permission)}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {unreachedSections.length > 0 && (
              <p className="mt-3 text-xs text-slate-400">
                لا يصل إلى: {unreachedSections.map(s => s.section.label).join('، ')}
              </p>
            )}
          </Card>
        </div>

        {/* Sticky Save */}
        {dirty && !readOnly && (
          <div className="sticky bottom-4 flex justify-center pb-2">
            <button
              onClick={handleSave}
              disabled={saving}
              className="flex items-center gap-2 bg-sky-500 hover:bg-sky-600 text-white text-sm font-semibold px-8 py-3 rounded-2xl transition-colors shadow-lg disabled:opacity-50"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              حفظ التغييرات
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
