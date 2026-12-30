import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import { appRouter } from './trpc/router.js';
import { setupSwagger } from './swagger.js';
import { createContext } from './trpc/init.js';
import {
  NODE_ENV,
  PORT,
  CORS_ORIGINS,
  TRUST_PROXY,
  APP_RATE_LIMIT_ENABLED,
  APP_RATE_OTP_SEND,
  APP_RATE_OTP_SEND_WINDOW_S,
  APP_RATE_OTP_VERIFY,
  APP_RATE_OTP_VERIFY_WINDOW_S,
  APP_RATE_MUTATION,
  APP_RATE_MUTATION_WINDOW_S,
  APP_RATE_INTAKE,
  APP_RATE_INTAKE_WINDOW_S,
  APP_RATE_UPLOAD,
  APP_RATE_UPLOAD_WINDOW_S,
  APP_RATE_READ,
  APP_RATE_READ_WINDOW_S,
  APP_RATE_NOTIF_WRITE,
  APP_RATE_NOTIF_WRITE_WINDOW_S,
} from './config/env.js';
import { rateLimit } from './middleware/rateLimit.js';
import { UPLOADS_DIR } from './storage/uploader.js';
import { requireAuth } from './middleware/auth.js';
import { requireNotHQOnly } from './middleware/permission.js';
import { apiErrorHandler } from './middleware/apiErrorHandler.js';
import { requestLogMiddleware } from './middleware/requestLog.js';
import { serverErrorBodyMiddleware } from './middleware/serverErrorBody.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

import geoUnitsRouter from './routes/geoUnits.js';
import branchesRouter from './routes/branches.js';
import employeesRouter from './routes/employees.js';
import clientsRouter from './routes/clients.js';
import candidatesRouter from './routes/candidates.js';
import referralSheetsRouter from './routes/referralSheets.js';
import routesRouter from './routes/routes.js';
import contractsRouter from './routes/contracts.js';
import contractDocumentsRouter from './routes/contractDocuments.js';
import serviceAgreementsRouter from './routes/serviceAgreements.js';
import duesRouter from './routes/dues.js';
import deviceModelsRouter from './routes/deviceModels.js';
import installedDevicesRouter from './routes/installedDevices.js';
import periodicTrackingRouter from './routes/periodicTracking.js';
import sparePartsRouter from './routes/spareParts.js';
import maintenanceRequestsRouter from './routes/maintenanceRequests.js';
import emergencyTicketsRouter from './routes/emergencyTickets.js';
import serviceRequestsRouter from './routes/serviceRequests.js';
import schedulesRouter from './routes/schedules.js';
import routeAssignmentsRouter from './routes/routeAssignments.js';
import planningRouter from './routes/planning.js';
import zoneStudyRouter from './routes/zoneStudy.js';
import zoneMapStudyRouter from './routes/zoneMapStudy.js';
import telemarketingRouter from './routes/telemarketing.js';
import vacanciesRouter from './routes/vacancies.js';
import publicVacanciesRouter from './routes/publicVacancies.js';
import publicApplicationsRouter from './routes/publicApplications.js';
import adminApplicationsRouter from './routes/adminApplications.js';
import interviewsRouter from './routes/interviews.js';
import trainingCoursesRouter from './routes/trainingCourses.js';
import publicAreasRouter from './routes/publicAreas.js';
import publicApplicationOptionsRouter from './routes/publicApplicationOptions.js';
import authRouter from './routes/auth.js';
import appOtpRouter from './routes/appOtp.js';
import appAccountRouter from './routes/appAccount.js';
import appAuthRouter from './routes/appAuth.js';
import appServiceRequestsRouter from './routes/appServiceRequests.js';
import appDeviceCatalogRouter from './routes/appDeviceCatalog.js';
import appBranchCatalogRouter from './routes/appBranchCatalog.js';
import appDeviceRequestPurposeCatalogRouter from './routes/appDeviceRequestPurposeCatalog.js';
import appDevicesRouter from './routes/appDevices.js';
import appVisitsRouter from './routes/appVisits.js';
import appHomeRouter from './routes/appHome.js';
import appNotificationsRouter from './routes/appNotifications.js';
import appHomeBannersRouter from './routes/appHomeBanners.js';
import adminAppNotificationsRouter from './routes/adminAppNotifications.js';
import appContactLinksRouter from './routes/appContactLinks.js';
import appComplaintsRouter from './routes/appComplaints.js';
import complaintsRouter from './routes/complaints.js';
import mediaRouter from './routes/media.js';
import mediaServeRouter from './routes/mediaServe.js';
import publicAccountDeletionRouter from './routes/publicAccountDeletion.js';
import adminAccountRequestsRouter from './routes/adminAccountRequests.js';
import adminAppAccountsRouter from './routes/adminAppAccounts.js';
import systemListsRouter from './routes/systemLists.js';
import uploadRouter from './routes/upload.js';
import rolesRouter from './routes/roles.js';
import departmentsRouter from './routes/departments.js';
import openTasksRouter from './routes/openTasks.js';
import workScopesRouter from './routes/workScopes.js';
import teamTypesRouter from './routes/teamTypes.js';
import fieldVisitsRouter from './routes/fieldVisits.js';
import customerCallsRouter from './routes/customerCalls.js';
import customerPreOffersRouter from './routes/customerPreOffers.js';
import taskTypeConfigRouter from './routes/taskTypeConfig.js';
import emergencyActionTypesRouter from './routes/emergencyActionTypes.js';
import emergencyResultRouter from './routes/emergencyResult.js';
import deviceWarrantiesRouter from './routes/deviceWarranties.js';
import devicePossessionRouter from './routes/devicePossession.js';
import devicePartsRouter from './routes/deviceParts.js';
import systemSettingsRouter from './routes/systemSettings.js';
import { exchangeRatesRouter, fxDifferencesRouter } from './routes/exchangeRates.js';
import uncoveredReceivablesRouter from './routes/uncoveredReceivables.js';
import giftsRouter from './routes/gifts.js';
import reportsRouter from './routes/reports.js';
import dashboardLayoutRouter from './routes/dashboardLayout.js';
import { auditContextMiddleware, REQUEST_ID_HEADER } from './auditContext.js';
import { logger } from './logger.js';
import { installConsoleBridge } from './consoleBridge.js';

