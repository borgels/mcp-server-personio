import { z } from 'zod/v4';
import type { PersonioClient, QueryValue } from '../personio/client.js';
import { pathParam } from '../personio/path.js';

/**
 * HR figures for groups of at least five (sick_leave_by_group, turnover_by_group, tenure_by_group).
 *
 * The server reads persons, employments and absences one by one to work out a figure, but only figures for a group
 * of at least MIN_GROUP persons leave it: never a name, an id, a date of one person, a note or the absence type of
 * one person. Smaller groups are merged (mergeLines) before anything leaves. Nothing is kept between calls.
 *
 * Grouping: the department (org unit of type "department") on the person's employment. Personio's API gives the
 * employment's current department only, with no history of moves, so a person counts in that department for the
 * whole period. A person with several employments counts in the department of the latest one in the period.
 */

/** No line of an answer is about fewer persons than this. */
export const MIN_GROUP = 5;

/** Most persons read (50 a page, 40 pages), as headcount. */
const PERSONS_MAX_PAGES = 40;
/** Most pages of employments read for one person (50 each). */
const EMPLOYMENT_MAX_PAGES = 5;
/** Most pages of absence types (100 each), sick leave periods (100 each), org units (100 each). */
const TYPES_MAX_PAGES = 10;
const PERIODS_MAX_PAGES = 50;
const ORG_UNITS_MAX_PAGES = 20;
/** Most pages of breakdowns read for one absence period (28 days each): about two and a half years. */
const BREAKDOWN_MAX_PAGES = 33;
/** Most persons in one holiday lookup (Personio's limit). */
const HOLIDAY_BATCH = 50;
/** Requests to Personio at the same time when reading one row each (employments, breakdowns). */
const PARALLEL = 4;

/** The category Personio gives an absence type for the employee's own sickness. */
export const SICK_LEAVE_CATEGORY = 'SICK_LEAVE';

/** Words that make a type one about someone else or about pregnancy or parental leave, never own sickness. */
export const NOT_OWN_SICKNESS =
  /barn|børn|boern|child|kid|\bkind\b|kinder|omsorg|pårørende|paaroerende|relative|angehörig|graviditet|gravid|pregnan|schwanger|barsel|fødsel|foedsel|maternity|paternity|parental|mutterschutz|elternzeit|adoption/;

export const TOO_FEW_NOTE = `Fewer than ${MIN_GROUP} persons are counted in the company, so no figure is given.`;
export const NO_SICK_TYPE_NOTE =
  'No absence type in Personio has the category sick leave (SICK_LEAVE), so no sick leave figure can be given.';

export const PLANNED_TIME_BASIS =
  "Planned hours: each person's weekly working hours from the employment, spread evenly over Monday to Friday, on the days they were employed, less public and company holidays from the person's holiday calendar in Personio (a half day counts half). For someone who works fewer than five days a week, this spreading is an approximation of their actual working days. Vacation is not deducted.";

// --- Dates (YYYY-MM-DD, as days without a timezone) ---

const DAY_MS = 86_400_000;
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');
const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function toMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function fromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  return fromMs(toMs(day) + days * DAY_MS);
}

/** The same day a number of years later; 29 February becomes 1 March in a year without it. */
export function addYears(day: string, years: number): string {
  const date = new Date(toMs(day));
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return fromMs(date.getTime());
}

/** A date as Personio gives it (YYYY-MM-DD, perhaps with a time); undefined for anything else. */
function dayOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const day = value.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(toMs(day)) && fromMs(toMs(day)) === day ? day : undefined;
}

function monthStart(value: string): string {
  return `${value}-01`;
}

function monthEnd(value: string): string {
  const [year, mon] = value.split('-').map(Number) as [number, number];
  return fromMs(Date.UTC(year, mon, 0));
}

function addMonths(value: string, months: number): string {
  const [year, mon] = value.split('-').map(Number) as [number, number];
  const date = new Date(Date.UTC(year, mon - 1 + months, 1));
  return date.toISOString().slice(0, 7);
}

/** Today in Denmark (the same day as the other servers' HR figures) and the last calendar month that has ended. */
function today(now: Date = new Date()): { day: string; lastWholeMonth: string } {
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(now);
  return { day, lastWholeMonth: addMonths(day.slice(0, 7), -1) };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** A refusal in our own words, before anything is read: no figure, one sentence why. */
export class FigureInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FigureInputError';
  }
}

