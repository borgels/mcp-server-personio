// An answer that does not fit the tool's fixed form (outputSchema) is never refused: it goes on as text only, without
// structuredContent, behind a note that the call succeeded.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/gateway/absences.js', async original => {
  const actual = await original<typeof import('../src/gateway/absences.js')>();
  // A form broken on purpose: a negative count.
  return { ...actual, absencesOutput: () => ({ ...actual.absencesOutput([], new Map(), { from: null, to: null }, undefined), totalRows: -1 }) };
});

const { createPersonioGateway, OUTPUT_NOT_IN_FORM_NOTE } = await import('../src/gateway.js');

const SECRET = ['Zq7pX2vK', '9mWb4TnR', '8yLc3HdJ', '6fGs1QeU'].join('');

describe('an answer outside the form', () => {
  it('goes on as text only, not as an error, with the data in the text', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/v2/auth/token')) return new Response(JSON.stringify({ access_token: 'tok-abcdefghijklmnop', expires_in: 3600 }));
      return new Response(JSON.stringify({ _data: [] }));
    }) as unknown as typeof fetch;
    const gw = createPersonioGateway({ clientId: 'Kx4mPq8vRt2nWz6y', clientSecret: SECRET, fetchImpl });
    const result = await gw.callTool('list_absences', {});
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]!.text).toContain(OUTPUT_NOT_IN_FORM_NOTE);
    expect(result.content[0]!.text).toContain('"totalRows":-1');
  });
});

describe('a value that redaction changes', () => {
  it('is checked after redaction: an answer no longer in the form goes on as text only', async () => {
    vi.doUnmock('../src/gateway/absences.js');
    vi.resetModules();
    const fresh = await import('../src/gateway.js');
    // An access token that shares a piece with a date in the answer: redaction changes the date.
    // It also shares a piece with the note in front of the text.
    // Built at run time, so a scanner does not take a test value for a real credential.
    const token = ['Tk', '2026-12-14', 'succeeded', 'Q8LmZp4Wx'].join('');
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/v2/auth/token') return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }));
      if (url.pathname === '/v2/persons') return new Response(JSON.stringify({ _data: [] }));
      return new Response(
        JSON.stringify({ _data: [{ id: 'p1', person: { id: '1' }, starts_from: { date_time: '2026-12-14T00:00:00' }, ends_at: { date_time: '2026-12-14T00:00:00' } }] }),
      );
    }) as unknown as typeof fetch;
    const gw = fresh.createPersonioGateway({ clientId: 'Kx4mPq8vRt2nWz6y', clientSecret: SECRET, fetchImpl });
    const result = await gw.callTool('list_absences', {});
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).not.toContain('2026-12-14');
    expect(result.structuredContent).toBeUndefined();
    // The note is redacted where it shares a piece with the token, and the answer is still given, not withheld.
    expect(result.content[0]!.text).toContain("did not match the tool's declared output form");
    expect(result.content[0]!.text).not.toContain('succeeded');
  });
});