// Existing console.* calls go through the structured logger and so carry the
// request id and actor. LOG_CONSOLE_BRIDGE=0 turns this off (raw console).
if (process.env.LOG_CONSOLE_BRIDGE !== '0') installConsoleBridge(logger);

const app = express();
// Restrict origins when CORS_ORIGINS is set in the environment.
// Falls back to open cors() if unset, preserving current dev behaviour.
// The request id header is exposed so a cross-origin client can show it.
app.use(cors({
  ...(CORS_ORIGINS.length ? { origin: CORS_ORIGINS } : {}),
  exposedHeaders: [REQUEST_ID_HEADER],
}));
// `req.ip` feeds the public rate limits. Behind a reverse proxy this must be
// set (TRUST_PROXY=1) or every caller resolves to the proxy address and the
// per-IP windows become one shared bucket for the whole internet.
app.set('trust proxy', TRUST_PROXY);
if (NODE_ENV === 'production' && TRUST_PROXY === false) {
  console.warn(
    '[boot] TRUST_PROXY is unset. If the API sits behind nginx, per-IP rate limits ' +
    'will collapse into a single bucket. Set TRUST_PROXY=1 in production.env.',
  );
}
// Request-scoped actor for the DB-owned task activity log (migration 475),
// and the request id (X-Request-Id) every log line of the request carries.
// Before the body parser, so a malformed body is logged with its id too.
app.use(auditContextMiddleware);
// One structured log line per API request (id, user, branch, path, status, time).
app.use(requestLogMiddleware);
// A 5xx never shows the user a raw database message; it gets the request id.
app.use(serverErrorBodyMiddleware);
app.use(express.json({ limit: '10mb' }));

