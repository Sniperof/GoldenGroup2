// Validation of a day schedule payload against the team types catalog
// (DEC-026 D3/D4). Pure: the route loads employees, branch types and the
// stored row, this decides.

import { TEAM_KEY_PATTERN, teamIdentity, type ScheduledTeam, type TeamTypeCatalog } from './daySchedule.js';

export interface ScheduleEmployeeInfo {
  id: number;
  name: string | null;
  status: string;
  branchId: number | null;
  roleId: number | null;
  canAppearInSchedule: boolean;
}

export type ScheduleValidationResult = { ok: true } | { ok: false; error: string; teamIndex?: number };

export class SchedulePayloadError extends Error {}

function fail(error: string): ScheduleValidationResult {
  return { ok: false, error };
}

/**
 * Parse the request body into own teams. Entries are `{ key?, teamType, members }`
 * or `{ key, locked: true }` placeholders (skipped). A missing key, or one
 * `isKnownKey` rejects (a key the stored day does not hold), is filled by
 * `assignKey` (a fresh, never-used `team_N`).
 */
export function parseScheduleTeams(
  body: unknown,
  assignKey: () => string,
  isKnownKey: (key: string) => boolean = () => true,
): ScheduledTeam[] {
  const raw = (body as any)?.teams;
  if (!Array.isArray(raw)) throw new SchedulePayloadError('صيغة جدول الفرق غير صحيحة');
  const teams: ScheduledTeam[] = [];
  const keys = new Set<string>();
  raw.forEach((entry: any, index: number) => {
    const position = index + 1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new SchedulePayloadError(`الفريق ${position} بصيغة غير صحيحة`);
    }
    if (entry.locked === true) return;
    if (typeof entry.teamType !== 'string' || !entry.teamType) {
      throw new SchedulePayloadError(`الفريق ${position} بلا نوع`);
    }
    let key = typeof entry.key === 'string' ? entry.key : '';
    if (key && !TEAM_KEY_PATTERN.test(key)) throw new SchedulePayloadError(`مفتاح الفريق ${position} غير صالح`);
    if (!key || !isKnownKey(key)) key = assignKey();
    if (keys.has(key)) throw new SchedulePayloadError(`مفتاح الفريق ${key} مكرر`);
    keys.add(key);

    const members: Record<string, number[]> = {};
    const rawMembers = entry.members ?? {};
    if (typeof rawMembers !== 'object' || Array.isArray(rawMembers)) {
      throw new SchedulePayloadError(`أعضاء الفريق ${position} بصيغة غير صحيحة`);
    }
    for (const [slotKey, ids] of Object.entries(rawMembers)) {
      if (!Array.isArray(ids)) throw new SchedulePayloadError(`خانة ${slotKey} في الفريق ${position} يجب أن تكون قائمة`);
      const list: number[] = [];
      for (const id of ids) {
        if (!Number.isInteger(id) || (id as number) <= 0) {
          throw new SchedulePayloadError(`معرف موظف غير صالح في الفريق ${position}`);
        }
        if (!list.includes(id as number)) list.push(id as number);
      }
      if (list.length > 0) members[slotKey] = list;
    }
    teams.push({ key, teamType: entry.teamType, members });
  });
  return teams;
}

