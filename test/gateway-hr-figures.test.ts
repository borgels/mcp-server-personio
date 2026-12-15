// HR figures for groups of at least five (sick_leave_by_group, turnover_by_group, tenure_by_group). Every person,
// department and absence here is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPersonioGateway, personioToolCatalog, type GatewayToolResult } from '../src/gateway.js';
import {
  employmentOf,
  mergeLines,
  NO_SICK_TYPE_NOTE,
  sickLeaveOutputSchema,
  spansOf,
  tenureOutputSchema,
  TOO_FEW_NOTE,
  turnoverOf,
  turnoverOutputSchema,
  type Line,
} from '../src/gateway/hr-figures.js';

const CLIENT_ID = 'Kx4mPq8vRt2nWz6y';
const SECRET = ['Zq7pX2vK', '9mWb4TnR', '8yLc3HdJ', '6fGs1QeU'].join('');

type Row = Record<string, unknown>;

interface Person {
  id: string;
  first: string;
  last: string;
  employments: Row[];
}

function employment(start: string, end: string | null, department: string | null, hours: number | null = 37): Row {
  return {
    id: `job-${start}-${department ?? 'none'}`,
    employment_start_date: start,
    employment_end_date: end,
    weekly_working_hours: hours,
    org_units: department ? [{ id: department, type: 'department' }, { id: 'team-x', type: 'team' }] : [],
    // Never read beyond the date: the type and reason must not matter or leave.
    termination: end ? { termination_date: end, type: 'EMPLOYEE', reason: 'private reason text' } : null,
    position: { title: 'Secret title' },
  };
}

function person(id: string, first: string, last: string, ...employments: Row[]): Person {
  return { id, first, last, employments };
}

const DEPARTMENTS: Row[] = [
  { id: 'd-lager', name: 'Lager', type: 'department' },
  { id: 'd-salg', name: 'Salg', type: 'department' },
  { id: 'd-oko', name: 'Økonomi', type: 'department' },
  { id: 'd-it', name: 'IT', type: 'department' },
];

// Lager 6, Salg 5, Økonomi 2, IT 1, no department 1: the three small ones (4 in all) go into Salg, the smallest shown.
const STAFF: Person[] = [
  person('emp-ida', 'Ida', 'Holm', employment('2020-01-01', null, 'd-lager')),
  person('emp-bo', 'Bo', 'Krog', employment('2019-03-01', null, 'd-lager')),
  person('emp-ane', 'Ane', 'Lund', employment('2021-06-01', null, 'd-lager')),
  person('emp-kai', 'Kai', 'Bech', employment('2018-01-01', null, 'd-lager')),
  person('emp-liv', 'Liv', 'Dahl', employment('2022-02-01', null, 'd-lager')),
  // Moved from Salg to Lager on 1 May: one span, not a leaver; counts in Lager.
  person('emp-ole', 'Ole', 'Friis', employment('2020-01-01', '2025-04-30', 'd-salg'), employment('2025-05-01', null, 'd-lager')),
  person('emp-mia', 'Mia', 'Gram', employment('2020-01-01', null, 'd-salg')),
  person('emp-tor', 'Tor', 'Hald', employment('2020-01-01', null, 'd-salg')),
  person('emp-una', 'Una', 'Juul', employment('2020-01-01', null, 'd-salg')),
  // Left after five months: within the first year.
  person('emp-eva', 'Eva', 'Kjær', employment('2025-01-10', '2025-06-30', 'd-salg')),
  // Left after many years.
  person('emp-per', 'Per', 'Lind', employment('2019-01-01', '2025-03-31', 'd-salg')),
  person('emp-sif', 'Sif', 'Mørk', employment('2020-01-01', null, 'd-oko')),
  person('emp-asa', 'Asa', 'Nygaard', employment('2020-01-01', null, 'd-oko')),
  person('emp-rune', 'Rune', 'Ohlsen', employment('2020-01-01', null, 'd-it')),
  person('emp-vera', 'Vera', 'Pihl', employment('2020-01-01', null, null)),
];