// ── Public mobile surface: coarse per-IP limits ─────────────────────────────
// Applied here, before the routers, so no future /api/app route can be added
// without inheriting a limit. Identity-level caps (per phone / per account)
// are enforced in the DB inside the services.
const appReadLimiter = rateLimit({
  bucket: 'app:read', limit: APP_RATE_READ, windowSeconds: APP_RATE_READ_WINDOW_S,
});
app.use('/api/app/otp/send', rateLimit({
  bucket: 'app:otp:send',
  limit: APP_RATE_OTP_SEND,
  windowSeconds: APP_RATE_OTP_SEND_WINDOW_S,
  message: 'طلبات كثيرة لرمز التحقق. حاول بعد قليل.',
}));
app.use('/api/app/otp/verify', rateLimit({
  bucket: 'app:otp:verify',
  limit: APP_RATE_OTP_VERIFY,
  windowSeconds: APP_RATE_OTP_VERIFY_WINDOW_S,
}));
app.use('/api/app/service-requests', (req, res, next) => (
  req.method === 'GET'
    ? appReadLimiter(req, res, next)
    : rateLimit({
        bucket: 'app:intake',
        limit: APP_RATE_INTAKE,
        windowSeconds: APP_RATE_INTAKE_WINDOW_S,
        message: 'طلبات كثيرة. حاول بعد قليل.',
      })(req, res, next)
));
// Notification writes get their own generous bucket instead of the shared
// mutation one (DEC-019 D-N11) — mark-read fires per tapped notification, so a
// customer clearing a backlog would exhaust the mutation budget and, on carrier
// NAT, take other customers down with them.
const appNotifWriteLimiter = rateLimit({
  bucket: 'app:notif:write',
  limit: APP_RATE_NOTIF_WRITE,
  windowSeconds: APP_RATE_NOTIF_WRITE_WINDOW_S,
});
app.use('/api/app', (req, res, next) => {
  if (req.method === 'GET') return appReadLimiter(req, res, next);
  if (req.path.startsWith('/notifications/')) return appNotifWriteLimiter(req, res, next);
  return rateLimit({
    bucket: 'app:mutation',
    limit: APP_RATE_MUTATION,
    windowSeconds: APP_RATE_MUTATION_WINDOW_S,
  })(req, res, next);
});
app.use('/api/public', appReadLimiter);
app.use('/api/upload', rateLimit({
  bucket: 'upload',
  limit: APP_RATE_UPLOAD,
  windowSeconds: APP_RATE_UPLOAD_WINDOW_S,
  message: 'محاولات رفع كثيرة. حاول بعد قليل.',
}));
if (!APP_RATE_LIMIT_ENABLED) {
  console.warn('[boot] APP_RATE_LIMIT_ENABLED=false — the public mobile surface is unthrottled.');
}

/**
 * @swagger
 * /api/health:
 *   get:
 *     tags: [Health]
 *     summary: Health check
 *     responses:
 *       200:
 *         description: Server is running
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: ok
 */
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// ── tRPC — type-safe contract layer (Roles PoC) ───────────────────────────
app.use('/trpc', createExpressMiddleware({
  router: appRouter,
  createContext,
  // tRPC errors never reach apiErrorHandler. A server failure is logged here
  // with its cause; refusals (auth, validation) are already in the request line.
  onError({ error, path, type }) {
    if (error.code !== 'INTERNAL_SERVER_ERROR') return;
    logger.error({ err: error.cause ?? error, trpcPath: path, type }, 'Unhandled tRPC error');
  },
}));

app.use('/api/auth', authRouter);
// Customer mobile-app OTP — public (no staff auth). DEC-013 §6.
app.use('/api/app/otp', appOtpRouter);
// Customer mobile-app account status + creation request — public. DEC-013 §2.4.
app.use('/api/app', appAccountRouter);
// Customer session: login / refresh / logout / session bootstrap. DEC-013 §6.
app.use('/api/app', appAuthRouter);
// Mobile service-request intake: visitor OTP or authenticated customer identity.
app.use('/api/app/service-requests', appServiceRequestsRouter);
// Public active company-device catalog for mobile visitors.
app.use('/api/app/catalog/devices', appDeviceCatalogRouter);
// Public mobile branch catalog and branch detail pages.
app.use('/api/app/catalog/branches', appBranchCatalogRouter);
app.use('/api/app/catalog/device-request-purposes', appDeviceRequestPurposeCatalogRouter);
// Customer mobile-app "My Devices" / "My Visits" read-only views. DEC-017.
app.use('/api/app', appDevicesRouter);
app.use('/api/app', appVisitsRouter);
// Customer mobile-app home screen (rotating banner slider). Optional auth.
app.use('/api/app', appHomeRouter);
// Customer mobile-app notification inbox + FCM token registry. DEC-019 D-N10:
// under /api/app, not the contract's root /notifications/, so it inherits the
// rate limits above.
app.use('/api/app/notifications', appNotificationsRouter);
app.use('/api/app', appComplaintsRouter);
// Public account-deletion web page (Google Play). DEC-013 §8.
app.use('/account-deletion', publicAccountDeletionRouter);
// Web-portal admin review of account-creation requests. DEC-013 §2.5.
app.use('/api/admin/account-requests', adminAccountRequestsRouter);
// Admin direct + bulk app-account activation. DEC-013 §2.5.10.
app.use('/api/admin', adminAppAccountsRouter);
app.use('/api/system-settings', requireAuth, systemSettingsRouter);
// USD-linked installments (migr 493): central exchange rate + FX differences ledger.
app.use('/api/exchange-rates', requireAuth, exchangeRatesRouter);
app.use('/api/fx-differences', requireAuth, fxDifferencesRouter);
// «ذمم بلا مهمة تحصيل»: receivable installments with no active collection task.
app.use('/api/receivables', requireAuth, uncoveredReceivablesRouter);
app.use('/api/geo-units', geoUnitsRouter);
app.use('/api/branches', branchesRouter);
app.use('/api/employees', employeesRouter);
app.use('/api/clients', clientsRouter);
app.use('/api/candidates', candidatesRouter);
app.use('/api/referral-sheets', referralSheetsRouter);
app.use('/api/routes', routesRouter);
// ── Branch-only routes ────────────────────────────────────────────────────────
// These modules have no meaning at HQ level. Super admins must pick a branch
// via the branch switcher (X-Branch-Id header) before accessing them.
// Branch-bound users always pass (requireNotHQOnly is a no-op for them).
const branchOnly = [requireAuth, requireNotHQOnly];

