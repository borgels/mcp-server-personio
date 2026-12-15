import { z } from 'zod/v4';
import type { PersonioClient, QueryValue } from '../personio/client.js';
import { pathParam } from '../personio/path.js';
import { ActAsRefusedError } from '../act-as.js';
import { PersonioHttpError } from '../errors.js';
import { absencesOutput, absencesOutputSchema, personNames } from './absences.js';
import {
  FigureInputError,
  MIN_GROUP,
  PERIOD_CHOICES,
  PLANNED_TIME_BASIS,
  sickLeaveByGroup,
  sickLeaveOutputSchema,
  tenureByGroup,
  tenureOutputSchema,
  turnoverByGroup,
  turnoverOutputSchema,
} from './hr-figures.js';

/**
 * The gateway's tool table (src/gateway.ts): a curated, company-wide HR
 * surface for an embedding host that grants tools per role.
 *
 * What it never gives, whatever the API credential is allowed to read:
 *
 * - custom attributes of a person (where national id numbers, bank details,
 *   salary, birth dates and the like live in Personio). Every answer is built
 *   from an allowlist of standard fields; anything else Personio sends is
 *   dropped, unknown fields included;
 * - the type and comment of an absence period (an absence type can be a
 *   health matter), and the comment of an attendance period;
 * - compensations, documents, recruiting and custom reports;
 * - any change to a person or an employment, and any delete of something
 *   with history.
 *
 * The two writes create an absence period or an attendance period. Neither
 * sends skip_approval, so both enter Personio's normal approval workflow.
 *
 * The deletes (risk 'destructive') remove only a period that has no history:
 * an absence period whose approval status is PENDING and that has not begun
 * (its start date is after today in the period's own timezone), and an
 * attendance period whose approval status is PENDING. Each reads the period
 * first; a field that is missing is not a no, and nothing is deleted. An
 * approved, confirmed, rejected or expired period, one with a substitute
 * requested, and an automatic break are never deleted.
 *
 * The three HR figures (sick_leave_by_group, turnover_by_group,
 * tenure_by_group, src/gateway/hr-figures.ts) read persons, employments and
 * sick leave one by one inside the call, but answer only with figures for
 * departments of at least five persons; smaller ones are merged first. They
 * take no person and no group in their input.
 *
 * The self tools (`self: true`, names with `my`) work on one person only: the
 * person the host gives as `actAs`, found by their work email
 * (resolveSelf). They take no person id in their input, so they can never
 * read or change another person's data.
 */

export type GatewayToolRisk = 'read' | 'write' | 'destructive';

/** One upstream request a tool may make (method and path template relative to the base URL). */
export interface UpstreamOperation {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
}

export interface GatewayTool {
  /** Name without a prefix ("list_persons"). */
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly risk: GatewayToolRisk;
  readonly inputSchema: z.ZodObject;
  readonly upstream: readonly UpstreamOperation[];
  /** Our own one-line summary, the first text of a successful result. */
  readonly summary: string;
  /**
   * True for a self tool: it runs only for the person in `actAs`, whose Personio id the gateway resolves first and
   * passes as `self`. A self tool's input never names a person.
   */
  readonly self?: true;
  /**
   * The fixed form of a successful answer (MCP outputSchema), when the tool has one. The gateway lists it in the
   * catalog and returns structuredContent only when the answer fits it; otherwise the data goes on as text only.
   */
  readonly outputSchema?: z.ZodObject;
  run(client: PersonioClient, input: Record<string, unknown>, self?: string): Promise<unknown>;
}

/** A refusal in our own words, raised by a tool before anything is sent. Its message is passed on. */
export class GatewayInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayInputError';
  }
}

const TOKEN: UpstreamOperation = { method: 'POST', path: '/v2/auth/token' };

const id = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'an id of letters, digits, - or _');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
/** A local date and time as Personio takes it: no timezone offset (the period's own timezone applies). */
const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/, 'local date and time, YYYY-MM-DDTHH:MM[:SS], without a timezone');

/** The start of a day, as Personio's date_time fields and filters take it. */
const dayStart = (day: string) => `${day}T00:00:00`;
const dayEnd = (day: string) => `${day}T23:59:59`;
const withSeconds = (value: string) => (value.length === 16 ? `${value}:00` : value);
const half = z.enum(['FIRST_HALF', 'SECOND_HALF']);
const monthInput = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'a calendar month, YYYY-MM');

/** An HR figure, with a refusal of the period given in our own words. */
async function figures<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof FigureInputError) throw new GatewayInputError(error.message);
    throw error;
  }
}
const cursor = z.string().trim().min(1).max(2000).regex(/^[\x21-\x7e]+$/, 'printable');

// --- Allowlists: the only fields an answer can carry ---

/** true: a primitive field; an object: a nested object picked the same way; [spec]: each element of a list. */
type Spec = { readonly [key: string]: true | Spec | readonly [Spec] };

const REF: Spec = { id: true };
const NAMED_REF: Spec = { id: true, name: true };

const PERSON: Spec = {
  id: true,
  first_name: true,
  last_name: true,
  preferred_name: true,
  email: true,
  status: true,
  created_at: true,
  updated_at: true,
};

