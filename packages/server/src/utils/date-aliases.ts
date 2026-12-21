/**
 * Date Alias Parsing Utility
 *
 * Supports human-friendly date shortcuts:
 * - Named: 'today', 'yesterday', 'last_week', 'last_month'
 * - Relative: '7d', '30d', '90d', '1m', '3m', '6m', '1y'
 * - ISO 8601: '2025-01-01', '2025-01-01T12:00:00Z', '2025-01-01T12:00:00+03'
 *
 * Calendar-day aliases and date-only inputs use UTC. A datetime without an
 * offset is also interpreted as UTC, while an explicit offset is respected.
 * The server process's local timezone is an accident of where it runs and must
 * not change what the same input means on a laptop versus production.
 *
 * An alias, a relative distance, or a date-only value names a whole day; a
 * datetime names one instant. Range ends keep that difference: `until` includes
 * a named day through its last millisecond but stops a datetime at its instant.
 *
 * Parsing and calendar arithmetic are Temporal's: its ISO 8601 grammar rejects
 * impossible dates and times, and month arithmetic clamps (Mar 31 minus one
 * month is Feb 28) instead of rolling over into the next month the way `Date`
 * setters do.
 */

import { Temporal } from '@js-temporal/polyfill';

/** What an input names: a whole UTC calendar day, or one instant. */
type DatePrecision = 'day' | 'instant';

interface ParsedDateAlias {
  /** Midnight UTC of the named day, or the instant itself. */
  date: Date;
  precision: DatePrecision;
  originalInput: string;
}

type CalendarOffset = { days?: number; months?: number };

// Maps, not object literals: an object lookup would also find inherited keys
// such as `constructor`, so invalid input would resolve instead of throwing.
const NAMED_ALIASES = new Map<string, CalendarOffset>([
  ['today', {}],
  ['yesterday', { days: 1 }],
  ['last_week', { days: 7 }],
  ['last_month', { months: 1 }],
]);

const RELATIVE_UNITS = new Map<string, (value: number) => CalendarOffset>([
  ['d', (value) => ({ days: value })],
  ['w', (value) => ({ days: value * 7 })],
  ['m', (value) => ({ months: value })],
  ['q', (value) => ({ months: value * 3 })],
  ['y', (value) => ({ months: value * 12 })],
]);

/**
 * Parse a date alias into a Date object
 * @param alias - The date alias string (e.g., 'yesterday', '7d', '2025-01-01')
 * @param referenceDate - Optional reference date (defaults to now)
 * @returns ParsedDateAlias object
 * @throws Error if the alias is invalid
 */
export function parseDateAlias(alias: string, referenceDate: Date = new Date()): ParsedDateAlias {
  const raw = alias.trim();
  const unquoted =
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
      ? raw.slice(1, -1).trim()
      : raw;
  const lowered = unquoted.toLowerCase();

  const named = NAMED_ALIASES.get(lowered);
  if (named) {
    return {
      date: utcDayStartBefore(referenceDate, named),
      precision: 'day',
      originalInput: alias,
    };
  }

  const relative = parseRelativeAlias(lowered);
  if (relative) {
    return {
      date: utcDayStartBefore(referenceDate, relative),
      precision: 'day',
      originalInput: alias,
    };
  }

  const iso = parseIsoDate(unquoted);
  if (iso) {
    return { ...iso, originalInput: alias };
  }

  throw new Error(
    `Invalid date alias: "${alias}". ` +
      'Supported formats:\n' +
      '  - Named: today, yesterday, last_week, last_month\n' +
      '  - Relative: 7d, 30d, 90d, 1m, 3m, 6m, 1y (d=days, w=weeks, m=months, q=quarters, y=years)\n' +
      '  - ISO 8601: 2025-01-01 or 2025-01-01T12:00:00Z'
  );
}

/** `<digits><unit>` such as `7d` or `3m`, as the calendar distance it names. */
function parseRelativeAlias(value: string): CalendarOffset | null {
  const toOffset = RELATIVE_UNITS.get(value.slice(-1));
  const digits = value.slice(0, -1);
  if (!toOffset || digits.length === 0) return null;
  for (const char of digits) {
    if (char < '0' || char > '9') return null;
  }
  return toOffset(Number(digits));
}

/**
 * An ISO 8601 date or datetime. A string with an offset (`Z`, `+03`, `+03:00`)
 * is that instant; one without is read as UTC wall time, and names a whole day
 * when it carries no time of day.
 */
function parseIsoDate(value: string): Pick<ParsedDateAlias, 'date' | 'precision'> | null {
  try {
    // Temporal admits an offset only after a time of day, so this is an instant.
    return {
      date: new Date(Temporal.Instant.from(value).epochMilliseconds),
      precision: 'instant',
    };
  } catch {
    // No offset, or not ISO 8601 at all: try it as UTC wall time.
  }
  let wallTime: Temporal.PlainDateTime;
  try {
    wallTime = Temporal.PlainDateTime.from(value);
  } catch {
    return null;
  }
  return {
    date: new Date(wallTime.toZonedDateTime('UTC').epochMilliseconds),
    precision: writesTimeOfDay(value) ? 'instant' : 'day',
  };
}

/**
 * Whether an ISO string Temporal accepted as a wall-clock datetime wrote a time
 * of day. `PlainDateTime` fills a date-only value in with midnight; `PlainTime`
 * rejects it, so its grammar is the test rather than a second hand-rolled one.
 */
function writesTimeOfDay(value: string): boolean {
  try {
    Temporal.PlainTime.from(value);
    return true;
  } catch {
    return false;
  }
}

/** Midnight UTC of the calendar day `offset` before `reference`'s UTC day. */
function utcDayStartBefore(reference: Date, offset: CalendarOffset): Date {
  const day = Temporal.Instant.fromEpochMilliseconds(reference.getTime())
    .toZonedDateTimeISO('UTC')
    .toPlainDate()
    .subtract({ days: offset.days ?? 0, months: offset.months ?? 0 });
  return new Date(day.toZonedDateTime('UTC').epochMilliseconds);
}

/**
 * The last instant an `until` input includes.
 *
 * A named day (an alias, a relative distance, or a date-only value) is included
 * whole, through 23:59:59.999Z, so "until 2025-01-31" keeps the 31st. A
 * datetime bounds at that instant: widening it to the end of its day would let
 * a read as of noon admit the afternoon.
 */
export function parseUntilDate(value: string, referenceDate: Date = new Date()): Date {
  const { date, precision } = parseDateAlias(value, referenceDate);
  if (precision === 'instant') return date;
  const end = new Date(date);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}
