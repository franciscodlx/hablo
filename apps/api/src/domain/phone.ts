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

/**
 * NANP area codes outside the US and Canada, plus premium-rate codes. They share `+1` with the US, cost
 * many times more and are the classic targets of toll fraud (IRSF, "one ring" callbacks), so allowing
 * `+1` must not allow them (ADR 0017).
 */
const HIGH_RISK_NANP = new Set([
  '242',
  '246',
  '264',
  '268',
  '284',
  '345',
  '441',
  '473',
  '649',
  '658',
  '664',
  '721',
  '758',
  '767',
  '784',
  '809',
  '829',
  '849',
  '868',
  '869',
  '876',
  '900',
  '976',
]);

/** Premium-rate ranges in the other countries Hablo serves by default. */
const HIGH_RISK_PREFIXES = ['+52900', '+3490', '+44909', '+4490'];

/** True for destinations Hablo must never dial or text, whatever the allowed countries say. */
export function isHighRiskDestination(phone: string): boolean {
  if (phone.startsWith('+1') && HIGH_RISK_NANP.has(phone.slice(2, 5))) return true;
  return HIGH_RISK_PREFIXES.some((prefix) => phone.startsWith(prefix));
}

/**
 * Browser clients Hablo issues, as Twilio `client:` addresses (ADR 0015): `hablo-web-…` for voice calls
 * from the browser (Voice JS SDK), `hablo-text-…` for calls by typing. Hablo authenticates both, so neither
 * can be spoofed.
 */
export function isHabloClient(address: string): boolean {
  return /^client:hablo-(?:web|text)-[a-f0-9]{12}$/u.test(address);
}

/**
 * A call by typing (ADR 0025). It lives on the simulated phone network in every mode: its mission, consult
 * and callback never place a real call, so they cost nothing and count toward no dial limit.
 */
export function isTextClient(address: string): boolean {
  return /^client:hablo-text-[a-f0-9]{12}$/u.test(address);
}