const TYPES: Row[] = [
  { id: 'type-sick', name: 'Sygdom', category: 'SICK_LEAVE', unit: 'DAY' },
  { id: 'type-sick-hours', name: 'Sygdom (timer)', category: 'sick_leave', unit: 'HOUR' },
  // Named like sickness, but not in the category: not counted.
  { id: 'type-child', name: 'Barns sygdom', category: 'OTHER', unit: 'DAY' },
  { id: 'type-vac', name: 'Ferie', category: 'PAID_VACATION', unit: 'DAY' },
];

const PERIODS: Row[] = [
  { id: 'abs-1', person: { id: 'emp-ida' }, absence_type: { id: 'type-sick' }, approval: { status: 'APPROVED' }, comment: 'flu note' },
  { id: 'abs-2', person: { id: 'emp-bo' }, absence_type: { id: 'type-sick-hours' }, approval: { status: 'APPROVED' } },
  // Asked for, not approved: not counted.
  { id: 'abs-5', person: { id: 'emp-ida' }, absence_type: { id: 'type-sick' }, approval: { status: 'PENDING' } },
  // Being deleted: not counted.
  { id: 'abs-3', person: { id: 'emp-ane' }, absence_type: { id: 'type-sick' }, approval: { status: 'DELETION_PENDING' } },
  // Not a sick leave type, even if Personio sent it: not counted.
  { id: 'abs-4', person: { id: 'emp-kai' }, absence_type: { id: 'type-vac' }, approval: { status: 'APPROVED' } },
];

const BREAKDOWNS: Record<string, Row[]> = {
  'abs-1': [
    { date: '2026-10-30', effective_duration: { value: 1, unit: 'DAY' } },
    { date: '2026-11-02', effective_duration: { value: 1, unit: 'DAY' } },
    { date: '2026-11-03', effective_duration: { value: 1, unit: 'DAY' } },
  ],
  'abs-2': [{ date: '2026-11-04', effective_duration: { value: 120, unit: 'MINUTE' } }],
  'abs-5': [{ date: '2026-11-10', effective_duration: { value: 1, unit: 'DAY' } }],
  'abs-3': [{ date: '2026-11-05', effective_duration: { value: 1, unit: 'DAY' } }],
  'abs-4': [{ date: '2026-11-06', effective_duration: { value: 1, unit: 'DAY' } }],
};

// A public holiday for Ida on Friday 20 November.
const HOLIDAYS: Row[] = [{ id: 'h-1', person: { id: 'emp-ida' }, date: '2026-11-20', name: 'Holiday', duration: 'FULL_DAY', category: 'PUBLIC' }];

function gateway(staff: Person[], options: { types?: Row[]; sent?: URL[] } = {}) {
  const sent = options.sent ?? [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/v2/auth/token') return new Response(JSON.stringify({ access_token: 'tok-abcdefghijklmnop', expires_in: 3600 }));
    sent.push(url);
    const json = (rows: Row[]) => new Response(JSON.stringify({ _data: rows }));
    if (url.pathname === '/v2/persons') {
      return json(staff.map(p => ({ id: p.id, first_name: p.first, last_name: p.last, email: `${p.first.toLowerCase()}@example.com`, status: 'ACTIVE' })));
    }
    const employments = /^\/v2\/persons\/([^/]+)\/employments$/.exec(url.pathname);
    if (employments) return json(staff.find(p => p.id === employments[1])?.employments ?? []);
    if (url.pathname === '/v2/org-units') return json(DEPARTMENTS);
    if (url.pathname === '/v2/absence-types') return json(options.types ?? TYPES);
    if (url.pathname === '/v2/absence-periods') return json(PERIODS);
    const breakdowns = /^\/v2\/absence-periods\/([^/]+)\/breakdowns$/.exec(url.pathname);
    if (breakdowns) return json(BREAKDOWNS[breakdowns[1]!] ?? []);
    if (url.pathname === '/v2/holidays') return json(HOLIDAYS);
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, fetchImpl });
}

