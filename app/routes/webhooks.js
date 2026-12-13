// Provider webhooks (ARCHITECTURE §8): inbound SMS keywords and SES bounce
// notifications. These MUST return success fast and never throw in ways
// that trigger provider retry storms. No auth (provider calls them) but the
// handlers only act on well-formed known shapes.

import { Router } from 'express';
import { handleSmsKeyword, markEmailInvalid } from '../domain/people.js';
import { log } from '../lib/logging.js';

export function webhookRoutes(ctx) {
  const r = Router();

  // FR-704 — STOP/START/HELP. Works even while outbound SMS is disabled
  // (Phase 1): honoring an opt-out never requires the disabled channel.
  r.post('/webhooks/sms-inbound', async (req, res, next) => {
    try {
      const from = req.body?.phone ?? req.body?.from ?? req.body?.Phone ?? '';
      const message = String(req.body?.message ?? req.body?.text ?? req.body?.Message ?? '').trim().toUpperCase();
      const keyword = message.split(/\s+/)[0] ?? '';
      if (['STOP', 'START', 'HELP', 'END', 'UNSUBSCRIBE'].includes(keyword)) {
        await handleSmsKeyword(ctx, from, keyword === 'END' || keyword === 'UNSUBSCRIBE' ? 'STOP' : keyword);
      } else if (message) {
        log.info('unrecognized inbound sms keyword', { from: '***', keyword });
      }
      res.json({ ok: true });
    } catch (e) {
      // Never make the provider retry-storm; log loudly instead.
      log.error('sms inbound handler failed', { err: e.message });
      res.json({ ok: true });
    }
  });

  // §10.2 — SES bounce/complaint via SNS. Marks the contact invalid and
  // alerts an admin.
  r.post('/webhooks/ses', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      // SNS wraps the SES notification; handle both wrapped and raw.
      let notification = body;
      if (body.Type === 'Notification' && body.Message) {
        try { notification = JSON.parse(body.Message); } catch { notification = {}; }
      }
      const detail = notification?.notificationType ?? notification?.bounce?.bounceType ?? notification?.complaint?.userAgent ?? 'unknown';
      const targets = [];
      if (Array.isArray(notification?.mail?.destination)) targets.push(...notification.mail.destination);
      if (Array.isArray(notification?.bounce?.bounceRecipientDetails)) {
        targets.push(...notification.bounce.bounceRecipientDetails.map((d) => d.recipientEmailAddress));
      }
      if (!targets.length) {
        res.json({ ok: true, handled: false });
        return;
      }
      for (const t of targets) await markEmailInvalid(ctx, t, detail);
      res.json({ ok: true, handled: true });
    } catch (e) {
      log.error('ses webhook handler failed', { err: e.message });
      res.json({ ok: true });
    }
  });

  return r;
}
