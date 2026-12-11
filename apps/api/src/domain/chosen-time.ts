import { timeZonesFor } from './business-hours.js';

/**
 * A time the caller chose for the call (ADR 0022): "they open at 7", "call tomorrow at 10". The model
 * passes the wall-clock time where the call rings (`2026-12-14T07:00`), and Hablo converts it with that
 * place's time zone. The caller knows the place better than Hablo's default hours, so a chosen time may
 * fall outside them. It may never fall at night (07:00–20:00 local), in the past, or more than a week out.
 */
const EARLIEST = 7 * 60;
const LATEST = 20 * 60;
const MAX_DAYS = 7;

export type ChosenTime =
  | { readonly ok: true; readonly at: Date; readonly timeZone: string }
  | { readonly ok: false; readonly problem: string };

/** The time zone a chosen time is read in: the place's, else the caller's, else UTC. */
export function chosenTimeZone(targetPhone: string, callerPhone: string): string {
  return timeZonesFor(targetPhone)[0] ?? timeZonesFor(callerPhone)[0] ?? 'UTC';
}

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/u;

export function chooseTime(
  local: string,
  place: { readonly targetPhone: string; readonly callerPhone: string },
  now: Date,
): ChosenTime {
  const match = LOCAL.exec(local.trim());
  if (match === null)
    return { ok: false, problem: 'use the local date and time there, like 2026-12-14T07:00' };
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const minutes = hour * 60 + minute;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59)
    return { ok: false, problem: 'that is not a valid date and time' };
  if (minutes < EARLIEST || minutes > LATEST)
    return {
      ok: false,
      problem: 'Hablo only calls between 07:00 and 20:00 their time: ask for another time',
    };
  const timeZone = chosenTimeZone(place.targetPhone, place.callerPhone);
  const at = zonedToUtc({ year, month, day, hour, minute }, timeZone);
  if (at.getTime() <= now.getTime()) return { ok: false, problem: 'that time has already passed there' };
  if (at.getTime() - now.getTime() > MAX_DAYS * 24 * 60 * 60_000)
    return { ok: false, problem: `at most ${MAX_DAYS} days ahead` };
  return { ok: true, at, timeZone };
}

/** "2026-12-14 07:00": the wall clock in `timeZone` at `at`, for prompts and tool results. */
export function localClockText(at: Date, timeZone: string): string {
  const parts = clockParts(at, timeZone);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
}

interface Clock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function clockParts(at: Date, timeZone: string): Clock {
  let format = formatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
  return {
    year: Number(parts['year']),
    month: Number(parts['month']),
    day: Number(parts['day']),
    hour: Number(parts['hour']),
    minute: Number(parts['minute']),
  };
}

/** The instant when the wall clock in `timeZone` shows `clock` (two passes settle DST changes). */
function zonedToUtc(clock: Clock, timeZone: string): Date {
  const wall = Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute);
  let guess = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    const shown = clockParts(new Date(guess), timeZone);
    const shownWall = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute);
    guess += wall - shownWall;
  }
  return new Date(guess);
}