const data = (result: GatewayToolResult) => result.structuredContent as Record<string, any>;

/** Nothing of a single person leaves: no name, id, email, date of an employment or absence, note, title or reason. */
function expectNothingPersonal(result: GatewayToolResult) {
  const all = JSON.stringify(result);
  for (const p of STAFF) {
    expect(all).not.toContain(p.id);
    expect(all).not.toContain(p.last);
    expect(all).not.toContain(`${p.first.toLowerCase()}@`);
  }
  for (const text of ['abs-', 'job-', '2019-', '2020-', '2025-01-10', '2025-06-30', '2025-03-31', '2025-04-30', 'flu note', 'private reason', 'Secret title', 'EMPLOYEE', 'team-x', 'd-lager']) {
    expect(all).not.toContain(text);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the catalog', () => {
  it('has the three figures as company-wide reads with a fixed form and no person or group in the input', () => {
    for (const name of ['sick_leave_by_group', 'turnover_by_group', 'tenure_by_group']) {
      const entry = personioToolCatalog.find(item => item.name === name)!;
      expect(entry.riskLevel).toBe('read');
      expect(entry.enabledByDefault).toBe(true);
      expect(entry.self).toBe(false);
      expect(entry.broad).toBe(false);
      expect(entry.outputSchema?.type).toBe('object');
      const keys = Object.keys((entry.inputSchema.properties ?? {}) as object);
      expect(keys.every(key => ['fromMonth', 'toMonth', 'asOfMonth'].includes(key))).toBe(true);
      expect(entry.description).toMatch(/at least 5 persons/);
    }
    const sick = personioToolCatalog.find(item => item.name === 'sick_leave_by_group')!;
    expect(sick.description).toContain('SICK_LEAVE');
    expect(sick.upstream.map(op => op.path)).toContain('/v2/absence-periods/{absencePeriodId}/breakdowns');
  });

  it('refuses a list of persons or a group', async () => {
    const result = await gateway(STAFF).callTool('turnover_by_group', { personIds: ['emp-ida'] });
    expect(result.isError).toBe(true);
    const group = await gateway(STAFF).callTool('tenure_by_group', { group: 'Lager' });
    expect(group.isError).toBe(true);
  });
});

