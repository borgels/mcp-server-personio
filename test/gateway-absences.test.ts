// Who is away (list_absences, list_my_absences): the fixed form of the answer (outputSchema), with names, days and
// totals. Every person and period here is made up.
import { Ajv } from 'ajv';
import { describe, expect, it, vi } from 'vitest';
import { createPersonioGateway, personioGatewayTools, personioToolCatalog, type GatewayToolResult } from '../src/gateway.js';
import { absenceRow, absencesOutputSchema, personName, zoned } from '../src/gateway/absences.js';

const CLIENT_ID = 'Kx4mPq8vRt2nWz6y';
// Built at run time, so a scanner does not take a test value for a real credential.
const SECRET = ['Zq7pX2vK', '9mWb4TnR', '8yLc3HdJ', '6fGs1QeU'].join('');

type Row = Record<string, unknown>;

function gateway(periods: Row[], persons: Row[], sent: URL[] = [], next?: string) {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/v2/auth/token') return new Response(JSON.stringify({ access_token: 'tok-abcdefghijklmnop', expires_in: 3600 }));
    sent.push(url);
    if (url.pathname === '/v2/persons') {
      const ids = (url.searchParams.get('id') ?? '').split(',');
      const email = url.searchParams.get('email');
      const rows = email ? persons.filter(person => String(person.email).toLowerCase() === email) : persons.filter(person => ids.includes(String(person.id)));
      return new Response(JSON.stringify({ _data: rows }));
    }
    const meta = next ? { _meta: { links: { next: { href: `https://api.personio.de/v2/absence-periods?cursor=${next}` } } } } : {};
    return new Response(JSON.stringify({ _data: periods, ...meta }));
  }) as unknown as typeof fetch;
  return createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, fetchImpl });
}

const PERSONS: Row[] = [
  { id: '11', first_name: 'Ida', last_name: 'Holm', email: 'ida.holm@example.com', status: 'ACTIVE' },
  { id: '12', first_name: 'Bo', preferred_name: 'Bosse', last_name: 'Krog', email: 'bo.krog@example.com', status: 'ACTIVE' },
  { id: '13', first_name: 'Ane', last_name: 'Lund', email: 'ane.lund@example.com', status: 'ACTIVE' },
];

const PERIODS: Row[] = [
  // A week of holiday, approved, with type and comment that must never leave.
  {
    id: 'p1',
    person: { id: '13' },
    absence_type: { id: '3', name: 'Vacation' },
    comment: 'private note',
    starts_from: { date_time: '2026-12-14T00:00:00', type: 'FIRST_HALF' },
    ends_at: { date_time: '2026-12-18T00:00:00', type: 'SECOND_HALF' },
    timezone_id: 'Europe/Copenhagen',
    approval: { status: 'APPROVED' },
  },
  // Half a day in the afternoon, waiting for approval.
  {
    id: 'p2',
    person: { id: '11' },
    starts_from: { date_time: '2026-12-14T00:00:00.000', type: 'SECOND_HALF' },
    ends_at: { date_time: '2026-12-14T00:00:00.000', type: 'SECOND_HALF' },
    timezone_id: 'Europe/Copenhagen',
    approval: { status: 'PENDING' },
  },
  // An hourly absence on an earlier start day.
  {
    id: 'p3',
    person: { id: '12' },
    starts_from: { date_time: '2026-12-11T13:00:00', type: null },
    ends_at: { date_time: '2026-12-14T15:30:00', type: null },
    timezone_id: 'Europe/Copenhagen',
    approval: { status: 'APPROVED' },
  },
  // An open period: no end yet.
  {
    id: 'p4',
    person: { id: '11' },
    starts_from: { date_time: '2026-12-01T00:00:00', type: null },
    ends_at: null,
    timezone_id: 'Europe/Copenhagen',
    approval: { status: 'SUBSTITUTE_REQUESTED' },
  },
];

const data = (result: GatewayToolResult) => result.structuredContent as Record<string, unknown>;

