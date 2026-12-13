// Contact normalization (REQUIREMENTS §5).

export function normalizeEmail(email) {
  if (!email) return null;
  const e = String(email).trim().toLowerCase();
  if (!e || !e.includes('@') || e.includes(' ')) return null;
  return e;
}

// E.164-normalize a US/NANP-style phone; returns null if unrecognizable.
// Input is stripped to digits; 10 digits => +1XXXXXXXXXX; 11 starting with 1
// likewise. Anything else stays as +<digits> if it had a + and 8–15 digits.
export function normalizePhone(phone) {
  if (!phone) return null;
  const raw = String(phone).trim();
  if (!raw) return null;
  const hadPlus = raw.startsWith('+');
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  if (hadPlus && digits.length >= 8 && digits.length <= 15) return '+' + digits;
  return null;
}
