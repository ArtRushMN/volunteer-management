// Scheduled jobs (ARCHITECTURE §8): outbox dispatch, reminders (48 h +
// 2 h), waitlist reconciliation, and a monthly full-export hook (prod).
// Everything here is idempotent and retry-safe (REQUIREMENTS §13 Jobs):
// reminders carry dedupe keys so a re-run is a no-op.

import { getFlag } from '../lib/config.js';
import { log } from '../lib/logging.js';
import { getPerson } from '../domain/people.js';
import { reconcileAllWaitlists } from '../domain/scheduling.js';
import { TABLE_NAMES } from '../store/tables.js';

const TRANSACTIONAL_PURPOSES = new Set([
  'verify_email', 'email_change', 'phone_change', 'welcome', 'rejected',
  'signin_notice', 'signup_confirm', 'signup_cancel', 'waitlist_add',
  'waitlist_promote', 'assigned', 'bounce_alert',
]);

/**
 * Dispatch pending Outbox rows. Consent and kill switches are re-evaluated
 * at send time (ARCHITECTURE §8), so an opt-out or a channel kill switch
 * between enqueue and dispatch is always honored (FR-704, FR-1104).
 * FR-706: every outbound message is recorded in MessageLog.
 */
export async function dispatchOutbox(ctx, { limit = 50 } = {}) {
  const { store, email, sms } = ctx;
  const pending = (await store.query('Outbox', { index: 'byStatus', pk: 'pending' })).slice(0, limit);
  let sent = 0, failed = 0, skipped = 0;

  for (const item of pending) {
    try {
      const channelEnabled = item.channel === 'email'
        ? await getFlag(store, ctx.config, 'EMAIL_CHANNEL_ENABLED')
        : await getFlag(store, ctx.config, 'SMS_CHANNEL_ENABLED');
      if (!channelEnabled) {
        // FR-1104: killed channel stays killed; a killed send is terminal.
        await markOutbox(store, item, 'skipped', 'channel disabled');
        await logMessage(store, item, 'failed', 'channel disabled');
        skipped++;
        continue;
      }

      const person = item.toPersonId ? await getPerson(store, item.toPersonId) : null;
      if (person && person.emailInvalid && item.channel === 'email') {
        await markOutbox(store, item, 'skipped', 'contact invalid');
        await logMessage(store, item, 'failed', 'contact invalid');
        skipped++;
        continue;
      }
      const transactional = TRANSACTIONAL_PURPOSES.has(item.purpose);
      if (person && !transactional) {
        if (item.channel === 'email' && person.emailOptIn === false) {
          await markOutbox(store, item, 'skipped', 'email opt-out');
          await logMessage(store, item, 'opted_out', null);
          skipped++;
          continue;
        }
        if (item.channel === 'sms' && !person.smsOptIn) {
          await markOutbox(store, item, 'skipped', 'sms opt-out');
          await logMessage(store, item, 'opted_out', null);
          skipped++;
          continue;
        }
      }

      const adapter = item.channel === 'email' ? email : sms;
      const to = item.channel === 'email' ? item.to : item.toPhone ?? item.to;
      const res = await adapter.send({ to, subject: item.subject, text: item.text, html: item.html });
      await markOutbox(store, item, 'sent', null, res.providerId);
      await logMessage(store, item, 'sent', null, res.providerId);
      sent++;
    } catch (e) {
      const attempts = (item.attempts ?? 0) + 1;
      if (attempts >= 3) {
        await markOutbox(store, item, 'failed', e.message, null, attempts);
        await store.put('DeadLetter', {
          dlqId: `${item.dedupeKey}`,
          dedupeKey: item.dedupeKey,
          error: e.message,
          attempts,
          createdAt: new Date().toISOString(),
        });
        await logMessage(store, item, 'failed', e.message);
        log.error('outbox dead-lettered', { dedupeKey: item.dedupeKey, err: e.message });
        failed++;
      } else {
        await store.update('Outbox', { dedupeKey: item.dedupeKey }, { set: { attempts, lastError: e.message } });
      }
    }
  }
  if (pending.length) log.info('outbox dispatch', { sent, failed, skipped });
  return { sent, failed, skipped, attempted: pending.length };
}

async function markOutbox(store, item, status, error, providerId, attempts) {
  await store.update(
    'Outbox',
    { dedupeKey: item.dedupeKey },
    { set: { status, error: error ?? null, providerId: providerId ?? item.providerId ?? null, sentAt: new Date().toISOString(), attempts: attempts ?? item.attempts } },
  );
}

async function logMessage(store, item, status, error, providerId) {
  await store.put('MessageLog', {
    personId: item.toPersonId ?? 'unknown',
    channelStamp: `${item.channel}#${new Date().toISOString()}`,
    communicationId: null,
    channel: item.channel,
    purpose: item.purpose,
    subject: item.subject ?? null,
    providerId: providerId ?? null,
    status,
    error: error ?? null,
    createdAt: new Date().toISOString(),
  });
}