app.use('/api/dues', ...branchOnly, duesRouter);
app.use('/api/maintenance-requests', ...branchOnly, maintenanceRequestsRouter);
app.use('/api/emergency-tickets', ...branchOnly, emergencyTicketsRouter);
// service_requests intake (٠.١٦ — GLOBAL by design, no branch context required)
app.use('/api/service-requests', requireAuth, serviceRequestsRouter);
app.use('/api/complaints', complaintsRouter);
// Team types catalog is company-wide (DEC-026); branch selection reads the switcher.
app.use('/api/team-types', requireAuth, teamTypesRouter);
app.use('/api/schedules', ...branchOnly, schedulesRouter);
app.use('/api/route-assignments', ...branchOnly, routeAssignmentsRouter);
app.use('/api/planning/zone-study', ...branchOnly, zoneStudyRouter);
app.use('/api/planning/zone-map', ...branchOnly, zoneMapStudyRouter);
app.use('/api/planning', ...branchOnly, planningRouter);
app.use('/api/telemarketing', ...branchOnly, telemarketingRouter);
app.use('/api/open-tasks', ...branchOnly, openTasksRouter);
app.use('/api/work-scopes', ...branchOnly, workScopesRouter);
app.use('/api/field-visits', ...branchOnly, fieldVisitsRouter);

// ── Customer call logs (accessible from both HQ and branch contexts) ─────────
app.use('/api/customers', requireAuth, customerCallsRouter);
app.use('/api/customers', requireAuth, customerPreOffersRouter); // pre-offers tab

// ── Shared routes (HQ + branch) ───────────────────────────────────────────────
app.use('/api/contracts', contractsRouter);
app.use('/api/contracts', contractDocumentsRouter); // DEC-CT-14, DEC-CT-15
app.use('/api/gifts', requireAuth, giftsRouter);
app.use('/api/service-agreements', serviceAgreementsRouter); // DEC-CT-02
app.use('/api/device-models', deviceModelsRouter);
app.use('/api/installed-devices', installedDevicesRouter);
app.use('/api/periodic-tracking', periodicTrackingRouter);
app.use('/api/device-warranties', deviceWarrantiesRouter);
app.use('/api/devices', devicePossessionRouter); // DEC-CT-09
app.use('/api/device-parts', devicePartsRouter);
app.use('/api/spare-parts', sparePartsRouter);
// reporting-analytics §1.3 — unified metrics surface + per-user dashboard layout.
// Scope is enforced inside metricsService via each metric's own permission.
app.use('/api/reports', requireAuth, reportsRouter);
app.use('/api/me', requireAuth, dashboardLayoutRouter);
app.use('/api/admin/vacancies', vacanciesRouter);
app.use('/api/public/vacancies', publicVacanciesRouter);
app.use('/api/public/applications', publicApplicationsRouter);
app.use('/api/public/application-options', publicApplicationOptionsRouter);
app.use('/api/admin/applications', adminApplicationsRouter);
app.use('/api/admin/interviews', interviewsRouter);
app.use('/api/admin/training-courses', trainingCoursesRouter);
app.use('/api/public/areas', publicAreasRouter);
app.use('/api/system-lists', systemListsRouter);
app.use('/api/departments', departmentsRouter);
app.use('/api/upload', uploadRouter);
// Unified media store (migration 423) — staff-authenticated writes.
app.use('/api/media', mediaRouter);
app.use('/api/admin', rolesRouter);
app.use('/api/admin/task-types', taskTypeConfigRouter);
app.use('/api/admin/emergency-action-types', emergencyActionTypesRouter);
// Admin control of the mobile home-screen slider.
app.use('/api/admin/app-home-banners', appHomeBannersRouter);
// DEC-019 D-N6/D-N7: admin free-form notification send (preview + send + history).
app.use('/api/admin/app-notifications', adminAppNotificationsRouter);
// Admin control of the mobile app's contact and social links.
app.use('/api/admin/app-contact-links', appContactLinksRouter);
app.use('/api/emergency-result', emergencyResultRouter);

