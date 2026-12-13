// Reporting & export (FR-1001–1003). Reports read precomputed HourTotals
// (ARCHITECTURE §13) — never raw signup scans. Period keys are months
// ('2026-03'); quarters ('2026-Q1') and years ('2026') are the sum of their
// months, which keeps reads to a bounded set of keys.

import { getPerson } from './people.js';
import { getEvent, getShift } from './catalog.js';
import { fmtDateTime, monthPeriod, quarterPeriod } from '../lib/dates.js';

/** Months covered by a period grouping: '2026-Q2' → 3 months, '2026' → 12. */
export function monthsForPeriod(period) {
  if (/^\d{4}-Q[1-4]$/.test(period)) {
    const [y, q] = period.split('-Q');
    const start = (Number(q) - 1) * 3 + 1;
    return [0, 1, 2].map((i) => `${y}-${String(start + i).padStart(2, '0')}`);
  }
  if (/^\d{4}$/.test(period)) {
    return Array.from({ length: 12 }, (_, i) => `${period}-${String(i + 1).padStart(2, '0')}`);
  }
  return [period]; // already a month
}

export async function periodsInRange(fromPeriod, toPeriod) {
  // fromPeriod/toPeriod may be month, quarter, or year keys; normalize to a
  // month range and enumerate.
  const from = monthsForPeriod(fromPeriod)[0];
  const to = monthsForPeriod(toPeriod).slice(-1)[0];
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
    if (out.length > 240) break; // 20-year guard rail
  }
  return out;
}

export async function hoursForSubject(store, subjectId, periods) {
  let total = 0;
  for (const p of periods) {
    const row = await store.get('HourTotals', { period: p, subjectId });
    if (row) total += row.hours ?? 0;
  }
  return Math.round(total * 100) / 100;
}

/** FR-1003: volunteer dashboard "hours logged this quarter". */
export async function hoursThisQuarter(store, personId, now = new Date()) {
  const q = quarterPeriod(now.toISOString());
  return hoursForSubject(store, `person:${personId}`, monthsForPeriod(q));
}

/** FR-1001: hours report by volunteer or by event, filtered to a period
 * range, optionally broken down by month/quarter/year. Reads only
 * HourTotals keys (never raw signups). */
export async function hoursReport(store, { fromPeriod, toPeriod, groupBy = 'person', detail = 'none' }) {
  const monthKeys = await periodsInRange(fromPeriod, toPeriod);
  // Bucket months into the requested display detail.
  const buckets = new Map(); // bucketLabel -> [months]
  if (detail === 'none') {
    buckets.set('total', monthKeys);
  } else if (detail === 'month') {
    for (const m of monthKeys) buckets.set(m, [m]);
  } else {
    for (const m of monthKeys) {
      const label = detail === 'year' ? m.slice(0, 4) : quarterPeriod(m + '-15T00:00:00Z');
      buckets.set(label, [...(buckets.get(label) ?? []), m]);
    }
  }

  const prefix = groupBy === 'event' ? 'event:' : 'person:';
  const subjectIds = new Set();
  for (const p of monthKeys) {
    const items = await store.query('HourTotals', { pk: p });
    for (const it of items) if (it.subjectId.startsWith(prefix)) subjectIds.add(it.subjectId);
  }

  const rows = [];
  for (const subjectId of [...subjectIds].sort()) {
    const label = subjectId.startsWith('person:')
      ? await labelForPerson(store, subjectId.slice(7))
      : await labelForEvent(store, subjectId.slice(6));
    for (const [bucket, months] of buckets) {
      const hours = await hoursForSubject(store, subjectId, months);
      if (hours === 0 && detail !== 'none') continue;
      rows.push({ subjectId, label, period: bucket, hours });
    }
  }
  rows.sort((a, b) => (a.period !== b.period ? a.period.localeCompare(b.period) : a.label.localeCompare(b.label)));
  return { buckets: [...buckets.keys()], rows };
}

async function labelForPerson(store, personId) {
  const p = await getPerson(store, personId);
  return p ? `${p.firstName} ${p.lastName}` : '[deleted volunteer]';
}
async function labelForEvent(store, eventId) {
  const e = await getEvent(store, eventId);
  return e ? e.title : eventId;
}

/** FR-1002: CSV exports with UTF-8 BOM for Excel. */
export function csv(rows, headers) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map((h) => esc(h.label ?? h)).join(',')];
  for (const r of rows) lines.push(headers.map((h) => esc(typeof h === 'string' ? r[h] : r[h.key])).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export async function exportVolunteersCsv(store) {
  const people = await store.scan('Person');
  const rows = people.map((p) => ({
    first_name: p.firstName, last_name: p.lastName, email: p.email ?? '', phone: p.phone ?? '',
    status: p.status, role: p.role, email_opt_in: p.emailOptIn, sms_opt_in: p.smsOptIn,
    joined_at: p.createdAt, consent_at: p.consentAt ?? '',
  }));
  return csv(rows, ['first_name', 'last_name', 'email', 'phone', 'status', 'role', 'email_opt_in', 'sms_opt_in', 'joined_at', 'consent_at']);
}

export async function exportSignupsCsv(store) {
  const signups = await store.scan('Signup');
  const rows = [];
  for (const s of signups) {
    const shift = await getShift(store, s.shiftId);
    rows.push({
      person_id: s.personId, event_id: s.eventId, shift_id: s.shiftId,
      shift_title: shift?.title ?? '', shift_start: s.shiftStartAt ?? '',
      status: s.status, created_at: s.createdAt,
      scheduled_hours: s.scheduledHours ?? '', actual_hours: s.actualHours ?? '',
      checked_in_at: s.checkedInAt ?? '', checked_out_at: s.checkedOutAt ?? '',
    });
  }
  return csv(rows, ['person_id', 'event_id', 'shift_id', 'shift_title', 'shift_start', 'status', 'created_at', 'scheduled_hours', 'actual_hours', 'checked_in_at', 'checked_out_at']);
}

export async function exportHoursCsv(store, { fromPeriod, toPeriod }) {
  const { rows } = await hoursReport(store, { fromPeriod, toPeriod, groupBy: 'person', detail: 'month' });
  return csv(
    rows.map((r) => ({ subject: r.label, subject_id: r.subjectId, period: r.period, hours: r.hours })),
    ['subject', 'subject_id', 'period', 'hours'],
  );
}