describe('sick_leave_by_group', () => {
  it('counts own sickness by category in hours against planned hours, for the last whole month by default', async () => {
    const sent: URL[] = [];
    const result = await gateway(STAFF, { sent }).callTool('sick_leave_by_group', {});
    expect(result.isError).toBeUndefined();
    const out = data(result);
    expect(sickLeaveOutputSchema.safeParse(out).success).toBe(true);
    expect(out.period).toEqual({ fromMonth: '2026-11', toMonth: '2026-11', from: '2026-11-01', to: '2026-11-30', kind: 'month' });
    expect(out.sickLeaveTypes).toEqual(['Sygdom', 'Sygdom (timer)']);
    expect(out.unit).toBe('hours');
    // November 2026 has 21 weekdays; 37 hours a week is 7.4 a day; Ida has one holiday.
    const day = 7.4;
    const lagerPlanned = 6 * 21 * day - day;
    // Ida: two days in November (not the one in October); Bo: two hours.
    const lagerSick = 2 * day + 2;
    const lager = out.groups.find((g: Row) => g.name === 'Lager');
    expect(lager).toEqual({
      name: 'Lager',
      kind: 'department',
      persons: 6,
      sickHours: Math.round(lagerSick * 10) / 10,
      plannedHours: Math.round(lagerPlanned * 10) / 10,
      percent: Math.round((lagerSick / lagerPlanned) * 1000) / 10,
    });
    // Salg has 3 left in November (Ole moved to Lager), so Salg, Økonomi, IT and no department are merged: 3 + 2 + 1 + 1.
    expect(out.groups.map((g: Row) => [g.name, g.kind, g.persons])).toEqual([
      ['Lager', 'department', 6],
      [null, 'other', 7],
    ]);
    expect(out.total.persons).toBe(13);
    expect(out.total.sickHours).toBe(Math.round(lagerSick * 10) / 10);
    expect(out.complete).toBe(true);
    expect(out.note).toBeNull();
    // Only the sick leave types are asked for, and holidays for the persons, 50 at a time.
    const periods = sent.find(url => url.pathname === '/v2/absence-periods')!;
    expect(periods.searchParams.get('absence_type.id')).toBe('type-sick,type-sick-hours');
    const holidays = sent.find(url => url.pathname === '/v2/holidays')!;
    expect(holidays.searchParams.get('date.gte')).toBe('2026-11-01');
    expect(holidays.searchParams.get('date.lte')).toBe('2026-11-30');
    // No breakdown of a period waiting for approval, one being deleted or one of another type.
    expect(sent.some(url => ['abs-3', 'abs-4', 'abs-5'].some(id => url.pathname.includes(id)))).toBe(false);
    expectNothingPersonal(result);
  });

  it('gives no figure for a period that has not ended, or a span that is not a month, a quarter or a year', async () => {
    const g = gateway(STAFF);
    const notEnded: Array<Record<string, string>> = [{ toMonth: '2026-12' }, { fromMonth: '2026-10', toMonth: '2026-12' }];
    for (const input of notEnded) {
      const result = await g.callTool('sick_leave_by_group', input);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(/have ended.*No figure was worked out/);
    }
    const spans: Array<Record<string, string>> = [
      { fromMonth: '2026-10', toMonth: '2026-09' },
      { fromMonth: '2026-09', toMonth: '2026-10' },
      { fromMonth: '2026-02', toMonth: '2026-04' },
      { fromMonth: '2025-12', toMonth: '2026-11' },
      { fromMonth: '2025-01', toMonth: '2026-11' },
    ];
    for (const input of spans) {
      for (const tool of ['sick_leave_by_group', 'turnover_by_group']) {
        const result = await g.callTool(tool, input);
        expect(result.isError, `${tool} ${JSON.stringify(input)}`).toBe(true);
        expect(result.content[0]!.text).toMatch(/fixed periods only.*calendar quarter/);
      }
    }
  });

  it('refuses a turnover period that has not ended, and holidays further back than Personio gives them', async () => {
    const g = gateway(STAFF);
    const notEnded = await g.callTool('turnover_by_group', { fromMonth: '2026-01', toMonth: '2026-12' });
    expect(notEnded.isError).toBe(true);
    expect(notEnded.content[0]!.text).toMatch(/have ended/);
    const tooEarly = await g.callTool('sick_leave_by_group', { fromMonth: '2024-01', toMonth: '2024-12' });
    expect(tooEarly.isError).toBe(true);
    expect(tooEarly.content[0]!.text).toMatch(/two years back/);
  });

  it('takes a year for sick leave, and knows the last whole year in January', async () => {
    const year = data(await gateway(STAFF).callTool('sick_leave_by_group', { fromMonth: '2025-01', toMonth: '2025-12' }));
    expect(year.period).toMatchObject({ kind: 'year', from: '2025-01-01', to: '2025-12-31' });
    vi.setSystemTime(new Date('2027-01-10T10:00:00Z'));
    const january = data(await gateway(STAFF).callTool('turnover_by_group', {}));
    expect(january.period).toMatchObject({ kind: 'year', fromMonth: '2026-01', toMonth: '2026-12' });
  });

  it('takes a quarter', async () => {
    const q3 = data(await gateway(STAFF).callTool('sick_leave_by_group', { fromMonth: '2026-07', toMonth: '2026-09' }));
    expect(q3.period).toEqual({ fromMonth: '2026-07', toMonth: '2026-09', from: '2026-07-01', to: '2026-09-30', kind: 'quarter' });
  });

  it('leaves out a sick leave type about a child, pregnancy or leave, and names it', async () => {
    const types = [...TYPES, { id: 'type-child-sick', name: 'Barn syg', category: 'SICK_LEAVE', unit: 'DAY' }, { id: 'type-preg', name: 'Graviditetsbetinget sygdom', category: 'SICK_LEAVE', unit: 'DAY' }];
    const sent: URL[] = [];
    const out = data(await gateway(STAFF, { types, sent }).callTool('sick_leave_by_group', {}));
    expect(out.sickLeaveTypes).toEqual(['Sygdom', 'Sygdom (timer)']);
    expect(out.excludedSickLeaveTypes).toEqual(['Barn syg', 'Graviditetsbetinget sygdom']);
    expect(sent.find(url => url.pathname === '/v2/absence-periods')!.searchParams.get('absence_type.id')).toBe('type-sick,type-sick-hours');
  });

  it('gives no figure when not everything could be read', async () => {
    const broken = [...STAFF, person('emp-bad', 'Bad', 'Row', { id: 'job-bad', weekly_working_hours: 37 })];
    const out = data(await gateway(broken).callTool('tenure_by_group', {}));
    expect(out.complete).toBe(false);
    expect(out.total).toBeNull();
    expect(out.groups).toEqual([]);
    expect(out.note).toMatch(/no figure is given/);
  });

  it('does not count external people', async () => {
    const external = person('emp-ext', 'Ext', 'Konsulent', { ...employment('2020-01-01', null, 'd-lager'), type: 'EXTERNAL' });
    const without = data(await gateway(STAFF).callTool('tenure_by_group', {}));
    const withExternal = data(await gateway([...STAFF, external]).callTool('tenure_by_group', {}));
    expect(withExternal.total).toEqual(without.total);
  });

  it('gives no figure when no absence type has the sick leave category, and never picks one by name', async () => {
    const result = await gateway(STAFF, { types: [{ id: 'type-x', name: 'Sygdom', category: 'OTHER' }] }).callTool('sick_leave_by_group', {});
    const out = data(result);
    expect(out.groups).toEqual([]);
    expect(out.total).toBeNull();
    expect(out.note).toBe(NO_SICK_TYPE_NOTE);
  });
});

