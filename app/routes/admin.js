// Admin area: applicant review (FR-104), roles (FR-1101), settings
// (FR-1102), audit (FR-1103), flags (FR-1104), templates (FR-707),
// reporting & exports (FR-1001–1003), privacy ops (FR-1201–1202), and
// force-sign-out (§6).

import { Router } from 'express';
import { requireRole, flash } from '../lib/http.js';
import { getFlag, setFlag, getSetting, setSetting } from '../lib/config.js';
import {
  listPeople, getPerson, approvePerson, rejectPerson, deferPerson, setRole, setStatus, forceSignOut,
} from '../domain/people.js';
import { recordAudit, listAudit } from '../domain/audit.js';
import { exportPersonData, anonymizePerson } from '../domain/privacy.js';
import { hoursReport, exportVolunteersCsv, exportSignupsCsv, exportHoursCsv } from '../domain/reporting.js';
import { rebuildHourRollups } from '../domain/attendance.js';
import { DEFAULT_TEMPLATES, getTemplate } from '../domain/notifications.js';
import { rejectSchema, roleSchema, statusSchema, settingsSchema, templateSchema } from '../lib/validation.js';
import { currentQuarterPeriod, quarterPeriod } from '../lib/dates.js';
import { fmtDateTime } from '../lib/dates.js';

