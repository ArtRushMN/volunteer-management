// Notification templates + outbox enqueue (FR-701, FR-707, FR-706).
// Transactional emails are enqueued inside the domain transaction so a
// rollback cannot send and a retry cannot double-send (ARCHITECTURE §8).

import { ulid } from '../lib/ids.js';

// Editable-by-admin templates (FR-707). Admin edits live in the Template
// table; these are the fallback defaults. Placeholders: {{first_name}},
// {{event_title}}, {{shift_title}}, {{shift_start}}, {{org_name}},
// {{signin_url}}, {{unsubscribe_url}}.
export const ORG_NAME = 'ArtRush MN';

export const DEFAULT_TEMPLATES = {
  verify_email: {
    subject: 'Confirm your email — {{org_name}} volunteering',
    text:
      'Hi {{first_name}},\n\n' +
      'Thanks for volunteering with {{org_name}}! Please confirm your email address:\n\n' +
      '{{verify_url}}\n\n' +
      'The link expires in 24 hours. Once confirmed, our coordinator will review your application.\n',
  },
  welcome: {
    subject: 'Welcome to {{org_name}} volunteering',
    text:
      'Hi {{first_name}},\n\n' +
      'Your volunteer application is approved — welcome! Sign in to see upcoming events and sign up for shifts:\n\n' +
      '{{signin_url}}\n\n' +
      'This link works once and expires in 15 minutes.\n',
  },
  rejected: {
    subject: 'Your {{org_name}} volunteer application',
    text: 'Hi {{first_name}},\n\nThank you for your interest in volunteering with {{org_name}}. ' +
      'After review, we are unable to move forward with your application at this time.\n\n' +
      'We appreciate you reaching out.\n',
  },
  signin: {
    subject: 'Your {{org_name}} sign-in link',
    text:
      'Hi {{first_name}},\n\nUse this single-use link to sign in (it expires in 15 minutes):\n\n{{signin_url}}\n\n' +
      'If you did not request this, you can ignore this email.\n',
  },
  signup_confirm: {
    subject: 'You are signed up: {{event_title}}',
    text: 'Hi {{first_name}},\n\nYou are confirmed for:\n\n  {{event_title}} — {{shift_title}}\n  {{shift_start}}\n\n' +
      'Thank you for volunteering with {{org_name}}!\n',
  },
  signup_cancel: {
    subject: 'Canceled: {{event_title}}',
    text: 'Hi {{first_name}},\n\nYour spot for "{{event_title}}" ({{shift_title}} on {{shift_start}}) has been canceled.\n',
  },
  waitlist_add: {
    subject: 'You are on the waitlist: {{event_title}}',
    text: 'Hi {{first_name}},\n\nThis shift is currently full, but you are on the waitlist for "{{event_title}}" ({{shift_title}}). ' +
      'We will email you automatically if a spot opens.\n',
  },
  waitlist_promote: {
    subject: 'A spot opened up: {{event_title}}',
    text: 'Hi {{first_name}},\n\nGood news — a spot opened up and you are now confirmed for:\n\n  {{event_title}} — {{shift_title}}\n  {{shift_start}}\n',
  },
  assigned: {
    subject: 'You have been assigned: {{event_title}}',
    text: 'Hi {{first_name}},\n\nA coordinator assigned you to:\n\n  {{event_title}} — {{shift_title}}\n  {{shift_start}}\n',
  },
  reminder: {
    subject: 'Reminder: {{event_title}} on {{shift_start}}',
    text: 'Hi {{first_name}},\n\nThis is a reminder that you are scheduled to volunteer:\n\n  {{event_title}} — {{shift_title}}\n  {{shift_start}}\n\n' +
      'Thank you!\n',
  },
  bounce_alert: {
    subject: 'Email bounce: {{email}}',
    text: 'An email sent to {{email}} bounced or was marked invalid.\n\nDetails: {{detail}}\n\nThe contact has been flagged in the volunteer record.',
  },
};

export function renderTemplate(tpl, vars) {
  const fill = (s) =>
    String(s).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`));
  return { subject: fill(tpl.subject), text: fill(tpl.text) };
}

export async function getTemplate(store, name) {
  const override = await store.get('Template', { templateId: name });
  const base = DEFAULT_TEMPLATES[name];
  if (!base) throw new Error('unknown template ' + name);
  return { ...base, ...(override ?? {}), name };
}

/**
 * Build an Outbox item for a transactional email (to be inserted inside a
 * domain transaction). dedupeKey = channel:purpose:businessId so a retried
 * transaction cannot double-send (FR-706).
 */
export function buildOutboxEmail({ purpose, businessId, toEmail, toPersonId, subject, text }) {
  return {
    dedupeKey: `email:${purpose}:${businessId}`,
    channel: 'email',
    status: 'pending',
    to: toEmail,
    toPersonId,
    purpose,
    subject,
    text,
    createdAt: new Date().toISOString(),
    attempts: 0,
  };
}

/** Enqueue a transactional email. All URLs in vars must be absolute; use
 * the helper below with the request origin (or config.baseUrl for jobs). */
export async function enqueueEmail(store, { purpose, businessId, toEmail, toPersonId, template, vars }) {
  const tpl = await getTemplate(store, template ?? purpose);
  const rendered = renderTemplate(tpl, { org_name: ORG_NAME, ...vars });
  const item = buildOutboxEmail({ purpose, businessId, toEmail, toPersonId, ...rendered });
  await store.put('Outbox', item, { op: 'not_exists', attr: 'dedupeKey' });
  return item;
}