export interface Months {
  fromMonth: string;
  toMonth: string;
  from: string;
  to: string;
  kind: 'month' | 'quarter' | 'year';
}

/** The periods a figure is given for: fixed ones only, so no two answers can be subtracted to show a smaller span. */
export type PeriodKind = 'month' | 'quarter' | 'year';

export const PERIOD_CHOICES =
  'Choose one whole calendar month (fromMonth and toMonth the same, or only one of them), one calendar quarter ' +
  '(fromMonth 2025-01, -04, -07 or -10 and toMonth two months later) or one calendar year (2025-01 to 2025-12), that has ended.';

/** The kind of a span of months, or undefined when it is not one whole month, quarter or year. */
export function periodKind(from: string, to: string): PeriodKind | undefined {
  if (from === to) return 'month';
  const month = Number(from.slice(5, 7));
  if ([1, 4, 7, 10].includes(month) && addMonths(from, 2) === to) return 'quarter';
  if (month === 1 && to === `${from.slice(0, 4)}-12`) return 'year';
  return undefined;
}

/**
 * One calendar month, quarter or year that has ended. Without months the default (the last whole month, or the last
 * whole calendar year); with only one of them, that month. Any other span, and a period not yet over, gives no figure.
 */
export function wholeMonths(
  input: { fromMonth?: unknown; toMonth?: unknown },
  defaults: { fallback: 'month' | 'year'; earliest?: string },
  now: Date = new Date(),
): Months {
  const { lastWholeMonth } = today(now);
  const givenFrom = typeof input.fromMonth === 'string' ? input.fromMonth : undefined;
  const givenTo = typeof input.toMonth === 'string' ? input.toMonth : undefined;
  let fromMonth = givenFrom ?? givenTo;
  let toMonth = givenTo ?? givenFrom;
  if (fromMonth === undefined || toMonth === undefined) {
    if (defaults.fallback === 'month') {
      fromMonth = toMonth = lastWholeMonth;
    } else {
      const year = Number(lastWholeMonth.slice(0, 4)) - (lastWholeMonth.endsWith('-12') ? 0 : 1);
      fromMonth = `${year}-01`;
      toMonth = `${year}-12`;
    }
  }
  const kind = periodKind(fromMonth, toMonth);
  if (kind === undefined) throw new FigureInputError(`Figures are given for fixed periods only. ${PERIOD_CHOICES} No figure was worked out.`);
  if (toMonth > lastWholeMonth) {
    throw new FigureInputError(
      `Only periods that have ended are counted; the latest whole month is ${lastWholeMonth}. ${PERIOD_CHOICES} No figure was worked out.`,
    );
  }
  if (defaults.earliest && fromMonth < defaults.earliest) {
    throw new FigureInputError(`Personio gives holidays for at most two years back; the earliest month is ${defaults.earliest}. No figure was worked out.`);
  }
  return { fromMonth, toMonth, from: monthStart(fromMonth), to: monthEnd(toMonth), kind };
}

/** The day a tenure figure is worked out for: today, or the last day of a month that has ended. */
export function asOfDay(input: { asOfMonth?: unknown }, now: Date = new Date()): string {
  const { lastWholeMonth } = today(now);
  // Only the end of a month that has ended: the default is the end of the last whole month, never today.
  if (typeof input.asOfMonth !== 'string') return monthEnd(lastWholeMonth);
  if (input.asOfMonth > lastWholeMonth) {
    throw new FigureInputError(
      `asOfMonth must be a month that has ended (the latest is ${lastWholeMonth}); leave it out for the end of that month. No figure was worked out.`,
    );
  }
  return monthEnd(input.asOfMonth);
}

// --- Reading Personio ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
}

function dataOf(body: unknown): unknown[] {
  return isRecord(body) && Array.isArray(body._data) ? body._data : [];
}

