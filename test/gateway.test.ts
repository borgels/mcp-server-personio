// The embeddable gateway (src/gateway.ts): explicit credentials, key admission, host policy, the curated tool table,
// allowlisted answers and errors in our own words.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPersonioGateway,
  errorText,
  personioGatewayTools,
  personioToolCatalog,
  type GatewayToolResult,
} from '../src/gateway.js';
import { PersonioHttpError } from '../src/errors.js';
import { nextCursor, pick } from '../src/gateway/tools.js';

const CLIENT_ID = 'Kx4mPq8vRt2nWz6y';
// Built at run time, so a scanner does not take a test value for a real credential.
const SECRET = ['Zq7pX2vK', '9mWb4TnR', '8yLc3HdJ', '6fGs1QeU'].join('');

interface Sent {
  url: string;
  method: string;
  body?: string;
}

function fakeFetch(answer: (url: string, init: RequestInit) => { status?: number; body: unknown }, sent: Sent[] = []) {
  return vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith('/v2/auth/token')) {
      return new Response(JSON.stringify({ access_token: 'tok-abcdefghijklmnop', expires_in: 3600 }), { status: 200 });
    }
    sent.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined });
    const { status = 200, body } = answer(url, init);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

function gateway(answer: Parameters<typeof fakeFetch>[0], options: { writes?: boolean; sent?: Sent[]; audit?: (r: unknown) => void } = {}) {
  return createPersonioGateway({
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    fetchImpl: fakeFetch(answer, options.sent),
    policy: { enableWrites: options.writes ?? false, ...(options.audit ? { audit: options.audit } : {}) },
  });
}

const data = (result: GatewayToolResult) => result.structuredContent as Record<string, unknown>;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('catalog', () => {
  it('is frozen, has no broad or confirming tool, deletes only periods, and leaves out the sensitive surfaces', () => {
    expect(Object.isFrozen(personioToolCatalog)).toBe(true);
    expect(Object.isFrozen(personioToolCatalog[0]?.inputSchema)).toBe(true);
    const names = personioToolCatalog.map(entry => entry.name);
    expect(names).toEqual([
      'check_connection',
      'headcount',
      'list_org_units',
      'list_absence_types',
      'sick_leave_by_group',
      'turnover_by_group',
      'tenure_by_group',
      'list_projects',
      'list_persons',
      'get_person',
      'list_absences',
      'list_attendances',
      'create_absence',
      'create_attendance',
      'get_my_profile',
      'list_my_absences',
      'list_my_attendances',
      'create_my_absence',
      'create_my_attendance',
      'delete_absence',
      'delete_attendance',
      'delete_my_absence',
      'delete_my_attendance',
    ]);
    for (const entry of personioToolCatalog) {
      expect(entry.broad).toBe(false);
      expect(entry.requiresConfirmation).toBe(false);
      expect(['read', 'write', 'destructive']).toContain(entry.riskLevel);
      expect(entry.riskLevel === 'destructive').toBe(entry.name.startsWith('delete_'));
      expect(entry.enabledByDefault).toBe(entry.riskLevel === 'read');
      expect(entry.upstream.length).toBeGreaterThan(0);
      for (const op of entry.upstream) {
        expect(['GET', 'POST', 'DELETE']).toContain(op.method);
        // The only deletes are of one absence or attendance period, by the delete tools.
        if (op.method === 'DELETE') {
          expect(entry.riskLevel).toBe('destructive');
          expect(op.path).toMatch(/^\/v2\/(absence-periods\/\{absencePeriodId\}|attendance-periods\/\{attendancePeriodId\})$/);
        }
      }
    }
    const all = JSON.stringify(personioToolCatalog).toLowerCase();
    for (const word of ['compensation', 'document', 'recruit', 'report', 'custom_attribute']) {
      expect(all).not.toContain(word);
    }
    expect(personioGatewayTools.map(tool => tool.name)).toEqual(names);
  });
});

