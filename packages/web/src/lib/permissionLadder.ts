// Permission ladder: derives a «لا شيء ← عرض ← تعديل ← إدارة» ladder for every
// permission group (module/sub_module) from each key's `action`, so the role
// screen can grant a whole level at once. Pure functions — no React.
//
// Owner decisions (2026-12-12):
//  1. Levels are derived from the action name, never hand-written per group.
//     Actions that fit no level are «خصائص إضافية» toggled one by one.
//  2. Modules are shown under 8 business sections; unknown modules fall into
//     «إدارة النظام».
//  3. A key whose allowed_scopes exclude the group's scope is NOT granted;
//     the page warns instead of silently widening access.
//  4. A group whose current grants fit no level is «مخصّص» and is left
//     untouched until a level is picked for it.

export type ScopeType = 'GLOBAL' | 'BRANCH' | 'ASSIGNED';
export type LadderLevel = 0 | 1 | 2 | 3;

export interface LadderPermission {
  id: number;
  key: string;
  module: string;
  subModule: string;
  action: string;
  allowedScopes: ScopeType[];
  displayOrder?: number;
}

export const LEVEL_LABELS: Record<LadderLevel, string> = {
  0: 'لا شيء',
  1: 'عرض',
  2: 'تعديل',
  3: 'إدارة',
};

export const SCOPE_LABELS: Record<ScopeType, string> = {
  GLOBAL: 'كل الفروع',
  BRANCH: 'فرعه',
  ASSIGNED: 'المسند إليه',
};

/** Ordered from widest to narrowest. */
export const SCOPE_ORDER: ScopeType[] = ['GLOBAL', 'BRANCH', 'ASSIGNED'];

const VIEW_ACTION = /^(view|lookup|task_lookup|manager_lookup|nav)(_|$)|_lookup$/;
const EDIT_ACTION = /^(create|edit|record|update|add|link|book|schedule|change|start|conduct|complete|send|request|generate|triage|escalate|withdraw|cooldown_unlock)(_|$)/;
const MANAGE_ACTION = /^(manage|delete|archive|decide|approve|reject|cancel|close|reopen|reverse|override|suspend|resume|reactivate|bulk|assign|assignment|reassign|transfer|publish|hire|resolve|verify|review|delivery_suspension|abuse|duplicates|manual_delivery|promote)(_|$)/;

/** Ladder level of an action, or null when it is an extra feature. */
export function getActionLevel(action: string | null | undefined): 1 | 2 | 3 | null {
  const a = (action ?? '').trim();
  if (!a) return null;
  if (VIEW_ACTION.test(a)) return 1;
  if (EDIT_ACTION.test(a)) return 2;
  if (MANAGE_ACTION.test(a)) return 3;
  return null;
}

export interface PermissionSection {
  key: string;
  label: string;
  modules: string[];
}

export const PERMISSION_SECTIONS: PermissionSection[] = [
  { key: 'customers', label: 'الزبائن والأسماء', modules: ['clients', 'candidates', 'telemarketing', 'app_accounts', 'account_requests'] },
  { key: 'contracts', label: 'العقود والمبيعات', modules: ['contracts', 'catalog', 'sales'] },
  { key: 'operations', label: 'المهام والعمليات', modules: ['tasks', 'open_tasks', 'field_visits', 'marketing_visits', 'planning', 'routes', 'telemarketer'] },
  { key: 'devices', label: 'الأجهزة', modules: ['devices', 'golden_warranty', 'periodic_maintenance'] },
  { key: 'requests', label: 'الطلبات والشكاوى', modules: ['service_requests', 'complaints', 'water_check', 'name_nomination', 'agent_license'] },
  { key: 'people', label: 'الموظفون والتوظيف', modules: ['employees', 'jobs', 'departments'] },
  { key: 'reports', label: 'التقارير', modules: ['reports'] },
  { key: 'system', label: 'إدارة النظام', modules: ['admin', 'users', 'branches', 'settings', 'geo', 'reference_data'] },
];

const FALLBACK_SECTION = 'system';

export function getSectionKey(module: string): string {
  return PERMISSION_SECTIONS.find(s => s.modules.includes(module))?.key ?? FALLBACK_SECTION;
}