export function validateScheduledTeams(params: {
  teams: ScheduledTeam[];
  catalog: TeamTypeCatalog;
  /** Types enabled for the acting branch (D2). */
  branchTeamTypes: Set<string>;
  /** Stored type per key: a stored team keeps a type the branch later disabled. */
  storedTypeByKey: Map<string, string>;
  employees: Map<number, ScheduleEmployeeInfo>;
  branchId: number;
  /**
   * Employees allowed in more than one team of the day, as checked by
   * planTeamMoves: a move after the plan ended (DEC-028) or a caller serving
   * several teams (DEC-029). Never twice in the same team.
   */
  repeatableEmployeeIds?: Set<number>;
  /**
   * The stored teams of the day. A stored team the save leaves unchanged is
   * not re-validated, and in a changed team only members new to their slot are
   * checked: rules that changed since the team was saved (an employee
   * deactivated or moved, a role or permission edited, a type's slots edited)
   * must not block every later save of the day, since a frozen or closed team
   * can be neither fixed nor deleted. Duplicates are always checked.
   */
  storedTeams?: ScheduledTeam[];
}): ScheduleValidationResult {
  const { teams, catalog, branchTeamTypes, storedTypeByKey, employees, branchId } = params;
  const repeatable = params.repeatableEmployeeIds ?? new Set<number>();
  const placedIn = new Map<number, { teamKey: string; label: string }>();
  const storedByKey = new Map((params.storedTeams ?? []).map(team => [team.key, team]));

  // The duplicate message when `id` is already placed (and may not repeat), else null.
  const place = (id: number, teamKey: string, label: string): string | null => {
    const previous = placedIn.get(id);
    if (previous && (previous.teamKey === teamKey || !repeatable.has(id))) {
      return `لا يمكن تكرار الموظف #${id} في أكثر من خانة (${previous.label} و ${label})`;
    }
    placedIn.set(id, { teamKey, label });
    return null;
  };

  for (const [index, team] of teams.entries()) {
    const position = `الفريق ${index + 1}`;
    const failAt = (error: string): ScheduleValidationResult => ({ ok: false, error, teamIndex: index });
    const type = catalog.get(team.teamType);
    const stored = storedByKey.get(team.key);
    const unchanged = stored != null && teamIdentity(stored, team.key) === teamIdentity(team, team.key);

    if (unchanged) {
      for (const [slotKey, ids] of Object.entries(team.members)) {
        const slotLabel = type?.slots.find(slot => slot.slotKey === slotKey)?.label ?? slotKey;
        for (const id of ids) {
          const duplicate = place(id, team.key, `${position} (${slotLabel})`);
          if (duplicate) return failAt(duplicate);
        }
      }
      continue;
    }

    if (!type) return failAt(`${position}: نوع الفريق غير موجود`);
    const keepsStoredType = storedTypeByKey.get(team.key) === team.teamType;
    if (!keepsStoredType && (!type.isActive || !branchTeamTypes.has(type.key))) {
      return failAt(`${position}: نوع «${type.name}» غير مفعّل لهذا الفرع`);
    }

    const slotByKey = new Map(type.slots.map(slot => [slot.slotKey, slot]));
    for (const slotKey of Object.keys(team.members)) {
      if (!slotByKey.has(slotKey)) return failAt(`${position}: خانة غير معروفة في نوع «${type.name}»`);
    }

    for (const slot of type.slots) {
      const ids = team.members[slot.slotKey] ?? [];
      if (ids.length < slot.minMembers) {
        return failAt(slot.minMembers === 1
          ? `${position} يجب أن يضم ${slot.label}`
          : `${position}: خانة ${slot.label} تحتاج ${slot.minMembers} أشخاص على الأقل`);
      }
      if (slot.maxMembers != null && ids.length > slot.maxMembers) {
        return failAt(`${position}: خانة ${slot.label} تقبل ${slot.maxMembers} أشخاص كحد أقصى`);
      }

      const keptInSlot = new Set(stored?.teamType === team.teamType ? stored.members[slot.slotKey] ?? [] : []);
      for (const id of ids) {
        const duplicate = place(id, team.key, `${position} (${slot.label})`);
        if (duplicate) return failAt(duplicate);
        if (keptInSlot.has(id)) continue;

        const employee = employees.get(id);
        if (!employee) return failAt(`الموظف #${id} غير موجود`);
        const who = employee.name ? `${employee.name} (#${id})` : `#${id}`;
        if (employee.status !== 'active') return failAt(`الموظف ${who} غير نشط ولا يمكن حفظه في جدول الفرق`);
        if (!employee.canAppearInSchedule) return failAt(`الموظف ${who} لا يملك صلاحية الظهور في جدولة الفرق`);
        if (Number(employee.branchId) !== Number(branchId)) return failAt(`الموظف ${who} لا يتبع الفرع الحالي`);
        if (employee.roleId == null || !slot.roleIds.includes(employee.roleId)) {
          return failAt(`دور الموظف ${who} لا يناسب خانة ${slot.label}`);
        }
      }
    }
  }

  return { ok: true };
}
