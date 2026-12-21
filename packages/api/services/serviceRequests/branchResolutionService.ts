// ============================================================
// serviceRequests/branchResolutionService.ts
// ============================================================
// Resolves external service-request geography to a single branch when the
// branch coverage model can do so unambiguously.
// ============================================================

import type { Pool, PoolClient } from 'pg';
import pool from '../../db.js';

export type BranchResolutionStatus = 'resolved' | 'ambiguous' | 'no_coverage' | 'missing_geo';

export interface BranchResolutionCandidate {
  branchId: number;
  branchName: string;
  /** The branch's coverage contains the whole place (the place or one of its parents). */
  containsPlace?: boolean;
  /** Level of the deepest coverage unit that contains the place (null when none does). */
  coverageLevel?: number | null;
}

export interface BranchResolutionOptions {
  /**
   * The acting employee's branch. When the nearest coverage still leaves more
   * than one branch, this branch takes the request if it is one of them.
   */
  preferBranchId?: number | null;
}

export interface BranchResolutionResult {
  status: BranchResolutionStatus;
  branchId: number | null;
  geoUnitId: number | null;
  reason: string;
  candidates: BranchResolutionCandidate[];
}

/**
 * Picks the branch for a place among every branch whose coverage touches it
 * (2026-12-21): a branch covering the whole place beats one covering only a
 * part of it; among those, the deepest coverage wins (a branch covering the
 * sub-district beats one covering the governorate). A tie left after that goes
 * to the acting employee's branch when it is among the tied ones. Every
 * touching branch stays in `candidates` for callers that list or validate them.
 */
export function pickNearestBranch(
  rows: BranchResolutionCandidate[],
  preferBranchId?: number | null,
): { branchId: number | null; by: 'single' | 'nearest' | 'employee_branch' | null } {
  if (rows.length === 0) return { branchId: null, by: null };
  if (rows.length === 1) return { branchId: Number(rows[0].branchId), by: 'single' };
  const containing = rows.filter(r => r.containsPlace === true);
  let tied: BranchResolutionCandidate[];
  if (containing.length > 0) {
    const deepest = Math.max(...containing.map(r => Number(r.coverageLevel ?? 0)));
    tied = containing.filter(r => Number(r.coverageLevel ?? 0) === deepest);
  } else {
    tied = rows;
  }
  if (tied.length === 1) return { branchId: Number(tied[0].branchId), by: 'nearest' };
  const preferred = Number(preferBranchId);
  if (Number.isInteger(preferred) && preferred > 0 && tied.some(r => Number(r.branchId) === preferred)) {
    return { branchId: preferred, by: 'employee_branch' };
  }
  return { branchId: null, by: null };
}

export async function resolveBranchForServiceGeoUnit(
  geoUnitId: number | null | undefined,
  db: Pool | PoolClient = pool,
  options: BranchResolutionOptions = {},
): Promise<BranchResolutionResult> {
  if (!Number.isInteger(geoUnitId) || Number(geoUnitId) <= 0) {
    return {
      status: 'missing_geo',
      branchId: null,
      geoUnitId: null,
      reason: 'No valid geo unit was supplied with the request.',
      candidates: [],
    };
  }

  const resolvedGeoUnitId = Number(geoUnitId);
  const { rows } = await db.query<BranchResolutionCandidate>(
    `
    WITH RECURSIVE
      selected AS (
        SELECT id, parent_id
          FROM public.geo_units
         WHERE id = $1
      ),
      ancestors AS (
        SELECT id, parent_id FROM selected
        UNION ALL
        SELECT g.id, g.parent_id
          FROM public.geo_units g
          JOIN ancestors a ON a.parent_id = g.id
      ),
      descendants AS (
        SELECT id, parent_id FROM selected
        UNION ALL
        SELECT g.id, g.parent_id
          FROM public.geo_units g
          JOIN descendants d ON g.parent_id = d.id
      ),
      explicit_coverage AS (
        SELECT b.id AS branch_id,
               b.name AS branch_name,
               bgc.geo_unit_id AS coverage_geo_id
          FROM public.branches b
          JOIN public.branch_geo_coverage bgc ON bgc.branch_id = b.id
         WHERE b.status = 'active'
      ),
      fallback_coverage AS (
        SELECT b.id AS branch_id,
               b.name AS branch_name,
               b.location_geo_id AS coverage_geo_id
          FROM public.branches b
         WHERE b.status = 'active'
           AND b.location_geo_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM public.branch_geo_coverage bgc WHERE bgc.branch_id = b.id
           )
      ),
      branch_coverage AS (
        SELECT * FROM explicit_coverage
        UNION ALL
        SELECT * FROM fallback_coverage
      )
    SELECT bc.branch_id AS "branchId",
           MIN(bc.branch_name) AS "branchName",
           BOOL_OR(bc.coverage_geo_id IN (SELECT id FROM ancestors)) AS "containsPlace",
           MAX(g.level) FILTER (WHERE bc.coverage_geo_id IN (SELECT id FROM ancestors)) AS "coverageLevel"
      FROM branch_coverage bc
      LEFT JOIN public.geo_units g ON g.id = bc.coverage_geo_id
     WHERE bc.coverage_geo_id IN (SELECT id FROM ancestors)
        OR bc.coverage_geo_id IN (SELECT id FROM descendants)
     GROUP BY bc.branch_id
     ORDER BY bc.branch_id ASC
    `,
    [resolvedGeoUnitId],
  );

  if (rows.length === 0) {
    return {
      status: 'no_coverage',
      branchId: null,
      geoUnitId: resolvedGeoUnitId,
      reason: 'No active branch coverage matched the request geography.',
      candidates: [],
    };
  }

  const picked = pickNearestBranch(rows, options.preferBranchId);
  if (picked.branchId == null) {
    return {
      status: 'ambiguous',
      branchId: null,
      geoUnitId: resolvedGeoUnitId,
      reason: 'More than one active branch matched the request geography at the same depth.',
      candidates: rows,
    };
  }

  return {
    status: 'resolved',
    branchId: picked.branchId,
    geoUnitId: resolvedGeoUnitId,
    reason: picked.by === 'nearest'
      ? 'Resolved to the branch with the nearest geographic coverage.'
      : picked.by === 'employee_branch'
        ? "Resolved to the acting employee's branch among equally near coverages."
        : 'Resolved from branch geographic coverage.',
    candidates: rows,
  };
}

export function maintenanceAddress(address?: Record<string, unknown> | null) {
  const geoId = [address?.geo_unit_id, address?.geoUnitId, address?.neighborhoodId,
    address?.subdistrictId, address?.regionId, address?.governorateId, address?.governorate]
    .map(Number).find(n => Number.isSafeInteger(n) && n > 0) ?? null;
  const detail = [address?.detailed_address, address?.detailedAddress, address?.address_text, address?.text]
    .find(v => typeof v === 'string' && v.trim());
  return { geoId, detail: String(detail ?? '').trim() };
}