// Serve uploaded files (photos, CVs) — always active.
// Legacy store: job-application CVs and pre-423 assets still live here.
app.use('/uploads', express.static(UPLOADS_DIR));

// Unified media store read path — short, immutable URLs (/m/<id>.webp).
// Must stay above the production SPA catch-all below or it would 404 into index.html.
app.use('/m', mediaServeRouter);

// ── Swagger API Documentation ─────────────────────────────────────────────────
setupSwagger(app);

// Serve frontend only in production.
// In development, Vite runs independently on port 5000 and proxies /api here.
if (NODE_ENV !== 'development') {
  const distPath = path.resolve(__dirname, '..', 'web', 'dist');
  app.use(express.static(distPath));
  app.get('/{*path}', (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// Keep every unhandled REST failure JSON-shaped; domain services should still
// translate expected failures (such as conflicts) before they reach this guard.
app.use(apiErrorHandler);

// A crash leaves its cause in the log as one structured line before the
// process exits (pm2 restarts it). The exit keeps Node's own behaviour: a
// process in an unknown state is not kept serving.
function installCrashLogging() {
  process.on('uncaughtException', (err, origin) => {
    logger.fatal({ err, origin }, 'Uncaught exception — exiting');
    logger.flush();
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Unhandled promise rejection — exiting');
    logger.flush();
    process.exit(1);
  });
}

export async function start() {
  installCrashLogging();
  return new Promise<void>((resolve) => {
    app.listen(PORT, '0.0.0.0', () => {
      const isDev = NODE_ENV === 'development';
      console.log(`API server running on http://localhost:${PORT}`);
      if (isDev) {
        console.log(`  mode: development (frontend served by Vite on port 5000)`);
        console.log(`  frontend → http://localhost:5000`);
      } else {
        console.log(`  mode: production (serving built frontend from packages/web/dist)`);
      }
      // Local runs pointed at a shared DB (e.g. staging) must not duplicate the
      // server's background jobs.
      if (process.env.DISABLE_BACKGROUND_JOBS === '1') {
        console.log('  background jobs: DISABLED (DISABLE_BACKGROUND_JOBS=1)');
        resolve();
        return;
      }
      // DEC-005 D26: launch daily contact_targets cleanup job after the
      // listener is up so a failing job never blocks the server from booting.
      void import('./services/contactTargetsCleanupJob.js').then((mod) =>
        mod.startContactTargetsCleanupJob(),
      );
      void import('./services/vacancyExpiryJob.js').then((mod) =>
        mod.startVacancyExpiryJob(),
      );
      // DEC-006 D38: three-tier escalation for undocumented visits.
      void import('./services/visitEscalationJob.js').then((mod) =>
        mod.startVisitEscalationJob(),
      );
      // DEC-019 D-N15: drain captured status changes into customer notifications.
      void import('./services/appNotifications/outboxJob.js').then((mod) =>
        mod.startNotificationOutboxJob(),
      );
      // DEC-019 D-N4: daily time-based sweep (visit reminders, maintenance due,
      // warranty expiry) with boot catch-up.
      void import('./services/appNotifications/timeSweepJob.js').then((mod) =>
        mod.startNotificationSweepJob(),
      );
      void import('./services/reporting/tabularReportWorker.js').then((mod) =>
        mod.startTabularReportWorker(),
      );
      void import('./services/reporting/tabularReportCleanupJob.js').then((mod) =>
        mod.startTabularReportCleanupJob(),
      );
      // Migration 492: keep the FOP evidence table true after bulk copies.
      void import('./services/clientOfferPresentedJob.js').then((mod) =>
        mod.startClientOfferPresentedJob(),
      );
      resolve();
    });
  });
}

const scriptName = process.argv[1] || '';
if (scriptName.includes('index')) {
  start();
}
