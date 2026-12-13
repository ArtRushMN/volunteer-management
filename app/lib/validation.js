// Zod schemas at every boundary (ARCHITECTURE §3, NFR-18). Single source of
// truth for forms.

import { z } from 'zod';

const trim = (min, max, label) =>
  z.string().trim().min(1, `${label} is required.`).max(max, `${label} is too long.`);

export const applySchema = z.object({
  firstName: trim(1, 80, 'First name'),
  lastName: trim(1, 80, 'Last name'),
  email: z.string().trim().email('Enter a valid email address.'),
  phone: z.string().trim().max(24, 'Phone looks off.').optional().or(z.literal('')),
  interests: z.string().trim().max(2000).optional().or(z.literal('')),
  notes: z.string().trim().max(2000).optional().or(z.literal('')),
  smsOptIn: z
    .union([z.literal('on'), z.literal('true'), z.boolean()])
    .optional()
    .transform((v) => v === 'on' || v === true || v === 'true'),
});

export const eventSchema = z.object({
  title: trim(1, 200, 'Title'),
  description: z.string().trim().max(8000).optional().or(z.literal('')),
  location: z.string().trim().max(500).optional().or(z.literal('')),
  startAt: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use the date and time pickers.'),
  endAt: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use the date and time pickers.'),
  contactEmail: z.string().trim().email().optional().or(z.literal('')),
  isPublic: z.union([z.literal('on'), z.boolean()]).optional().transform((v) => v !== 'off' && v !== false),
});

export const shiftSchema = z.object({
  title: trim(1, 200, 'Shift title'),
  startAt: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use the date and time pickers.'),
  endAt: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use the date and time pickers.'),
  capacity: z.coerce.number().int().min(1, 'Capacity must be at least 1.').max(1000),
  notes: z.string().trim().max(2000).optional().or(z.literal('')),
  openToPublic: z.union([z.literal('on'), z.boolean()]).optional().transform((v) => v === 'on' || v === true),
});

export const profileSchema = z.object({
  firstName: trim(1, 80, 'First name'),
  lastName: trim(1, 80, 'Last name'),
  phone: z.string().trim().max(24).optional().or(z.literal('')),
});

export const emailChangeSchema = z.object({
  email: z.string().trim().email('Enter a valid email address.'),
});

export const availabilitySchema = z.object({
  weekday: z.coerce.number().int().min(0, '').max(6),
  startTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Use HH:MM.'),
  endTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Use HH:MM.'),
});

export const roleSchema = z.object({ role: z.enum(['volunteer', 'coordinator', 'admin']) });
export const statusSchema = z.object({ status: z.enum(['active', 'paused', 'inactive', 'blocked']) });

export const rejectSchema = z.object({ reason: z.string().trim().max(2000).optional().or(z.literal('')) });

export const settingsSchema = z.object({
  emailFromAddress: z.string().trim().email('Enter a valid from address.'),
  emailFromName: z.string().trim().min(1).max(120),
});

export const templateSchema = z.object({
  subject: z.string().trim().min(1, 'Subject is required.').max(500),
  text: z.string().trim().min(1, 'Body is required.').max(20000),
});

export const hoursAdjustSchema = z.object({
  actualHours: z.coerce.number().min(0).max(24),
});