export function adminRoutes(ctx) {
  const r = Router();
  const admin = requireRole('admin');
  const staff = requireRole('coordinator');

  // FR-104 — applicant review (coordinators may review too).
  r.get('/admin/applicants', staff, async (req, res, next) => {
    try {
      const pending = await listPeople(ctx.store, { status: 'pending' });
      res.render('admin/applicants', { title: 'Applicants', applicants: pending, fmtDateTime });
    } catch (e) { next(e); }
  });

  r.post('/admin/applicants/:personId/approve', staff, async (req, res, next) => {
    try {
      const result = await approvePerson(ctx, req.user.personId, req.params.personId, req.baseUrl);
      flash(res, result.ok ? 'ok' : 'error', result.ok ? 'Applicant approved; welcome email queued.' : approvalMessage(result.error));
      res.redirect('/admin/applicants');
    } catch (e) { next(e); }
  });

  r.post('/admin/applicants/:personId/reject', staff, async (req, res, next) => {
    try {
      const parsed = rejectSchema.safeParse(req.body);
      const result = await rejectPerson(ctx, req.user.personId, req.params.personId, parsed.success ? parsed.data.reason : '');
      flash(res, result.ok ? 'ok' : 'error', result.ok ? 'Applicant rejected.' : 'Could not reject (already decided?).');
      res.redirect('/admin/applicants');
    } catch (e) { next(e); }
  });

  r.post('/admin/applicants/:personId/defer', staff, async (req, res, next) => {
    try {
      await deferPerson(ctx, req.user.personId, req.params.personId);
      flash(res, 'ok', 'Deferred — stays in the pending list.');
      res.redirect('/admin/applicants');
    } catch (e) { next(e); }
  });

  // People roster (full PII: admin + coordinator per §4).
  r.get('/admin/people', staff, async (req, res, next) => {
    try {
      const people = await listPeople(ctx.store, { q: req.query.q, status: req.query.status, role: req.query.role });
      res.render('admin/people', { title: 'People', people, q: req.query.q ?? '', statusFilter: req.query.status ?? '', roleFilter: req.query.role ?? '' });
    } catch (e) { next(e); }
  });

  r.get('/admin/people/:personId', staff, async (req, res, next) => {
    try {
      const person = await getPerson(ctx.store, req.params.personId);
      if (!person) return res.status(404).render('error', { title: 'Not found', message: 'No such person.' });
      const profile = await ctx.store.get('VolunteerProfile', { personId: person.personId });
      const notes = await ctx.store.query('Note', { pk: person.personId });
      const signups = (await ctx.store.scan('Signup', { filter: { op: '=', left: 'personId', right: { val: person.personId } } }))
        .sort((a, b) => (a.shiftStartAt < b.shiftStartAt ? 1 : -1));
      res.render('admin/person', { title: `${person.firstName} ${person.lastName}`, person, profile, notes, signups, fmtDateTime });
    } catch (e) { next(e); }
  });

  // FR-1101 — roles.
  r.post('/admin/people/:personId/role', admin, async (req, res, next) => {
    try {
      const parsed = roleSchema.safeParse(req.body);
      if (!parsed.success) { flash(res, 'error', 'Unknown role.'); return res.redirect('/admin/people'); }
      const result = await setRole(ctx, req.user.personId, req.params.personId, parsed.data.role);
      flash(res, result.ok ? 'ok' : 'error', result.ok ? 'Role updated.' : 'Could not change role.');
      res.redirect(`/admin/people/${req.params.personId}`);
    } catch (e) { next(e); }
  });

  r.post('/admin/people/:personId/status', admin, async (req, res, next) => {
    try {
      const parsed = statusSchema.safeParse(req.body);
      if (!parsed.success) { flash(res, 'error', 'Unknown status.'); return res.redirect('/admin/people'); }
      const result = await setStatus(ctx, req.user.personId, req.params.personId, parsed.data.status);
      flash(res, result.ok ? 'ok' : 'error', result.ok ? `Status set to ${parsed.data.status}.` : 'Could not change status.');
      res.redirect(`/admin/people/${req.params.personId}`);
    } catch (e) { next(e); }
  });

  // §6 — force sign-out (revokes sessions).
  r.post('/admin/people/:personId/sign-out', admin, async (req, res, next) => {
    try {
      const { count } = await forceSignOut(ctx, req.user.personId, req.params.personId);
      flash(res, 'ok', `Signed out of all devices (${count} session(s)).`);
      res.redirect(`/admin/people/${req.params.personId}`);
    } catch (e) { next(e); }
  });

  // FR-1201 — admin data export for a person.
  r.get('/admin/people/:personId/export', admin, async (req, res, next) => {
    try {
      const data = await exportPersonData(ctx.store, req.params.personId);
      if (!data) return res.status(404).render('error', { title: 'Not found', message: 'No such person.' });
      res.setHeader('Content-Disposition', `attachment; filename="artrushmn-person-${req.params.personId}.json"`);
      res.json(data);
    } catch (e) { next(e); }
  });

  // FR-1202 — anonymize (single supported deletion path).
  r.post('/admin/people/:personId/anonymize', admin, async (req, res, next) => {
    try {
      if (req.body.confirm !== 'ANONYMIZE') {
        flash(res, 'error', 'Type ANONYMIZE to confirm.');
        return res.redirect(`/admin/people/${req.params.personId}`);
      }
      const result = await anonymizePerson(ctx, req.user.personId, req.params.personId);
      flash(res, result.ok ? 'ok' : 'error', result.ok ? 'Person anonymized; hour totals preserved.' : 'Not found.');
      res.redirect('/admin/people');
    } catch (e) { next(e); }
  });

  r.post('/admin/rollups/rebuild', admin, async (req, res, next) => {
    try {
      const { rows } = await rebuildHourRollups(ctx);
      flash(res, 'ok', `Hour rollups rebuilt (${rows} rows).`);
      res.redirect('/admin/reports');
    } catch (e) { next(e); }
  });

  // FR-1103 — read-only audit log.
  r.get('/admin/audit', admin, async (req, res, next) => {
    try {
      const actor = req.query.actor ?? null;
      const entries = await listAudit(ctx.store, { actorId: actor || undefined, from: req.query.from, to: req.query.to });
      res.render('admin/audit', { title: 'Audit log', entries, actor: actor ?? '', from: req.query.from ?? '', to: req.query.to ?? '', fmtDateTime });
    } catch (e) { next(e); }
  });

  // FR-1102 — settings (from address/name; credentials live in SSM/env,
  // never in the app DB).
  r.get('/admin/settings', admin, async (req, res, next) => {
    try {
      const settings = {
        emailFromAddress: await getSetting(ctx.store, 'emailFromAddress', ctx.config.emailFromAddress),
        emailFromName: await getSetting(ctx.store, 'emailFromName', ctx.config.emailFromName),
        appBaseUrl: await getSetting(ctx.store, 'appBaseUrl', ''),
      };
      res.render('admin/settings', { title: 'Settings', settings, errors: {} });
    } catch (e) { next(e); }
  });

  r.post('/admin/settings', admin, async (req, res, next) => {
    try {
      const parsed = settingsSchema.safeParse(req.body);
      if (!parsed.success) {
        const errors = {};
        for (const issue of parsed.error.issues) errors[issue.path[0]] = issue.message;
        return res.status(400).render('admin/settings', { title: 'Settings', settings: req.body, errors });
      }
      await setSetting(ctx.store, 'emailFromAddress', parsed.data.emailFromAddress);
      await setSetting(ctx.store, 'emailFromName', parsed.data.emailFromName);
      await setSetting(ctx.store, 'appBaseUrl', String(req.body.appBaseUrl ?? '').trim());
      await recordAudit(ctx.store, { actorId: req.user.personId, action: 'settings_changed', targetType: 'Settings', targetId: 'email' });
      flash(res, 'ok', 'Settings saved.');
      res.redirect('/admin/settings');
    } catch (e) { next(e); }
  });

  // FR-1104 — kill switches without redeploy.
  r.get('/admin/flags', admin, async (req, res, next) => {
    try {
      const flags = {
        EMAIL_CHANNEL_ENABLED: await getFlag(ctx.store, ctx.config, 'EMAIL_CHANNEL_ENABLED'),
        SMS_CHANNEL_ENABLED: await getFlag(ctx.store, ctx.config, 'SMS_CHANNEL_ENABLED'),
        REMINDERS_ENABLED: await getFlag(ctx.store, ctx.config, 'REMINDERS_ENABLED'),
      };
      res.render('admin/flags', { title: 'Feature flags', flags });
    } catch (e) { next(e); }
  });

  r.post('/admin/flags/:name', admin, async (req, res, next) => {
    try {
      const name = String(req.params.name);
      if (!(name in ctx.config.flagDefaults)) { flash(res, 'error', 'Unknown flag.'); return res.redirect('/admin/flags'); }
      const nextValue = req.body.enabled === 'true';
      await setFlag(ctx.store, name, nextValue);
      await recordAudit(ctx.store, { actorId: req.user.personId, action: 'flag_changed', targetType: 'Settings', targetId: name, after: { enabled: nextValue } });
      flash(res, 'ok', `${name} ${nextValue ? 'enabled' : 'disabled'}. Takes effect on the next send — no redeploy.`);
      res.redirect('/admin/flags');
    } catch (e) { next(e); }
  });

  // FR-707 — editable notification templates with preview.
  r.get('/admin/templates', admin, async (req, res, next) => {
    try {
      const names = Object.keys(DEFAULT_TEMPLATES);
      const templates = {};
      for (const n of names) templates[n] = await getTemplate(ctx.store, n);
      res.render('admin/templates', { title: 'Email templates', templates, selected: req.query.name ?? names[0], preview: null });
    } catch (e) { next(e); }
  });

  r.post('/admin/templates/:name', admin, async (req, res, next) => {
    try {
      if (!(req.params.name in DEFAULT_TEMPLATES)) { flash(res, 'error', 'Unknown template.'); return res.redirect('/admin/templates'); }
      const parsed = templateSchema.safeParse(req.body);
      if (!parsed.success) {
        const errors = parsed.error.issues.map((i) => i.message).join(' ');
        flash(res, 'error', `Template not saved: ${errors}`);
        return res.redirect(`/admin/templates?name=${req.params.name}`);
      }
      await ctx.store.put('Template', { templateId: req.params.name, subject: parsed.data.subject, text: parsed.data.text, updatedAt: new Date().toISOString() });
      await recordAudit(ctx.store, { actorId: req.user.personId, action: 'template_changed', targetType: 'Settings', targetId: req.params.name });
      flash(res, 'ok', 'Template saved. Future sends use it.');
      res.redirect(`/admin/templates?name=${req.params.name}`);
    } catch (e) { next(e); }
  });

  r.post('/admin/templates/:name/reset', admin, async (req, res, next) => {
    try {
      await ctx.store.del('Template', { templateId: req.params.name });
      flash(res, 'ok', 'Template reset to the default.');
      res.redirect(`/admin/templates?name=${req.params.name}`);
    } catch (e) { next(e); }
  });

  // FR-1001 — hours report.
  r.get('/admin/reports', staff, async (req, res, next) => {
    try {
      const q = currentQuarterPeriod(ctx.clock.now());
      const fromPeriod = String(req.query.from ?? q);
      const toPeriod = String(req.query.to ?? q);
      const groupBy = ['person', 'event'].includes(req.query.groupBy) ? req.query.groupBy : 'person';
      const detail = ['none', 'month', 'quarter', 'year'].includes(req.query.detail) ? req.query.detail : 'none';
      const report = await hoursReport(ctx.store, { fromPeriod, toPeriod, groupBy, detail });
      res.render('admin/reports', { title: 'Hours report', report, fromPeriod, toPeriod, groupBy, detail });
    } catch (e) { next(e); }
  });

  // FR-1002 — CSV exports (UTF-8 BOM handled in the csv helper).
  r.get('/admin/reports/hours.csv', staff, async (req, res, next) => {
    try {
      const q = currentQuarterPeriod(ctx.clock.now());
      const csvText = await exportHoursCsv(ctx.store, {
        fromPeriod: String(req.query.from ?? q),
        toPeriod: String(req.query.to ?? q),
      });
      sendCsv(res, `artrushmn-hours-${String(req.query.from ?? q)}.csv`, csvText);
    } catch (e) { next(e); }
  });

  r.get('/admin/exports/volunteers.csv', admin, async (req, res, next) => {
    try {
      sendCsv(res, 'artrushmn-volunteers.csv', await exportVolunteersCsv(ctx.store));
    } catch (e) { next(e); }
  });

  r.get('/admin/exports/signups.csv', admin, async (req, res, next) => {
    try {
      sendCsv(res, 'artrushmn-signups.csv', await exportSignupsCsv(ctx.store));
    } catch (e) { next(e); }
  });

  return r;
}

function sendCsv(res, filename, body) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(body);
}

function approvalMessage(error) {
  if (error === 'email_unverified') return 'Cannot approve yet: the applicant has not confirmed their email.';
  if (error === 'not_pending') return 'This applicant has already been decided.';
  return 'Could not approve.';
}