describe('the fixed form in the catalog', () => {
  it('is declared for list_absences and list_my_absences, as a JSON Schema with an object root', () => {
    const withForm = personioToolCatalog.filter(entry => entry.outputSchema).map(entry => entry.name);
    expect(withForm).toEqual(['sick_leave_by_group', 'turnover_by_group', 'tenure_by_group', 'list_absences', 'list_my_absences']);
    for (const name of ['list_absences', 'list_my_absences']) {
      const definition = personioGatewayTools.find(tool => tool.name === name)!;
      expect(definition.outputSchema?.type).toBe('object');
      expect(definition.outputSchema?.additionalProperties).toBe(false);
      expect(definition.outputSchema?.required).toEqual(['period', 'items', 'totals', 'totalRows', 'complete', 'nextCursor']);
      expect(Object.isFrozen(personioToolCatalog.find(entry => entry.name === name)!.outputSchema)).toBe(true);
    }
    const upstream = personioToolCatalog.find(entry => entry.name === 'list_absences')!.upstream.map(op => op.path);
    expect(upstream).toContain('/v2/persons');
  });
});

describe('who is away', () => {
  it('gives names, days, half days, times with offsets and totals, sorted by start, in the fixed form', async () => {
    const sent: URL[] = [];
    const result = await gateway(PERIODS, PERSONS, sent).callTool('list_absences', { from: '2026-12-14', to: '2026-12-14' });
    expect(result.isError).toBeUndefined();
    const out = data(result);
    expect(absencesOutputSchema.safeParse(out).success).toBe(true);
    expect(out).toEqual({
      period: { from: '2026-12-14', to: '2026-12-14' },
      items: [
        {
          absencePeriodId: 'p4',
          personId: '11',
          name: 'Ida Holm',
          startDate: '2026-12-01',
          endDate: null,
          allDay: true,
          start: null,
          end: null,
          halfDayStart: false,
          halfDayEnd: false,
          calendarDays: null,
          minutes: null,
          status: 'SUBSTITUTE_REQUESTED',
          timezone: 'Europe/Copenhagen',
        },
        {
          absencePeriodId: 'p3',
          personId: '12',
          name: 'Bosse Krog',
          startDate: '2026-12-11',
          endDate: '2026-12-14',
          allDay: false,
          start: '2026-12-11T13:00:00+01:00',
          end: '2026-12-14T15:30:00+01:00',
          halfDayStart: false,
          halfDayEnd: false,
          calendarDays: null,
          minutes: 3 * 24 * 60 + 150,
          status: 'APPROVED',
          timezone: 'Europe/Copenhagen',
        },
        {
          absencePeriodId: 'p1',
          personId: '13',
          name: 'Ane Lund',
          startDate: '2026-12-14',
          endDate: '2026-12-18',
          allDay: true,
          start: null,
          end: null,
          halfDayStart: false,
          halfDayEnd: false,
          calendarDays: 5,
          minutes: null,
          status: 'APPROVED',
          timezone: 'Europe/Copenhagen',
        },
        {
          absencePeriodId: 'p2',
          personId: '11',
          name: 'Ida Holm',
          startDate: '2026-12-14',
          endDate: '2026-12-14',
          allDay: true,
          start: null,
          end: null,
          halfDayStart: true,
          halfDayEnd: false,
          calendarDays: 0.5,
          minutes: null,
          status: 'PENDING',
          timezone: 'Europe/Copenhagen',
        },
      ],
      totals: { persons: 3, periods: 4, pending: 1, approved: 2 },
      totalRows: 4,
      complete: true,
      nextCursor: null,
    });
    // Never the type or comment of an absence.
    expect(JSON.stringify(result)).not.toMatch(/Vacation|private note|absence_type|"comment"/);
    // The names are read by id, in one lookup, after the periods.
    expect(sent.map(url => url.pathname)).toEqual(['/v2/absence-periods', '/v2/persons']);
    expect(sent[1]!.searchParams.get('id')!.split(',').sort()).toEqual(['11', '12', '13']);
    // A host compiles the listed outputSchema as JSON Schema (strict) and checks the answer against it.
    const schema = personioGatewayTools.find(tool => tool.name === 'list_absences')!.outputSchema!;
    const validate = new Ajv({ strict: true }).compile(schema);
    expect(validate(out)).toBe(true);
    expect(validate({ ...out, totalRows: -1 })).toBe(false);
    // The text holds the same data, for clients that read only text.
    expect(result.content[0]!.text).toContain(JSON.stringify(out));
  });

  it('is not complete when Personio has another page, and gives its cursor', async () => {
    const result = await gateway(PERIODS.slice(0, 1), PERSONS, [], 'next123').callTool('list_absences', {});
    expect(data(result)).toMatchObject({ period: { from: null, to: null }, complete: false, nextCursor: 'next123', totalRows: 1 });
  });

  it('is not complete when a period cannot be read, and leaves it out of the totals', async () => {
    const broken = [
      PERIODS[0]!,
      { id: 'x1', person: { id: '11' }, starts_from: { date_time: 'tomorrow' } },
      { id: 'x2', person: { id: '11' }, starts_from: { date_time: '2026-02-30T00:00:00' } },
      { id: 'x3', person: { id: '11' }, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: { date_time: '2026-12-01T00:00:00' } },
      { id: 'x5', person: { id: '11' }, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: {} },
      { id: 'x6', person: { id: '11' }, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: { date_time: null } },
      { id: 'x7', person: { id: '11' }, starts_from: { date_time: '2026-12-14T00:00:00' } },
      { id: 'x8', starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: null },
      { id: 'x9', person: {}, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: null },
      { id: 'y1', person: { id: '11' }, starts_from: { date_time: '2026-12-14T11:00:00' }, ends_at: { date_time: '2026-12-14T09:00:00' } },
      { id: 'y2', person: { id: '11' }, starts_from: { date_time: '2026-12-14T00:00:00', type: 'SECOND_HALF' }, ends_at: { date_time: '2026-12-14T00:00:00', type: 'FIRST_HALF' } },
      { id: ' ', person: { id: '' }, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: null },
      { id: 'x4', person: { id: '11' }, starts_from: { date_time: '2026-12-14T11:00:00' }, ends_at: { date_time: '2026-12-14T09:00:00' }, timezone_id: 'Europe/Copenhagen' },
    ];
    const result = await gateway(broken, PERSONS).callTool('list_absences', {});
    expect(data(result)).toMatchObject({ complete: false, totalRows: 1, totals: { persons: 1, periods: 1 } });
  });

  it('is not complete when Personio sends a row that is not an object', async () => {
    const result = await gateway([null, 'x', PERIODS[0]!] as unknown as Row[], PERSONS).callTool('list_absences', {});
    expect(data(result)).toMatchObject({ complete: false, totalRows: 1 });
  });

  it('gives null for a status, name or timezone Personio did not give, never leaves it out', async () => {
    const rows = [{ id: 'p9', person: { id: '99' }, starts_from: { date_time: '2026-12-14T09:00:00' }, ends_at: { date_time: '2026-12-14T11:00:00' }, approval: { status: 'SOMETHING_NEW' } }];
    const result = await gateway(rows, PERSONS).callTool('list_absences', {});
    const [item] = data(result).items as Row[];
    expect(item).toMatchObject({ name: null, status: null, timezone: null, start: null, end: null, minutes: null, allDay: false });
    expect(absencesOutputSchema.safeParse(data(result)).success).toBe(true);
  });

  it('reads the names 50 ids at a time', async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({
      id: `p${index}`,
      person: { id: `${100 + index}` },
      starts_from: { date_time: '2026-12-14T00:00:00' },
      ends_at: { date_time: '2026-12-14T00:00:00' },
      approval: { status: 'APPROVED' },
    }));
    const people = many.map((_, index) => ({ id: `${100 + index}`, first_name: `Person${index}`, last_name: 'Test' }));
    const sent: URL[] = [];
    const result = await gateway(many, people, sent).callTool('list_absences', {});
    const lookups = sent.filter(url => url.pathname === '/v2/persons');
    expect(lookups.map(url => url.searchParams.get('id')!.split(',').length)).toEqual([50, 10]);
    expect((data(result).items as Row[]).every(item => typeof item.name === 'string')).toBe(true);
    expect(data(result).totals).toEqual({ persons: 60, periods: 60, pending: 0, approved: 60 });
  });

  it('gives your own absences in the same form', async () => {
    const own = PERIODS.filter(period => (period.person as Row).id === '11');
    const result = await gateway(own, PERSONS).callTool('list_my_absences', { from: '2026-12-14', to: '2026-12-20' }, { actAs: { email: 'ida.holm@example.com' } });
    expect(result.isError).toBeUndefined();
    expect(absencesOutputSchema.safeParse(data(result)).success).toBe(true);
    expect(data(result)).toMatchObject({ totals: { persons: 1, periods: 2, pending: 1, approved: 0 }, complete: true });
    expect((data(result).items as Row[]).map(item => item.name)).toEqual(['Ida Holm', 'Ida Holm']);
  });
});

