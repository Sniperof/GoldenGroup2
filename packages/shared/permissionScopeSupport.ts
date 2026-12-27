// ============================================================
// permissionScopeSupport.ts — which scopes the server code really applies
// ============================================================
// `permissions.allowed_scopes` says which scopes an administrator may pick for a
// key. It says nothing about whether the endpoints behind the key look at that
// scope: a check that only asks "may you use this endpoint?" passes an ASSIGNED
// grant without limiting it to the user's own records. This table records, per
// key, what the code does with ASSIGNED and BRANCH, so the scopes page and the
// role page never offer a scope that does nothing.
//
// Read from the endpoints and policies on 2026-12-22. When an endpoint starts
// (or stops) applying a scope, move its key here in the same change. A new key
// must be listed: until then ASSIGNED is treated as not applied.
//
//   full        limits what is seen / changed everywhere the key is used
//   partial     limits it on some screens, not on all
//   branch-wide accepted, but acts on the whole branch
//   unlimited   accepted, but the key acts on every branch
//   refused     always refused, so the holder can do nothing with it
//   unread      only "has it / has it not" counts; the scope is never read
//   personal    always the user's own records, whatever the scope
//   company     the key is about company-wide data; this scope is not offered
//   unlisted    not recorded here yet
// ============================================================

import type { ScopeType } from './types/authorization.js';

export type ScopeSupport =
  | 'full' | 'partial' | 'branch-wide' | 'unlimited' | 'refused'
  | 'unread' | 'personal' | 'company' | 'unlisted';

interface ScopeSupportGroup {
  ASSIGNED: ScopeSupport;
  BRANCH: ScopeSupport;
  keys: readonly string[];
}

