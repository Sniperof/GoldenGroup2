export interface BranchMember {
  /** Primary branch. */
  branchId?: number | null;
  /** Every active branch, the primary one included. */
  branchIds?: number[];
}

/** The branch fields of a picker row, whichever casing the endpoint used. */
export function branchMembership(row: any): { branchId: number | null; branchIds: number[] } {
  return {
    branchId: row.branch_id ?? row.branchId ?? null,
    branchIds: (row.branch_ids ?? row.branchIds ?? []).map(Number),
  };
}

/** May this person be picked in the branch? Someone without any branch may be picked anywhere. */
export function worksInBranch(member: BranchMember, branchId: number): boolean {
  return member.branchId == null
    || Number(member.branchId) === branchId
    || (member.branchIds ?? []).includes(branchId);
}
