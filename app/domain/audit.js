// AuditEvent writes (FR-1103, ARCHITECTURE §6.2). Audit rows are written
// immediately after the correctness-critical transaction commits (4-item
// ceiling); the reconciler job notes any gap. privacy is the only module
// allowed to mutate PII destructively and always audits alongside.

import { ulid } from '../lib/ids.js';
import { log } from '../lib/logging.js';

export async function recordAudit(store, { actorId, action, targetType, targetId, before = null, after = null }) {
  const item = {
    auditId: ulid(),
    actorId: actorId ?? 'system',
    action,
    targetType,
    targetId: String(targetId),
    before: before ? JSON.stringify(scrub(before)) : undefined,
    after: after ? JSON.stringify(scrub(after)) : undefined,
    createdAt: new Date().toISOString(),
  };
  try {
    await store.put('AuditEvent', item);
  } catch (e) {
    // Audit loss must never break a user-facing flow, but must be loud.
    log.error('audit write failed', { action, targetId: String(targetId), err: e.message });
  }
  return item.auditId;
}

// Never snapshot PII into audit rows beyond what the action needs (NFR-20).
const REDACT = ['email', 'emailKey', 'phone', 'notes'];
function scrub(obj) {
  if (Array.isArray(obj)) return obj.map(scrub);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = REDACT.includes(k) ? '***' : scrub(v);
    return out;
  }
  return obj;
}

export async function listAudit(store, { actorId, from, to } = {}) {
  let items;
  if (actorId) items = await store.query('AuditEvent', { index: 'byActor', pk: actorId });
  else items = await store.scan('AuditEvent');
  if (from) items = items.filter((i) => i.createdAt >= from);
  if (to) items = items.filter((i) => i.createdAt <= to);
  return items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}
