// The Express app (module map: app/server.js). Runnable standalone via
// `node server.js` locally and inside Lambda through the thin handler.js
// adapter — one artifact for both (REQUIREMENTS §13 shape rule).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { fmtDateTime, fmtTime, toLocalInput } from './lib/dates.js';
import {
  securityHeaders, requestLogger, sessionMiddleware, csrf, handleError, setSecureCookies, flashMiddleware,
} from './lib/http.js';
import { publicRoutes } from './routes/public.js';
import { authRoutes } from './routes/auth.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { coordinatorRoutes } from './routes/coordinator.js';
import { adminRoutes } from './routes/admin.js';
import { webhookRoutes } from './routes/webhooks.js';
import { devRoutes } from './routes/dev.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function buildApp(ctx) {
  setSecureCookies(ctx.config.secureCookies);
  const app = express();
  app.set('trust proxy', ctx.config.trustProxy || false);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.disable('x-powered-by');

  // Date helpers available to every view.
  app.locals.fmtDateTime = fmtDateTime;
  app.locals.fmtTime = fmtTime;
  app.locals.toLocalInput = toLocalInput;

  app.use(express.urlencoded({ extended: false, limit: '128kb' }));
  app.use(express.json({ limit: '64kb' }));
  app.use(securityHeaders);
  app.use(requestLogger);

  // Static first-party assets only (CSP forbids third parties anyway).
  app.use('/assets', express.static(path.join(__dirname, 'static'), { maxAge: '1h', immutable: false }));

  app.use(sessionMiddleware(ctx));
  app.use(flashMiddleware);

  // Provider webhooks bypass CSRF (providers cannot send tokens); they are
  // shape-validated and idempotent instead.
  app.use('/', webhookRoutes(ctx));

  // Global locals: branding, current user, csrf.
  app.use((req, res, next) => {
    res.locals.currentUser = req.user ?? null;
    res.locals.currentPath = req.path;
    res.locals.orgName = 'ArtRush MN';
    res.locals.mainSite = 'https://artrushmn.org';
    if (req.session) res.locals.sessionHash = req.session.sessionHash;
    next();
  });

  app.use(csrf);

  app.use('/', publicRoutes(ctx));
  app.use('/', authRoutes(ctx));
  app.use('/', dashboardRoutes(ctx));
  app.use('/', coordinatorRoutes(ctx));
  app.use('/', adminRoutes(ctx));
  if (ctx.config.emailProvider === 'stub' && ctx.config.env !== 'production') {
    app.use('/', devRoutes(ctx));
  }

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Not found', message: 'That page does not exist.' });
  });
  app.use(handleError);
  return app;
}
