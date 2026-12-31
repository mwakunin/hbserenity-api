/** Where the properties are, and therefore what "today" means to a stay. */
export const BUSINESS_TIME_ZONE = "Africa/Nairobi";

/**
 * The calendar day, as the booking columns store it.
 *
 * `check_in` and `check_out` are `date`, not `timestamp` — a stay is a
 * calendar range, not an instant. Anything comparing "now" against them has to
 * reduce now to the same shape, and every such place must reduce it the *same*
 * way: reconciliation deciding a stay is over and a handler deciding a stay has
 * begun cannot be allowed to disagree about what day it is.
 *
 * That day is Kenya's, not UTC's. The dates on a booking mean local calendar
 * days — a guest arriving on the 1st means the 1st in Nairobi — and Kenya is
 * UTC+3, so for the first three hours of each Kenyan day UTC still reports
 * yesterday. Read in UTC, a stay beginning today looks like it begins tomorrow
 * for those three hours, and one that ended today looks unfinished.
 *
 * The time zone is passed explicitly rather than read from TZ, because the
 * container sets `TZ=UTC` on purpose: the database is UTC and the process must
 * not drift from it. Only this calendar question is local.
 */
const dayParts = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  // Pinned so the parts are Gregorian and written in Latin digits whatever the
  // host's defaults are.
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function todayInBusinessZone(): string {
  // Assembled from typed parts rather than read off a formatted string.
  // `toLocaleDateString("en-CA")` happens to print YYYY-MM-DD, but only while
  // en-CA actually resolves; on a build whose ICU data lacks it the call
  // silently falls back and returns something like 9/1/2026. Nothing throws —
  // the string simply stops being comparable to a date column, and
  // `"2026-09-01" <= "9/1/2026"` is true, so every stay would look already
  // begun and every confirmed booking already finished. Taking the parts by
  // name cannot go wrong that way.
  const parts = dayParts.formatToParts(new Date());
  const value = (type: string) => parts.find(p => p.type === type)?.value ?? "";

  return `${value("year")}-${value("month")}-${value("day")}`;
}

/** The day `count` days after `day`, or before it when negative. */
export function addDays(day: string, count: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/**
 * The same day of the month, `count` months later.
 *
 * A month without that day gives its last one: a month from 31 January is the
 * end of February, where `setUTCMonth` alone would answer 3 March.
 */
export function addMonths(day: string, count: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month + count, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + count, Math.min(date, lastDay)))
    .toISOString()
    .slice(0, 10);
}

/**
 * The instant a calendar day begins in the business zone.
 *
 * `payments.created_at` is a `timestamptz`, but "how much did we take in
 * September" is a question about Kenyan calendar days. Reading the boundary in
 * UTC shifts the window three hours: money taken at 01:00 Nairobi on the 1st
 * was received at 22:00 UTC on the previous day, so a UTC-bounded September
 * both drops the first three hours of the 1st and picks up the last three of
 * August. Small, and exactly the kind of discrepancy that makes a revenue
 * figure impossible to reconcile against anything else.
 *
 * The offset is derived from the zone rather than written as +03:00. Kenya has
 * not observed DST since 1960 so the constant would be right today, but it
 * would silently stop being right the moment `BUSINESS_TIME_ZONE` changed —
 * and that is one edit away.
 */
const zonedParts = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** How far the zone's wall clock is ahead of UTC at a given instant. */
function offsetMsAt(instant: Date): number {
  const parts = zonedParts.formatToParts(instant);
  const value = (type: string) => Number(parts.find(p => p.type === type)?.value);

  // Hour 24 is how en-US with hour12:false spells midnight.
  const hour = value("hour") % 24;

  const wallClockAsUtc = Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    hour,
    value("minute"),
    value("second"),
  );

  return wallClockAsUtc - instant.getTime();
}

export function startOfBusinessDay(day: string): Date {
  const midnightUtc = Date.parse(`${day}T00:00:00Z`);

  // Two passes: the offset is looked up at an instant, and the instant is what
  // is being solved for. The first guess lands within a day of the answer,
  // which is close enough for the second to read the correct offset — the
  // standard way round this, and exact for a zone whose offset is fixed.
  const guess = new Date(midnightUtc - offsetMsAt(new Date(midnightUtc)));

  return new Date(midnightUtc - offsetMsAt(guess));
}