const EMPLOYMENT: Spec = {
  id: true,
  status: true,
  type: true,
  employment_start_date: true,
  start_date: true,
  employment_end_date: true,
  end_date: true,
  contract_end_date: true,
  probation_end_date: true,
  weekly_working_hours: true,
  full_time_weekly_working_hours: true,
  position: { title: true },
  supervisor: REF,
  legal_entity: NAMED_REF,
  office: NAMED_REF,
  org_units: [{ id: true, type: true, name: true }],
  cost_centers: [{ id: true, name: true, weight: true }],
  created_at: true,
  updated_at: true,
};

const ABSENCE: Spec = {
  id: true,
  person: REF,
  starts_from: { date_time: true, type: true },
  ends_at: { date_time: true, type: true },
  timezone_id: true,
  approval: { status: true },
  created_at: true,
  updated_at: true,
};

const ATTENDANCE: Spec = {
  id: true,
  person: REF,
  type: true,
  start: { date_time: true },
  end: { date_time: true },
  duration: true,
  attribution_date: true,
  approval: { status: true },
  project: REF,
  created_at: true,
  updated_at: true,
};

const ABSENCE_TYPE: Spec = { id: true, name: true, category: true, unit: true };
const PROJECT: Spec = { id: true, name: true, active: true, status: true };
const ORG_UNIT: Spec = { id: true, name: true, type: true, status: true, parent: REF };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/** The fields of `value` that `spec` names, and nothing else. Undefined when `value` is not an object. */
export function pick(value: unknown, spec: Spec): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, rule] of Object.entries(spec)) {
    if (!Object.hasOwn(value, key)) continue;
    const entry = value[key];
    if (rule === true) {
      if (isPrimitive(entry)) out[key] = entry;
    } else if (Array.isArray(rule)) {
      if (Array.isArray(entry)) {
        out[key] = entry.map(item => pick(item, rule[0] as Spec)).filter(item => item !== undefined);
      }
    } else if (entry === null) {
      out[key] = null;
    } else {
      const nested = pick(entry, rule as Spec);
      if (nested !== undefined) out[key] = nested;
    }
  }
  return out;
}

/** The rows of a v2 list (`_data`), or of a single answer, each picked by `spec`. */
function rowsOf(body: unknown, spec: Spec): Array<Record<string, unknown>> {
  const data = isRecord(body) ? body._data : undefined;
  const list = Array.isArray(data) ? data : data === undefined ? [] : [data];
  return list.map(row => pick(row, spec)).filter((row): row is Record<string, unknown> => row !== undefined);
}