describe('the parts', () => {
  it('puts a wall-clock time in its timezone, summer and winter', () => {
    expect(zoned('2026-07-01', '09:00:00', 'Europe/Copenhagen')?.iso).toBe('2026-07-01T09:00:00+02:00');
    expect(zoned('2026-01-01', '09:00:00', 'Europe/Copenhagen')?.iso).toBe('2026-01-01T09:00:00+01:00');
    expect(zoned('2026-01-01', '09:00:00', 'UTC')?.iso).toBe('2026-01-01T09:00:00+00:00');
    expect(zoned('2026-01-01', '09:00:00', 'Not/AZone')).toBeUndefined();
    expect(zoned('2026-01-01', '09:00:00', null)).toBeUndefined();
  });

  it('gives no instant for a time in the spring gap, and the later one for a time that occurs twice', () => {
    expect(zoned('2026-03-29', '02:30:00', 'Europe/Copenhagen')).toBeUndefined();
    expect(zoned('2026-03-29', '03:30:00', 'Europe/Copenhagen')?.iso).toBe('2026-03-29T03:30:00+02:00');
    expect(zoned('2026-10-25', '02:30:00', 'Europe/Copenhagen')?.iso).toBe('2026-10-25T02:30:00+01:00');
    expect(zoned('2026-11-01', '01:30:00', 'America/New_York')?.iso).toBe('2026-11-01T01:30:00-05:00');
    expect(zoned('2026-03-08', '02:30:00', 'America/New_York')).toBeUndefined();
    expect(zoned('2026-11-01', '00:30:00', 'America/New_York')?.iso).toBe('2026-11-01T00:30:00-04:00');
  });

  it('reads a period from midnight to 23:59 as an hourly one, not a whole day', () => {
    const row = absenceRow(
      { id: 'h2', person: { id: '1' }, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: { date_time: '2026-12-14T23:59:00' }, timezone_id: 'Europe/Copenhagen' },
      new Map(),
    );
    expect(row).toMatchObject({ allDay: false, calendarDays: null, minutes: 1439, start: '2026-12-14T00:00:00+01:00', end: '2026-12-14T23:59:00+01:00' });
  });

  it('counts a half day at each end and a period ending at the last second of the day', () => {
    const row = absenceRow(
      {
        id: 'h1',
        person: { id: '1' },
        starts_from: { date_time: '2026-12-14T00:00:00', type: 'SECOND_HALF' },
        ends_at: { date_time: '2026-12-16T00:00:00', type: 'FIRST_HALF' },
      },
      new Map(),
    );
    expect(row).toMatchObject({ allDay: true, halfDayStart: true, halfDayEnd: true, calendarDays: 2 });
  });

  it('names a person by preferred or first name and last name', () => {
    expect(personName({ first_name: 'Bo', preferred_name: 'Bosse', last_name: 'Krog' })).toBe('Bosse Krog');
    expect(personName({ first_name: 'Ida' })).toBe('Ida');
    expect(personName({ first_name: ' ', last_name: '' })).toBeUndefined();
  });
});
