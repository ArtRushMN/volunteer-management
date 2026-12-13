// Dev-only surfaces (ARCHITECTURE §10.1): the stub adapters' outbox view at
// /dev/outbox so local runs can see every "sent" email without an inbox.
// Mounted only when EMAIL_PROVIDER=stub / SMS_PROVIDER=stub (never prod).

import { Router } from 'express';

export function devRoutes(ctx) {
  const r = Router();

  r.get('/dev/outbox', async (req, res, next) => {
    try {
      const mail = (await ctx.store.scan('DevMail')).sort((a, b) => (a.sentAt < b.sentAt ? 1 : -1));
      const outbox = (await ctx.store.scan('Outbox')).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 100);
      res.render('dev/outbox', { title: 'Dev outbox', mail, outbox });
    } catch (e) {
      next(e);
    }
  });

  return r;
}
