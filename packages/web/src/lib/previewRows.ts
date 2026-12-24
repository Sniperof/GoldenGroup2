// The short form of a long record table: what still needs work first, then the
// newest, cut to a few rows until the person asks for all of them.
export const PREVIEW_ROWS = 5;

export function previewRows<T extends { id: number | string }>(rows: T[], needsWork: (row: T) => boolean, showAll: boolean): T[] {
  const sorted = [...rows].sort((a, b) => (
    Number(needsWork(b)) - Number(needsWork(a)) || Number(b.id) - Number(a.id)
  ));
  return showAll ? sorted : sorted.slice(0, PREVIEW_ROWS);
}
