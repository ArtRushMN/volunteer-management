// Composition root: builds the app context { store, config, clock, email,
// sms } from env. Routes/jobs resolve adapters through the ports (env-driven
// selection, ARCHITECTURE §10.1/§11) — domain never imports adapters.

import { loadConfig } from './lib/config.js';
import { setLogLevel } from './lib/logging.js';
import { createStoreFromEnv } from './store/index.js';
import { createStubEmailAdapter } from './adapters/stubEmail.js';
import { createSesEmailAdapter } from './adapters/sesEmail.js';
import { createStubSmsAdapter } from './adapters/stubSms.js';
import { createSnsSmsAdapter } from './adapters/snsSms.js';

export function createClock() {
  return { now: () => new Date() };
}

export async function buildContext(env = process.env) {
  const config = loadConfig(env);
  setLogLevel(config.logLevel);
  const store = await createStoreFromEnv(env);
  const clock = createClock();
  const email =
    config.emailProvider === 'ses'
      ? createSesEmailAdapter({ fromAddress: config.emailFromAddress, fromName: config.emailFromName })
      : createStubEmailAdapter(store);
  const sms =
    config.smsProvider === 'sns' ? createSnsSmsAdapter({ fromNumber: config.smsFromNumber }) : createStubSmsAdapter(store);
  return { store, config, clock, email, sms };
}