/** The cursor of the next page, from `_meta.links.next`. */
function nextOf(body: unknown): string | undefined {
  const meta = isRecord(body) && isRecord(body._meta) ? body._meta : undefined;
  const links = meta && isRecord(meta.links) ? meta.links : undefined;
  const next = links?.next;
  const href = typeof next === 'string' ? next : isRecord(next) && typeof next.href === 'string' ? next.href : undefined;
  if (!href) return undefined;
  try {
    const value = new URL(href, 'https://placeholder.invalid').searchParams.get('cursor');
    return value && /^[\x21-\x7e]{1,2000}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Every row of a paged list, up to maxPages; complete is false when there were more. */
async function allPages(
  client: PersonioClient,
  path: string,
  query: Record<string, QueryValue>,
  maxPages: number,
  options: { beta?: boolean; cursorAlone?: boolean } = {},
): Promise<{ rows: unknown[]; complete: boolean }> {
  const rows: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    // Some lists take the cursor in place of the filters on the next pages (cursorAlone).
    const pageQuery = cursor && options.cursorAlone ? { limit: query.limit, cursor } : { ...query, cursor };
    const body = await client.get(path, pageQuery, options.beta ? { beta: true } : undefined);
    const data = dataOf(body);
    rows.push(...data);
    cursor = nextOf(body);
    if (!cursor || data.length === 0) return { rows, complete: true };
  }
  return { rows, complete: false };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const at = index;
      index += 1;
      out[at] = await run(items[at] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

/** One employment, as far as the figures need it. The termination's type and reason are never read. */
export interface Employment {
  start: string;
  /** The last day, or null while it runs. */
  end: string | null;
  weeklyHours: number | null;
  departmentId: string | null;
}

/** One employment row, or undefined when it has no start date that can be read. */
export function employmentOf(row: unknown): Employment | undefined {
  if (!isRecord(row)) return undefined;
  const start = dayOf(row.employment_start_date);
  if (!start) return undefined;
  // The end of the employment; the date of a termination only when Personio gives no end date. Only the date.
  const termination = isRecord(row.termination) ? dayOf(row.termination.termination_date) : undefined;
  const end = dayOf(row.employment_end_date) ?? termination ?? null;
  if (end !== null && end < start) return undefined;
  const hours = row.weekly_working_hours;
  const weeklyHours = typeof hours === 'number' && Number.isFinite(hours) && hours > 0 && hours <= 168 ? hours : null;
  const units = Array.isArray(row.org_units) ? row.org_units : [];
  const department = units.find(unit => isRecord(unit) && typeof unit.type === 'string' && unit.type.trim().toLowerCase() === 'department');
  return { start, end, weeklyHours, departmentId: isRecord(department) ? idOf(department.id) : null };
}

/** A stretch of unbroken employment: employments that follow on the next day (a move, a new contract) are one. */
export interface Span {
  start: string;
  end: string | null;
}

export function spansOf(employments: readonly Employment[]): Span[] {
  const sorted = [...employments].sort((a, b) => a.start.localeCompare(b.start));
  const spans: Span[] = [];
  for (const employment of sorted) {
    const last = spans.at(-1);
    if (last && (last.end === null || employment.start <= addDays(last.end, 1))) {
      if (last.end !== null && (employment.end === null || employment.end > last.end)) last.end = employment.end;
      continue;
    }
    spans.push({ start: employment.start, end: employment.end });
  }
  return spans;
}

function covers(item: { start: string; end: string | null }, day: string): boolean {
  return item.start <= day && (item.end === null || item.end >= day);
}

function overlaps(item: { start: string; end: string | null }, from: string, to: string): boolean {
  return item.start <= to && (item.end === null || item.end >= from);
}

/** A person, as far as the figures need it. Kept only for the call; never part of an answer. */
export interface Staff {
  personId: string;
  employments: Employment[];
  spans: Span[];
}

interface Workforce {
  staff: Staff[];
  departments: Map<string, string>;
  complete: boolean;
}

/** Every person with their employments, and the department names. */
async function readWorkforce(client: PersonioClient): Promise<Workforce> {
  const persons = await allPages(client, '/v2/persons', { limit: 50 }, PERSONS_MAX_PAGES);
  let complete = persons.complete;
  const ids = [...new Set(persons.rows.map(row => (isRecord(row) ? idOf(row.id) : null)))].filter((id): id is string => id !== null);
  if (ids.length !== persons.rows.length) complete = false;
  const staff = await mapLimit(ids, PARALLEL, async personId => {
    const read = await allPages(client, `/v2/persons/${pathParam(personId, 'personId')}/employments`, { limit: 50 }, EMPLOYMENT_MAX_PAGES);
    if (!read.complete) complete = false;
    const employments: Employment[] = [];
    for (const row of read.rows) {
      // External people (freelancers, consultants) are not staff: not in any figure.
      if (isRecord(row) && typeof row.type === 'string' && row.type.trim().toUpperCase() === 'EXTERNAL') continue;
      const employment = employmentOf(row);
      if (employment) employments.push(employment);
      else complete = false;
    }
    return { personId, employments, spans: spansOf(employments) };
  });
  const units = await allPages(client, '/v2/org-units', { limit: 100, type: 'department' }, ORG_UNITS_MAX_PAGES, { beta: true });
  const departments = new Map<string, string>();
  for (const row of units.rows) {
    if (!isRecord(row)) continue;
    const id = idOf(row.id);
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (id !== null && name !== '') departments.set(id, name);
  }
  return { staff, departments, complete };
}

/** The department a person counts in: that of their latest employment in the window. */
function departmentOf(person: Staff, from: string, to: string): string | null {
  const inWindow = person.employments.filter(employment => overlaps(employment, from, to));
  const latest = inWindow.sort((a, b) => b.start.localeCompare(a.start))[0];
  return latest?.departmentId ?? null;
}

// --- Groups of at least five ---

export type LineKind = 'department' | 'no_department' | 'other' | 'department_and_other';

export interface Line<T> {
  /** The department's name; null for no_department and other, and for a department without a name. */
  name: string | null;
  kind: LineKind;
  persons: number;
  sums: T;
}

/**
 * The lines of an answer: departments of at least MIN_GROUP persons as they are; smaller ones together in one line
 * of kind other (no name); if that line is also too small, it goes into the smallest department shown. Fewer than
 * MIN_GROUP persons in all gives no lines and no total.
 */
export function mergeLines<T>(
  groups: ReadonlyArray<Line<T>>,
  add: (a: T, b: T) => T,
): { lines: Array<Line<T>>; total: Line<T> | null } {
  const persons = groups.reduce((sum, group) => sum + group.persons, 0);
  if (groups.length === 0 || persons < MIN_GROUP) return { lines: [], total: null };
  const total = groups.slice(1).reduce<Line<T>>(
    (sum, group) => ({ ...sum, persons: sum.persons + group.persons, sums: add(sum.sums, group.sums) }),
    { ...groups[0]!, name: 'Total', kind: 'department' },
  );
  const shown = groups.filter(group => group.persons >= MIN_GROUP).map(group => ({ ...group }));
  const small = groups.filter(group => group.persons < MIN_GROUP);
  if (small.length > 0) {
    const other: Line<T> = small.slice(1).reduce<Line<T>>(
      (sum, group) => ({ ...sum, persons: sum.persons + group.persons, sums: add(sum.sums, group.sums) }),
      { name: null, kind: 'other', persons: small[0]!.persons, sums: small[0]!.sums },
    );
    if (other.persons >= MIN_GROUP) {
      shown.push(other);
    } else {
      // There is a department shown, since the company has at least MIN_GROUP persons.
      const smallest = shown.reduce((a, b) => (b.persons < a.persons || (b.persons === a.persons && byLine(b, a) < 0) ? b : a));
      smallest.persons += other.persons;
      smallest.sums = add(smallest.sums, other.sums);
      smallest.kind = 'department_and_other';
    }
  }
  shown.sort(byLine);
  return { lines: shown, total };
}

/** Departments by name (unnamed last among them), then no_department, then other. */
function byLine(a: { name: string | null; kind: LineKind }, b: { name: string | null; kind: LineKind }): number {
  const rank = (kind: LineKind) => (kind === 'other' ? 2 : kind === 'no_department' ? 1 : 0);
  const order = rank(a.kind) - rank(b.kind);
  if (order !== 0) return order;
  if (a.name === b.name) return 0;
  if (a.name === null) return 1;
  if (b.name === null) return -1;
  return a.name.localeCompare(b.name);
}

/** The lines of every person, grouped by department, before merging. */
function grouped<T>(
  entries: ReadonlyArray<{ departmentId: string | null; sums: T }>,
  departments: ReadonlyMap<string, string>,
  zero: () => T,
  add: (a: T, b: T) => T,
): Array<Line<T>> {
  const byKey = new Map<string, Line<T>>();
  for (const entry of entries) {
    const key = entry.departmentId ?? '';
    let line = byKey.get(key);
    if (!line) {
      line =
        entry.departmentId === null
          ? { name: null, kind: 'no_department', persons: 0, sums: zero() }
          : { name: departments.get(entry.departmentId) ?? null, kind: 'department', persons: 0, sums: zero() };
      byKey.set(key, line);
    }
    line.persons += 1;
    line.sums = add(line.sums, entry.sums);
  }
  return [...byKey.values()];
}

// --- Output forms ---

const count = z.number().int().min(0);
const lineKind = z.enum(['department', 'no_department', 'other', 'department_and_other']);
const monthsShape = z.strictObject({ fromMonth: month, toMonth: month, from: dateString, to: dateString, kind: z.enum(['month', 'quarter', 'year']) });

const sickLine = {
  persons: count,
  sickHours: z.number().min(0),
  plannedHours: z.number().min(0),
  /** Sick hours / planned hours * 100, one decimal. */
  percent: z.number().min(0).nullable(),
};

export const sickLeaveOutputSchema = z.strictObject({
  period: monthsShape,
  grouping: z.literal('department'),
  unit: z.literal('hours'),
  /** The names in Personio of the absence types counted as own sickness (category SICK_LEAVE). */
  sickLeaveTypes: z.array(z.string()),
  /** Types in the sick leave category left out because their name is about a child, a relative, pregnancy or leave. */
  excludedSickLeaveTypes: z.array(z.string()),
  plannedTimeBasis: z.string(),
  groups: z.array(z.strictObject({ name: z.string().nullable(), kind: lineKind, ...sickLine })),
  total: z.strictObject(sickLine).nullable(),
  /** Persons left out because their employment has no weekly working hours in Personio. */
  personsWithoutHours: count,
  complete: z.boolean(),
  note: z.string().nullable(),
});
export type SickLeaveOutput = z.infer<typeof sickLeaveOutputSchema>;

const turnoverLine = {
  /** Persons employed at some time in the period. */
  persons: count,
  leavers: count,
  leaversInFirstYear: count,
  /** (Employed on the first day + employed on the last day) / 2. */
  averageEmployees: z.number().min(0),
  /** Leavers / averageEmployees * 100, one decimal; null when no one was employed on either day. */
  percent: z.number().min(0).nullable(),
};

export const turnoverOutputSchema = z.strictObject({
  period: monthsShape,
  grouping: z.literal('department'),
  groups: z.array(z.strictObject({ name: z.string().nullable(), kind: lineKind, ...turnoverLine })),
  total: z.strictObject(turnoverLine).nullable(),
  complete: z.boolean(),
  note: z.string().nullable(),
});
export type TurnoverOutput = z.infer<typeof turnoverOutputSchema>;

const tenureLine = {
  /** Persons employed on the day. */
  persons: count,
  /** Average years from the start of the current employment to the day, one decimal. */
  /** Average years of the current employment, in whole years. */
  averageYears: z.number().int().min(0),
};

export const tenureOutputSchema = z.strictObject({
  asOf: dateString,
  grouping: z.literal('department'),
  groups: z.array(z.strictObject({ name: z.string().nullable(), kind: lineKind, ...tenureLine })),
  total: z.strictObject(tenureLine).nullable(),
  complete: z.boolean(),
  note: z.string().nullable(),
});
export type TenureOutput = z.infer<typeof tenureOutputSchema>;

const INCOMPLETE_NOTE =
  'Personio did not give every person, employment or absence in a form that could be read, or there were more than the server reads, so no figure is given.';

function noteOf(complete: boolean, total: unknown): string | null {
  if (!complete) return INCOMPLETE_NOTE;
  return total === null ? TOO_FEW_NOTE : null;
}

/** The lines, or none when not everything could be read: an incomplete read gives no figure, as in the other servers. */
function linesIf<T>(complete: boolean, groups: ReadonlyArray<Line<T>>, add: (a: T, b: T) => T): ReturnType<typeof mergeLines<T>> {
  return complete ? mergeLines(groups, add) : { lines: [], total: null };
}

// --- Sick leave ---

interface SickSums {
  sick: number;
  planned: number;
}

const addSick = (a: SickSums, b: SickSums): SickSums => ({ sick: a.sick + b.sick, planned: a.planned + b.planned });

function sickOut(line: Line<SickSums>) {
  return {
    persons: line.persons,
    sickHours: round1(line.sums.sick),
    plannedHours: round1(line.sums.planned),
    percent: line.sums.planned > 0 ? round1((line.sums.sick / line.sums.planned) * 100) : null,
  };
}

function weeklyOn(person: Staff, day: string): number | null | undefined {
  const employment = person.employments.find(item => covers(item, day));
  return employment === undefined ? undefined : employment.weeklyHours;
}

function isWeekday(day: string): boolean {
  const weekday = new Date(toMs(day)).getUTCDay();
  return weekday >= 1 && weekday <= 5;
}

/** Holiday share of each day for each person: 1 for a full day, 0.5 for a half. */
async function readHolidays(client: PersonioClient, ids: readonly string[], from: string, to: string) {
  const holidays = new Map<string, Map<string, number>>();
  let complete = true;
  for (let index = 0; index < ids.length; index += HOLIDAY_BATCH) {
    const batch = ids.slice(index, index + HOLIDAY_BATCH);
    const read = await allPages(client, '/v2/holidays', { 'person.id': batch, 'date.gte': from, 'date.lte': to, limit: 100 }, 1000, {
      cursorAlone: true,
    });
    if (!read.complete) complete = false;
    for (const row of read.rows) {
      if (!isRecord(row)) continue;
      const personId = isRecord(row.person) ? idOf(row.person.id) : null;
      const day = dayOf(row.date);
      if (personId === null || !day || !batch.includes(personId)) continue;
      const share = row.duration === 'FULL_DAY' ? 1 : 0.5;
      const days = holidays.get(personId) ?? new Map<string, number>();
      days.set(day, Math.min(1, (days.get(day) ?? 0) + share));
      holidays.set(personId, days);
    }
  }
  return { holidays, complete };
}

export async function sickLeaveByGroup(client: PersonioClient, input: Record<string, unknown>, now: Date = new Date()): Promise<SickLeaveOutput> {
  const earliest = addMonths(addYears(today(now).day, -2).slice(0, 7), 1);
  const period = wholeMonths(input, { fallback: 'month', earliest }, now);
  const { from, to } = period;
  const empty = (note: string, sickLeaveTypes: string[] = [], complete = true, excludedSickLeaveTypes: string[] = []): SickLeaveOutput => ({
    period,
    grouping: 'department',
    unit: 'hours',
    sickLeaveTypes,
    excludedSickLeaveTypes,
    plannedTimeBasis: PLANNED_TIME_BASIS,
    groups: [],
    total: null,
    personsWithoutHours: 0,
    complete,
    note,
  });

  // Own sickness: the absence types whose category is SICK_LEAVE. Never by name.
  const types = await allPages(client, '/v2/absence-types', { limit: 100 }, TYPES_MAX_PAGES);
  const sickTypes = new Map<string, string>();
  const excluded = new Set<string>();
  for (const row of types.rows) {
    if (!isRecord(row) || typeof row.category !== 'string' || row.category.trim().toUpperCase() !== SICK_LEAVE_CATEGORY) continue;
    const id = idOf(row.id);
    const name = typeof row.name === 'string' && row.name.trim() !== '' ? row.name.trim() : 'Unnamed absence type';
    // In the sick leave category but about someone else or about pregnancy or leave: not own sickness.
    if (NOT_OWN_SICKNESS.test(name.toLowerCase())) {
      excluded.add(name);
      continue;
    }
    if (id !== null) sickTypes.set(id, name);
  }
  const excludedSickLeaveTypes = [...excluded].sort((a, b) => a.localeCompare(b));
  const sickLeaveTypes = [...new Set(sickTypes.values())].sort((a, b) => a.localeCompare(b));
  if (sickTypes.size === 0) return empty(NO_SICK_TYPE_NOTE, [], types.complete, excludedSickLeaveTypes);

  const workforce = await readWorkforce(client);
  let complete = workforce.complete && types.complete;
  const inPeriod = workforce.staff.filter(person => person.spans.some(span => overlaps(span, from, to)));
  const holidays = await readHolidays(client, inPeriod.map(person => person.personId), from, to);
  if (!holidays.complete) complete = false;

  // Planned hours of each person.
  const planned = new Map<string, number>();
  let personsWithoutHours = 0;
  for (const person of inPeriod) {
    let hours = 0;
    let missing = false;
    const days = holidays.holidays.get(person.personId);
    for (let day = from; day <= to; day = addDays(day, 1)) {
      if (!isWeekday(day)) continue;
      const weekly = weeklyOn(person, day);
      if (weekly === undefined) continue;
      if (weekly === null) {
        missing = true;
        continue;
      }
      hours += (weekly / 5) * (1 - (days?.get(day) ?? 0));
    }
    if (missing) personsWithoutHours += 1;
    else if (hours > 0) planned.set(person.personId, hours);
  }

  // The sick leave periods that overlap the months, of the persons with planned hours.
  const periods = await allPages(
    client,
    '/v2/absence-periods',
    {
      limit: 100,
      'absence_type.id': [...sickTypes.keys()].join(','),
      'ends_at.date_time.gte': `${from}T00:00:00Z`,
      'starts_from.date_time.lte': `${to}T23:59:59Z`,
    },
    PERIODS_MAX_PAGES,
  );
  if (!periods.complete) complete = false;
  const byId = new Map(workforce.staff.map(person => [person.personId, person]));
  const wanted: Array<{ periodId: string; person: Staff }> = [];
  for (const row of periods.rows) {
    if (!isRecord(row)) {
      complete = false;
      continue;
    }
    const periodId = idOf(row.id);
    const personId = isRecord(row.person) ? idOf(row.person.id) : null;
    const typeId = isRecord(row.absence_type) ? idOf(row.absence_type.id) : null;
    const status = isRecord(row.approval) ? row.approval.status : undefined;
    // Only approved sickness counts: a request still waiting (PENDING, SUBSTITUTE_REQUESTED), one being deleted
    // (DELETION_PENDING) and one whose type is not a sick leave type are not counted.
    if (typeId !== null && !sickTypes.has(typeId)) continue;
    if (typeof status === 'string' && status !== 'APPROVED') continue;
    if (periodId === null || personId === null || typeId === null || status !== 'APPROVED') {
      complete = false;
      continue;
    }
    const person = byId.get(personId);
    if (person && planned.has(personId)) wanted.push({ periodId, person });
  }

  // The hours of each day, as Personio counts them against the person's working days, hours and holidays.
  const sick = new Map<string, number>();
  await mapLimit(wanted, PARALLEL, async ({ periodId, person }) => {
    const read = await allPages(client, `/v2/absence-periods/${pathParam(periodId, 'absencePeriodId')}/breakdowns`, { limit: 28 }, BREAKDOWN_MAX_PAGES);
    if (!read.complete) complete = false;
    for (const row of read.rows) {
      const day = isRecord(row) ? dayOf(row.date) : undefined;
      const duration = isRecord(row) && isRecord(row.effective_duration) ? row.effective_duration : undefined;
      const value = duration?.value;
      if (!day || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        complete = false;
        continue;
      }
      if (day < from || day > to) continue;
      let hours: number | undefined;
      if (duration?.unit === 'MINUTE') hours = value / 60;
      else if (duration?.unit === 'DAY') {
        const weekly = weeklyOn(person, day);
        hours = typeof weekly === 'number' ? (value * weekly) / 5 : undefined;
      }
      if (hours === undefined) {
        complete = false;
        continue;
      }
      sick.set(person.personId, (sick.get(person.personId) ?? 0) + hours);
    }
  });

  const entries = [...planned.entries()].map(([personId, hours]) => ({
    departmentId: departmentOf(byId.get(personId)!, from, to),
    sums: { sick: sick.get(personId) ?? 0, planned: hours },
  }));
  const { lines, total } = linesIf(complete, grouped(entries, workforce.departments, () => ({ sick: 0, planned: 0 }), addSick), addSick);
  return {
    period,
    grouping: 'department',
    unit: 'hours',
    sickLeaveTypes,
    excludedSickLeaveTypes,
    plannedTimeBasis: PLANNED_TIME_BASIS,
    groups: lines.map(line => ({ name: line.name, kind: line.kind, ...sickOut(line) })),
    total: total ? sickOut(total) : null,
    personsWithoutHours: total ? personsWithoutHours : 0,
    complete,
    note: noteOf(complete, total),
  };
}

// --- Turnover ---

interface TurnoverSums {
  leavers: number;
  firstYear: number;
  first: number;
  last: number;
}

const addTurnover = (a: TurnoverSums, b: TurnoverSums): TurnoverSums => ({
  leavers: a.leavers + b.leavers,
  firstYear: a.firstYear + b.firstYear,
  first: a.first + b.first,
  last: a.last + b.last,
});

function turnoverOut(line: Line<TurnoverSums>) {
  const average = (line.sums.first + line.sums.last) / 2;
  return {
    persons: line.persons,
    leavers: line.sums.leavers,
    leaversInFirstYear: line.sums.firstYear,
    averageEmployees: round1(average),
    percent: average > 0 ? round1((line.sums.leavers / average) * 100) : null,
  };
}

/** What one person adds to the turnover of the months: left or not, in the first year or not, there on day one and last. */
export function turnoverOf(spans: readonly Span[], from: string, to: string): TurnoverSums {
  // A person who left counts once, whatever the reason (never read). A move to another department, or a new
  // employment from the next day, is not leaving: such employments are one span.
  const ended = spans.filter(span => span.end !== null && span.end >= from && span.end <= to);
  const last = ended.at(-1);
  return {
    leavers: ended.length > 0 ? 1 : 0,
    firstYear: last && last.end! < addYears(last.start, 1) ? 1 : 0,
    first: spans.some(span => covers(span, from)) ? 1 : 0,
    last: spans.some(span => covers(span, to)) ? 1 : 0,
  };
}

export async function turnoverByGroup(client: PersonioClient, input: Record<string, unknown>, now: Date = new Date()): Promise<TurnoverOutput> {
  const period = wholeMonths(input, { fallback: 'year' }, now);
  const { from, to } = period;
  const workforce = await readWorkforce(client);
  const entries = workforce.staff
    .filter(person => person.spans.some(span => overlaps(span, from, to)))
    .map(person => ({ departmentId: departmentOf(person, from, to), sums: turnoverOf(person.spans, from, to) }));
  const zero = () => ({ leavers: 0, firstYear: 0, first: 0, last: 0 });
  const { lines, total } = linesIf(workforce.complete, grouped(entries, workforce.departments, zero, addTurnover), addTurnover);
  return {
    period,
    grouping: 'department',
    groups: lines.map(line => ({ name: line.name, kind: line.kind, ...turnoverOut(line) })),
    total: total ? turnoverOut(total) : null,
    complete: workforce.complete,
    note: noteOf(workforce.complete, total),
  };
}

// --- Tenure ---

interface TenureSums {
  days: number;
}

const addTenure = (a: TenureSums, b: TenureSums): TenureSums => ({ days: a.days + b.days });

function tenureOut(line: Line<TenureSums>) {
  // Whole years, so the answers at two month-ends cannot be subtracted to give the length of service of one person who
  // came or left (with one decimal they could, to about half a year).
  return { persons: line.persons, averageYears: Math.round(line.sums.days / line.persons / 365.25) };
}

export async function tenureByGroup(client: PersonioClient, input: Record<string, unknown>, now: Date = new Date()): Promise<TenureOutput> {
  const asOf = asOfDay(input, now);
  const workforce = await readWorkforce(client);
  const entries: Array<{ departmentId: string | null; sums: TenureSums }> = [];
  for (const person of workforce.staff) {
    // The current employment: the unbroken span that covers the day. After a break, the new employment counts.
    const span = person.spans.find(item => covers(item, asOf));
    if (!span) continue;
    entries.push({ departmentId: departmentOf(person, asOf, asOf), sums: { days: (toMs(asOf) - toMs(span.start)) / DAY_MS } });
  }
  const { lines, total } = linesIf(workforce.complete, grouped(entries, workforce.departments, () => ({ days: 0 }), addTenure), addTenure);
  return {
    asOf,
    grouping: 'department',
    groups: lines.map(line => ({ name: line.name, kind: line.kind, ...tenureOut(line) })),
    total: total ? tenureOut(total) : null,
    complete: workforce.complete,
    note: noteOf(workforce.complete, total),
  };
}