export const SCOPE_SUPPORT_GROUPS: readonly ScopeSupportGroup[] = [
  {
    ASSIGNED: 'branch-wide', BRANCH: 'full',
    keys: [
      'jobs.applications.resolve_escalation',
      'jobs.applications.view_audit_logs',
      'jobs.vacancies.view_list',
      'jobs.vacancies.create',
      'jobs.interviews.view_detail',
      'jobs.interviews.schedule',
      'jobs.interviews.edit',
      'jobs.interviews.record_result',
      'jobs.interviews.view_eligible',
      'contracts.assign_sale_owner',
      'jobs.applications.create',
      'jobs.applications.view_detail',
      'contracts.close',
      'jobs.applications.change_stage',
      'jobs.applications.hire',
      'jobs.applications.record_decision',
      'jobs.applications.escalate',
      'jobs.applications.edit_notes',
      'jobs.applications.archive',
      'contracts.delete',
      'admin.roles.users.manage',
      'admin.users.view_list',
      'clients.contacts.edit',
      'clients.visits.view',
      'clients.device_warranties.view',
      'clients.ownership.view',
      'clients.activity_log.view',
      'employees.manager_lookup',
      'employees.create',
      'employees.change_status',
      'employees.edit',
      'clients.assignment.manage',
      'employees.delete',
      'candidates.assignment.manage',
      'planning.zone_study.view',
      'planning.zone_study.manage',
      'planning.manage',
      'telemarketing.lists.generate',
      'branches.lookup',
      'branches.edit',
      'branches.manage',
      'departments.manage',
      'routes.view',
      'routes.manage',
      'routes.assign.view',
      'routes.assign.manage',
      'field_visits.reassign_team',
      'fx_differences.view',
      'devices.department_availability.view',
      'collections.reverse',
      'devices.department_availability.manage',
      'installed_devices.activity_log.view',
      'installed_devices.lifecycle.view',
      'installed_devices.edit_details',
      'installed_devices.periodic_tracking.view',
      'emergency_tickets.create',
      'tasks.create.device_demo',
      'tasks.create.device_delivery',
      'tasks.create.device_activation',
      'tasks.create.periodic_maintenance',
      'tasks.create.emergency_maintenance',
      'tasks.create.installment_collection',
      'tasks.create.gift_delivery',
      'tasks.create.device_checkup',
      'tasks.create.device_retrieval',
      'tasks.create.device_disconnection',
      'tasks.create.device_return',
      'tasks.create.device_transfer',
      'tasks.create.golden_warranty_offer',
      'tasks.create.golden_warranty_card_delivery',
      'golden_warranty.create',
      'tasks.delivery.view',
      'admin.app_notifications.view',
      'admin.app_notifications.send',
      'tasks.installation.view',
      'tasks.demo.view',
      'tasks.maintenance.view',
      'tasks.collection.view',
      'tasks.after_sales.view',
      'tasks.gifts.view',
      'tasks.warranty.view',
      'tasks.activation.view',
      'tasks.disconnection.view',
    ],
  },
  {
    ASSIGNED: 'branch-wide', BRANCH: 'partial',
    keys: [
      'jobs.vacancies.view_detail',
      'jobs.vacancies.edit',
      'jobs.vacancies.change_status',
      'reference_data.lookup',
      'clients.call_log.create',
      'employees.lookup',
      'employees.view_list',
      'planning.view',
      'telemarketing.appointments.book',
      'geo.view',
      'geo_units.lookup',
      'departments.lookup',
      'departments.view_list',
      'open_tasks.view',
      'open_tasks.edit',
      'field_visits.view',
      'tasks.create.device_installation',
    ],
  },
  {
    ASSIGNED: 'full', BRANCH: 'full',
    keys: [
      'field_visits.edit',
      'clients.call_log.edit',
      'candidates.view_list',
      'clients.view_list',
      'clients.view',
      'candidates.edit',
      'clients.create',
      'candidates.delete',
      'clients.edit',
      'candidates.name_lists.view_list',
      'clients.delete',
      'candidates.name_lists.edit',
      'clients.contact_control.edit',
      'clients.rating.view',
      'clients.rating.edit',
      'clients.lifecycle.view',
      'clients.cooldown_unlock',
      'marketing_visits.update_result',
      'service_requests.archive',
      'periodic_maintenance.decide',
      'periodic_maintenance.resolve_escalation',
      'periodic_maintenance.archive',
      'golden_warranty.decide',
      'golden_warranty.resolve_escalation',
      'golden_warranty.archive',
      'complaints.view_details',
      'tasks.supervisor_alerts.view',
      'complaints.reassign_handler',
      'complaints.start_processing',
      'complaints.request_information',
      'complaints.resume_processing',
      'complaints.resolve',
      'complaints.withdraw',
      'complaints.add_internal_note',
      'complaints.publish_update',
      'complaints.view_attachments',
      'complaints.download_attachments',
      'complaints.view_audit',
      'complaints.link_target',
      'complaints.link_operational_work',
      'reports.work_files.geo_supervisors.view',
      'reports.work_files.geo_supervisors.export',
      'reports.daily_work.visits_log.view',
      'reports.daily_work.visits_log.export',
      'reports.performance.sales_follow_up_tasks.view',
      'reports.performance.sales_follow_up_tasks.export',
      'reports.work_files.names_file.view',
      'reports.work_files.names_file.export',
      'reports.daily_work.sales_file.view',
      'reports.daily_work.sales_file.export',
      'reports.service.dues.view',
      'reports.service.dues.export',
      'reports.performance.sales_count.view',
      'reports.performance.sales_count.export',
      'reports.performance.customer_calls.view',
      'reports.performance.customer_calls.export',
      'reports.performance.technician_work.view',
      'reports.performance.technician_work.export',
      'reports.performance.supervisor_work.view',
      'reports.performance.supervisor_work.export',
      'reports.daily_work.temporary_contract.view',
      'reports.daily_work.temporary_contract.export',
      'reports.daily_work.escalations.view',
      'reports.daily_work.escalations.export',
      'contract_gifts.view',
      'contract_gifts.verify_condition',
      'contract_gifts.approve_delivery',
      'contract_gifts.create_delivery_task',
      'contract_gifts.manual_delivery',
      'contract_gifts.cancel',
    ],
  },
  {
    ASSIGNED: 'partial', BRANCH: 'full',
    keys: [
      'contracts.create',
      'jobs.interviews.view_list',
      'candidates.create',
      'jobs.applications.view_list',
      'candidates.name_lists.create',
      'clients.devices.view',
      'marketing_visits.view',
      'field_visits.edit_results',
      'installed_devices.view',
      'installed_devices.possession.view',
      'service_requests.create',
      'tasks.results.record',
    ],
  },
  {
    ASSIGNED: 'partial', BRANCH: 'partial',
    keys: [
      'contracts.view_list',
      'contracts.edit',
      'clients.call_log.view',
      'clients.purchase_history.view',
      'clients.account_statement.view',
      'telemarketing.lists.view',
      'telemarketing.lists.view_device_demo',
      'telemarketing.calls.create',
      'service_requests.view',
      'service_requests.review',
      'periodic_maintenance.view',
      'periodic_maintenance.review',
      'golden_warranty.view',
      'golden_warranty.review',
      'complaints.view_list',
      'complaints.link_visit',
      'complaints.link_device',
      'contract_gifts.manage',
    ],
  },
  {
    ASSIGNED: 'unread', BRANCH: 'unread',
    keys: [
      'tasks.view_list',
      'tasks.edit',
      'tasks.delete',
      'clients.contacts.view',
      'clients.network.view',
      'candidates.name_lists.delete',
      'employees.nav',
      'clients.can_be_assigned',
      'candidates.can_be_assigned',
      'employees.direct_manager_eligible',
      'candidates.link_restricted_lead',
      'employees.direct_manager_branch_fallback',
      'planning.schedule.appear',
      'branches.nav',
      'devices.nav',
      'admin.task_types.view',
      'candidates.name_lists.can_be_assigned',
      'complaints.export',
    ],
  },
  {
    ASSIGNED: 'company', BRANCH: 'company',
    keys: [
      'users.branch_assignments.view',
      'users.branch_assignments.manage',
      'admin.roles.view',
      'admin.roles.manage',
      'admin.system_lists.view',
      'admin.system_lists.manage',
      'field_visits.reopen_closed',
      'planning.team_types.manage',
      'geo.manage',
      'settings.view',
      'settings.manage',
      'exchange_rates.view',
      'exchange_rates.manage',
      'service_requests.decide',
      'service_requests.override_active_emergency',
      'service_requests.resolve_escalation',
      'water_check.view',
      'water_check.review',
      'water_check.decide',
      'water_check.resolve_escalation',
      'water_check.archive',
      'water_check.create',
      'account_requests.review',
      'account_requests.decide',
      'name_nomination.view',
      'name_nomination.review',
      'name_nomination.decide',
      'name_nomination.resolve_escalation',
      'name_nomination.archive',
      'agent_license.view',
      'agent_license.review',
      'agent_license.decide',
      'agent_license.resolve_escalation',
      'agent_license.archive',
      'admin.app_home_banners.view',
      'admin.app_home_banners.manage',
      'admin.app_contact_links.view',
      'admin.app_contact_links.manage',
      'complaints.triage',
      'complaints.change_type',
      'complaints.change_priority',
      'complaints.assign_branch',
      'complaints.transfer_branch',
      'complaints.close',
      'complaints.reject',
      'complaints.reopen',
      'complaints.review_duplicates',
      'complaints.link_requester',
      'complaints.manage_duplicate_settings',
      'complaints.manage_abuse_settings',
      'account_requests.view',
      'account_requests.resolve_escalation',
      'account_requests.archive',
      'app_accounts.view',
      'app_accounts.create_direct',
      'app_accounts.bulk_activate',
      'app_accounts.suspend',
      'app_accounts.reactivate',
      'contract_gifts.reopen_manual_delivery',
    ],
  },
  {
    ASSIGNED: 'refused', BRANCH: 'full',
    keys: [
      'jobs.training.view_list',
      'jobs.training.view_detail',
      'jobs.training.create',
      'jobs.training.start',
      'jobs.training.record_attendance',
      'jobs.training.complete',
      'jobs.training.record_result',
      'jobs.training.add_trainees',
      'jobs.training.view_eligible',
      'candidates.name_lists.assignment.manage',
      'collections.record_office',
      'installed_devices.update_service_data',
      'installed_devices.possession.manage',
      'installed_devices.delivery_suspension.manage',
      'installed_devices.create_external',
      'periodic_maintenance.create',
      'complaints.create_internal',
      'complaints.assign_handler',
      'tasks.results.record_office',
      'complaints.view_reports',
      'reports.service.installed_devices.view',
      'reports.service.installed_devices.export',
      'reports.performance.geographic_portfolio.view',
      'reports.performance.geographic_portfolio.export',
      'reports.performance.sales_by_type.view',
      'reports.performance.sales_by_type.export',
      'reports.performance.department_results.view',
      'reports.performance.department_results.export',
      'reports.service.golden_warranty.view',
      'reports.service.golden_warranty.export',
    ],
  },
  {
    ASSIGNED: 'unlimited', BRANCH: 'unlimited',
    keys: [
      'clients.parts_stock.view',
      'clients.pre_offers.view',
      'branches.view',
      'catalog.manage',
      'admin.task_types.manage',
      'spare_parts.task_lookup',
      'admin.emergency_action_types.view',
      'admin.emergency_action_types.manage',
      'devices.prices.view',
      'devices.prices.manage',
      'spare_parts.prices.manage',
    ],
  },
  {
    ASSIGNED: 'refused', BRANCH: 'unread',
    keys: [
      'jobs.interviews.conduct',
      'jobs.training.be_trainer',
    ],
  },
  {
    ASSIGNED: 'partial', BRANCH: 'company',
    keys: [
      'device_models.lookup',
    ],
  },
  {
    ASSIGNED: 'unlimited', BRANCH: 'company',
    keys: [
      'spare_parts.lookup',
      'device_models.manage',
      'spare_parts.manage',
      'devices.discounts.view',
      'devices.discounts.manage',
    ],
  },
  {
    ASSIGNED: 'full', BRANCH: 'partial',
    keys: [
      'device_models.task_lookup',
    ],
  },
  {
    ASSIGNED: 'full', BRANCH: 'personal',
    keys: [
      'tasks.my_customers.view',
      'field_visits.my_visits.view',
    ],
  },
  {
    ASSIGNED: 'full', BRANCH: 'unread',
    keys: [
      'field_visits.create_instant',
    ],
  },
];

