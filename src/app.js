import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import mongoose from 'mongoose';
import { corsOrigins, env, isProd } from './config/env.js';
import { logger } from './config/logger.js';
import { requireAuth } from './middleware/auth.js';
import { apiLimiter, errorHandler, notFoundHandler, requestId } from './middleware/common.js';
import { openapi } from './docs/openapi.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import userRoutes from './routes/users.js';
import patientRoutes from './routes/patients.js';
import visitRoutes from './routes/visits.js';
import careRoutes from './routes/care.js';
import consultationRoutes from './routes/consultations.js';
import fileRoutes, { publicFileRouter } from './routes/files.js';
import { adminRouter, dashboardRouter, notificationsRouter } from './routes/admin.js';
import nurseOperationsRoutes from './routes/nurseOperations.js';
import publicRoutes from './routes/public.js';
import accountRoutes from './routes/account.js';
import websiteRequestRoutes from './routes/websiteRequests.js';
import websiteContentRoutes from './routes/websiteContent.js';
import websiteAdminRoutes from './routes/websiteAdmin.js';
import { adminCareers, publicCareers } from './routes/careers.js';
import { limitedAdminGuard } from './middleware/adminAccess.js';
import adminPlatformRoutes from './routes/adminPlatform.js';
import adminSchedulingRoutes from './routes/adminScheduling.js';
import adminFieldworkRoutes from './routes/adminFieldwork.js';
import { adminPayroll, nursePay, publicPay } from './routes/payroll.js';
import { adminAssist, doctorAssist, nurseAssist } from './routes/assist.js';
import { adminReports } from './routes/reports.js';
import { adminPrivacy } from './routes/privacy.js';
import fieldworkRoutes from './routes/fieldwork.js';
import { actionGuard } from './middleware/actionPolicy.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', env.TRUST_PROXY);
  app.disable('x-powered-by');

  app.use(requestId);
  // Request logs keep the path only: query strings can carry search words (names, phone numbers).
  app.use(pinoHttp({
    logger,
    genReqId: (req) => req.id,
    autoLogging: { ignore: (req) => req.url === '/health' },
    serializers: { req: (req) => ({ id: req.id, method: req.method, url: String(req.url).split('?')[0], remoteAddress: req.remoteAddress }) },
  }));
  app.use(helmet());
  app.use(cors({ origin: corsOrigins, credentials: true }));
  // Payment webhooks are verified against the exact bytes received, so keep them.
  app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/v1/public/payments/')) req.rawBody = buf; } }));

  app.get('/health', (_req, res) => res.json({ status: 'ok', db: mongoose.connection.readyState === 1 ? 'up' : 'down', time: new Date().toISOString() }));

  if (!isProd || process.env.ENABLE_SWAGGER === 'true') {
    app.get('/api/docs/openapi.json', (_req, res) => res.json(openapi));
    app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'Clinician India API' }));
  }

  const v1 = express.Router();
  v1.use(apiLimiter);
  v1.use('/auth', authRoutes);
  v1.use('/', publicFileRouter);
  v1.use('/', publicRoutes); // CareNest website: /public/site, /public/services, /public/requests
  v1.use('/', publicCareers); // /public/careers (vacancies, applications with resume upload)
  v1.use('/', accountRoutes); // CareNest family accounts and payments: /public/account/*, /public/payments/*
  v1.use('/', publicPay); // payslip PDF from a 5-minute link made in the app
  // Everything below requires a valid access token
  v1.use(requireAuth);
  v1.use(limitedAdminGuard); // website-only admin roles never reach clinical routes
  v1.use(actionGuard); // admin actions checked against Settings → Admin permissions
  v1.use('/me', meRoutes);
  v1.use('/users', userRoutes);
  v1.use('/patients', patientRoutes);
  v1.use('/visits', visitRoutes);
  v1.use('/care', careRoutes);
  v1.use('/consultations', consultationRoutes);
  v1.use('/notifications', notificationsRouter);
  v1.use('/dashboard', dashboardRouter);
  v1.use('/', nurseOperationsRoutes);
  v1.use('/', fieldworkRoutes); // duty, SOS, corrections, kit bag, offline sync (nurse)
  v1.use('/', nursePay); // own payslips and salary estimate (nurse)
  v1.use('/', nurseAssist); // voice: vitals, case sheet draft, commands (nurse; nothing saved)
  v1.use('/', doctorAssist); // health alerts for the doctor's own patients
  v1.use('/admin/website-requests', websiteRequestRoutes);
  v1.use('/admin/website-content', websiteContentRoutes);
  v1.use('/admin/website/careers', adminCareers);
  v1.use('/admin/website', websiteAdminRoutes);
  v1.use('/admin', adminPlatformRoutes); // rules, permissions, staff phones
  v1.use('/admin', adminSchedulingRoutes); // holidays, shifts, schedule, nurse work, patient pin and limits
  v1.use('/admin', adminFieldworkRoutes); // live map, SOS, phone checks, corrections, kits
  v1.use('/admin', adminPayroll); // leave types and balances, salary, payroll
  v1.use('/admin', adminAssist); // voice commands, OCR patient entry, replacements, health alerts
  v1.use('/admin', adminReports); // report catalogue, exports, scheduled reports
  v1.use('/admin', adminPrivacy); // privacy requests, retention, incidents, backups
  v1.use('/admin', adminRouter);
  v1.use('/', fileRoutes);
  app.use('/api/v1', v1);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
