import { z } from 'zod/v4';
import type { PersonioClient } from '../personio/client.js';

/**
 * The fixed form (outputSchema) of list_absences and list_my_absences: who is away in a period. One page of absence
 * periods, each with the person's name and its dates in one form, sorted by start, with totals over the page read.
 *
 * Never the type or the comment of an absence (an absence type can be a health matter). A value Personio did not
 * give is null, never left out. Nothing is kept between calls.
 */

/** Personio's approval codes for an absence period (v2). Any other code is given as null. */
export const ABSENCE_STATUSES = ['PENDING', 'APPROVED', 'DELETION_PENDING', 'SUBSTITUTE_REQUESTED'] as const;
export type AbsenceStatus = (typeof ABSENCE_STATUSES)[number];

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A moment with its offset, e.g. 2026-08-03T09:00:00+02:00. */
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
const count = z.number().int().min(0);

export const absenceRowShape = {
  absencePeriodId: z.string().min(1),
  personId: z.string().min(1),
  /** The person's name from Personio (preferred or first name, then last name); null when Personio gave none. */
  name: z.string().nullable(),
  /** The first day, in the period's own timezone. */
  startDate: dateString,
  /** The last day, in the period's own timezone; null for an open period (no end in Personio). */
  endDate: dateString.nullable(),
  /** True for whole days; false for a period with times of day (an hourly absence). */
  allDay: z.boolean(),
  /** With allDay false only: the start and end with the offset of the period's timezone. */
  start: instant.nullable(),
  end: instant.nullable(),
  /** With allDay true only: the first day starts at midday (Personio SECOND_HALF). */
  halfDayStart: z.boolean(),
  /** With allDay true only: the last day ends at midday (Personio FIRST_HALF). */
  halfDayEnd: z.boolean(),
  /** Calendar days, weekends and holidays included, half days as 0.5; null when open or not whole days. */
  calendarDays: z.number().min(0).nullable(),
  /** Minutes, for a period with times of day; null otherwise or when open. */
  minutes: count.nullable(),
  /** Personio's approval code; null when it gave none or one not in ABSENCE_STATUSES. */
  status: z.enum(ABSENCE_STATUSES).nullable(),
  /** The period's IANA timezone, e.g. Europe/Berlin; null when Personio gave none. */
  timezone: z.string().nullable(),
};

export const absencesOutputShape = {
  /** The range asked for (periods that overlap it); a bound not given is null. */
  period: z.strictObject({ from: dateString.nullable(), to: dateString.nullable() }),
  /** Sorted by start day, then name. */
  items: z.array(z.strictObject(absenceRowShape)),
  /** Over every period read (all of items). */
  totals: z.strictObject({
    persons: count,
    periods: count,
    pending: count,
    approved: count,
  }),
  /** The number of periods read: the length of items. */
  totalRows: count,
  /** False when Personio has more periods than one page (nextCursor) or a row could not be read. */
  complete: z.boolean(),
  /** The cursor of the next page, or null when this was the last. */
  nextCursor: z.string().nullable(),
};

export const absencesOutputSchema = z.strictObject(absencesOutputShape);
export type AbsencesOutput = z.infer<typeof absencesOutputSchema>;
type AbsenceRow = AbsencesOutput['items'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An id as text; null for anything else, a blank one included. */
function idOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  return text === '' ? null : text;
}

/** A local date and time as Personio gives it (no offset, maybe milliseconds), as its parts. */
const LOCAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

interface Local {
  date: string;
  time: string;
  midnight: boolean;
}