/**
 * FR-702/703 — reminders for confirmed signups starting within the next
 * window. Scans the Shift `upcoming` GSI rather than per-signup timers
 * (§19 decision 9); dedupeKey = signup:<id>:reminder-<window> makes re-runs
 * no-ops. Emails only in Phase 1 (SMS disabled).
 */
export async function sendReminders(ctx, { now = new Date() } = {}) {
  const { store } = ctx;
  if (!(await getFlag(store, ctx.config, 'REMINDERS_ENABLED'))) return { enqueued: 0 };
  const horizonIso = new Date(now.getTime() + 49 * 3600 * 1000).toISOString();
  const shifts = await store.query('Shift', { index: 'upcoming', pk: 'U', skGte: now.toISOString(), skLt: horizonIso });
  let enqueued = 0;
  for (const shift of shifts) {
    const event = await store.get('Event', { eventId: shift.eventId });
    if (!event || event.status !== 'published') continue;
    const msToStart = new Date(shift.startAt).getTime() - now.getTime();
    const windows = [];
    if (msToStart <= 48 * 3600 * 1000 && msToStart > 2 * 3600 * 1000) windows.push('reminder-48h');
    if (msToStart <= 2 * 3600 * 1000 && msToStart > 0) windows.push('reminder-2h');
    if (!windows.length) continue;
    const signups = (await store.query('Signup', { pk: shift.shiftId })).filter((s) => s.status === 'confirmed');
    for (const s of signups) {
      const person = await getPerson(store, s.personId);
      if (!person || person.emailOptIn === false) continue; // FR-702 opt-out aware
      for (const w of windows) {
        const item = {
          dedupeKey: `email:reminder:${s.signupId ?? `${shift.shiftId}:${s.personId}`}:${w}`,
          channel: 'email',
          status: 'pending',
          to: person.email,
          toPersonId: person.personId,
          purpose: 'reminder',
          subject: `Reminder: ${event.title} on ${fmtLocal(shift.startAt)}`,
          text:
            `Hi ${person.firstName},\n\nThis is a reminder that you are scheduled to volunteer:\n\n  ${event.title} — ${shift.title}\n  ${fmtLocal(shift.startAt)}\n\nThank you for volunteering with ArtRush MN!\n`,
          createdAt: new Date().toISOString(),
          attempts: 0,
        };
        try {
          await store.put('Outbox', item, { op: 'not_exists', attr: 'dedupeKey' });
          enqueued++;
        } catch (e) {
          if (e.name !== 'ConditionalCheckFailedException') throw e; // already sent — no-op
        }
      }
    }
  }
  if (enqueued) log.info('reminders enqueued', { count: enqueued });
  return { enqueued };
}

function fmtLocal(iso) {
  return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' });
}

/** Nightly-ish reconciler (FR-502 safety net, ARCHITECTURE §7.3). */
export async function reconcileWaitlists(ctx) {
  const res = await reconcileAllWaitlists(ctx);
  if (res.promoted) log.info('waitlist reconciled', res);
  return res;
}

/**
 * NFR-12 / ARCHITECTURE §12, §18: monthly full export of every table to S3
 * as JSON — backup AND the anti-lock-in artifact (NFR-22: no report may
 * depend on data that cannot be read back out of this export). Keyed by
 * date so each month's run is a complete snapshot.
 * (The automated retention sweep — FR-1203/NFR-13 — is Phase 2.)
 */
export async function monthlyExport(ctx, { now = new Date() } = {}) {
  const { store, config } = ctx;
  if (!config.exportBucket) {
    log.warn('monthly export skipped: EXPORT_BUCKET not configured');
    return { skipped: true };
  }
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: config.awsRegion });
  const stamp = now.toISOString().slice(0, 10);
  let objects = 0;
  for (const table of TABLE_NAMES) {
    if (table === 'DevMail') continue; // dev-only, never populated in prod
    const items = await store.scan(table);
    await s3.send(new PutObjectCommand({
      Bucket: config.exportBucket,
      Key: `exports/${stamp}/${table}.json`,
      Body: JSON.stringify(items),
      ContentType: 'application/json',
    }));
    objects++;
  }
  log.info('monthly export complete', { objects, bucket: config.exportBucket, stamp });
  return { objects };
}

/** One tick of everything the dev loop / EventBridge invokes. */
export async function runJobsTick(ctx) {
  const results = {};
  results.dispatch = await dispatchOutbox(ctx);
  results.reminders = await sendReminders(ctx, { now: ctx.clock.now() });
  results.reconcile = await reconcileWaitlists(ctx);
  return results;
}
