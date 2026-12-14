// DEC-035 D3: the «محطات النطاق» filter follows the route, not the alphabet.
//   • Options come in the list's station order (the planner's saved order, D1).
//   • The number counts only stations that have cards in the list: 1, 2, 3…
//     So it says where the station falls among this list's stations, not its
//     place in the whole route of the day.
//   • A station with cards but outside the day's scope comes last, unnumbered:
//     «خارج النطاق — الاسم».

export interface StationCard {
    stationId: number | null | undefined;
    label: string | null | undefined;
}

export interface StationFilterOption {
    value: string;
    label: string;
}

export function buildStationFilterOptions(
    cards: Iterable<StationCard>,
    stationOrder: readonly number[] | null | undefined,
): StationFilterOption[] {
    const labels = new Map<number, string>();
    for (const card of cards) {
        if (card.stationId == null) continue;
        const id = Number(card.stationId);
        if (!labels.has(id)) labels.set(id, card.label || String(id));
    }

    const order = stationOrder ?? [];
    const inScope = new Set(order);
    const options: StationFilterOption[] = [];
    let number = 0;
    for (const id of order) {
        const label = labels.get(id);
        if (label === undefined) continue;
        number += 1;
        options.push({ value: String(id), label: `محطة ${number} — ${label}` });
    }

    const outside = Array.from(labels.entries())
        .filter(([id]) => !inScope.has(id))
        .sort((a, b) => a[1].localeCompare(b[1], 'ar'));
    for (const [id, label] of outside) {
        options.push({ value: String(id), label: `خارج النطاق — ${label}` });
    }
    return options;
}
