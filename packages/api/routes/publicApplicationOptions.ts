import { Router } from 'express';
import pool from '../db.js';

// GET /api/public/application-options
// The reference lists a job applicant picks from before POST /api/public/applications.
// Public (the applicant has no account), so it exposes only these fixed categories,
// active rows only, and only the value and its order — never ids, metadata or
// linked roles. The values are the same ones the CRM forms and vacancies use, so
// the mobile app must submit them unchanged.

const router = Router();

export const APPLICATION_OPTION_CATEGORIES = {
  genders: 'gender',
  maritalStatuses: 'marital_status',
  certificates: 'certificate',
  foreignLanguages: 'foreign_language',
} as const;

const MAJOR_PREFIX = 'major:';

export interface ApplicationOptionRow {
  category: string;
  value: string;
}

export interface ApplicationOptions {
  genders: string[];
  maritalStatuses: string[];
  certificates: string[];
  majorsByCertificate: Record<string, string[]>;
  foreignLanguages: string[];
}

/** Rows must arrive ordered by display_order. Majors are kept only under a listed certificate. */
export function buildApplicationOptions(rows: ApplicationOptionRow[]): ApplicationOptions {
  const byCategory = new Map<string, string[]>();
  for (const row of rows) {
    const list = byCategory.get(row.category) ?? [];
    if (!list.includes(row.value)) list.push(row.value);
    byCategory.set(row.category, list);
  }
  const pick = (category: string) => byCategory.get(category) ?? [];

  const certificates = pick(APPLICATION_OPTION_CATEGORIES.certificates);
  const majorsByCertificate: Record<string, string[]> = {};
  for (const certificate of certificates) {
    majorsByCertificate[certificate] = pick(MAJOR_PREFIX + certificate);
  }

  return {
    genders: pick(APPLICATION_OPTION_CATEGORIES.genders),
    maritalStatuses: pick(APPLICATION_OPTION_CATEGORIES.maritalStatuses),
    certificates,
    majorsByCertificate,
    foreignLanguages: pick(APPLICATION_OPTION_CATEGORIES.foreignLanguages),
  };
}

/**
 * @swagger
 * /api/public/application-options:
 *   get:
 *     tags: [Public → Recruitment]
 *     summary: Reference lists for the public job-application form
 *     description: >
 *       Active values only, in display order. Submit the selected values unchanged in
 *       applicant.gender, applicant.maritalStatus, applicant.academicQualification,
 *       applicant.specialization and applicant.foreignLanguages.
 *     responses:
 *       200:
 *         description: Option lists
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 genders: { type: array, items: { type: string } }
 *                 maritalStatuses: { type: array, items: { type: string } }
 *                 certificates: { type: array, items: { type: string } }
 *                 majorsByCertificate:
 *                   type: object
 *                   additionalProperties: { type: array, items: { type: string } }
 *                 foreignLanguages: { type: array, items: { type: string } }
 */
router.get('/', async (_req, res, next) => {
  try {
    const { rows } = await pool.query<ApplicationOptionRow>(
      `SELECT category, value
         FROM system_lists
        WHERE is_active = TRUE
          AND (category = ANY($1::text[]) OR category LIKE $2)
        ORDER BY category ASC, display_order ASC, id ASC`,
      [Object.values(APPLICATION_OPTION_CATEGORIES), MAJOR_PREFIX + '%'],
    );
    res.set('Cache-Control', 'public, max-age=300');
    res.json(buildApplicationOptions(rows));
  } catch (err) {
    next(err);
  }
});

export default router;