describe('credentials and key admission', () => {
  it('requires both credentials and reads none from the environment', () => {
    vi.stubEnv('PERSONIO_CLIENT_ID', CLIENT_ID);
    vi.stubEnv('PERSONIO_CLIENT_SECRET', SECRET);
    expect(() => createPersonioGateway({} as never)).toThrow(/clientSecret/);
    expect(() => createPersonioGateway({ clientSecret: SECRET } as never)).toThrow(/clientId/);
  });

  it('refuses a short secret, or one that shares text with our own texts, without quoting it', () => {
    for (const secret of ['short-secret', `Zq7p${'Personio API request failed'}`]) {
      let message = '';
      try {
        createPersonioGateway({ clientId: CLIENT_ID, clientSecret: secret });
      } catch (error) {
        message = `${(error as Error).name} ${(error as Error).message} ${(error as Error).stack}`;
      }
      expect(message).toMatch(/refused/);
      expect(message).not.toContain(secret);
      expect(message).not.toContain(secret.slice(0, 8));
    }
  });

  it('sends the credentials only to the token address of the base URL', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      seen.push(`${init.method} ${String(input)} ${String(init.body ?? '')}`);
      if (String(input).endsWith('/v2/auth/token')) return new Response(JSON.stringify({ access_token: 'tok-abcdefghijklmnop' }));
      return new Response(JSON.stringify({ _data: [] }));
    }) as unknown as typeof fetch;
    const gw = createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, fetchImpl });
    await gw.callTool('check_connection', {});
    expect(seen[0]).toContain('POST https://api.personio.de/v2/auth/token');
    expect(seen[0]).toContain(SECRET);
    expect(seen.slice(1).join('\n')).not.toContain(SECRET);
    expect(seen[1]).toMatch(/^GET https:\/\/api\.personio\.de\/v2\/persons\?limit=1/);
  });
});

