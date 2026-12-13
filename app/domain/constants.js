// Shared domain helpers: email/phone normalization, status transitions.
import { normalizeEmail } from './normalize.js';

export const PERSON_STATUSES = ['pending', 'active', 'paused', 'inactive', 'blocked'];
export const SIGNUP_STATUSES = ['pending', 'confirmed', 'waitlisted', 'cancelled', 'no_show', 'completed'];
export const ROLES = ['visitor', 'volunteer', 'coordinator', 'admin'];

// Role ordering for requireRole checks (higher includes lower).
export const ROLE_RANK = { visitor: 0, volunteer: 1, coordinator: 2, admin: 3 };

export function roleAtLeast(role, min) {
  return (ROLE_RANK[role] ?? -1) >= (ROLE_RANK[min] ?? 99);
}

export { normalizeEmail };
