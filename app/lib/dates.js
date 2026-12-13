// Date helpers. Store UTC ISO-8601, display America/Chicago
// (REQUIREMENTS §11). Luxon keeps DST honest — the most likely silent
// defect per ARCHITECTURE.md §15.

import { Settings, DateTime, Duration } from 'luxon';

Settings.defaultZone = 'America/Chicago';

export const TZ = 'America/Chicago';

/** Parse a `YYYY-MM-DDTHH:mm` form value (typed in local wall time) to UTC ISO. */
export function localFormToUtcIso(value, zone = TZ) {
  const dt = DateTime.fromFormat(String(value).trim(), "yyyy-MM-dd'T'HH:mm", { zone });
  if (!dt.isValid) return null;
  return dt.toUTC().toISO();
}

/** Format a UTC ISO string for display in America/Chicago. */
export function fmtDateTime(iso, opts = {}) {
  if (!iso) return '—';
  const dt = DateTime.fromISO(iso, { zone: TZ });
  if (!dt.isValid) return String(iso);
  return dt.toLocaleString(opts.withSeconds ? DateTime.DATETIME_MED : DateTime.DATETIME_SHORT);
}

export function fmtTime(iso) {
  if (!iso) return '—';
  return DateTime.fromISO(iso, { zone: TZ }).toLocaleString(DateTime.TIME_SIMPLE);
}

export function fmtDate(iso) {
  if (!iso) return '—';
  return DateTime.fromISO(iso, { zone: TZ }).toLocaleString(DateTime.DATE_MED);
}

export function nowIso() {
  return DateTime.utc().toISO();
}

export function addMs(iso, ms) {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

/** Scheduled hours between two UTC ISO stamps, rounded to 2 decimals. */
export function hoursBetween(startIso, endIso) {
  if (!startIso || !endIso) return 0;
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  return Math.max(0, Math.round((ms / 3_600_000) * 100) / 100);
}

/** `2026-Q1` style period key (grant reporting, ARCHITECTURE §13). */
export function quarterPeriod(iso) {
  const dt = DateTime.fromISO(iso, { zone: TZ });
  return `${dt.year}-Q${Math.floor((dt.month - 1) / 3) + 1}`;
}

export function quarterStartIso(period) {
  const [y, q] = period.split('-Q');
  const startMonth = (Number(q) - 1) * 3 + 1;
  return DateTime.fromObject({ year: Number(y), month: startMonth, day: 1, hour: 0 }, { zone: TZ }).toUTC().toISO();
}
export function quarterEndIso(period) {
  const [y, q] = period.split('-Q');
  const endMonth = (Number(q) - 1) * 3 + 3;
  return DateTime.fromObject({ year: Number(y), month: endMonth, day: 1, hour: 0, minute: 59, second: 59, millisecond: 999 }, { zone: TZ })
    .endOf('month')
    .toUTC()
    .toISO();
}

export function currentQuarterPeriod(now = DateTime.utc()) {
  const dt = now instanceof Date ? DateTime.fromJSDate(now) : now;
  const local = dt.setZone(TZ);
  return `${local.year}-Q${Math.floor((local.month - 1) / 3) + 1}`;
}

export function monthPeriod(iso) {
  const dt = DateTime.fromISO(iso, { zone: TZ });
  return `${dt.year}-${String(dt.month).padStart(2, '0')}`;
}

/** Format a UTC ISO string for a datetime-local input as America/Chicago
 * wall time (the forms are labeled and parsed in that zone). */
export function toLocalInput(iso) {
  if (!iso) return '';
  const dt = DateTime.fromISO(iso, { zone: TZ });
  if (!dt.isValid) return '';
  return dt.toFormat("yyyy-MM-dd'T'HH:mm");
}

/** Ranges overlap: [aStart,aEnd) vs [bStart,bEnd). */
export function overlaps(aStart, aEnd, bStart, bEnd) {
  return new Date(aStart) < new Date(bEnd) && new Date(bStart) < new Date(aEnd);
}

/**
 * Convert a wall-time local string to UTC ISO with DST awareness.
 * Used for recurring-availability windows (weekday HH:mm in America/Chicago).
 */
export function localTimeToUtc(iso, hour, minute) {
  const base = DateTime.fromISO(iso, { zone: TZ });
  return base.set({ hour, minute }).toUTC().toISO();
}

export function durationHours(hours) {
  return Duration.fromObject({ hours: hours }).toObject().hours ?? 0;
}

export { DateTime };
