// Lambda entries: `handler.handler` for API Gateway HTTP API (via
// @vendia/serverless-express), `handler.jobs` for EventBridge Scheduler
// ({job:'dispatch'|'reminders'|'reconciler'|'retention-export'|'tick'}).
// Never imported by `npm run dev`; only the deploy bundle needs the deps.

import { buildContext } from './app/context.js';
import { buildApp } from './app/server.js';

let bootstrap;
let ctxPromise;

function ctx() {
  if (!ctxPromise) ctxPromise = buildContext();
  return ctxPromise;
}

async function ensure() {
  if (!bootstrap) {
    const [{ default: serverlessExpress }] = await Promise.all([
      import('@vendia/serverless-express'),
    ]);
    bootstrap = serverlessExpress({ app: buildApp(await ctx()) });
  }
  return bootstrap;
}

export async function handler(event, context) {
  const fn = await ensure();
  return fn(event, context);
}

export async function jobs(event) {
  const { runJobsTick, dispatchOutbox, sendReminders, reconcileWaitlists, monthlyExport } =
    await import('./app/jobs/index.js');
  const c = await ctx();
  const job = String(event?.job ?? 'tick');
  switch (job) {
    case 'dispatch':
      return dispatchOutbox(c);
    case 'reminders':
      return sendReminders(c, { now: c.clock.now() });
    case 'reconciler':
      return reconcileWaitlists(c);
    case 'export':
      return monthlyExport(c);
    default:
      return runJobsTick(c);
  }
}
