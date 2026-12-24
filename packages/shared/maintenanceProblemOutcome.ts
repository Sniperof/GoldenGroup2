export type DerivedOutcome =
  | 'fully_resolved'
  | 'partially_resolved'
  | 'all_deferred'
  | 'partially_unresolvable'
  | 'fully_unresolvable'
  | 'all_cancelled'
  | 'mixed'
  | 'no_problems';

export interface OutcomeBreakdown {
  outcome: DerivedOutcome;
  counts: Record<string, number>;
  total: number;
}

export function classifyMaintenanceOutcome(counts: Record<string, number>, total: number): DerivedOutcome {
  if (total === 0) return 'no_problems';
  const resolved = counts['resolved'] ?? 0;
  const deferred = counts['deferred'] ?? 0;
  const unresolvable = counts['unresolvable_field'] ?? 0;
  const cancelled = counts['cancelled'] ?? 0;

  if (resolved === total) return 'fully_resolved';
  if (unresolvable === total) return 'fully_unresolvable';
  if (cancelled === total) return 'all_cancelled';
  if (deferred === total) return 'all_deferred';

  if (resolved > 0 && deferred > 0 && unresolvable === 0) return 'partially_resolved';
  if (unresolvable > 0) return 'partially_unresolvable';

  return 'mixed';
}

const CLOSED_FAULT_STATUSES = ['resolved', 'resolved_at_intake', 'cancelled'];

/** Faults still waiting for work. While any remains, a maintenance may not be approved as done. */
export function countOpenFaults(counts: Record<string, number>): number {
  return Object.entries(counts).reduce((sum, [status, n]) => sum + (CLOSED_FAULT_STATUSES.includes(status) ? 0 : n), 0);
}

export function summarizeMaintenanceProblems(problems: readonly { status: string }[]): OutcomeBreakdown {
  const counts: Record<string, number> = {};
  for (const problem of problems) counts[problem.status] = (counts[problem.status] ?? 0) + 1;
  return { outcome: classifyMaintenanceOutcome(counts, problems.length), counts, total: problems.length };
}
