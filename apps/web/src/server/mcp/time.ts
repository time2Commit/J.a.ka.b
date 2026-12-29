/**
 * Dates of the MCP tools. A model reads and writes times of the workspace time zone, never UTC,
 * so that it cannot get the offset wrong. All-day entries are calendar days (stored as UTC
 * midnight with an exclusive end, the same convention as the calendar).
 */

const DAY = 86_400_000;

const INPUT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** The wall clock of `instant` in `timeZone`, as `YYYY-MM-DDTHH:mm`. */
export function toLocal(instant: Date, timeZone: string): string {
  return new Date(wallClock(instant.getTime(), timeZone)).toISOString().slice(0, 16);
}

/** The wall clock of `instant` in `timeZone`, written as if it were a UTC timestamp. */
function wallClock(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(instant)
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

export interface LocalInput {
  /** `YYYY-MM-DD` of the workspace calendar. */
  date: string;
  /** The instant: midnight of the day when only a day was given. */
  instant: Date;
  dayOnly: boolean;
}

/** Reads `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm` of the workspace time zone; null when not a date. */
export function parseLocal(value: string, timeZone: string): LocalInput | null {
  const match = INPUT.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour = "0", minute = "0", second = "0"] = match;
  const wall = Date.UTC(+year!, +month! - 1, +day!, +hour, +minute, +second);
  const date = `${year}-${month}-${day}`;
  // `Date.UTC` rolls 30 February over to March: such a date is refused instead.
  if (new Date(wall).toISOString().slice(0, 10) !== date || +hour > 23 || +minute > 59) return null;

  // The offset depends on the instant it is read at: the second pass settles clock changes.
  let instant = wall - (wallClock(wall, timeZone) - wall);
  instant = wall - (wallClock(instant, timeZone) - instant);
  return { date, instant: new Date(instant), dayOnly: match[4] === undefined };
}

/** The day `days` after `date` (`YYYY-MM-DD`). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** The same wall clock time `days` days later, whatever the clocks did in between. */
export function addLocalDays(instant: Date, days: number, timeZone: string): Date | null {
  const local = toLocal(instant, timeZone);
  return parseLocal(addDays(local.slice(0, 10), days) + local.slice(10), timeZone)?.instant ?? null;
}

export interface Range {
  /** Timed entries overlap `[from, to)`. */
  from: Date;
  to: Date;
  /** All-day entries overlap the days `[fromDate, endDate)`. */
  fromDate: string;
  endDate: string;
}

/** A range asked by a tool: a day given as the end is included in it. */
export function parseRange(from: string, to: string, timeZone: string): Range | null {
  const start = parseLocal(from, timeZone);
  const end = parseLocal(to, timeZone);
  if (!start || !end) return null;
  // The day after 9999-12-31 cannot be written: such a range is refused like any bad date.
  const until = end.dayOnly ? parseLocal(addDays(end.date, 1), timeZone)?.instant : end.instant;
  if (!until || until <= start.instant) return null;
  return {
    from: start.instant,
    to: until,
    fromDate: start.date,
    endDate: addDays(toLocal(new Date(until.getTime() - 1), timeZone).slice(0, 10), 1),
  };
}

/** The instants to query so that no entry of the range is missed, all-day ones included. */
export const queryWindow = ({ from, to }: Range) => ({
  from: new Date(from.getTime() - DAY),
  to: new Date(to.getTime() + DAY),
});

interface Span {
  start: string;
  end: string;
  allDay: boolean;
}

export function inRange({ start, end, allDay }: Span, range: Range): boolean {
  if (allDay) return start.slice(0, 10) < range.endDate && end.slice(0, 10) > range.fromDate;
  return new Date(start) < range.to && new Date(end) > range.from;
}

/** How a tool shows when something happens. All-day entries end on their last day. */
export function spanOut({ start, end, allDay }: Span, timeZone: string) {
  if (allDay) {
    const first = start.slice(0, 10);
    const last = addDays(end.slice(0, 10), -1);
    return { allDay, start: first, end: last < first ? first : last };
  }
  return {
    allDay,
    start: toLocal(new Date(start), timeZone),
    end: toLocal(new Date(end), timeZone),
    startUtc: start,
    endUtc: end,
  };
}
