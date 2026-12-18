/**
 * The early-access route (apps/website/worker): it sends one email through Resend for a request from the site's own
 * form, and nothing for anything else. It stores nothing, and neither the key nor the visitor's address is logged
 * or returned.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { earlyAccess, type Env } from '../worker/index.js';

const SITE = 'https://kirbege.com';
const KEY = ['re', 'test', 'not-a-real-key'].join('_');

function env(over: Partial<Env> = {}): Env {
  return { ASSETS: { fetch: async () => new Response('page') }, RESEND_API_KEY: KEY, ...over };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${SITE}/api/early-access`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: SITE, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

/** A stand-in for Resend that records what it was sent. */
function resend(status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init!.headers as Record<string, string>, body: JSON.parse(init!.body as string) });
    return new Response(JSON.stringify({ id: 'x', to: 'echoed@example.com' }), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('the early-access form', () => {
  it('says whether it is open: only once the mail key is set', async () => {
    const get = new Request(`${SITE}/api/early-access`);
    expect(await (await earlyAccess(get, env())).json()).toEqual({ open: true });
    const closed = await earlyAccess(get, env({ RESEND_API_KEY: undefined }));
    expect(await closed.json()).toEqual({ open: false });
    expect(closed.headers.get('Cache-Control')).toBe('no-store');
  });

  it('sends the request to the support mailbox, with the visitor as the reply address', async () => {
    const mail = resend();
    const res = await earlyAccess(post({ email: ' ada@example.com ', interest: 'migration', source: 'signup-pricing' }), env(), mail.fetchImpl);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mail.calls).toHaveLength(1);
    const call = mail.calls[0]!;
    expect(call.url).toBe('https://api.resend.com/emails');
    expect(call.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(call.body).toMatchObject({ from: 'Kirbege website <website@kirbege.com>', to: ['support@kirbege.com'], reply_to: 'ada@example.com', subject: 'Early access request' });
    expect(call.body.text).toContain('Email: ada@example.com');
    expect(call.body.text).toContain('Interested in: A migration check');
    expect(call.body.text).toContain('Form: signup-pricing');
  });

  it('uses the configured sender and mailbox, and cleans what it does not expect', async () => {
    const mail = resend();
    await earlyAccess(post({ email: 'ada@example.com', interest: 'everything', source: 'x\r\nBcc: someone@example.com <b>' }), env({ EARLY_ACCESS_FROM: 'Site <site@example.com>', EARLY_ACCESS_TO: 'inbox@example.com' }), mail.fetchImpl);
    const body = mail.calls[0]!.body;
    expect(body).toMatchObject({ from: 'Site <site@example.com>', to: ['inbox@example.com'] });
    expect(body.text).toContain('Interested in: The hosted hub');
    expect(body.text).toContain('Form: xBccsomeoneexamplecomb');
  });

  it('an interest that is only a property every object has is not one of the form\'s', async () => {
    for (const interest of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const mail = resend();
      expect((await earlyAccess(post({ email: 'ada@example.com', interest }), env(), mail.fetchImpl)).status).toBe(200);
      expect(mail.calls[0]!.body.text).toContain('Interested in: The hosted hub\n');
    }
  });

  it('stops reading a body at the limit, whether or not its size was stated', async () => {
    const mail = resend();
    // Stated: refused before the body is touched.
    const stated = new Request(`${SITE}/api/early-access`, { method: 'POST', headers: { Origin: SITE, 'Content-Length': '5000000' }, body: '{}' });
    expect((await earlyAccess(stated, env(), mail.fetchImpl)).status).toBe(413);
    expect(stated.bodyUsed).toBe(false);
    // Not stated (a stream): read no further than the limit.
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (ctrl) => { pulled++; ctrl.enqueue(new Uint8Array(1024).fill(0x20)); } });
    const streamed = new Request(`${SITE}/api/early-access`, { method: 'POST', headers: { Origin: SITE }, body: endless, duplex: 'half' } as RequestInit);
    expect((await earlyAccess(streamed, env(), mail.fetchImpl)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(mail.calls).toHaveLength(0);
  });

  it('refuses a request that is not from the site, is not an email address, or is not the form', async () => {
    const mail = resend();
    const refused: [Request, number][] = [
      [post({ email: 'ada@example.com' }, { Origin: 'https://elsewhere.example' }), 403],
      [new Request(`${SITE}/api/early-access`, { method: 'POST', body: JSON.stringify({ email: 'ada@example.com' }) }), 403],
      [post({ email: 'not an address' }), 400],
      [post({ email: 'ada@example.com\nBcc: other@example.com' }), 400],
      [post({ email: `${'a'.repeat(250)}@example.com` }), 400],
      [post({}), 400],
      [post('[]'), 400],
      [post('not json'), 400],
      [post({ email: 'ada@example.com', padding: 'x'.repeat(3000) }), 413],
      [new Request(`${SITE}/api/early-access`, { method: 'DELETE', headers: { Origin: SITE } }), 405],
    ];
    for (const [request, status] of refused) expect((await earlyAccess(request, env(), mail.fetchImpl)).status).toBe(status);
    expect(mail.calls).toHaveLength(0);
  });

  it('sends nothing when the hidden field is filled in, and answers as if it had', async () => {
    const mail = resend();
    const res = await earlyAccess(post({ email: 'bot@example.com', website: 'https://spam.example' }), env(), mail.fetchImpl);
    expect(res.status).toBe(200);
    expect(mail.calls).toHaveLength(0);
  });

  it('is closed without the mail key, and stops when the limit is reached', async () => {
    const mail = resend();
    expect((await earlyAccess(post({ email: 'ada@example.com' }), env({ RESEND_API_KEY: undefined }), mail.fetchImpl)).status).toBe(503);
    const keys: string[] = [];
    const full = env({ EARLY_ACCESS_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: false }; } } });
    expect((await earlyAccess(post({ email: 'ada@example.com' }), full, mail.fetchImpl)).status).toBe(429);
    expect(keys).toEqual(['early-access']);
    expect(mail.calls).toHaveLength(0);
    const room = env({ EARLY_ACCESS_LIMIT: { limit: async () => ({ success: true }) } });
    expect((await earlyAccess(post({ email: 'ada@example.com' }), room, mail.fetchImpl)).status).toBe(200);
  });

  it('reports a mail failure without the key, the address or the mail service\'s answer', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = await earlyAccess(post({ email: 'ada@example.com' }), env(), resend(422).fetchImpl);
    const down = await earlyAccess(post({ email: 'ada@example.com' }), env(), (async () => { throw new Error(`could not reach ada@example.com with ${KEY}`); }) as typeof fetch);
    for (const res of [failing, down]) {
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).toContain('support@kirbege.com');
      expect(text).not.toContain('ada@example.com');
      expect(text).not.toContain(KEY);
    }
    const lines = logged.mock.calls.flat().join('\n');
    expect(lines).toContain('HTTP 422');
    expect(lines).not.toContain('ada@example.com');
    expect(lines).not.toContain('echoed@example.com');
    expect(lines).not.toContain(KEY);
  });

  it('answers only its own address: other /api paths are not found, and pages come from the built site', async () => {
    const e = env();
    expect((await worker.fetch(new Request(`${SITE}/api/other`), e)).status).toBe(404);
    expect(await (await worker.fetch(new Request(`${SITE}/pricing/`), e)).text()).toBe('page');
    expect(await (await worker.fetch(new Request(`${SITE}/api/early-access`), e)).json()).toEqual({ open: true });
  });
});