describe('policy', () => {
  it('keeps writes off with enableWrites false', async () => {
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: {} }), { sent });
    const result = await gw.callTool('create_absence', { personId: '42', absenceTypeId: '7', startDate: '2026-08-03' });
    expect(result.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('keeps writes off without a host policy, whatever PERSONIO_* says', async () => {
    vi.stubEnv('PERSONIO_ENABLE_WRITES', 'true');
    vi.stubEnv('PERSONIO_PROFILE', 'hr');
    vi.stubEnv('PERSONIO_BASE_URL', 'https://elsewhere.example');
    vi.stubEnv('PERSONIO_TIMEOUT_MS', 'not-a-number');
    const sent: Sent[] = [];
    const gw = createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, fetchImpl: fakeFetch(() => ({ body: { _data: [] } }), sent) });
    const write = await gw.callTool('create_absence', { personId: '42', absenceTypeId: '7', startDate: '2026-08-03' });
    expect(write.isError).toBe(true);
    await gw.callTool('list_projects', {});
    expect(sent.map(s => s.url)).toEqual(['https://api.personio.de/v2/projects?limit=100']);
  });

  it('writes the audit start record before a write, without the secret, and keeps instances apart', async () => {
    const records: Array<Record<string, unknown>> = [];
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: { _data: { id: 'a9' } } }), { writes: true, sent, audit: r => void records.push(r as Record<string, unknown>) });
    const other = createPersonioGateway({
      clientId: 'Ow3nCl1entIdX9yz',
      clientSecret: ['Mb8rT1wQ', '5nVc2XpL', '7hKj4GdS', '9fYe3UaZ'].join(''),
      fetchImpl: fakeFetch(() => ({ body: {} })),
    });
    const result = await gw.callTool(
      'create_absence',
      { personId: '42', absenceTypeId: '7', startDate: '2026-08-03' },
      { requestId: `req-${SECRET}` },
    );
    expect(result.isError).toBeUndefined();
    expect(records.map(r => r.action)).toEqual(['start', 'finish']);
    expect(JSON.stringify(records)).not.toContain(SECRET.slice(0, 6));
    expect(sent).toHaveLength(1);
    expect((await other.callTool('create_absence', { personId: '42', absenceTypeId: '7', startDate: '2026-08-03' })).isError).toBe(true);
  });

  it('leaves out disabled tools and refuses unknown names in the policy', async () => {
    const gw = createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, policy: { disabledTools: ['personio_headcount'] } });
    expect(gw.tools.map(t => t.name)).not.toContain('headcount');
    expect((await gw.callTool('headcount', {})).isError).toBe(true);
    expect(() => createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, policy: { disabledTools: ['nope'] } })).toThrow(
      /not a known tool/,
    );
  });

  it('sends a write only after its audit record was accepted', async () => {
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: {} }), {
      writes: true,
      sent,
      audit: () => {
        throw new Error('disk full');
      },
    });
    const result = await gw.callTool('create_absence', { personId: '42', absenceTypeId: '7', startDate: '2026-08-03' });
    expect(result.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

describe('answers', () => {
  it('gives a person only standard fields, never custom attributes', async () => {
    const gw = gateway(url =>
      url.includes('/employments')
        ? {
            body: {
              _data: [
                {
                  id: 'e1',
                  position: { title: 'Bogholder', salary: 1 },
                  supervisor: { id: '9', name: 'Chef' },
                  termination: { reason: 'privat' },
                  org_units: [{ id: 'd1', type: 'department', name: 'Økonomi', secret: 'x' }],
                  employment_start_date: '2024-01-01',
                },
              ],
            },
          }
        : {
            body: {
              _data: {
                id: '42',
                first_name: 'Anna',
                last_name: 'Jensen',
                email: 'anna@example.com',
                gender: 'female',
                custom_attributes: [{ id: 'cpr', value: '010190-1234' }, { id: 'iban', value: 'DK5000400440116243' }],
                salary: 50000,
              },
            },
          },
    );
    const result = await gw.callTool('get_person', { personId: '42' });
    expect(result.isError).toBeUndefined();
    expect(data(result)).toEqual({
      person: { id: '42', first_name: 'Anna', last_name: 'Jensen', email: 'anna@example.com' },
      employments: [
        {
          id: 'e1',
          position: { title: 'Bogholder' },
          supervisor: { id: '9' },
          org_units: [{ id: 'd1', type: 'department', name: 'Økonomi' }],
          employment_start_date: '2024-01-01',
        },
      ],
      employmentsComplete: true,
    });
    const text = result.content[0]?.text ?? '';
    for (const word of ['010190', 'DK50', 'female', 'privat', '50000']) expect(text).not.toContain(word);
  });

  it('leaves the type and comment out of absences and returns the next cursor', async () => {
    const gw = gateway(() => ({
      body: {
        _data: [
          {
            id: 'a1',
            person: { id: '42', first_name: 'Anna' },
            absence_type: { id: '3', name: 'Sygdom' },
            comment: 'influenza',
            starts_from: { date_time: '2026-08-03T00:00:00', type: 'FIRST_HALF' },
            ends_at: { date_time: '2026-08-04T00:00:00' },
          },
        ],
        _meta: { links: { next: { href: 'https://api.personio.de/v2/absence-periods?cursor=abc123&limit=100' } } },
      },
    }));
    const result = await gw.callTool('list_absences', { from: '2026-08-01', to: '2026-08-31' });
    expect(data(result)).toEqual({
      period: { from: '2026-08-01', to: '2026-08-31' },
      items: [
        {
          absencePeriodId: 'a1',
          personId: '42',
          name: null,
          startDate: '2026-08-03',
          endDate: '2026-08-04',
          allDay: true,
          start: null,
          end: null,
          halfDayStart: false,
          halfDayEnd: false,
          calendarDays: 2,
          minutes: null,
          status: null,
          timezone: null,
        },
      ],
      totals: { persons: 1, periods: 1, pending: 0, approved: 0 },
      totalRows: 1,
      complete: false,
      nextCursor: 'abc123',
    });
    expect(JSON.stringify(result)).not.toMatch(/Sygdom|influenza/);
  });

  it('filters absences and attendances with the date_time parameters Personio documents', async () => {
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: { _data: [] } }), { sent });
    await gw.callTool('list_absences', { personId: '42', from: '2026-08-01', to: '2026-08-31' });
    await gw.callTool('list_attendances', { from: '2026-08-01', to: '2026-08-07' });
    const absences = new URL(sent[0]!.url).searchParams;
    expect(absences.get('person.id')).toBe('42');
    expect(absences.get('ends_at.date_time.gte')).toBe('2026-08-01T00:00:00Z');
    expect(absences.get('starts_from.date_time.lte')).toBe('2026-08-31T23:59:59Z');
    const attendances = new URL(sent[1]!.url).searchParams;
    expect(attendances.get('start.date_time.gte')).toBe('2026-08-01T00:00:00');
    expect(attendances.get('start.date_time.lte')).toBe('2026-08-07T23:59:59');
  });

  it('checks the 24 hours on wall-clock time, whatever the timezone of the host', async () => {
    const original = process.env.TZ;
    try {
      for (const tz of ['UTC', 'Europe/Copenhagen', 'America/New_York']) {
        process.env.TZ = tz;
        const sent: Sent[] = [];
        const gw = gateway(() => ({ body: { _data: { id: 't1' } } }), { writes: true, sent });
        // The night daylight saving ends in Europe: 24 hours on the clock.
        const ok = await gw.callTool('create_attendance', { personId: '42', type: 'WORK', start: '2026-10-24T08:00', end: '2026-10-25T08:00' });
        expect(ok.isError, tz).toBeUndefined();
        expect(sent, tz).toHaveLength(1);
      }
    } finally {
      process.env.TZ = original;
    }
  });

  it('reads every page of employments', async () => {
    let page = 0;
    const gw = gateway(url => {
      if (!url.includes('/employments')) return { body: { _data: { id: '42' } } };
      page += 1;
      return page === 1
        ? { body: { _data: [{ id: 'e1' }], _meta: { links: { next: { href: '/v2/persons/42/employments?cursor=c2' } } } } }
        : { body: { _data: [{ id: 'e2' }] } };
    });
    const result = await gw.callTool('get_person', { personId: '42' });
    expect(data(result)).toEqual({ person: { id: '42' }, employments: [{ id: 'e1' }, { id: 'e2' }], employmentsComplete: true });
  });

  it('records attendance with local date_time values and refuses a timezone offset', async () => {
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: { _data: { id: 't1' } } }), { writes: true, sent });
    const ok = await gw.callTool('create_attendance', { personId: '42', type: 'WORK', start: '2026-08-03T08:00', end: '2026-08-03T12:00', projectId: '5' });
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(sent[0]!.body!)).toEqual({
      person: { id: '42' },
      type: 'WORK',
      start: { date_time: '2026-08-03T08:00:00' },
      end: { date_time: '2026-08-03T12:00:00' },
      project: { id: '5' },
    });
    const offset = await gw.callTool('create_attendance', { personId: '42', type: 'WORK', start: '2026-08-03T08:00:00Z', end: '2026-08-03T12:00:00Z' });
    expect(offset.isError).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('counts persons by status across pages without names', async () => {
    let page = 0;
    const gw = gateway(() => {
      page += 1;
      return page === 1
        ? { body: { _data: [{ status: 'ACTIVE', first_name: 'A' }, { status: 'INACTIVE' }], _meta: { links: { next: '/v2/persons?cursor=p2' } } } }
        : { body: { _data: [{ status: 'ACTIVE' }] } };
    });
    const result = await gw.callTool('headcount', {});
    expect(data(result)).toEqual({ total: 3, byStatus: { active: 2, inactive: 1 }, complete: true });
  });

  it('creates an absence without skip_approval or comment', async () => {
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: { _data: { id: 'a9', person: { id: '42' }, starts_from: { date: '2026-08-03' } } } }), {
      writes: true,
      sent,
    });
    const result = await gw.callTool('create_absence', {
      personId: '42',
      absenceTypeId: '7',
      startDate: '2026-08-03',
      endDate: '2026-08-14',
    });
    expect(result.isError).toBeUndefined();
    expect(sent[0]?.method).toBe('POST');
    expect(JSON.parse(sent[0]?.body ?? '{}')).toEqual({
      person: { id: '42' },
      absence_type: { id: '7' },
      starts_from: { date_time: '2026-08-03T00:00:00' },
      ends_at: { date_time: '2026-08-14T00:00:00' },
    });
    expect(await gw.callTool('create_absence', { personId: '42', absenceTypeId: '7', startDate: '2026-08-03', comment: 'x' })).toMatchObject({
      isError: true,
    });
  });

  it('refuses an attendance longer than a day or a project on a break before sending', async () => {
    const sent: Sent[] = [];
    const gw = gateway(() => ({ body: {} }), { writes: true, sent });
    const long = await gw.callTool('create_attendance', {
      personId: '42',
      type: 'WORK',
      start: '2026-08-03T08:00',
      end: '2026-08-04T09:00',
    });
    const brk = await gw.callTool('create_attendance', {
      personId: '42',
      type: 'BREAK',
      start: '2026-08-03T12:00',
      end: '2026-08-03T12:30',
      projectId: '5',
    });
    expect(long.isError).toBe(true);
    expect(brk.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

describe('errors', () => {
  it('gives the status and our own text, never Personio’s body', async () => {
    const gw = gateway(() => ({ status: 404, body: { errors: [{ title: 'Person Anna Jensen not found', detail: 'secret detail' }] } }));
    const result = await gw.callTool('get_person', { personId: '42' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^Personio API request failed with HTTP 404/);
    expect(JSON.stringify(result)).not.toMatch(/Anna|secret detail/);
  });

  it('says when Personio refused the credentials', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 })) as unknown as typeof fetch;
    const gw = createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, fetchImpl });
    const result = await gw.callTool('check_connection', {});
    expect(result.content[0]?.text).toBe('Personio refused the API credentials (HTTP 401).');
  });

  it('says a failed write without a 4xx answer may have been made', () => {
    const error = new PersonioHttpError({ status: 502, url: 'https://api.personio.de/v2/absence-periods' });
    expect(errorText(error, true)).toMatch(/may have been made/);
    expect(errorText(new PersonioHttpError({ status: 400, url: 'https://api.personio.de/v2/absence-periods' }), true)).not.toMatch(
      /may have been made/,
    );
  });

  it('redacts the access token Personio issued from an answer that echoes it', async () => {
    const token = ['Tk9vQ2mX', '4bRz7LpW', '1nYc8HsD'].join('');
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith('/v2/auth/token')
        ? new Response(JSON.stringify({ access_token: token, expires_in: 3600 }))
        : new Response(JSON.stringify({ _data: [{ id: '1', first_name: token, last_name: `x ${token.slice(2, 14)} y` }] })),
    ) as unknown as typeof fetch;
    const gw = createPersonioGateway({ clientId: CLIENT_ID, clientSecret: SECRET, fetchImpl });
    const result = await gw.callTool('list_persons', {});
    const text = JSON.stringify(result);
    expect(text).not.toContain(token.slice(0, 6));
    expect(text).not.toContain(token.slice(6, 12));
  });

  it('withholds an answer that echoes the secret', async () => {
    const gw = gateway(() => ({ body: { _data: [{ id: '1', name: SECRET }] } }));
    const result = await gw.callTool('list_projects', {});
    expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 6));
  });
});

