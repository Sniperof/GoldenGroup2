// DEC-035 D1: the one rule that turns a saved route_assignments.station_order
// into the team's station order for the day. Used by the planner screen
// (route-assignment.md §4.4) and by every server reader that orders by station,
// so the list the telemarketer works matches the order the planner saved.
//
//   1. stations of the saved order that are in the scope, in that order
//      (each once);
//   2. then any scope station missing from it, in composition order
//      (route stations, then extra zones).
//
// No saved order → the composition order itself.
export function normalizeStationOrder(order: readonly number[] | null | undefined, finalZoneIds: readonly number[]): number[] {
    const validIds = new Set(finalZoneIds);
    const normalized: number[] = [];
    const seen = new Set<number>();
    for (const raw of order ?? []) {
        const id = Number(raw);
        if (validIds.has(id) && !seen.has(id)) {
            normalized.push(id);
            seen.add(id);
        }
    }
    for (const id of finalZoneIds) {
        if (!seen.has(id)) {
            normalized.push(id);
            seen.add(id);
        }
    }
    return normalized;
}