export interface PermissionGroup {
  id: string;
  sectionKey: string;
  module: string;
  subModule: string;
  /** Ladder keys by level; a level with no keys is not offered. */
  levels: Record<1 | 2 | 3, LadderPermission[]>;
  extras: LadderPermission[];
  all: LadderPermission[];
}

export function groupId(module: string, subModule: string): string {
  return `${module}/${subModule}`;
}

export function buildPermissionGroups(perms: LadderPermission[]): PermissionGroup[] {
  const byId = new Map<string, PermissionGroup>();
  const sorted = [...perms].sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.id - b.id);
  for (const p of sorted) {
    const id = groupId(p.module, p.subModule);
    let g = byId.get(id);
    if (!g) {
      g = {
        id,
        sectionKey: getSectionKey(p.module),
        module: p.module,
        subModule: p.subModule,
        levels: { 1: [], 2: [], 3: [] },
        extras: [],
        all: [],
      };
      byId.set(id, g);
    }
    const level = getActionLevel(p.action);
    if (level) g.levels[level].push(p);
    else g.extras.push(p);
    g.all.push(p);
  }
  return [...byId.values()];
}

export function availableLevels(group: PermissionGroup): Array<1 | 2 | 3> {
  return ([1, 2, 3] as const).filter(l => group.levels[l].length > 0);
}

/**
 * Levels that grant at least one key under `scope`. A level whose keys all
 * refuse the scope would grant nothing new, so it is not offered.
 */
export function availableLevelsForScope(group: PermissionGroup, scope: ScopeType): Array<1 | 2 | 3> {
  return availableLevels(group).filter(l => group.levels[l].some(p => allowsScope(p, scope)));
}

export function ladderPermissions(group: PermissionGroup): LadderPermission[] {
  return [...group.levels[1], ...group.levels[2], ...group.levels[3]];
}

/** Keys granted by picking `level`: every ladder key at or below it. */
export function permissionsUpTo(group: PermissionGroup, level: LadderLevel): LadderPermission[] {
  const out: LadderPermission[] = [];
  for (const l of [1, 2, 3] as const) if (l <= level) out.push(...group.levels[l]);
  return out;
}

export function allowsScope(p: LadderPermission, scope: ScopeType): boolean {
  return !p.allowedScopes?.length || p.allowedScopes.includes(scope);
}

export type GroupState =
  | {
      kind: 'level';
      /** Highest level whose keys (those accepting the scope) are all granted. */
      level: LadderLevel;
      scope: ScopeType | null;
      /** «درجة + إضافات»: granted keys above `level`. */
      plus: LadderPermission[];
      /** Keys refusing `scope` that were granted, one by one, at their nearest wider scope. */
      exceptions: LadderPermission[];
    }
  | { kind: 'choices'; granted: LadderPermission[]; total: number }
  | { kind: 'custom' };

/** Nearest scope wider than `scope` that the key accepts, or null. */
export function nearestWiderScope(p: LadderPermission, scope: ScopeType): ScopeType | null {
  for (let i = SCOPE_ORDER.indexOf(scope) - 1; i >= 0; i--) {
    if (allowsScope(p, SCOPE_ORDER[i])) return SCOPE_ORDER[i];
  }
  return null;
}

/**
 * Groups whose keys are independent items rather than levels (owner decision
 * 2026-12-13): an action repeated inside one group, e.g. one `create` per task
 * type or one `view` + `export` per report.
 */
export function isChoiceGroup(group: PermissionGroup): boolean {
  const seen = new Set<string>();
  for (const p of group.all) {
    if (seen.has(p.action)) return true;
    seen.add(p.action);
  }
  return false;
}

export interface ChoiceItem {
  id: string;
  /** Base key first (lowest level), then the keys that depend on it. */
  keys: LadderPermission[];
}

function levelSortValue(p: LadderPermission): number {
  return getActionLevel(p.action) ?? 9;
}

/**
 * Items of a choice group. Keys sharing a key prefix with distinct actions
 * form one item (a report: view + export); a prefix that repeats an action
 * (tasks.create.<type>) is split into one item per key.
 */
