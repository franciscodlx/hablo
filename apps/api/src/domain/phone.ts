/** E.164 phone numbers: `+`, country code, up to 15 digits in total. */
const E164 = /^\+[1-9]\d{7,14}$/u;

export function isE164(value: string): boolean {
  return E164.test(value);
}

/**
 * Normalizes what a model or a caller produces ("+1 (555) 123-4567", "+52 55 1234 5678") to E.164,
 * or `null` when it is not a full international number. Numbers without `+` are rejected on purpose:
 * guessing a country would mean calling the wrong person.
 */
export function normalizePhone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('+')) return null;
  const digits = trimmed.slice(1).replace(/[\s().-]/gu, '');
  const candidate = `+${digits}`;
  return isE164(candidate) ? candidate : null;
}

/** Masks a number for logs and screens: keeps the country code and the last 4 digits. */
export function maskPhone(phone: string): string {
  if (phone.length <= 6) return phone;
  return `${phone.slice(0, 3)}${'•'.repeat(phone.length - 7)}${phone.slice(-4)}`;
}