describe('turnover_by_group', () => {
  it('counts leavers over the last whole calendar year by default, not a move between departments, with those in their first year', async () => {
    const result = await gateway(STAFF).callTool('turnover_by_group', {});
    const out = data(result);
    expect(turnoverOutputSchema.safeParse(out).success).toBe(true);
    expect(out.period).toEqual({ fromMonth: '2025-01', toMonth: '2025-12', from: '2025-01-01', to: '2025-12-31', kind: 'year' });
    // Lager 6 (Ole counts there), Salg 5 (Mia, Tor, Una, Eva, Per); the small ones (4) go into Salg.
    expect(out.groups.map((g: Row) => [g.name, g.kind, g.persons])).toEqual([
      ['Lager', 'department', 6],
      ['Salg', 'department_and_other', 9],
    ]);
    const salg = out.groups[1];
    expect(salg.leavers).toBe(2);
    expect(salg.leaversInFirstYear).toBe(1);
    // First day: Mia, Tor, Una, Per + 4 small = 8; last day: Mia, Tor, Una + 4 = 7.
    expect(salg.averageEmployees).toBe(7.5);
    expect(salg.percent).toBe(26.7);
    expect(out.groups[0].leavers).toBe(0);
    expect(out.total).toEqual({ persons: 15, leavers: 2, leaversInFirstYear: 1, averageEmployees: 13.5, percent: 14.8 });
    expectNothingPersonal(result);
  });
});