/** The cursor of the next page, from `_meta.links.next` (a link or an object with `href`). */
export function nextCursor(body: unknown): string | undefined {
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

function listResult(body: unknown, spec: Spec): { items: Array<Record<string, unknown>>; nextCursor?: string } {
  const items = rowsOf(body, spec);
  const next = nextCursor(body);
  return next ? { items, nextCursor: next } : { items };
}

function single(body: unknown, spec: Spec): Record<string, unknown> | null {
  const data = isRecord(body) && Object.hasOwn(body, '_data') ? body._data : body;
  return pick(Array.isArray(data) ? data[0] : data, spec) ?? null;
}

function pageQuery(input: Record<string, unknown>, cap: number, fallback: number): Record<string, QueryValue> {
  const limit = typeof input.limit === 'number' ? Math.min(input.limit, cap) : fallback;
  return { limit, cursor: typeof input.cursor === 'string' ? input.cursor : undefined };
}

const pageShape = (cap: number) => ({
  limit: z.number().int().min(1).max(cap).optional(),
  cursor: cursor.optional(),
});

/** Most pages of employments get_person reads (50 each). */
const EMPLOYMENT_MAX_PAGES = 5;

/** Most pages headcount reads (50 persons each): 2,000 persons. */
const HEADCOUNT_MAX_PAGES = 40;

const ORG_KINDS = {
  legal_entities: { path: '/v2/legal-entities', beta: false, type: undefined },
  departments: { path: '/v2/org-units', beta: true, type: 'department' },
  teams: { path: '/v2/org-units', beta: true, type: 'team' },
  cost_centers: { path: '/v2/cost-centers', beta: true, type: undefined },
  workplaces: { path: '/v2/workplaces', beta: true, type: undefined },
} as const;

/**
 * The person a self tool runs for: exactly one person whose work email matches `email` case-insensitively and who is
 * not inactive. Anything else (none, several, inactive, a row without a usable id) is ActAsRefusedError('no_user'):
 * nothing is read or changed. The email is only sent to Personio as the filter; it is never part of a text of ours.
 */
export async function resolveSelf(client: PersonioClient, email: string): Promise<string> {
  const wanted = email.trim().toLowerCase();
  // Two rows asked for, so a second person with the address is seen and refused, never guessed.
  const body = await client.get('/v2/persons', { email: wanted, limit: 2 });
  const data = isRecord(body) && Array.isArray(body._data) ? body._data : [];
  const matches = data.filter(row => isRecord(row) && workEmail(row.email) === wanted);
  if (data.length !== 1 || matches.length !== 1) throw new ActAsRefusedError('no_user');
  const person = matches[0] as Record<string, unknown>;
  const status = typeof person.status === 'string' ? person.status.toUpperCase() : '';
  const personId = typeof person.id === 'string' || typeof person.id === 'number' ? String(person.id) : '';
  if (status === 'INACTIVE' || !/^[A-Za-z0-9_-]{1,64}$/.test(personId)) throw new ActAsRefusedError('no_user');
  return personId;
}

function workEmail(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value : isRecord(value) && typeof value.value === 'string' ? value.value : undefined;
  return raw?.trim().toLowerCase();
}

async function personWithEmployments(client: PersonioClient, id: string) {
  const personId = pathParam(id, 'personId');
  const person = single(await client.get(`/v2/persons/${personId}`), PERSON);
  // Every page of employments, up to EMPLOYMENT_MAX_PAGES; complete says whether all were read.
  const employments: Array<Record<string, unknown>> = [];
  let next: string | undefined;
  let complete = false;
  for (let page = 0; page < EMPLOYMENT_MAX_PAGES; page += 1) {
    const body = await client.get(`/v2/persons/${personId}/employments`, { limit: 50, cursor: next });
    employments.push(...rowsOf(body, EMPLOYMENT));
    next = nextCursor(body);
    if (!next) {
      complete = true;
      break;
    }
  }
  return { person, employments, employmentsComplete: complete };
}

async function absencePeriods(client: PersonioClient, input: Record<string, unknown>, personId: string | undefined) {
  const body = await client.get('/v2/absence-periods', {
    ...pageQuery(input, 100, 100),
    'person.id': personId,
    // A period overlaps [from, to] when it ends on or after from and starts on or before to. Personio documents these
    // filters with a UTC instant (…Z), unlike the attendance filters.
    'ends_at.date_time.gte': typeof input.from === 'string' ? `${dayStart(input.from)}Z` : undefined,
    'starts_from.date_time.lte': typeof input.to === 'string' ? `${dayEnd(input.to)}Z` : undefined,
  });
  // Rows in the fixed form (src/gateway/absences.ts): with each person's name, read by id in the same call.
  const rows = rowsOf(body, ABSENCE);
  const ids = rows.map(row => (isRecord(row.person) ? row.person.id : undefined)).filter(
    (value): value is string | number => typeof value === 'string' || typeof value === 'number',
  );
  const names = ids.length > 0 ? await personNames(client, ids.map(String)) : new Map<string, string>();
  const period = {
    from: typeof input.from === 'string' ? input.from : null,
    to: typeof input.to === 'string' ? input.to : null,
  };
  // A row that was not an object at all is not in rows, but it was not read either: the answer is not complete.
  const sentRows = isRecord(body) && Array.isArray(body._data) ? body._data.length : rows.length;
  return absencesOutput(rows, names, period, nextCursor(body), Math.max(0, sentRows - rows.length));
}

async function attendancePeriods(client: PersonioClient, input: Record<string, unknown>, personId: string | undefined) {
  const body = await client.get('/v2/attendance-periods', {
    ...pageQuery(input, 100, 100),
    'person.id': personId,
    'start.date_time.gte': typeof input.from === 'string' ? dayStart(input.from) : undefined,
    'start.date_time.lte': typeof input.to === 'string' ? dayEnd(input.to) : undefined,
  });
  return listResult(body, ATTENDANCE);
}

const absenceShape = {
  absenceTypeId: id,
  startDate: date,
  startHalf: half.optional(),
  endDate: date.optional(),
  endHalf: half.optional(),
};

async function createAbsence(client: PersonioClient, input: Record<string, unknown>, personId: string) {
  if (typeof input.endDate === 'string' && input.endDate < (input.startDate as string)) {
    throw new GatewayInputError('endDate is before startDate. Nothing was sent to Personio.');
  }
  if (input.endHalf !== undefined && input.endDate === undefined) {
    throw new GatewayInputError('endHalf needs endDate. Nothing was sent to Personio.');
  }
  // skip_approval is never sent: Personio's default (false) puts the period through its approval workflow.
  const body = await client.post('/v2/absence-periods', {
    person: { id: personId },
    absence_type: { id: input.absenceTypeId },
    starts_from: { date_time: dayStart(input.startDate as string), ...(input.startHalf ? { type: input.startHalf } : {}) },
    ...(input.endDate
      ? { ends_at: { date_time: dayStart(input.endDate as string), ...(input.endHalf ? { type: input.endHalf } : {}) } }
      : {}),
  });
  return { created: single(body, ABSENCE) };
}

const attendanceShape = {
  type: z.enum(['WORK', 'BREAK']),
  start: localDateTime,
  end: localDateTime,
  projectId: id.optional(),
};

async function createAttendance(client: PersonioClient, input: Record<string, unknown>, personId: string) {
  // Wall-clock times: read as if in UTC, so the host's own timezone (and its daylight saving) plays no part.
  const start = Date.parse(`${withSeconds(input.start as string)}Z`);
  const end = Date.parse(`${withSeconds(input.end as string)}Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 24 * 60 * 60 * 1000) {
    throw new GatewayInputError('The period must end after it starts and last at most 24 hours. Nothing was sent to Personio.');
  }
  if (input.projectId !== undefined && input.type === 'BREAK') {
    throw new GatewayInputError('A project can only be set on a WORK period. Nothing was sent to Personio.');
  }
  // skip_approval is never sent.
  const body = await client.post('/v2/attendance-periods', {
    person: { id: personId },
    type: input.type,
    start: { date_time: withSeconds(input.start as string) },
    end: { date_time: withSeconds(input.end as string) },
    ...(input.projectId ? { project: { id: input.projectId } } : {}),
  });
  return { created: single(body, ATTENDANCE) };
}

// --- Deletes: only a period without history, read first ---

/** The period as read before a delete, or a refusal: Personio did not give it in the expected form. */
function periodBeforeDelete(body: unknown, periodId: string): Record<string, unknown> {
  const data = isRecord(body) && Object.hasOwn(body, '_data') ? body._data : body;
  const row = Array.isArray(data) ? (data.length === 1 ? data[0] : undefined) : data;
  if (!isRecord(row) || String(row.id ?? '') !== periodId) {
    throw new GatewayInputError('Personio did not give the period as expected, so it could not be checked. Nothing was deleted.');
  }
  return row;
}

function ownerOf(row: Record<string, unknown>): string {
  const person = row.person;
  const owner = isRecord(person) && (typeof person.id === 'string' || typeof person.id === 'number') ? String(person.id) : '';
  if (owner === '') throw new GatewayInputError('Personio did not say whose period it is, so it could not be checked. Nothing was deleted.');
  return owner;
}

function approvalOf(row: Record<string, unknown>): string {
  const approval = row.approval;
  const status = isRecord(approval) && typeof approval.status === 'string' ? approval.status : '';
  if (status === '') throw new GatewayInputError('Personio did not give the approval status, so it could not be checked. Nothing was deleted.');
  return status;
}

/** Fixed note when Personio holds a deletion for approval. */
export const DELETION_WAITING_NOTE = 'The deletion is waiting for approval in Personio. Until it is approved, the absence stays in Personio.';
/** Fixed note when the outcome of a delete could not be read back. */
export const DELETION_UNKNOWN_NOTE =
  'Personio took the delete request, but reading the period back did not show what happened. Check it in Personio.';

/**
 * What a delete did, read back after it: not found (404) means deleted; an absence with approval status
 * DELETION_PENDING is waiting for approval; anything else (still there, another error) is unknown.
 */
async function afterDelete(client: PersonioClient, path: string, key: string, periodId: string): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await client.get(path);
  } catch (error) {
    if (error instanceof PersonioHttpError && error.status === 404) return { deleted: true, [key]: periodId };
    return { deleted: 'unknown', [key]: periodId, note: DELETION_UNKNOWN_NOTE };
  }
  const data = isRecord(body) && Object.hasOwn(body, '_data') ? body._data : body;
  const period = Array.isArray(data) ? data[0] : data;
  const status = isRecord(period) && isRecord(period.approval) ? period.approval.status : undefined;
  if (key === 'absencePeriodId' && status === 'DELETION_PENDING') {
    return { deleted: false, waitingForApproval: true, [key]: periodId, note: DELETION_WAITING_NOTE };
  }
  return { deleted: 'unknown', [key]: periodId, note: DELETION_UNKNOWN_NOTE };
}

/** Today's date (YYYY-MM-DD) in an IANA timezone; undefined when the zone is not known here. */
export function todayIn(timezone: string, now: Date = new Date()): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (type: string) => parts.find(part => part.type === type)?.value;
    const day = `${get('year')}-${get('month')}-${get('day')}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
  } catch {
    return undefined;
  }
}

async function deleteAbsence(client: PersonioClient, input: Record<string, unknown>, onlyFor?: string) {
  const periodId = input.absencePeriodId as string;
  const path = `/v2/absence-periods/${pathParam(periodId, 'absencePeriodId')}`;
  const row = periodBeforeDelete(await client.get(path), periodId);
  const owner = ownerOf(row);
  if (onlyFor !== undefined && owner !== onlyFor) {
    throw new GatewayInputError('That absence period is not yours. Nothing was deleted.');
  }
  const status = approvalOf(row);
  if (status !== 'PENDING') {
    throw new GatewayInputError(
      'Only an absence request that is still waiting for approval is deleted here; an approved one, one with a substitute asked for, or one already being deleted has history. Nothing was deleted.',
    );
  }
  const start = isRecord(row.starts_from) && typeof row.starts_from.date_time === 'string' ? row.starts_from.date_time.slice(0, 10) : '';
  const timezone = typeof row.timezone_id === 'string' ? row.timezone_id : '';
  const today = timezone ? todayIn(timezone) : undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || today === undefined) {
    throw new GatewayInputError('Personio did not give the start date and timezone, so it could not be checked. Nothing was deleted.');
  }
  if (start <= today) {
    throw new GatewayInputError('The absence has begun, so it has history. Nothing was deleted.');
  }
  await client.delete(path);
  return afterDelete(client, path, 'absencePeriodId', periodId);
}

