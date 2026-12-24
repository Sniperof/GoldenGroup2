import {
  AlertTriangle, Archive, ArrowLeftRight, BadgeCheck, BarChart3, Beaker, Bell, BellRing, BookUser, Boxes, Briefcase, Building2, CalendarCheck,
  CalendarPlus, ClipboardCheck, ClipboardList, Cpu, DollarSign, Download, Eye, FileText, FolderOpen, GalleryHorizontal, Gavel, Gem, Gift, Globe,
  GraduationCap, HardDrive, Headset, History, Image, Layers, LayoutDashboard, LayoutGrid, Link2, List, MapPinned, Mic2, Monitor, Package,
  Pencil, Percent, PhoneCall, Plus, Power, RefreshCw, Route, Scale, Send, Settings, Settings2, Share2, ShieldCheck, ShoppingCart,
  SlidersHorizontal, Star, Timer, Trash2, Undo2, Unplug, UserCheck, UserPlus, UserRound, Users, UsersRound, Wallet, Wrench, XCircle,
  type LucideIcon,
} from '../../../components/ui/icons';
import type { Entry, Page, ScopeType } from '../../../lib/permissionPages';

export const SCOPE_ICONS: Record<ScopeType, LucideIcon> = { ASSIGNED: UserRound, BRANCH: Building2, GLOBAL: Globe };

const SECTION_ICONS: Record<string, LucideIcon> = {
  home: LayoutDashboard, sales: BookUser, service: Wrench, gifts: Gift, devices: Gem, hr: Users, reports: BarChart3, admin: Settings, other: LayoutGrid,
};

/** By the key that opens the page: the same icons the app's own sidebar uses. */
const PAGE_ICONS: Record<string, LucideIcon> = {
  'tasks.my_customers.view': ClipboardList, 'field_visits.my_visits.view': CalendarCheck, 'tasks.supervisor_alerts.view': Bell,
  'clients.view_list': BookUser, 'candidates.view_list': UserPlus, 'telemarketing.lists.view': Headset, 'tasks.demo.view': Monitor,
  'contracts.view_list': FileText, 'tasks.collection.view': DollarSign, 'complaints.view_list': AlertTriangle, 'name_nomination.view': UserCheck,
  'agent_license.view': ClipboardCheck, 'planning.view': UsersRound, 'field_visits.view': MapPinned, 'devices.nav': Gem, 'tasks.after_sales.view': ShieldCheck,
  'admin.emergency_action_types.view': AlertTriangle, 'tasks.delivery.view': Package, 'tasks.installation.view': Wrench,
  'tasks.activation.view': Power, 'tasks.maintenance.view': Wrench, 'tasks.disconnection.view': Unplug,
  'periodic_maintenance.view': RefreshCw, 'water_check.view': Beaker, 'golden_warranty.view': BadgeCheck,
  'tasks.gifts.view': Gift, 'installed_devices.view': HardDrive, 'installed_devices.periodic_tracking.view': CalendarCheck,
  'employees.nav': Users, 'departments.view_list': Layers, 'jobs.vacancies.view_list': Briefcase, 'jobs.applications.view_list': ClipboardList,
  'jobs.interviews.view_list': Mic2, 'jobs.training.view_list': GraduationCap, 'branches.view': Building2, 'geo.view': Globe, 'routes.view': Route,
  'admin.users.view_list': Users, 'admin.roles.view': ShieldCheck, 'account_requests.view': UserPlus, 'admin.system_lists.view': SlidersHorizontal,
  'admin.task_types.view': Settings2, 'planning.team_types.manage': UsersRound, 'settings.view': Settings, 'exchange_rates.view': DollarSign,
  'fx_differences.view': Scale, 'admin.app_home_banners.view': GalleryHorizontal, 'app_accounts.view': Users,
  'admin.app_notifications.view': BellRing, 'admin.app_contact_links.view': Link2,
};

/** Where the verb alone would say too little. */
const ENTRY_ICONS: Record<string, LucideIcon> = {
  'clients.contacts.view': BookUser, 'clients.call_log.view': PhoneCall, 'clients.visits.view': CalendarCheck, 'clients.devices.view': HardDrive,
  'clients.device_warranties.view': ShieldCheck, 'clients.account_statement.view': Wallet, 'clients.purchase_history.view': ShoppingCart,
  'clients.parts_stock.view': Boxes, 'clients.pre_offers.view': Percent, 'clients.network.view': Share2, 'clients.lifecycle.view': RefreshCw,
  'clients.rating.view': Star, 'clients.rating.edit': Star, 'clients.ownership.view': UserCheck, 'clients.cooldown_unlock': Timer,
  'open_tasks.view': FolderOpen, 'complaints.request_information': Send, 'service_requests.override_active_emergency': AlertTriangle, 'complaints.view_attachments': Image, 'complaints.view_reports': BarChart3,
  'devices.prices.view': DollarSign, 'devices.discounts.view': Percent, 'devices.discounts.manage': Percent,
  'device_models.lookup': Cpu, 'device_models.task_lookup': Cpu, 'spare_parts.lookup': Boxes, 'spare_parts.task_lookup': Boxes,
  'geo_units.lookup': MapPinned, 'branches.lookup': Building2, 'departments.lookup': Layers, 'employees.lookup': Users,
  'employees.manager_lookup': UserCheck, 'admin.app_notifications.send': Send,
};

/** First match wins, so the specific verbs come before the general ones. */
const VERB_ICONS: Array<[RegExp, LucideIcon]> = [
  [/be_assigned|eligible$|branch_fallback|be_trainer|appear|\.conduct$/, UserCheck],
  [/audit|activity_log|lifecycle|possession\.view/, History],
  [/delete/, Trash2],
  [/calls\.create|call_log/, PhoneCall],
  [/export|download/, Download],
  [/reports?\./, BarChart3],
  [/archive/, Archive],
  [/reject|withdraw|cancel|suspend/, XCircle],
  [/revers|reopen|edit_results|reactivate/, Undo2],
  [/transfer_branch|reassign|assignment|assign|link_restricted/, ArrowLeftRight],
  [/link_/, Link2],
  [/book|schedule/, CalendarPlus],
  [/price|collection/, DollarSign],
  [/decide|decision|resolve|triage|review$/, Gavel],
  [/send|publish|escalate/, Send],
  [/start|activate|change_status|generate|resume/, Power],
  [/record|result|approve|verify|complete|close|hire|manual_delivery|attendance/, ClipboardCheck],
  [/create|add_/, Plus],
  [/manage/, Settings2],
  [/edit|change|update/, Pencil],
  [/view_detail|\.view$/, FolderOpen],
];

export const sectionIcon = (id: string): LucideIcon => SECTION_ICONS[id] ?? LayoutGrid;

export function pageIcon(page: Page): LucideIcon {
  for (const e of page.entries) if (e.kind === 'gate' && PAGE_ICONS[e.key]) return PAGE_ICONS[e.key];
  return SECTION_ICONS[page.sectionId] ?? List;
}

export function entryIcon(e: Entry): LucideIcon {
  if (ENTRY_ICONS[e.key]) return ENTRY_ICONS[e.key];
  const verb = VERB_ICONS.find(([re]) => re.test(e.key));
  return verb ? verb[1] : Eye;
}
