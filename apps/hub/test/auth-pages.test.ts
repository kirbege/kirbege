/**
 * The sign-in pages and their defences: html`` escaping (reflected XSS), `next` kept to this hub's own pages (open
 * redirects), the one-time sign-in token (tampering), the form checks (CSRF), and server errors that show a reference,
 * never what the exception said.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '@kirbege/stripe';
import type { Db } from '../src/db.js';
import { HubError } from '../src/orgs.js';
import { keyAad, runHostedScan, SCAN_INTERNAL_ERROR, STRIPE_UNREACHABLE, type ScanDeps } from '../src/hosted-scan.js';
import type { Logger } from '../src/log.js';
import { localRedirect, safeNext } from '../src/routes/shared.js';
import { encrypt } from '../src/secrets.js';
import { html, raw } from '../src/views/html.js';
import { confirmSignInPage, errorPage, loginPage, serverErrorPage } from '../src/views/pages.js';
import { BASE, startHub } from './helpers.js';

const XSS = [
  '<script>alert(1)</script>',
  '"><script>alert(1)</script>',
  "'><img src=x onerror=alert(1)>",
  '" autofocus onfocus="alert(1)',
  '</textarea><svg onload=alert(1)>',
  '&lt;script&gt;',
];

/** Malicious `next` values: other sites, scheme tricks, path escapes, header injection. */
const EVIL_NEXT = [
  'https://evil.test',
  'http://evil.test/o/x',
  '//evil.test',
  '//evil.test/o/x',
  '/\\evil.test',
  '\\\\evil.test',
  '/%2F%2Fevil.test',
  '/%5Cevil.test',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  ' /o/x',
  '/o/x\r\nLocation: https://evil.test',
  '/o/x\t',
  '/o/x/../../evil',
  '/o/x/./y',
  '/o/../account',
  '/o//evil.test',
  '/o/x//evil.test',
  '/o/x@evil.test',
  '/o/x?next=https://evil.test',
  '/o/x#https://evil.test',
  '/login',
  '/logout',
  '/api/v1/runs',
  '/account/../o/x',
  `/o/${'a'.repeat(400)}`,
];

