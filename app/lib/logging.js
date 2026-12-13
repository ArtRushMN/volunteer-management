// Structured JSON logging with PII masking (NFR-20, ARCHITECTURE §12).
// actor ids and request ids only — never emails/phones. Request bodies are
// never logged.

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
let threshold = 2;

export function setLogLevel(level) {
  threshold = LEVELS[level] ?? 2;
}

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const PHONE_RE = /(\+?\d[\d ().-]{7,}\d)/g;

export function mask(s) {
  if (typeof s !== 'string') return s;
  return s.replace(EMAIL_RE, (e) => e[0] + '***@***').replace(PHONE_RE, '***');
}

function emit(level, msg, fields = {}) {
  if (LEVELS[level] > threshold) return;
  const line = { ts: new Date().toISOString(), level, msg: mask(msg) };
  for (const [k, v] of Object.entries(fields)) {
    line[k] = typeof v === 'string' ? mask(v) : v;
  }
  const out = JSON.stringify(line);
  if (level === 'error') process.stderr.write(out + '\n');
  else process.stdout.write(out + '\n');
}

export const log = {
  error: (m, f) => emit('error', m, f),
  warn: (m, f) => emit('warn', m, f),
  info: (m, f) => emit('info', m, f),
  debug: (m, f) => emit('debug', m, f),
};

export function newRequestId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}
