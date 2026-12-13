// Passwordless sign-in (REQUIREMENTS §6): request a single-use magic link,
// consume it, sign out. Identical response for unknown emails; both
// endpoints rate-limited per email and IP; sign-ins logged (audit).

import { Router } from 'express';
import { requestSignIn, consumeSignInToken, destroySession, rateLimit, SESSION_COOKIE } from '../lib/auth.js';
import { setCookie, clearCookie, clientIp } from '../lib/http.js';
import { sha256 } from '../lib/config.js';

export function authRoutes(ctx) {
  const r = Router();

  r.get('/signin', (req, res) => {
    if (req.user) return res.redirect('/dashboard');
    res.render('signin', { title: 'Sign in', next: req.query.next ?? '/dashboard', sent: false, error: null });
  });

  r.post('/signin/send', async (req, res, next) => {
    try {
      const email = String(req.body.email ?? '').toLowerCase();
      const rlEmail = await rateLimit(ctx, { key: `signin:${sha256(email)}`, limit: 5, windowMs: 15 * 60_000 });
      const rlIp = await rateLimit(ctx, { key: `signin-ip:${clientIp(req)}`, limit: 20, windowMs: 15 * 60_000 });
      if (!rlEmail.allowed || !rlIp.allowed) {
        return res.status(429).render('error', { title: 'Too many requests', message: 'Please wait a few minutes and try again.' });
      }
      await requestSignIn(ctx, { email, baseUrl: req.baseUrl });
      res.render('signin', { title: 'Sign in', next: req.body.next ?? '/dashboard', sent: true, error: null });
    } catch (e) {
      next(e);
    }
  });

  r.get('/signin/consume', async (req, res, next) => {
    try {
      const result = await consumeSignInToken(ctx, { token: req.query.token, req });
      if (!result.ok) {
        const message = result.error === 'expired_link' ? 'That sign-in link has expired.' : 'That sign-in link is not valid.';
        return res.status(400).render('signin', { title: 'Sign in', next: '/dashboard', sent: false, error: message });
      }
      // Rotate: fresh session cookie on every sign-in (§9.3).
      setCookie(res, SESSION_COOKIE, result.session.sessionId, { maxAgeMs: new Date(result.session.expiresAt) - Date.now() });
      const nextUrl = String(req.query.next ?? '/dashboard').startsWith('/') ? String(req.query.next ?? '/dashboard') : '/dashboard';
      res.redirect(nextUrl);
    } catch (e) {
      next(e);
    }
  });

  r.post('/signout', async (req, res, next) => {
    try {
      if (req.session) await destroySession(ctx, req.session.sessionHash);
      clearCookie(res, SESSION_COOKIE);
      res.redirect('/');
    } catch (e) {
      next(e);
    }
  });

  return r;
}