function local(value: unknown): Local | undefined {
  if (typeof value !== 'string') return undefined;
  const match = LOCAL.exec(value.trim());
  if (!match) return undefined;
  const [, date, hh, mm, ss = '00'] = match as unknown as [string, string, string, string, string?];
  const time = `${hh}:${mm}:${ss}`;
  // A day or time that does not exist (2026-02-30, 25:00) is not read as another one.
  const parsed = Date.parse(`${date}T${time}Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 19) !== `${date}T${time}`) return undefined;
  return { date, time, midnight: time === '00:00:00' };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The offset of `timezone` at the instant `ms`, in minutes east of UTC; undefined for an unknown timezone. */
function offsetMinutes(timezone: string, ms: number): number | undefined {
  let format = formatters.get(timezone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' });
    } catch {
      return undefined;
    }
    formatters.set(timezone, format);
  }
  const name = format.formatToParts(new Date(ms)).find(part => part.type === 'timeZoneName')?.value ?? '';
  if (name === 'GMT') return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(name);
  if (!match) return undefined;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' ? -minutes : minutes;
}

/** A wall-clock time in `timezone` as an instant with its offset, and its epoch milliseconds. */
export function zoned(date: string, time: string, timezone: string | null): { iso: string; ms: number } | undefined {
  if (!timezone) return undefined;
  const wall = Date.parse(`${date}T${time}Z`);
  if (!Number.isFinite(wall)) return undefined;
  // Every offset the zone has around this wall-clock time; an instant is one whose own offset gives back the wall-clock
  // time. None: the time does not exist (in the gap when clocks go forward), so it is not read as another one. Two:
  // the time occurs twice (when clocks go back), and the later one, in standard time, is taken.
  const offsets = new Set<number>();
  for (const probe of [wall - 86_400_000, wall, wall + 86_400_000]) {
    const value = offsetMinutes(timezone, probe);
    if (value === undefined) return undefined;
    offsets.add(value);
  }
  let found: { offset: number; ms: number } | undefined;
  for (const candidate of offsets) {
    const at = wall - candidate * 60_000;
    if (offsetMinutes(timezone, at) === candidate && (!found || at > found.ms)) found = { offset: candidate, ms: at };
  }
  if (!found) return undefined;
  const { offset, ms } = found;
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return { iso: `${date}T${time}${sign}${hh}:${mm}`, ms };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** One absence period as Personio gave it (already picked to the allowlist), in the fixed form; undefined if unusable. */
export function absenceRow(row: Record<string, unknown>, names: ReadonlyMap<string, string>): AbsenceRow | undefined {
  const absencePeriodId = idOf(row.id);
  const starts = isRecord(row.starts_from) ? row.starts_from : undefined;
  const start = local(starts?.date_time);
  const personId = isRecord(row.person) ? idOf(row.person.id) : null;
  // A period without its id, start or person cannot be read.
  if (absencePeriodId === null || !start || personId === null) return undefined;
  // Open (no end yet) only when Personio says so with ends_at: null. A missing ends_at, or one without a date and
  // time that can be read, is not an open period: the row cannot be read.
  let end: Local | undefined;
  if (row.ends_at !== null) {
    end = isRecord(row.ends_at) ? local(row.ends_at.date_time) : undefined;
    if (!end) return undefined;
  }
  const ends = isRecord(row.ends_at) ? row.ends_at : undefined;
  // An end before the start cannot be read (on the wall clock, so also without a timezone).
  if (end && `${end.date}T${end.time}` < `${start.date}T${start.time}`) return undefined;
  const timezone = typeof row.timezone_id === 'string' && row.timezone_id.trim() !== '' ? row.timezone_id.trim() : null;
  const statusCode = isRecord(row.approval) ? row.approval.status : undefined;
  const status = (ABSENCE_STATUSES as readonly unknown[]).includes(statusCode) ? (statusCode as AbsenceStatus) : null;
  // Daily periods run from midnight to midnight; any other time of day is an hourly period with exact times.
  const allDay = start.midnight && (!end || end.midnight);
  let calendarDays: number | null = null;
  let minutes: number | null = null;
  let startIso: string | null = null;
  let endIso: string | null = null;
  const halfDayStart = allDay && starts?.type === 'SECOND_HALF';
  const halfDayEnd = allDay && end !== undefined && ends?.type === 'FIRST_HALF';
  if (allDay) {
    // A day that starts at midday and ends at midday has no time in it.
    if (end && end.date === start.date && halfDayStart && halfDayEnd) return undefined;
    if (end) calendarDays = Math.max(0, daysBetween(start.date, end.date) + 1 - (halfDayStart ? 0.5 : 0) - (halfDayEnd ? 0.5 : 0));
  } else {
    const from = zoned(start.date, start.time, timezone);
    const to = end ? zoned(end.date, end.time, timezone) : undefined;
    // An end before the start cannot be read either.
    if (from && to && to.ms < from.ms) return undefined;
    startIso = from?.iso ?? null;
    endIso = to?.iso ?? null;
    if (from && to) minutes = Math.round((to.ms - from.ms) / 60_000);
  }
  return {
    absencePeriodId,
    personId,
    name: names.get(personId) ?? null,
    startDate: start.date,
    endDate: end?.date ?? null,
    allDay,
    start: startIso,
    end: endIso,
    halfDayStart,
    halfDayEnd,
    calendarDays,
    minutes,
    status,
    timezone,
  };
}

/** The display name of a person row: preferred or first name, then last name; undefined when none. */
export function personName(row: unknown): string | undefined {
  if (!isRecord(row)) return undefined;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const first = text(row.preferred_name) || text(row.first_name);
  const name = [first, text(row.last_name)].filter(Boolean).join(' ');
  return name === '' ? undefined : name;
}

/** Most ids in one person lookup (GET /v2/persons takes at most 50 rows a page). */
const NAME_BATCH = 50;

/** The names of the given persons, read with Personio's id filter, 50 at a time. Names only; nothing is kept. */
export async function personNames(client: PersonioClient, ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const wanted = [...new Set(ids)].filter(personId => /^[A-Za-z0-9_-]{1,64}$/.test(personId));
  for (let index = 0; index < wanted.length; index += NAME_BATCH) {
    const batch = wanted.slice(index, index + NAME_BATCH);
    const body = await client.get('/v2/persons', { id: batch.join(','), limit: NAME_BATCH });
    const data = isRecord(body) && Array.isArray(body._data) ? body._data : [];
    for (const person of data) {
      const personId = isRecord(person) ? idOf(person.id) : null;
      const name = personName(person);
      if (personId !== null && batch.includes(personId) && name) names.set(personId, name);
    }
  }
  return names;
}

/** The fixed form of one page of absence periods, with names, sorted, and its totals. */
export function absencesOutput(
  rows: ReadonlyArray<Record<string, unknown>>,
  names: ReadonlyMap<string, string>,
  period: { from: string | null; to: string | null },
  nextCursor: string | undefined,
  /** Rows Personio sent that were not objects at all, dropped before this. */
  dropped = 0,
): AbsencesOutput {
  const items: AbsenceRow[] = [];
  let unreadable = dropped;
  for (const row of rows) {
    const item = absenceRow(row, names);
    if (item) items.push(item);
    else unreadable += 1;
  }
  items.sort(
    (a, b) =>
      a.startDate.localeCompare(b.startDate) ||
      (a.name ?? '￿').localeCompare(b.name ?? '￿') ||
      a.absencePeriodId.localeCompare(b.absencePeriodId),
  );
  const persons = new Set(items.map(item => item.personId));
  return {
    period,
    items,
    totals: {
      persons: persons.size,
      periods: items.length,
      pending: items.filter(item => item.status === 'PENDING').length,
      approved: items.filter(item => item.status === 'APPROVED').length,
    },
    totalRows: items.length,
    complete: nextCursor === undefined && unreadable === 0,
    nextCursor: nextCursor ?? null,
  };
}