export function choiceItems(group: PermissionGroup): ChoiceItem[] {
  const buckets = new Map<string, LadderPermission[]>();
  for (const p of group.all) {
    const prefix = p.key.split('.').slice(0, -1).join('.');
    const list = buckets.get(prefix) ?? [];
    list.push(p);
    buckets.set(prefix, list);
  }
  const items: ChoiceItem[] = [];
  for (const [prefix, keys] of buckets) {
    const actions = new Set(keys.map(p => p.action));
    if (keys.length === 1) {
      items.push({ id: keys[0].key, keys });
    } else if (actions.size === keys.length) {
      items.push({ id: prefix, keys: [...keys].sort((a, b) => levelSortValue(a) - levelSortValue(b)) });
    } else {
      for (const p of keys) items.push({ id: p.key, keys: [p] });
    }
  }
  return items;
}

/** A key counts toward `scope` when granted with it, or refused and granted at its nearest wider scope. */
function fitsScope(p: LadderPermission, granted: ScopeType, scope: ScopeType): boolean {
  return granted === scope || (!allowsScope(p, scope) && granted === nearestWiderScope(p, scope));
}

/**
 * Reads a group's grants. Choice groups are counted. Ladder groups read as
 * the highest complete level plus extra keys above it («درجة + إضافات»),
 * under one scope; keys refusing that scope may sit at their nearest wider
 * scope (explicit grants). Anything else is «مخصّص». Extras never count.
 */
export function readGroupState(group: PermissionGroup, assigned: ReadonlyMap<number, ScopeType>): GroupState {
  if (isChoiceGroup(group)) {
    return { kind: 'choices', granted: group.all.filter(p => assigned.has(p.id)), total: group.all.length };
  }
  const ladder = ladderPermissions(group);
  const granted = ladder.filter(p => assigned.has(p.id));
  if (granted.length === 0) return { kind: 'level', level: 0, scope: null, plus: [], exceptions: [] };
  const grantedScopes = new Set(granted.map(p => assigned.get(p.id)!));
  const candidates = [...SCOPE_ORDER].reverse().filter(s => grantedScopes.has(s));
  for (const scope of candidates) {
    if (!granted.every(p => fitsScope(p, assigned.get(p.id)!, scope))) continue;
    let level: LadderLevel = 0;
    for (const l of availableLevelsForScope(group, scope)) {
      const full = permissionsUpTo(group, l).filter(p => allowsScope(p, scope)).every(p => assigned.has(p.id));
      if (!full) break;
      level = l;
    }
    if (level === 0) continue;
    const plus = granted.filter(p => (getActionLevel(p.action) ?? 0) > level);
    const exceptions = granted.filter(p => !allowsScope(p, scope));
    return { kind: 'level', level, scope, plus, exceptions };
  }
  return { kind: 'custom' };
}

/**
 * Applies a level to a ladder group. Keys up to the level that accept the
 * scope are granted with it; other ladder keys are removed. A refused key
 * keeps an explicit grant at its nearest wider scope, otherwise it is skipped
 * (decision 3). Extras keep their grant and follow the scope when they can.
 */
export function applyGroupLevel(
  group: PermissionGroup,
  assigned: ReadonlyMap<number, ScopeType>,
  level: LadderLevel,
  scope: ScopeType,
): { assigned: Map<number, ScopeType>; skipped: LadderPermission[] } {
  const next = new Map(assigned);
  const wanted = new Set(permissionsUpTo(group, level).map(p => p.id));
  const skipped: LadderPermission[] = [];
  for (const p of ladderPermissions(group)) {
    const previous = next.get(p.id);
    next.delete(p.id);
    if (!wanted.has(p.id)) continue;
    if (allowsScope(p, scope)) next.set(p.id, scope);
    else if (previous && previous === nearestWiderScope(p, scope)) next.set(p.id, previous);
    else skipped.push(p);
  }
  for (const p of group.extras) {
    if (next.has(p.id) && allowsScope(p, scope)) next.set(p.id, scope);
  }
  return { assigned: next, skipped };
}

