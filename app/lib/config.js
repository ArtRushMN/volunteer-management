// Configuration and feature flags (ARCHITECTURE.md §11).
//
// Env vars are defaults. FR-1104 kill switches live in the Settings table so
// they can change without a redeploy, and are read at decision time (never
// cached at cold start). getFlag falls back to the env default.

import { createHash } from 'node:crypto';

export function loadConfig(env = process.env) {
  return {
    env: env.NODE_ENV || 'development',
    port: Number(env.PORT || 3000),
    secureCookies: env.SECURE_COOKIES !== 'false',
    trustProxy: Number(env.TRUST_PROXY || 0),
    dataDir: env.DATA_DIR || '.data',
    store: env.STORE || 'memory',
    ddbEndpoint: env.DDB_ENDPOINT_URL || '',
    awsRegion: env.AWS_REGION || 'us-east-1',

    emailProvider: env.EMAIL_PROVIDER || 'stub',
    emailFromAddress: env.SES_FROM_ADDRESS || 'volunteer@artrushmn.example',
    emailFromName: env.SES_FROM_NAME || 'ArtRush MN Volunteers',

    smsProvider: env.SMS_PROVIDER || 'stub',
    smsFromNumber: env.SMS_FROM_NUMBER || '+10000000000',

    retentionYears: Number(env.RETENTION_YEARS || 3),
    exportBucket: env.EXPORT_BUCKET || '',
    ddbTablePrefix: env.DDB_TABLE_PREFIX || '',
    logLevel: env.LOG_LEVEL || 'info',
    jobTickMs: Number(env.JOB_TICK_MS ?? 30000),

    sessionTtlVolunteerMs: 7 * 24 * 3600 * 1000, // 7 days (ARCH §7.1)
    sessionTtlStaffMs: 12 * 3600 * 1000, // 12 h
    signInTokenTtlMs: 15 * 60 * 1000, // §6: expire in ≤ 15 minutes
    verifyTokenTtlMs: 24 * 3600 * 1000,

    seedAdminEmail: env.SEED_ADMIN_EMAIL || 'admin@example.invalid',
    seedCoordinatorEmail: env.SEED_COORDINATOR_EMAIL || 'coordinator@example.invalid',

    // Env defaults for live flags; Settings table overrides.
    flagDefaults: {
      EMAIL_CHANNEL_ENABLED: env.EMAIL_CHANNEL_ENABLED !== 'false',
      SMS_CHANNEL_ENABLED: env.SMS_CHANNEL_ENABLED === 'true', // disabled Phase 1
      REMINDERS_ENABLED: env.REMINDERS_ENABLED !== 'false',
      BACKGROUNDCHECKS_ENABLED: false,
      TOTP_ENFORCED: env.TOTP_ENFORCED === 'true',
    },
  };
}

// FR-1104: flags are read from the Settings table at decision time.
export async function getFlag(store, config, name) {
  const item = await store.get('Settings', { key: `flag:${name}` });
  if (item && typeof item.value === 'boolean') return item.value;
  const def = config.flagDefaults[name];
  return def === undefined ? false : def;
}

export async function setFlag(store, name, value) {
  await store.put('Settings', { key: `flag:${name}`, value: Boolean(value), updatedAt: new Date().toISOString() });
}

export async function getSetting(store, key, fallback = null) {
  const item = await store.get('Settings', { key });
  return item ? item.value : fallback;
}

export async function setSetting(store, key, value) {
  await store.put('Settings', { key, value, updatedAt: new Date().toISOString() });
}

export function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}
