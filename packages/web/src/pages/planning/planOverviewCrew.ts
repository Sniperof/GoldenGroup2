import type { TeamTypeDef } from '@golden-crm/shared';

/** One field slot of a team card, with the people the day's schedule put in it. */
export type CrewSlot<P> = { slotKey: string; label: string; isLead: boolean; people: P[] };

/**
 * A plan-overview team card's crew from the team type's slots (DEC-026), the
 * way TeamView shows a visit's team: lead first, then the other field slots,
 * each under its own name; callers stay off the card. A team whose type is not
 * in the catalog shows its lead only.
 */
export function buildCrew<P>(
  team: { members: Record<string, number[]>; leadEmployeeId?: number | null },
  type: Pick<TeamTypeDef, 'slots'> | undefined,
  personById: (id: number) => P | null | undefined,
): CrewSlot<P>[] {
  const peopleOf = (ids: number[]): P[] => {
    const found: P[] = [];
    for (const id of ids) {
      const p = personById(id);
      if (p != null) found.push(p);
    }
    return found;
  };
  const lead = team.leadEmployeeId != null ? peopleOf([team.leadEmployeeId]) : [];
  if (!type) {
    return lead.length > 0 ? [{ slotKey: 'lead', label: 'رئيس الفريق', isLead: true, people: lead }] : [];
  }
  return [...type.slots]
    .filter(slot => slot.slotFunction !== 'caller')
    .sort((a, b) => Number(b.slotFunction === 'lead') - Number(a.slotFunction === 'lead'))
    .map(slot => {
      const isLead = slot.slotFunction === 'lead';
      const ids = team.members[slot.slotKey] ?? [];
      const people = ids.length === 0 && isLead ? lead : peopleOf(ids);
      return { slotKey: slot.slotKey, label: slot.label, isLead, people };
    })
    .filter(slot => slot.people.length > 0);
}
