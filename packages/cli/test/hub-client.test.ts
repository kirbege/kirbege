/** Where the CLI's hub token comes from: a stored one, or the CI's own identity exchanged at the hub. */
import { describe, expect, it } from 'vitest';
import { HubUploadError, hubRequest, hubTarget, redactSecrets, type HubFetch } from '../src/hub-client.js';
import type { Io } from '../src/io.js';

const TOKEN = `kbk_${'a'.repeat(43)}`;
const ISSUED = `kbk_${'b'.repeat(43)}`;
// A made-up ID token, built here so no token-shaped text sits in the file (secret scanners flag any JWT).
const part = (v: string) => Buffer.from(v).toString('base64url');
const JWT = [part('{"alg":"RS256"}'), part('{"iss":"https://token"}'), part('signature-signature')].join('.');

function recorder(answers: Record<string, { status: number; body: unknown }>) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const hubFetch: HubFetch = async (url, init) => {
    calls.push({ url, ...init });
    const key = Object.keys(answers).find((k) => url.startsWith(k))!;
    const a = answers[key] ?? { status: 404, body: {} };
    return { status: a.status, text: async () => JSON.stringify(a.body) };
  };
  return { calls, io: { stdout: () => undefined, stderr: () => undefined, color: false, hubFetch } as unknown as Io };
}

const PROJECT = '0b5c1c7e-3d0a-4c5e-9a39-6f2a4f1d2b11';

describe('hub token', () => {
  it('uses KIRBEGE_HUB_TOKEN when set, even inside GitHub Actions', async () => {
    const { calls, io } = recorder({ 'https://hub.example/api/v1/runs': { status: 200, body: { data: [] } } });
    const t = hubTarget('https://hub.example', { KIRBEGE_HUB_TOKEN: TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/id?x=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req' });
    await hubRequest(io, t, 'GET', '/api/v1/runs');
    expect(calls.map((c) => c.url)).toEqual(['https://hub.example/api/v1/runs']);
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('in GitHub Actions without one: asks for an ID token for the hub\'s origin, exchanges it once, and uses the hub\'s token', async () => {
    const { calls, io } = recorder({
      'https://gh.example/id': { status: 200, body: { value: JWT } },
      'https://hub.example/base/api/v1/ci/token': { status: 200, body: { token: ISSUED, expires_at: '2026-12-10T00:30:00Z', scope: 'write' } },
      'https://hub.example/base/api/v1/': { status: 200, body: { ok: true } },
    });
    const t = hubTarget('https://hub.example/base/', { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/id?api-version=2.0', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token', KIRBEGE_HUB_PROJECT: PROJECT });
    await hubRequest(io, t, 'GET', '/api/v1/runs');
    await hubRequest(io, t, 'POST', '/api/v1/reports', '{}');
    const id = new URL(calls[0]!.url);
    expect(id.searchParams.get('audience')).toBe('https://hub.example');
    expect(id.searchParams.get('api-version')).toBe('2.0');
    expect(calls[0]!.headers.Authorization).toBe('Bearer req-token');
    expect(calls[1]!.url).toBe('https://hub.example/base/api/v1/ci/token');
    expect(JSON.parse(calls[1]!.body!)).toEqual({ id_token: JWT, project: PROJECT });
    expect(calls[1]!.headers.Authorization).toBeUndefined();
    expect(calls.slice(2).map((c) => c.headers.Authorization)).toEqual([`Bearer ${ISSUED}`, `Bearer ${ISSUED}`]);
    expect(calls.filter((c) => c.url.endsWith('/ci/token'))).toHaveLength(1);
  });

  it('says what to fix when there is no token and no CI identity, or GitHub gives no ID token', async () => {
    expect(() => hubTarget('https://hub.example', {})).toThrow(/KIRBEGE_HUB_TOKEN.*id-token: write.*KIRBEGE_ID_TOKEN/);
    expect(() => hubTarget('https://hub.example', { KIRBEGE_HUB_TOKEN: 'nope' })).toThrow(HubUploadError);
    const { io } = recorder({ 'https://gh.example/id': { status: 403, body: { message: 'no' } } });
    const t = hubTarget('https://hub.example', { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/id', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req', KIRBEGE_HUB_PROJECT: PROJECT });
    await expect(hubRequest(io, t, 'GET', '/api/v1/runs')).rejects.toThrow(/id-token: write/);
  });

  it('from CI without a token, the job must name its project: the hub never chooses where a report goes', () => {
    const github = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/id', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req' };
    // A GitHub job can hold an ID token for another reason, so the message names the stored token too.
    expect(() => hubTarget('https://hub.example', github)).toThrow(/KIRBEGE_HUB_TOKEN.*KIRBEGE_HUB_PROJECT/);
    expect(() => hubTarget('https://hub.example', { KIRBEGE_ID_TOKEN: JWT })).toThrow(/KIRBEGE_HUB_PROJECT/);
    expect(() => hubTarget('https://hub.example', { ...github, KIRBEGE_HUB_PROJECT: 'billing' })).toThrow(/not a project id/);
    expect(hubTarget('https://hub.example', { ...github, KIRBEGE_HUB_PROJECT: ` ${PROJECT.toUpperCase()} ` }).credential).toMatchObject({ kind: 'github', project: PROJECT });
  });

  it('GitLab: sends KIRBEGE_ID_TOKEN; a refusal is reported with the hub\'s reason, never the ID token', async () => {
    const { calls, io } = recorder({ 'https://hub.example/api/v1/ci/token': { status: 401, body: { error: 'No trust rule of that project lets acme/billing upload.' } } });
    const t = hubTarget('https://hub.example', { KIRBEGE_ID_TOKEN: JWT, KIRBEGE_HUB_PROJECT: PROJECT });
    const err = await hubRequest(io, t, 'GET', '/api/v1/runs').catch((e: Error) => e);
    expect(String(err)).toContain('No trust rule');
    expect(String(err)).not.toContain(JWT);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ id_token: JWT, project: PROJECT });
    expect(redactSecrets(`token ${JWT} here`)).toBe('token [REDACTED] here');
  });

  it('redacts the hub\'s own secrets by today\'s prefixes before an error message leaves the machine', () => {
    const body = 'x'.repeat(43);
    // Built here, so no token-shaped text sits in the file: API token, sign-in link, session, device id, Stripe state.
    for (const prefix of ['kbk', 'kbl', 'kbs', 'kbd', 'kbst']) {
      const secret = `${prefix}_${body}`;
      expect(redactSecrets(`the hub refused ${secret}: expired`), prefix).toBe('the hub refused [REDACTED]: expired');
    }
    expect(redactSecrets(`Authorization: Bearer ${TOKEN}`)).toBe('Authorization: Bearer [REDACTED]');
    // Words that only begin like a token are left alone.
    expect(redactSecrets('kbk_short and kbd-not-one')).toBe('kbk_short and kbd-not-one');
  });
});