async function deleteAttendance(client: PersonioClient, input: Record<string, unknown>, onlyFor?: string) {
  const periodId = input.attendancePeriodId as string;
  const path = `/v2/attendance-periods/${pathParam(periodId, 'attendancePeriodId')}`;
  const row = periodBeforeDelete(await client.get(path), periodId);
  const owner = ownerOf(row);
  if (onlyFor !== undefined && owner !== onlyFor) {
    throw new GatewayInputError('That attendance period is not yours. Nothing was deleted.');
  }
  const status = approvalOf(row);
  if (status !== 'PENDING') {
    throw new GatewayInputError(
      'Only a recorded period that is still waiting for approval is deleted here; a confirmed, rejected or expired one has history. Nothing was deleted.',
    );
  }
  if (row.type !== 'WORK' && row.type !== 'BREAK') {
    throw new GatewayInputError('Personio did not give the type of the period, so it could not be checked. Nothing was deleted.');
  }
  // A break Personio made itself is part of the day's record; only a break a person recorded is deleted.
  if (row.type === 'BREAK' && row.is_auto_generated !== false) {
    throw new GatewayInputError('The break was added by Personio itself, or it does not say. Nothing was deleted.');
  }
  await client.delete(path);
  return afterDelete(client, path, 'attendancePeriodId', periodId);
}