/** Event-handler attributes on real tags: quoted values removed first, since escaped text inside one is harmless. */
const handlerAttributes = (page: string) => (page.match(/<[a-z][^>]*>/gi) ?? []).flatMap((tag) => tag.replace(/"[^"]*"/g, '""').match(/\son[a-z]+=/gi) ?? []);

describe('html`` escaping', () => {
  it('escapes every interpolated string, in text and in quoted attributes', () => {
    for (const x of XSS) {
      const out = html`<p title="${x}">${x}</p>`.value;
      expect(out).not.toContain('<script');
      expect(out).not.toContain('<img');
      expect(out).not.toContain('<svg');
      // Still one element, with one attribute: the value did not break out of either.
      expect(out.match(/</g)).toHaveLength(2);
      expect(out.match(/"/g)).toHaveLength(2);
    }
    expect(html`${`&<>"'`}`.value).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('escapes arrays item by item, renders null, undefined and false as nothing, and passes only Raw through', () => {
    expect(html`${['<b>', 1, true]}`.value).toBe('&lt;b&gt;1true');
    expect(html`[${null}${undefined}${false}]`.value).toBe('[]');
    expect(html`${raw`<b>`}${html`<i>${'<u>'}</i>`}`.value).toBe('<b><i>&lt;u&gt;</i>');
    // A Raw-looking object is not a Raw.
    expect(html`${{ value: '<b>', toString: () => '<b>' } as never}`.value).toBe('&lt;b&gt;');
  });

  it('the sign-in pages escape every value they are given', () => {
    for (const x of XSS) {
      const pages = [
        loginPage({ error: x, notice: x, next: x, email: x, csrf: x }).value,
        confirmSignInPage(x, x, x).value,
        errorPage(400, x).value,
      ];
      for (const p of pages) {
        expect(p).not.toContain('<script');
        expect(p).not.toContain('<img');
        expect(p).not.toContain('<svg');
        expect(handlerAttributes(p)).toEqual([]);
      }
    }
  });
});

describe('error pages', () => {
  it('a 5xx page never shows the message it was given', () => {
    const internals = 'error: duplicate key value violates unique constraint "runs_pkey"\n    at Parser.parseErrorMessage (/app/node_modules/pg-protocol/dist/parser.js:283:98)';
    for (const status of [500, 502, 503]) {
      const p = errorPage(status, internals).value;
      expect(p).toContain('Something went wrong.');
      expect(p).not.toContain('duplicate key');
      expect(p).not.toContain('parser.js');
    }
    expect(serverErrorPage('internal', 'ref-1').value).toContain('Something went wrong. Reference: ref-1');
    expect(serverErrorPage('amount_too_large').value).toContain('minor units');
  });

  it('a 4xx page shows the hub\'s own message', () => {
    expect(errorPage(404, 'There is nothing here.').value).toContain('There is nothing here.');
    expect(errorPage(403, 'Not yours.').value).toContain('Not allowed');
  });
});

describe('next: this hub\'s own pages only', () => {
  it('safeNext refuses other sites, scheme tricks and path escapes', () => {
    for (const n of EVIL_NEXT) expect(safeNext(n), n).toBeNull();
    for (const n of EVIL_NEXT) expect(localRedirect(n), n).toBe('/');
  });

  it('safeNext keeps organization pages and the Account page', () => {
    for (const n of ['/account', '/account?tab=sessions', '/o/abc-123', '/o/abc-123/p/main/discrepancies?active=1', '/o/abc/settings']) {
      expect(safeNext(n)).toBe(n);
      expect(localRedirect(n)).toBe(n);
    }
    expect(localRedirect(null)).toBe('/');
    expect(localRedirect(undefined, '/account')).toBe('/account');
  });
});

describe('sign-in pages, end to end', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  beforeAll(async () => { hub = await startHub(); });

  /** A form post with no session, from this hub (Origin set), as a browser sends it. */
  const anonPost = (path: string, form: Record<string, string>, headers: Record<string, string> = { Origin: BASE }) =>
    hub.app.request(`${BASE}${path}`, { method: 'POST', body: new URLSearchParams(form), headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers } });

  /** Asks for a sign-in link and returns its token and the `next` it carries. */
  async function linkFor(email: string, next?: string) {
    const res = await anonPost('/login', { email, ...(next !== undefined ? { next } : {}) });
    expect(res.status).toBe(200);
    const text = hub.mailer.sent.filter((m) => m.to === email).at(-1)!.text;
    const url = new URL(/http:\/\/hub\.test\/auth\/verify\?\S+/.exec(text)![0]);
    return { token: url.searchParams.get('token')!, next: url.searchParams.get('next') };
  }

  describe('reflected XSS', () => {
    it('the login form puts a refused address back, escaped, with the email field\'s attributes', async () => {
      for (const x of [...XSS, 'not-an-email']) {
        const res = await anonPost('/login', { email: x });
        const text = await res.text();
        expect(res.status, x).toBe(400);
        expect(text).toContain('Enter a valid email address.');
        expect(text).not.toContain('<script>alert');
        expect(text).not.toContain('<img src=x');
        expect(text).not.toContain('<svg onload');
        expect(handlerAttributes(text)).toEqual([]);
        expect(text).toMatch(/<input id="email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required maxlength="254" value="[^"<>]*">/);
      }
      expect(await (await anonPost('/login', { email: 'not-an-email' })).text()).toContain('value="not-an-email"');
    });

    it('a fresh login form has no value, and the field\'s attributes', async () => {
      const text = await (await hub.app.request(`${BASE}/login`)).text();
      expect(text).toContain('<input id="email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required maxlength="254">');
    });

    it('query parameters cannot put words or markup on the sign-in pages', async () => {
      for (const x of XSS) {
        const q = encodeURIComponent(x);
        for (const path of [`/login?failed=${q}&deleted=${q}&next=${q}`, `/auth/verify?token=${q}&next=${q}`, `/auth/verify?token=kbl_${'A'.repeat(43)}&next=${q}`, `/confirm?next=${q}`]) {
          const text = await (await hub.app.request(`${BASE}${path}`)).text();
          expect(text, path).not.toContain('<script>alert');
          expect(text, path).not.toContain('<img src=x');
          expect(text, path).not.toContain('<svg onload');
          expect(text, path).not.toContain(x);
        }
      }
    });
  });

  describe('malicious next values', () => {
    it('are dropped from the login page, the confirmation page and the emailed link', async () => {
      for (const n of EVIL_NEXT) {
        const login = await (await hub.app.request(`${BASE}/login?next=${encodeURIComponent(n)}`)).text();
        expect(login, n).not.toContain('name="next"');
        expect(login, n).not.toContain('evil.test');
        const confirm = await (await hub.app.request(`${BASE}/auth/verify?token=kbl_${'A'.repeat(43)}&next=${encodeURIComponent(n)}`)).text();
        expect(confirm, n).not.toContain('name="next"');
      }
      const link = await linkFor('next-mail@auth-pages.test', '//evil.test');
      expect(link.next).toBeNull();
    });

    it('a crafted form cannot send the browser to another site after signing in', async () => {
      for (const n of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)', '/o/x/../../evil']) {
        const { token } = await linkFor('next-post@auth-pages.test');
        const res = await anonPost('/auth/verify', { token, next: n });
        expect(res.status, n).toBe(303);
        expect(res.headers.get('location'), n).toBe('/');
      }
    });

    it('a page of this hub is kept all the way through sign-in', async () => {
      const link = await linkFor('next-ok@auth-pages.test', '/o/abc-123/settings');
      expect(link.next).toBe('/o/abc-123/settings');
      const res = await anonPost('/auth/verify', { token: link.token, next: link.next! });
      expect(res.headers.get('location')).toBe('/o/abc-123/settings');
    });

    it('a signed-out visit keeps only the page asked for', async () => {
      const res = await hub.app.request(`${BASE}/o/abc-123/settings`);
      expect(res.headers.get('location')).toBe(`/login?next=${encodeURIComponent('/o/abc-123/settings')}`);
    });
  });

  describe('login token tampering', () => {
    it('a token changed in any way signs nobody in, and does not use up the real one', async () => {
      const { token } = await linkFor('tamper@auth-pages.test');
      const last = token.at(-1) === 'A' ? 'B' : 'A';
      const forged = [
        `${token.slice(0, -1)}${last}`,
        `kbl_${token.slice(4).split('').reverse().join('')}`,
        token.slice(0, -1),
        `${token}A`,
        token.replace(/^kbl_/, 'kbk_'),
        token.toLowerCase() === token ? token.toUpperCase() : token.toLowerCase(),
        `${token}' or '1'='1`,
        '',
      ];
      for (const t of forged) {
        const res = await anonPost('/auth/verify', { token: t });
        expect(res.status, t).toBe(400);
        expect(res.headers.get('set-cookie') ?? '', t).not.toContain('kb_session=');
        expect(await res.text()).toContain('That link has expired or was already used.');
      }
      const ok = await anonPost('/auth/verify', { token });
      expect(ok.status).toBe(303);
      expect(ok.headers.get('set-cookie')).toMatch(/kb_session=/);
    });

    it('a token works once', async () => {
      const { token } = await linkFor('once@auth-pages.test');
      expect((await anonPost('/auth/verify', { token })).status).toBe(303);
      const again = await anonPost('/auth/verify', { token });
      expect(again.status).toBe(400);
      expect(again.headers.get('set-cookie') ?? '').not.toContain('kb_session=');
    });

    it('opening a malformed link shows a message, not the token', async () => {
      const res = await hub.app.request(`${BASE}/auth/verify?token=${encodeURIComponent('kbl_short"><b>')}`);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain('That link is not complete.');
      expect(text).not.toContain('kbl_short');
    });
  });

  describe('CSRF', () => {
    it('a signed-in form post needs this session\'s token', async () => {
      const b = await new hub.Browser().signIn('csrf@auth-pages.test');
      const other = await new hub.Browser().signIn('csrf-other@auth-pages.test');
      const otherToken = await other.csrf();
      const post = (form: Record<string, string>, headers: Record<string, string> = { Origin: BASE }) =>
        hub.app.request(`${BASE}/logout`, { method: 'POST', body: new URLSearchParams(form), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: b.cookie, ...headers } });
      for (const form of [{}, { csrf: '' }, { csrf: '0'.repeat(32) }, { csrf: otherToken }, { csrf: `${await b.csrf()}0` }]) {
        const res = await post(form);
        expect(res.status, JSON.stringify(form)).toBe(403);
        expect(await res.text()).toContain('The form expired.');
      }
      // Still signed in: none of those signed out.
      expect((await b.get('/account')).res.status).toBe(200);
      // From another site, even with the right token.
      const cross = await post({ csrf: await b.csrf() }, { Origin: 'https://evil.test' });
      expect(cross.status).toBe(403);
      expect(await cross.text()).toContain('This form was sent from another site.');
      expect((await post({ csrf: await b.csrf() })).status).toBe(303);
    });

    it('a sign-in post without a session must show it came from this hub', async () => {
      const email = { email: 'csrf-anon@auth-pages.test' };
      expect((await anonPost('/login', email, {})).status).toBe(403);
      expect((await anonPost('/login', email, { Origin: 'https://evil.test' })).status).toBe(403);
      expect((await anonPost('/login', email, { Origin: 'null' })).status).toBe(403);
      expect((await anonPost('/login', email, { Referer: 'https://evil.test/' })).status).toBe(403);
      expect((await anonPost('/login', email, { Referer: `${BASE}.evil.test/` })).status).toBe(403);
      expect((await anonPost('/login', email, { Referer: `${BASE}/login` })).status).toBe(200);
      expect((await anonPost('/login', email)).status).toBe(200);
      // Signing a visitor in to an account the attacker chose (login CSRF): refused the same way.
      const { token } = await linkFor('csrf-anon@auth-pages.test');
      const forced = await anonPost('/auth/verify', { token }, { Origin: 'https://evil.test' });
      expect(forced.status).toBe(403);
      expect(forced.headers.get('set-cookie') ?? '').not.toContain('kb_session=');
    });
  });
});

describe('a hosted scan\'s errors', () => {
  const KEY = randomBytes(32);
  const ORG = '00000000-0000-4000-8000-000000000001';
  const PROJECT = '00000000-0000-4000-8000-000000000002';
  const SQL = 'duplicate key value violates unique constraint "projects_pkey" at Parser.parseErrorMessage (/app/node_modules/pg-protocol/dist/parser.js:283:98)';

  /** A database that answers the scan's first read with a saved test key, then fails as `failAt` says. */
  function deps(fetch: FetchLike, failAt?: number) {
    const stored: unknown[] = [];
    let call = 0;
    const lines: string[] = [];
    const log: Logger = { info: () => {}, warn: () => {}, error: (m, f) => lines.push(JSON.stringify({ m, ...f })) };
    const db = {
      tenant: async (_org: string, fn: (tx: unknown) => Promise<unknown>) => {
        call++;
        if (call === failAt) throw new Error(SQL);
        return fn({ now: () => new Date(), query: async (sql: string, params: unknown[]) => {
          if (sql.includes('last_scan_error')) stored.push(params[2]);
          return sql.startsWith('select stripe_key_encrypted') ? [{ stripe_key_encrypted: encrypt(KEY, `rk_test_${'a'.repeat(24)}`, keyAad(PROJECT)), stripe_refresh_encrypted: null }] : [];
        } });
      },
      system: async () => { throw new Error(SQL); },
    } as unknown as Db;
    const d: ScanDeps = { db, encryptionKey: KEY, stripeFetch: fetch, now: () => new Date('2026-12-01T00:00:00Z'), log, afterIngest: async () => {} };
    return { d, stored, lines };
  }
  const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;

  it('an internal failure stores and shows a fixed sentence, and goes to the log', async () => {
    // The second database call (after Stripe answered) fails with a database error quoting SQL and a stack.
    const { d, stored, lines } = deps(async () => reply({ object: 'list', data: [], has_more: false }), 2);
    const err = await runHostedScan(d, ORG, PROJECT, { type: 'user', id: 'u' }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(HubError);
    expect(stored).toEqual([SCAN_INTERNAL_ERROR]);
    expect(lines.some((l) => l.includes('hosted scan failed'))).toBe(true);
  });

  it('Stripe\'s own answer is shown, redacted', async () => {
    const { d, stored } = deps(async () => reply({ error: { message: 'Invalid API Key provided: rk_test_****aaaa', type: 'invalid_request_error' } }, 401));
    const err = await runHostedScan(d, ORG, PROJECT, { type: 'user', id: 'u' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubError);
    expect((err as HubError).status).toBe(409);
    expect((err as HubError).message).toContain('Invalid API Key provided');
    expect(String(stored[0])).toContain('Invalid API Key provided');
  });

  it('a network failure reaching Stripe is a fixed sentence: host names and errno stay in the log', async () => {
    const { d, stored } = deps(async () => { throw new TypeError('fetch failed'); });
    const err = await runHostedScan(d, ORG, PROJECT, { type: 'user', id: 'u' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubError);
    expect(stored).toEqual([STRIPE_UNREACHABLE]);
    expect((err as HubError).message).toBe(STRIPE_UNREACHABLE);
  });

});
