// HTTP plumbing: cookie parsing, session loading, CSRF, role guards, and
// security headers (NFR-15/18). Role checks happen here on every request —
// route hiding is never the control (REQUIREMENTS §6, ARCHITECTURE §9.2).

import { randomBytes } from 'node:crypto';
import { SESSION_COOKIE, CSRF_COOKIE, loadSession, verifyCsrf, rateLimit } from './auth.js';
import { log } from './logging.js';
import { ROLE_RANK } from '../domain/constants.js';
import { Conflict } from '../domain/scheduling.js';

export function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

let SECURE_COOKIES = true;
export function setSecureCookies(v) {
  SECURE_COOKIES = Boolean(v);
}

export function setCookie(res, name, value, { maxAgeMs, httpOnly = true, sameSite = 'Lax', path = '/' } = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (maxAgeMs != null) bits.push(`Max-Age=${Math.floor(maxAgeMs / 1000)}`);
  if (httpOnly) bits.push('HttpOnly');
  // §6 cookies are Secure. Chrome treats http://localhost as a secure
  // context, so dev works with the default; non-localhost dev over plain
  // http needs SECURE_COOKIES=false (see .env.example).
  if (SECURE_COOKIES) bits.push('Secure');
  res.setHeader('Set-Cookie', [...(res.get('Set-Cookie') ?? []), bits.join('; ')]);
}

export function clearCookie(res, name) {
  setCookie(res, name, '', { maxAgeMs: 0 });
}

export function securityHeaders(req, res, next) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  // First-party assets only; doubles as PII protection (§12).
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
  );
  if (req.protocol === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export function requestLogger(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    log.info('request', {
      requestId: req.requestId,
      actorId: req.user?.personId ?? null,
      route: `${req.method} ${req.baseUrl || ''}${req.path}`,
      status: res.statusCode,
      durationMs: Date.now() - start,
    });
  });
  req.requestId = randomBytes(6).toString('hex');
  next();
}

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress ?? 'unknown';
}

/** Attach req.session / req.user (fresh person + role per request). */
export function sessionMiddleware(ctx) {
  return async function session(req, res, next) {
    try {
      const cookies = parseCookies(req);
      const sessionId = cookies[SESSION_COOKIE];
      if (sessionId) {
        const session = await loadSession(ctx, sessionId);
        if (session) {
          const person = await ctx.store.get('Person', { personId: session.personId });
          if (person && ['active', 'paused'].includes(person.status)) {
            req.session = session;
            req.user = person;
          } else {
            // Person blocked/removed or inactive — session dies with it.
            await ctx.store.del('Session', { sessionHash: session.sessionHash });
          }
        }
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** Double-submit CSRF (NFR-18): the token lives in the session (or a
 * pre-session cookie) and must match the form field on every state-changing
 * request. */
export function csrf(req, res, next) {
  const cookies = parseCookies(req);
  let expected = req.session?.csrfToken ?? cookies[CSRF_COOKIE] ?? null;
  if (!expected) {
    expected = randomBytes(16).toString('base64url');
    setCookie(res, CSRF_COOKIE, expected, { maxAgeMs: 2 * 3600 * 1000 });
  }
  req.csrfToken = expected;
  res.locals.csrfToken = expected;
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const body = req.body ?? {};
  const submitted = body._csrf ?? req.headers['x-csrf-token'];
  const ok = req.session ? verifyCsrf(req.session, submitted) : submitted && submitted === cookies[CSRF_COOKIE];
  if (!ok) {
    log.warn('csrf rejection', { route: req.path, actorId: req.user?.personId ?? null });
    return res.status(403).render('error', { title: 'Session expired', message: 'The form expired. Please try again.' });
  }
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) {
    const nextUrl = encodeURIComponent(req.originalUrl);
    return res.redirect(`/signin?next=${nextUrl}`);
  }
  next();
}

export function requireRole(min) {
  return function (req, res, next) {
    // Privileged routes deny explicitly (never just "hide the link"):
    // anonymous and under-role callers get 403 (ARCHITECTURE §9.2).
    if (!req.user) {
      return res.status(403).render('error', { title: 'Sign in required', message: 'You do not have access to that page.' });
    }
    if ((ROLE_RANK[req.user.role] ?? -1) < (ROLE_RANK[min] ?? 99)) {
      return res.status(403).render('error', { title: 'Not allowed', message: 'You do not have access to that page.' });
    }
    next();
  };
}

const FLASH_COOKIE = 'armn_flash';

/** Cookie-based flash: survives the redirect PRG pattern. */
export function flash(res, kind, message) {
  setCookie(res, FLASH_COOKIE, encodeURIComponent(JSON.stringify({ kind, message })), { maxAgeMs: 120_000, httpOnly: true });
}

export function flashMiddleware(req, res, next) {
  const cookies = parseCookies(req);
  if (cookies[FLASH_COOKIE]) {
    try {
      res.locals.flash = JSON.parse(decodeURIComponent(cookies[FLASH_COOKIE]));
    } catch {
      res.locals.flash = null;
    }
    clearCookie(res, FLASH_COOKIE);
  } else {
    res.locals.flash = null;
  }
  next();
}

export function handleError(err, req, res, next) {
  if (err instanceof Conflict) {
    const messages = {
      shift_not_found: 'That shift no longer exists.',
      event_not_published: 'That event is not open for signups.',
      person_not_active: 'Your volunteer account must be active to sign up.',
      already_signed_up: 'You are already signed up for that shift.',
      overlapping_shift: 'You are already signed up for a shift that overlaps that time.',
      not_signed_up: 'No active signup found for that shift.',
      not_checked_in: 'That volunteer is not checked in yet.',
      concurrent_change_retry_again: 'That spot just changed. Please try again.',
    };
    const status = ['shift_not_found', 'event_not_published'].includes(err.code) ? 404 : 409;
    if (req.accepts('html')) {
      return res.status(status).render('error', { title: 'Please check that', message: messages[err.code] ?? 'Something changed; please try again.' });
    }
    return res.status(status).json({ error: err.code });
  }
  log.error('unhandled error', { route: req.path, err: err.message, stack: err.stack?.split('\n')[1]?.trim() });
  if (res.headersSent) return next(err);
  res.status(500).render('error', { title: 'Server error', message: 'Something went wrong on our side. Please try again.' });
}