/** The person id a self tool was given by the gateway; a self tool never runs without one. */
function selfId(self: string | undefined): string {
  if (typeof self !== 'string' || self === '') throw new ActAsRefusedError('invalid');
  return self;
}

/** The lookup a self tool makes first (resolveSelf). */
const FIND_SELF: UpstreamOperation = { method: 'GET', path: '/v2/persons' };

const ABSENCE_DELETE_TEXT =
  'Reads the period first and deletes it only when its approval status is PENDING and it has not begun (the start date is after today in its own timezone). An approved request, one with a substitute asked for, one already being deleted, and one that has begun have history and are refused, as is a period whose status, start or timezone Personio does not give. It reads the period again after the delete, and the answer says what happened: deleted, waiting for approval (DELETION_PENDING, where Personio asks for approval of a deletion) or unknown. A deletion cannot be undone.';
const ATTENDANCE_DELETE_TEXT =
  'Reads the period first and deletes it only when its approval status is PENDING. A confirmed, rejected or expired period has history and is refused, as is a break Personio added itself and a period whose status or type Personio does not give. Where time tracking needs no approval, periods are confirmed at once and cannot be deleted here. It reads the period again after the delete, and the answer says deleted or unknown. A deletion cannot be undone.';

export const GATEWAY_TOOLS: readonly GatewayTool[] = [
  {
    name: 'check_connection',
    title: 'Check Personio connection',
    description: 'Checks that the API credentials work by reading one person. Returns only whether the connection works.',
    risk: 'read',
    inputSchema: z.object({}).strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/persons' }],
    summary: 'Personio accepted the API credentials.',
    async run(client) {
      await client.get('/v2/persons', { limit: 1 });
      return { connected: true };
    },
  },
  {
    name: 'headcount',
    title: 'Headcount',
    description: 'Counts the persons in Personio by status (active, inactive), without names. Reads at most 2,000 persons.',
    risk: 'read',
    inputSchema: z.object({}).strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/persons' }],
    summary: 'Headcount from Personio, without names.',
    async run(client) {
      const counts: Record<string, number> = {};
      let total = 0;
      let next: string | undefined;
      let complete = false;
      for (let page = 0; page < HEADCOUNT_MAX_PAGES; page += 1) {
        const body = await client.get('/v2/persons', { limit: 50, cursor: next });
        const data = isRecord(body) && Array.isArray(body._data) ? body._data : [];
        for (const row of data) {
          const status = isRecord(row) && typeof row.status === 'string' ? row.status.toLowerCase() : 'unknown';
          const key = /^[a-z_]{1,32}$/.test(status) ? status : 'unknown';
          counts[key] = (counts[key] ?? 0) + 1;
          total += 1;
        }
        next = nextCursor(body);
        if (!next || data.length === 0) {
          complete = true;
          break;
        }
      }
      return { total, byStatus: counts, complete };
    },
  },
  {
    name: 'list_org_units',
    title: 'List organisation',
    description:
      'The company structure: legal entities, departments, teams, cost centers or workplaces (kind), with id, name and type.',
    risk: 'read',
    inputSchema: z
      .object({
        kind: z.enum(['legal_entities', 'departments', 'teams', 'cost_centers', 'workplaces']),
        ...pageShape(100),
      })
      .strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/legal-entities' },
      { method: 'GET', path: '/v2/org-units' },
      { method: 'GET', path: '/v2/cost-centers' },
      { method: 'GET', path: '/v2/workplaces' },
    ],
    summary: 'Organisation from Personio.',
    async run(client, input) {
      const kind = ORG_KINDS[input.kind as keyof typeof ORG_KINDS];
      const query: Record<string, QueryValue> = { ...pageQuery(input, 100, 50), type: kind.type };
      return listResult(await client.get(kind.path, query, { beta: kind.beta }), ORG_UNIT);
    },
  },
  {
    name: 'list_absence_types',
    title: 'List absence types',
    description: 'The absence types set up in Personio (vacation and the like), with id, name, category and unit.',
    risk: 'read',
    inputSchema: z.object({ ...pageShape(100) }).strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/absence-types' }],
    summary: 'Absence types from Personio.',
    async run(client, input) {
      return listResult(await client.get('/v2/absence-types', pageQuery(input, 100, 100)), ABSENCE_TYPE);
    },
  },
  {
    name: 'sick_leave_by_group',
    title: 'Sick leave by department',
    description: `Sick leave in percent for each department, for one calendar month, quarter or year that has ended (fromMonth, toMonth as YYYY-MM; default the last whole month). ${PERIOD_CHOICES} Definition: hours of the employee's own sickness in the months divided by the hours the group should have worked, times 100. Own sickness is every absence type whose category in Personio is sick leave (SICK_LEAVE), except a type whose name is about a child, a relative, pregnancy or parental leave; the answer names the types counted and those left out. Only approved sickness counts: a request that is still waiting or being deleted does not. Vacation and other absence are not counted. External people are not counted, and an answer where not everything could be read gives no figure. Sick hours are Personio's own day-by-day count for each absence (its breakdowns, which follow the person's working days, hours and holidays); a type counted in days is turned into hours with the person's weekly hours / 5. ${PLANNED_TIME_BASIS} Each line has at least ${MIN_GROUP} persons (those with planned hours): smaller departments are merged into one line, and if that line is still too small it is added to the smallest department shown; fewer than ${MIN_GROUP} in the company gives no figure. Lines that are not one department have a kind (no_department, other) and no name. Always every department and the company total; no names, ids or absences of a person.`,
    risk: 'read',
    inputSchema: z.object({ fromMonth: monthInput.optional(), toMonth: monthInput.optional() }).strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/absence-types' },
      { method: 'GET', path: '/v2/persons' },
      { method: 'GET', path: '/v2/persons/{personId}/employments' },
      { method: 'GET', path: '/v2/org-units' },
      { method: 'GET', path: '/v2/holidays' },
      { method: 'GET', path: '/v2/absence-periods' },
      { method: 'GET', path: '/v2/absence-periods/{absencePeriodId}/breakdowns' },
    ],
    outputSchema: sickLeaveOutputSchema,
    summary: 'Sick leave in percent by department from Personio, for groups of at least five, without names.',
    async run(client, input) {
      return figures(() => sickLeaveByGroup(client, input));
    },
  },
  {
    name: 'turnover_by_group',
    title: 'Staff turnover by department',
    description: `Staff turnover in percent for each department, for one calendar month, quarter or year that has ended (fromMonth, toMonth as YYYY-MM; default the last whole calendar year). ${PERIOD_CHOICES} Definition: the persons whose employment ended in the months, divided by the average number employed ((employed on the first day + employed on the last day) / 2), times 100. The percent is for the months asked for, not per year. Every ending counts, whatever the reason (the reason is not read). External people are not counted. A move to another department, or a new employment that starts the next day, is not an ending. With the number who left and how many of them left within their first year. The department is the one on the person's latest employment in Personio, since Personio keeps no history of moves. Each line has at least ${MIN_GROUP} persons (employed at some time in the months): smaller departments are merged into one line, and if that line is still too small it is added to the smallest department shown; fewer than ${MIN_GROUP} in the company gives no figure. Lines that are not one department have a kind (no_department, other) and no name. Always every department and the company total; no names, ids or dates of a person.`,
    risk: 'read',
    inputSchema: z.object({ fromMonth: monthInput.optional(), toMonth: monthInput.optional() }).strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/persons' },
      { method: 'GET', path: '/v2/persons/{personId}/employments' },
      { method: 'GET', path: '/v2/org-units' },
    ],
    outputSchema: turnoverOutputSchema,
    summary: 'Staff turnover in percent by department from Personio, for groups of at least five, without names.',
    async run(client, input) {
      return figures(() => turnoverByGroup(client, input));
    },
  },
  {
    name: 'tenure_by_group',
    title: 'Length of service by department',
    description: `Average length of service in whole years for each department (so two answers cannot be subtracted to give one person's length of service), on the last day of a month that has ended (asOfMonth as YYYY-MM; default the last whole month), never another day. Definition: the average time from the start of the current employment to the day, for those employed on the day. After a break, the new employment counts; one that follows on the next day continues the same. Each line has at least ${MIN_GROUP} persons (employed on the day): smaller departments are merged into one line, and if that line is still too small it is added to the smallest department shown; fewer than ${MIN_GROUP} in the company gives no figure. Lines that are not one department have a kind (no_department, other) and no name. Always every department and the company total; no names, ids or dates of a person.`,
    risk: 'read',
    inputSchema: z.object({ asOfMonth: monthInput.optional() }).strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/persons' },
      { method: 'GET', path: '/v2/persons/{personId}/employments' },
      { method: 'GET', path: '/v2/org-units' },
    ],
    outputSchema: tenureOutputSchema,
    summary: 'Length of service by department from Personio, for groups of at least five, without names.',
    async run(client, input) {
      return figures(() => tenureByGroup(client, input));
    },
  },
  {
    name: 'list_projects',
    title: 'List projects',
    description: 'The time tracking projects in Personio, with id, name and whether they are active.',
    risk: 'read',
    inputSchema: z.object({ ...pageShape(100) }).strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/projects' }],
    summary: 'Projects from Personio.',
    async run(client, input) {
      return listResult(await client.get('/v2/projects', pageQuery(input, 100, 100)), PROJECT);
    },
  },
  {
    name: 'list_persons',
    title: 'List persons',
    description:
      'Persons in Personio with standard fields only: id, names, work email, status and dates. Filters: status, firstName, lastName, email.',
    risk: 'read',
    inputSchema: z
      .object({
        status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
        firstName: z.string().trim().min(1).max(100).optional(),
        lastName: z.string().trim().min(1).max(100).optional(),
        email: z.email().max(254).optional(),
        ...pageShape(50),
      })
      .strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/persons' }],
    summary: 'Persons from Personio (standard fields only).',
    async run(client, input) {
      const body = await client.get('/v2/persons', {
        ...pageQuery(input, 50, 50),
        status: input.status as string | undefined,
        first_name: input.firstName as string | undefined,
        last_name: input.lastName as string | undefined,
        email: input.email as string | undefined,
      });
      return listResult(body, PERSON);
    },
  },
  {
    name: 'get_person',
    title: 'Get person',
    description:
      'One person with standard fields and employments: position, status, dates, weekly hours, supervisor, legal entity, office, departments and teams.',
    risk: 'read',
    inputSchema: z.object({ personId: id }).strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/persons/{personId}' },
      { method: 'GET', path: '/v2/persons/{personId}/employments' },
    ],
    summary: 'Person from Personio (standard fields only).',
    async run(client, input) {
      return personWithEmployments(client, input.personId as string);
    },
  },
  {
    name: 'list_absences',
    title: 'List absences',
    description:
      'Absence periods: person and name, first and last day (half days included), calendar days, timezone and approval status, sorted by start, with totals (persons away, periods, pending). The absence type and the comment are left out. Filter by personId and by a date range (from, to): periods that overlap it. For who is away today, give today as both from and to.',
    risk: 'read',
    inputSchema: z
      .object({
        personId: id.optional(),
        from: date.optional(),
        to: date.optional(),
        ...pageShape(100),
      })
      .strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/absence-periods' }, { method: 'GET', path: '/v2/persons' }],
    outputSchema: absencesOutputSchema,
    summary: 'Absence periods from Personio (without type or comment).',
    async run(client, input) {
      return absencePeriods(client, input, input.personId as string | undefined);
    },
  },
  {
    name: 'list_attendances',
    title: 'List attendances',
    description:
      'Recorded work and break periods: person, type, start, end, duration, project and approval status. The comment is left out. Filter by personId and by the days they start on (from, to).',
    risk: 'read',
    inputSchema: z
      .object({
        personId: id.optional(),
        from: date.optional(),
        to: date.optional(),
        ...pageShape(100),
      })
      .strict(),
    upstream: [TOKEN, { method: 'GET', path: '/v2/attendance-periods' }],
    summary: 'Attendance periods from Personio (without comment).',
    async run(client, input) {
      return attendancePeriods(client, input, input.personId as string | undefined);
    },
  },
  {
    name: 'create_absence',
    title: 'Create absence',
    description:
      'Creates an absence period for a person (absence type, start, end, half days). It enters Personio’s normal approval workflow; approval cannot be skipped.',
    risk: 'write',
    inputSchema: z
      .object({ personId: id, ...absenceShape })
      .strict(),
    upstream: [TOKEN, { method: 'POST', path: '/v2/absence-periods' }],
    summary: 'Personio created the absence period; it follows Personio’s approval workflow.',
    async run(client, input) {
      return createAbsence(client, input, input.personId as string);
    },
  },
  {
    name: 'create_attendance',
    title: 'Create attendance',
    description:
      'Records a work or break period for a person (start and end as local date and time without a timezone, at most 24 hours, project for work only). It enters Personio’s normal approval workflow.',
    risk: 'write',
    inputSchema: z
      .object({ personId: id, ...attendanceShape })
      .strict(),
    upstream: [TOKEN, { method: 'POST', path: '/v2/attendance-periods' }],
    summary: 'Personio recorded the attendance period; it follows Personio’s approval workflow.',
    async run(client, input) {
      return createAttendance(client, input, input.personId as string);
    },
  },
  {
    name: 'get_my_profile',
    title: 'Get my profile',
    description:
      'Your own person in Personio with standard fields and employments: position, status, dates, weekly hours, supervisor, legal entity, office, departments and teams.',
    risk: 'read',
    self: true,
    inputSchema: z.object({}).strict(),
    upstream: [
      TOKEN,
      FIND_SELF,
      { method: 'GET', path: '/v2/persons/{personId}' },
      { method: 'GET', path: '/v2/persons/{personId}/employments' },
    ],
    summary: 'Your own person from Personio (standard fields only).',
    async run(client, _input, self) {
      return personWithEmployments(client, selfId(self));
    },
  },
  {
    name: 'list_my_absences',
    title: 'List my absences',
    description:
      'Your own absence periods: first and last day (half days included), calendar days, timezone and approval status, sorted by start, with totals. The absence type and the comment are left out. Filter by a date range (from, to): periods that overlap it.',
    risk: 'read',
    self: true,
    inputSchema: z.object({ from: date.optional(), to: date.optional(), ...pageShape(100) }).strict(),
    upstream: [TOKEN, FIND_SELF, { method: 'GET', path: '/v2/absence-periods' }, { method: 'GET', path: '/v2/persons' }],
    outputSchema: absencesOutputSchema,
    summary: 'Your own absence periods from Personio (without type or comment).',
    async run(client, input, self) {
      return absencePeriods(client, input, selfId(self));
    },
  },
  {
    name: 'list_my_attendances',
    title: 'List my attendances',
    description:
      'Your own recorded work and break periods: type, start, end, duration, project and approval status. The comment is left out. Filter by the days they start on (from, to).',
    risk: 'read',
    self: true,
    inputSchema: z.object({ from: date.optional(), to: date.optional(), ...pageShape(100) }).strict(),
    upstream: [TOKEN, FIND_SELF, { method: 'GET', path: '/v2/attendance-periods' }],
    summary: 'Your own attendance periods from Personio (without comment).',
    async run(client, input, self) {
      return attendancePeriods(client, input, selfId(self));
    },
  },
  {
    name: 'create_my_absence',
    title: 'Request my absence',
    description:
      'Creates an absence period for yourself (absence type, start, end, half days). It enters Personio’s normal approval workflow; approval cannot be skipped.',
    risk: 'write',
    self: true,
    inputSchema: z.object(absenceShape).strict(),
    upstream: [TOKEN, FIND_SELF, { method: 'POST', path: '/v2/absence-periods' }],
    summary: 'Personio created your absence period; it follows Personio’s approval workflow.',
    async run(client, input, self) {
      return createAbsence(client, input, selfId(self));
    },
  },
  {
    name: 'create_my_attendance',
    title: 'Record my attendance',
    description:
      'Records a work or break period for yourself (start and end as local date and time without a timezone, at most 24 hours, project for work only). It enters Personio’s normal approval workflow.',
    risk: 'write',
    self: true,
    inputSchema: z.object(attendanceShape).strict(),
    upstream: [TOKEN, FIND_SELF, { method: 'POST', path: '/v2/attendance-periods' }],
    summary: 'Personio recorded your attendance period; it follows Personio’s approval workflow.',
    async run(client, input, self) {
      return createAttendance(client, input, selfId(self));
    },
  },
  {
    name: 'delete_absence',
    title: 'Delete absence request',
    description: `Deletes a person's absence request that is still waiting for approval and has not begun. ${ABSENCE_DELETE_TEXT}`,
    risk: 'destructive',
    inputSchema: z.object({ absencePeriodId: id }).strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/absence-periods/{absencePeriodId}' },
      { method: 'DELETE', path: '/v2/absence-periods/{absencePeriodId}' },
    ],
    summary: 'Personio answered the delete; the result says whether the absence request was deleted, is waiting for approval, or is unknown.',
    async run(client, input) {
      return deleteAbsence(client, input);
    },
  },
  {
    name: 'delete_attendance',
    title: 'Delete attendance',
    description: `Deletes a person's recorded work or break period that is still waiting for approval. ${ATTENDANCE_DELETE_TEXT}`,
    risk: 'destructive',
    inputSchema: z.object({ attendancePeriodId: id }).strict(),
    upstream: [
      TOKEN,
      { method: 'GET', path: '/v2/attendance-periods/{attendancePeriodId}' },
      { method: 'DELETE', path: '/v2/attendance-periods/{attendancePeriodId}' },
    ],
    summary: 'Personio answered the delete; the result says whether the attendance period was deleted, or that it is unknown.',
    async run(client, input) {
      return deleteAttendance(client, input);
    },
  },
  {
    name: 'delete_my_absence',
    title: 'Delete my absence request',
    description: `Deletes your own absence request that is still waiting for approval and has not begun. Someone else's period is refused. ${ABSENCE_DELETE_TEXT}`,
    risk: 'destructive',
    self: true,
    inputSchema: z.object({ absencePeriodId: id }).strict(),
    upstream: [
      TOKEN,
      FIND_SELF,
      { method: 'GET', path: '/v2/absence-periods/{absencePeriodId}' },
      { method: 'DELETE', path: '/v2/absence-periods/{absencePeriodId}' },
    ],
    summary: 'Personio answered the delete; the result says whether your absence request was deleted, is waiting for approval, or is unknown.',
    async run(client, input, self) {
      return deleteAbsence(client, input, selfId(self));
    },
  },
  {
    name: 'delete_my_attendance',
    title: 'Delete my attendance',
    description: `Deletes your own recorded work or break period that is still waiting for approval. Someone else's period is refused. ${ATTENDANCE_DELETE_TEXT}`,
    risk: 'destructive',
    self: true,
    inputSchema: z.object({ attendancePeriodId: id }).strict(),
    upstream: [
      TOKEN,
      FIND_SELF,
      { method: 'GET', path: '/v2/attendance-periods/{attendancePeriodId}' },
      { method: 'DELETE', path: '/v2/attendance-periods/{attendancePeriodId}' },
    ],
    summary: 'Personio answered the delete; the result says whether your attendance period was deleted, or that it is unknown.',
    async run(client, input, self) {
      return deleteAttendance(client, input, selfId(self));
    },
  },
];

export function findGatewayTool(name: string): GatewayTool | undefined {
  const wanted = name.trim().toLowerCase().replace(/^personio_/, '');
  return GATEWAY_TOOLS.find(tool => tool.name === wanted);
}