describe('tenure_by_group', () => {
  it('averages the years of the current employment at the end of the last whole month, a move between departments included', async () => {
    const result = await gateway(STAFF).callTool('tenure_by_group', {});
    const out = data(result);
    expect(tenureOutputSchema.safeParse(out).success).toBe(true);
    expect(out.asOf).toBe('2026-11-30');
    expect(out.groups.map((g: Row) => [g.name, g.kind, g.persons])).toEqual([
      ['Lager', 'department', 6],
      [null, 'other', 7],
    ]);
    const years = (start: string) => (Date.parse('2026-11-30') - Date.parse(start)) / 86_400_000 / 365.25;
    const lager = ['2020-01-01', '2019-03-01', '2021-06-01', '2018-01-01', '2022-02-01', '2020-01-01'].map(years);
    expect(out.groups[0].averageYears).toBe(Math.round(lager.reduce((a, b) => a + b) / 6));
    expect(out.total.persons).toBe(13);
    expectNothingPersonal(result);
  });

  it('works out the last day of a month that has ended, and refuses one that has not', async () => {
    const g = gateway(STAFF);
    expect(data(await g.callTool('tenure_by_group', { asOfMonth: '2026-06' })).asOf).toBe('2026-06-30');
    expect((await g.callTool('tenure_by_group', { asOfMonth: '2026-12' })).isError).toBe(true);
  });

  it('gives no figure for a company of fewer than five', async () => {
    const out = data(await gateway(STAFF.slice(0, 4)).callTool('tenure_by_group', {}));
    expect(out.groups).toEqual([]);
    expect(out.total).toBeNull();
    expect(out.note).toBe(TOO_FEW_NOTE);
  });
});

describe('groups of at least five', () => {
  const line = (name: string, persons: number): Line<{ n: number }> => ({ name, kind: 'department', persons, sums: { n: persons } });
  const add = (a: { n: number }, b: { n: number }) => ({ n: a.n + b.n });

  it('shows departments of five, puts smaller ones together, and adds a too small Other to the smallest shown', () => {
    const merged = mergeLines([line('A', 7), line('B', 5), line('C', 3), line('D', 2)], add);
    expect(merged.lines.map(l => [l.name, l.kind, l.persons])).toEqual([
      ['A', 'department', 7],
      ['B', 'department', 5],
      [null, 'other', 5],
    ]);
    const into = mergeLines([line('A', 7), line('B', 5), line('C', 3)], add);
    expect(into.lines.map(l => [l.name, l.kind, l.persons])).toEqual([
      ['A', 'department', 7],
      ['B', 'department_and_other', 8],
    ]);
    expect(into.total?.persons).toBe(15);
    for (const result of [merged, into]) for (const l of result.lines) expect(l.persons).toBeGreaterThanOrEqual(5);
  });

  it('gives nothing for fewer than five in all, and one Other line when all are small', () => {
    expect(mergeLines([line('A', 2), line('B', 2)], add)).toEqual({ lines: [], total: null });
    const small = mergeLines([line('A', 3), line('B', 2)], add);
    expect(small.lines.map(l => [l.name, l.persons])).toEqual([[null, 5]]);
  });
});

describe('employments and spans', () => {
  it('reads only the dates, hours and department of an employment, the end from the termination date if need be', () => {
    expect(employmentOf({ employment_start_date: '2024-01-01', termination: { termination_date: '2025-05-31', type: 'FIRED' }, org_units: [{ id: 'd1', type: 'Department' }] })).toEqual({
      start: '2024-01-01',
      end: '2025-05-31',
      weeklyHours: null,
      departmentId: 'd1',
    });
    expect(employmentOf({ employment_end_date: '2025-05-31' })).toBeUndefined();
    expect(employmentOf({ employment_start_date: '2025-06-01', employment_end_date: '2025-05-31' })).toBeUndefined();
  });

  it('joins employments that follow on the next day, and counts a rehire after a break as a new one', () => {
    const e = (start: string, end: string | null) => ({ start, end, weeklyHours: 37, departmentId: null });
    expect(spansOf([e('2024-05-01', null), e('2020-01-01', '2024-04-30')])).toEqual([{ start: '2020-01-01', end: null }]);
    const rehired = spansOf([e('2020-01-01', '2023-12-31'), e('2024-03-01', null)]);
    expect(rehired).toEqual([
      { start: '2020-01-01', end: '2023-12-31' },
      { start: '2024-03-01', end: null },
    ]);
    // Left on the last day of the period: a leaver, and still employed on that day.
    expect(turnoverOf([{ start: '2026-01-01', end: '2026-11-30' }], '2025-12-01', '2026-11-30')).toEqual({ leavers: 1, firstYear: 1, first: 0, last: 1 });
  });
});
