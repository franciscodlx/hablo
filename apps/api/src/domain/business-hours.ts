/**
 * When a business is likely to pick up (ADR 0021): weekdays, 9:00 to 17:00 in the time zone of its phone
 * number. A number only says roughly where it rings, so a number that spans several zones (a US number
 * with an unknown area code) is open only when it is open in all of them. Numbers from countries not in
 * the table have no known hours: Hablo does not invent them and calls right away.
 */

/** Opening time, and the last minute a call may start (calls last a few minutes). */
const OPENS_AT = 9 * 60;
const LAST_START = 16 * 60 + 45;
const STEP_MINUTES = 15;
/** A week and a day: enough to get past any weekend from any time zone. */
const SEARCH_DAYS = 8;

const EASTERN = 'America/New_York';
const CENTRAL = 'America/Chicago';
const MOUNTAIN = 'America/Denver';
const ARIZONA = 'America/Phoenix';
const PACIFIC = 'America/Los_Angeles';

/** North American area codes of the largest cities. Every other NANP number gets the four US zones. */
const AREA_CODES: Readonly<Record<string, string>> = {
  ...zone(EASTERN, [
    '201',
    '202',
    '203',
    '212',
    '215',
    '216',
    '239',
    '267',
    '301',
    '302',
    '305',
    '313',
    '321',
    '347',
    '404',
    '407',
    '410',
    '412',
    '416',
    '437',
    '438',
    '443',
    '470',
    '508',
    '513',
    '514',
    '516',
    '551',
    '561',
    '571',
    '585',
    '614',
    '617',
    '631',
    '646',
    '647',
    '678',
    '703',
    '704',
    '716',
    '718',
    '727',
    '754',
    '757',
    '770',
    '781',
    '786',
    '813',
    '845',
    '856',
    '857',
    '862',
    '904',
    '905',
    '908',
    '914',
    '917',
    '919',
    '929',
    '954',
    '973',
    '980',
  ]),
  ...zone(CENTRAL, [
    '210',
    '214',
    '224',
    '262',
    '281',
    '312',
    '314',
    '316',
    '346',
    '402',
    '414',
    '469',
    '479',
    '501',
    '504',
    '512',
    '615',
    '612',
    '629',
    '630',
    '651',
    '682',
    '708',
    '713',
    '737',
    '773',
    '815',
    '816',
    '817',
    '832',
    '847',
    '901',
    '952',
    '972',
  ]),
  ...zone(MOUNTAIN, ['303', '385', '403', '505', '587', '720', '801', '915']),
  ...zone(ARIZONA, ['480', '520', '602', '623', '928']),
  ...zone(PACIFIC, [
    '206',
    '209',
    '213',
    '253',
    '279',
    '310',
    '323',
    '360',
    '408',
    '415',
    '424',
    '425',
    '442',
    '503',
    '510',
    '530',
    '559',
    '562',
    '604',
    '619',
    '626',
    '628',
    '650',
    '657',
    '661',
    '669',
    '702',
    '707',
    '714',
    '725',
    '747',
    '760',
    '778',
    '805',
    '818',
    '831',
    '858',
    '909',
    '916',
    '925',
    '949',
    '951',
    '971',
  ]),
};

/** Mexican area codes outside Central time (most of the country, including the default). */
const MEXICO_AREA_CODES: Readonly<Record<string, string>> = {
  ...zone('America/Tijuana', ['646', '664', '665', '686']),
  ...zone('America/Hermosillo', ['622', '631', '642', '644', '653', '662']),
  ...zone('America/Mazatlan', ['612', '624', '667', '669', '687', '694']),
  ...zone('America/Cancun', ['983', '984', '998']),
};

/** Country calling codes with a single business time zone, longest first where they overlap. */
const COUNTRIES: readonly (readonly [string, string])[] = [
  ['+351', 'Europe/Lisbon'],
  ['+34', 'Europe/Madrid'],
  ['+33', 'Europe/Paris'],
  ['+44', 'Europe/London'],
  ['+49', 'Europe/Berlin'],
  ['+39', 'Europe/Rome'],
  ['+31', 'Europe/Amsterdam'],
  ['+55', 'America/Sao_Paulo'],
  ['+54', 'America/Argentina/Buenos_Aires'],
  ['+56', 'America/Santiago'],
  ['+57', 'America/Bogota'],
  ['+51', 'America/Lima'],
];

function zone(timeZone: string, codes: readonly string[]): Record<string, string> {
  return Object.fromEntries(codes.map((code) => [code, timeZone]));
}

/** The time zones a number may ring in; empty when Hablo cannot tell. */
export function timeZonesFor(phone: string): readonly string[] {
  if (phone.startsWith('+1')) {
    const known = AREA_CODES[phone.slice(2, 5)];
    return known === undefined ? [EASTERN, CENTRAL, MOUNTAIN, PACIFIC] : [known];
  }
  if (phone.startsWith('+52')) return [MEXICO_AREA_CODES[phone.slice(3, 6)] ?? 'America/Mexico_City'];
  const country = COUNTRIES.find(([prefix]) => phone.startsWith(prefix));
  return country === undefined ? [] : [country[1]];
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function localClock(timeZone: string, at: Date): { readonly weekday: string; readonly minutes: number } {
  let format = formatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
  return {
    weekday: parts['weekday'] ?? '',
    minutes: Number(parts['hour'] ?? 0) * 60 + Number(parts['minute'] ?? 0),
  };
}

function openIn(timeZone: string, at: Date): boolean {
  const { weekday, minutes } = localClock(timeZone, at);
  return weekday !== 'Sat' && weekday !== 'Sun' && minutes >= OPENS_AT && minutes <= LAST_START;
}

/** Whether a call to `phone` may start at `at`. Unknown places are always open. */
export function isOpen(phone: string, at: Date): boolean {
  return timeZonesFor(phone).every((timeZone) => openIn(timeZone, at));
}

/**
 * The first moment, from `from` on, when a call to `phone` may start: `from` itself if it is open then.
 * Searched on a quarter-hour grid, which every opening time falls on (half-hour zones included).
 */
export function nextOpening(phone: string, from: Date): Date {
  if (isOpen(phone, from)) return from;
  const stepMs = STEP_MINUTES * 60_000;
  const first = Math.ceil(from.getTime() / stepMs) * stepMs;
  const last = from.getTime() + SEARCH_DAYS * 24 * 60 * 60_000;
  for (let at = first; at <= last; at += stepMs) {
    const candidate = new Date(at);
    if (isOpen(phone, candidate)) return candidate;
  }
  // Zones that never overlap in business hours (not possible with the table above): do not wait forever.
  return from;
}
