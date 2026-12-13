// Entry point: `npm run dev` / `npm start`. Builds the context (local
// emulated store + stub providers by default — no AWS, no internet),
// starts the HTTP server, and runs the job loop (outbox dispatch,
// reminders, waitlist reconciler) in-process. On AWS, handler.js invokes
// the same app and jobs via Lambda/EventBridge.

import { buildContext } from './app/context.js';
import { buildApp } from './app/server.js';
import { runJobsTick } from './app/jobs/index.js';
import { log } from './app/lib/logging.js';

const ctx = await buildContext();
const app = buildApp(ctx);

const server = app.listen(ctx.config.port, () => {
  log.info('server listening', { port: ctx.config.port, env: ctx.config.env, store: ctx.config.store, email: ctx.config.emailProvider });
});

let tickTimer = null;
if (ctx.config.jobTickMs > 0 && ctx.config.env !== 'test') {
  tickTimer = setInterval(() => {
    runJobsTick(ctx).catch((e) => log.error('job tick failed', { err: e.message }));
  }, ctx.config.jobTickMs);
  // Run one tick soon after boot so stub mail flows while clicking around.
  setTimeout(() => runJobsTick(ctx).catch(() => {}), 1500).unref?.();
}

function shutdown(signal) {
  log.info('shutting down', { signal });
  server.close(() => {
    ctx.store.flushSync();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 4000).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