/** Results recorded at the office belong to one branch, so a GLOBAL grant is refused (officeCollectionPolicy). */
const GLOBAL_REFUSED: ReadonlySet<string> = new Set(['collections.record_office', 'tasks.results.record_office']);

const GROUP_BY_KEY = new Map(SCOPE_SUPPORT_GROUPS.flatMap(group => group.keys.map(key => [key, group] as const)));

export function scopeSupport(permission: string, scope: ScopeType): ScopeSupport {
  const recorded = GROUP_BY_KEY.get(permission);
  if (scope === 'GLOBAL') {
    if (GLOBAL_REFUSED.has(permission)) return 'refused';
    return recorded?.BRANCH === 'personal' ? 'personal' : 'full';
  }
  return recorded?.[scope] ?? 'unlisted';
}

/**
 * May this scope be offered for this key?
 * ASSIGNED promises "only your own records", so it needs code that limits to them.
 * BRANCH is the normal way to hold a key and stays available unless the key is
 * company-wide, always personal, or refuses it.
 */
export function isScopeSupported(permission: string, scope: ScopeType): boolean {
  const support = scopeSupport(permission, scope);
  if (scope === 'ASSIGNED') return support === 'full' || support === 'partial';
  if (scope === 'BRANCH' && (support === 'company' || support === 'personal')) return false;
  return support !== 'refused';
}