describe('helpers', () => {
  it('picks only named primitive fields', () => {
    expect(pick({ a: 1, b: { c: 2 }, d: 'x' }, { a: true, b: true })).toEqual({ a: 1 });
    expect(pick('x', { a: true })).toBeUndefined();
  });

  it('reads the cursor from a link or an object', () => {
    expect(nextCursor({ _meta: { links: { next: '/v2/x?cursor=q1' } } })).toBe('q1');
    expect(nextCursor({ _meta: { links: { next: { href: 'https://h/v2/x?cursor=q2' } } } })).toBe('q2');
    expect(nextCursor({})).toBeUndefined();
  });
});

describe('deletes', () => {
  const FUTURE = '2099-08-03T00:00:00.000';
  const PAST = '2020-08-03T00:00:00.000';
  const absence = (extra: Record<string, unknown> = {}) => ({
    _data: { id: 'a1', person: { id: '42' }, starts_from: { date_time: FUTURE, type: null }, timezone_id: 'Europe/Copenhagen', approval: { status: 'PENDING' }, ...extra },
  });
  const attendance = (extra: Record<string, unknown> = {}) => ({
    _data: { id: 't1', person: { id: '42' }, type: 'WORK', approval: { status: 'PENDING' }, ...extra },
  });

  /** The period before the delete, and what reading it back answers (404 by default: deleted). */
  function run(tool: string, input: Record<string, string>, body: unknown, writes = true, after: { status?: number; body: unknown } = { status: 404, body: { error: 'x' } }) {
    const sent: Sent[] = [];
    let deleted = false;
    const gw = gateway(
      (_url, init) => {
        if (init.method === 'DELETE') {
          deleted = true;
          return { status: 204, body: undefined };
        }
        return deleted ? after : { body };
      },
      { writes, sent },
    );
    return { sent, result: gw.callTool(tool, input) };
  }

  it('delete an absence request still waiting for approval that has not begun, after reading it', async () => {
    const { sent, result } = run('delete_absence', { absencePeriodId: 'a1' }, absence());
    const answer = await result;
    expect(answer.isError).toBeUndefined();
    expect(data(answer)).toEqual({ deleted: true, absencePeriodId: 'a1' });
    expect(sent.map(entry => `${entry.method} ${new URL(entry.url).pathname}`)).toEqual([
      'GET /v2/absence-periods/a1',
      'DELETE /v2/absence-periods/a1',
      'GET /v2/absence-periods/a1',
    ]);
    expect(answer.content[0]?.text).not.toMatch(/^Personio deleted/);
  });

  it('say what happened: waiting for approval, or unknown when the period is still there or cannot be read back', async () => {
    const waiting = run('delete_absence', { absencePeriodId: 'a1' }, absence(), true, { body: absence({ approval: { status: 'DELETION_PENDING' } }) });
    expect(data(await waiting.result)).toMatchObject({ deleted: false, waitingForApproval: true, absencePeriodId: 'a1' });

    for (const after of [{ body: absence() }, { status: 500, body: {} }, { status: 403, body: {} }]) {
      const unknown = run('delete_absence', { absencePeriodId: 'a1' }, absence(), true, after);
      expect(data(await unknown.result), JSON.stringify(after)).toMatchObject({ deleted: 'unknown', absencePeriodId: 'a1' });
    }
    // An attendance period is never "waiting": a status left after the delete is unknown.
    const attendanceAfter = run('delete_attendance', { attendancePeriodId: 't1' }, attendance(), true, { body: attendance({ approval: { status: 'DELETION_PENDING' } }) });
    expect(data(await attendanceAfter.result)).toMatchObject({ deleted: 'unknown', attendancePeriodId: 't1' });
  });

  it('refuse an absence that is approved, has a substitute asked for, has begun, or cannot be checked, and delete nothing', async () => {
    const cases: unknown[] = [
      absence({ approval: { status: 'APPROVED' } }),
      absence({ approval: { status: 'SUBSTITUTE_REQUESTED' } }),
      absence({ approval: { status: 'DELETION_PENDING' } }),
      absence({ starts_from: { date_time: PAST } }),
      absence({ approval: undefined }),
      absence({ approval: {} }),
      absence({ starts_from: undefined }),
      absence({ timezone_id: undefined }),
      absence({ timezone_id: 'Not/AZone' }),
      absence({ person: undefined }),
      absence({ id: 'other' }),
      { _data: [] },
    ];
    for (const body of cases) {
      const { sent, result } = run('delete_absence', { absencePeriodId: 'a1' }, body);
      expect((await result).isError, JSON.stringify(body)).toBe(true);
      expect(sent.some(entry => entry.method === 'DELETE')).toBe(false);
    }
  });

  it('delete a recorded period still waiting for approval, and refuse a confirmed, rejected, expired or automatic one', async () => {
    const ok = run('delete_attendance', { attendancePeriodId: 't1' }, attendance());
    expect(data(await ok.result)).toEqual({ deleted: true, attendancePeriodId: 't1' });
    expect(ok.sent.map(entry => entry.method)).toEqual(['GET', 'DELETE', 'GET']);
    const manualBreak = run('delete_attendance', { attendancePeriodId: 't1' }, attendance({ type: 'BREAK', is_auto_generated: false }));
    expect((await manualBreak.result).isError).toBeUndefined();

    const cases: unknown[] = [
      attendance({ approval: { status: 'CONFIRMED' } }),
      attendance({ approval: { status: 'REJECTED' } }),
      attendance({ approval: { status: 'EXPIRED' } }),
      attendance({ approval: undefined }),
      attendance({ type: 'BREAK', is_auto_generated: true }),
      attendance({ type: 'BREAK' }),
      attendance({ type: undefined }),
      attendance({ person: undefined }),
    ];
    for (const body of cases) {
      const { sent, result } = run('delete_attendance', { attendancePeriodId: 't1' }, body);
      expect((await result).isError, JSON.stringify(body)).toBe(true);
      expect(sent.some(entry => entry.method === 'DELETE')).toBe(false);
    }
  });

  it('are off when writes are off, and nothing is read or deleted', async () => {
    const { sent, result } = run('delete_attendance', { attendancePeriodId: 't1' }, attendance(), false);
    expect((await result).isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('do not write when the audit start record cannot be written', async () => {
    const sent: Sent[] = [];
    const gw = createPersonioGateway({
      clientId: CLIENT_ID,
      clientSecret: SECRET,
      fetchImpl: fakeFetch(() => ({ body: attendance() }), sent),
      policy: {
        enableWrites: true,
        audit: () => {
          throw new Error('sink down');
        },
      },
    });
    expect((await gw.callTool('delete_attendance', { attendancePeriodId: 't1' })).isError).toBe(true);
    expect(sent).toHaveLength(0);
  });
});