/** Keys up to the group's level that refuse its scope and were not granted explicitly. */
export function scopeExcludedPermissions(
  group: PermissionGroup,
  state: GroupState,
  assigned: ReadonlyMap<number, ScopeType>,
): LadderPermission[] {
  if (state.kind !== 'level' || state.level === 0 || !state.scope) return [];
  const scope = state.scope;
  return permissionsUpTo(group, state.level).filter(p => !allowsScope(p, scope) && !assigned.has(p.id));
}

/** Scopes at least one ladder key of the group accepts, widest first. */
export function groupScopeOptions(group: PermissionGroup): ScopeType[] {
  const keys = group.all;
  return SCOPE_ORDER.filter(s => keys.some(p => allowsScope(p, s)));
}

/** The default scope if the group accepts it, otherwise its narrowest accepted scope. */
export function pickGroupScope(group: PermissionGroup, preferred: ScopeType): ScopeType {
  const options = groupScopeOptions(group);
  if (options.includes(preferred)) return preferred;
  const narrowerFirst = [...SCOPE_ORDER].reverse();
  return narrowerFirst.find(s => options.includes(s)) ?? preferred;
}

export function scopeRank(scope: ScopeType): number {
  return SCOPE_ORDER.length - SCOPE_ORDER.indexOf(scope);
}

/**
 * The module's main group: only the sub_module named like the module (e.g.
 * clients/clients). Modules without one have no main group, so nothing is
 * compared against a menu-visibility or catalog group by accident.
 */
export function mainGroupOf(groups: PermissionGroup[], module: string): PermissionGroup | undefined {
  return groups.find(g => g.module === module && g.subModule === module);
}

const FIELD_LOOKUP_ACTION = /^(lookup|task_lookup|manager_lookup)$|_lookup$/;

/**
 * A group whose ladder keys only feed pickers inside forms («قراءة … داخل
 * الحقول»). It stands on its own: it needs no main group, and a wider scope
 * than the main group is normal for it.
 */
export function isFieldLookupGroup(group: PermissionGroup): boolean {
  const ladder = ladderPermissions(group);
  return ladder.length > 0 && ladder.every(p => FIELD_LOOKUP_ACTION.test(p.action));
}

export type ProfileWarning =
  | { kind: 'scope_excluded'; group: PermissionGroup; scope: ScopeType; permissions: LadderPermission[] }
  | { kind: 'without_main'; group: PermissionGroup; main: PermissionGroup }
  | { kind: 'wider_than_main'; group: PermissionGroup; main: PermissionGroup; scope: ScopeType; mainScope: ScopeType }
  | { kind: 'custom'; groups: PermissionGroup[] };

/** Warnings shown under «ملامح الدور». */
export function buildProfileWarnings(groups: PermissionGroup[], assigned: ReadonlyMap<number, ScopeType>): ProfileWarning[] {
  const states = new Map(groups.map(g => [g.id, readGroupState(g, assigned)]));
  const warnings: ProfileWarning[] = [];
  const custom: PermissionGroup[] = [];
  for (const g of groups) {
    const state = states.get(g.id)!;
    if (state.kind === 'custom') {
      custom.push(g);
      continue;
    }
    if (state.kind === 'choices') continue;
    const excluded = scopeExcludedPermissions(g, state, assigned);
    if (excluded.length && state.scope) {
      warnings.push({ kind: 'scope_excluded', group: g, scope: state.scope, permissions: excluded });
    }
    if (state.level === 0 || isFieldLookupGroup(g)) continue;
    const main = mainGroupOf(groups, g.module);
    if (!main || main.id === g.id) continue;
    const mainState = states.get(main.id)!;
    if (mainState.kind === 'level' && mainState.level === 0) {
      warnings.push({ kind: 'without_main', group: g, main });
    } else if (
      mainState.kind === 'level' && mainState.scope && state.scope
      && scopeRank(state.scope) > scopeRank(mainState.scope)
    ) {
      warnings.push({ kind: 'wider_than_main', group: g, main, scope: state.scope, mainScope: mainState.scope });
    }
  }
  if (custom.length) warnings.push({ kind: 'custom', groups: custom });
  return warnings;
}
