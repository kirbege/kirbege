/**
 * The rendering layer's guardrails (docs/security/HTML_RENDERING.md): raw`` takes constant markup only and nothing
 * else can make a Raw; a meta refresh goes only to this hub or an allowed sign-in origin; `next` stays on this hub,
 * on the server and in passkey.js; the CSP; and stored and reflected values are escaped on every page.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseLedger } from '@kirbege/core';
import { reconcileRevenue } from '../../../packages/core/test/known.js';
import { contentSecurityPolicy } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { WORKOS_API_DEFAULT } from '../src/enterprise.js';
import { WORKOS_API } from '../src/ee/workos.js';
import { ingestReport } from '../src/reports.js';
import { localRedirect, safeNext } from '../src/routes/shared.js';
import { email, html, layout, raw, Raw, safeRefresh, type PageContext } from '../src/views/html.js';
import { confirmSignInPage, errorPage, loginPage, onboardingPage, serverErrorPage } from '../src/views/pages.js';
import { confirmPage, otherSignInMethods } from '../src/views/account.js';
import { createLoginToken } from '../src/auth.js';
import { BASE, startHub } from './helpers.js';

const SRC = join(__dirname, '../src');
const HUB = new URL(BASE).origin;
const WORKOS = 'https://api.workos.com';

/** Injection attempts: script tags, attribute breakouts, event handlers, entity games. */
const PAYLOADS = [
  '<script>alert(1)</script>',
  '"><script>alert(1)</script>',
  "'><script>alert(1)</script>",
  '<ScRiPt src=//evil.test/x.js></ScRiPt>',
  '</title><script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '" onmouseover="alert(1)',
  "' onfocus='alert(1)' autofocus='",
  '<svg/onload=alert(1)>',
  '<iframe srcdoc="<script>alert(1)</script>">',
  '<a href="javascript:alert(1)">x</a>',
  '<meta http-equiv="refresh" content="0;url=https://evil.test">',
  '<base href="https://evil.test/">',
  '<!--',
  ']]><![CDATA[<script>alert(1)</script>',
  '&lt;script&gt;alert(1)&lt;/script&gt;',
];

/** Event-handler attributes on real tags: quoted values removed first, since escaped text inside one is harmless. */
const handlerAttributes = (page: string) => (page.match(/<[a-z][^>]*>/gi) ?? []).flatMap((tag) => tag.replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''").match(/\son[a-z]+=/gi) ?? []);

/** Nothing in `page` became markup: no tag, handler, base, refresh or javascript: link the payloads could have made. */
function expectInert(page: string, where: string) {
  expect(page, where).not.toMatch(/<script(?![^>]*src="\/static\/passkey\.js")/i);
  // The hub's own icons are <svg>; a payload's is <svg/onload=...>, and its handler is caught below.
  expect(page, where).not.toMatch(/<(img|iframe|base)\b|<svg\//i);
  expect(page, where).not.toMatch(/<meta http-equiv="refresh"/i);
  expect(page, where).not.toMatch(/<a href="javascript:/i);
  expect(handlerAttributes(page), where).toEqual([]);
}

describe('raw``: constant markup only', () => {
  it('passes a template literal through', () => {
    expect(raw`<b>bold</b>`.value).toBe('<b>bold</b>');
    expect(html`<p${raw` hidden`}>${'<x>'}</p>`.value).toBe('<p hidden>&lt;x&gt;</p>');
  });

  it('refuses a plain string, an array made to look like a template, and any ${}', () => {
    for (const p of PAYLOADS) {
      expect(() => (raw as unknown as (s: string) => Raw)(p)).toThrow(TypeError);
      expect(() => raw([p] as unknown as TemplateStringsArray)).toThrow(TypeError);
      expect(() => raw(Object.freeze([p]) as unknown as TemplateStringsArray)).toThrow(TypeError);
      // A value inside raw``: a type error (never), and refused at run time too.
      expect(() => raw`<b>${p as never}</b>`).toThrow(TypeError);
    }
  });

  it('a Raw cannot be made outside html.ts', () => {
    const Forged = Raw as unknown as new (mint: symbol, value: string) => Raw;
    expect(() => new Forged(Symbol('Raw'), '<script>alert(1)</script>')).toThrow(TypeError);
    expect(() => new Forged(undefined as unknown as symbol, '<b>')).toThrow(TypeError);
    // An object that looks like a Raw is escaped like any value.
    expect(html`${{ value: '<b>', toString: () => '<b>' } as never}`.value).toBe('&lt;b&gt;');
  });

  it('no source file calls raw() or new Raw(): every raw is a tagged template', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
    const offenders: string[] = [];
    for (const f of files(SRC)) {
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (/^\s*(\*|\/\/)/.test(line)) return; // comments
        if (/(?<![.\w])raw\(/.test(line) && !/export function raw\(/.test(line)) offenders.push(`${f}:${i + 1}`);
        if (/new Raw\(/.test(line) && !f.endsWith('views/html.ts')) offenders.push(`${f}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('HTML attribute and text escaping', () => {
  it('every payload stays text in element content and in double- and single-quoted attributes', () => {
    for (const p of PAYLOADS) {
      const out = html`<div title="${p}" data-x='${p}'><span>${p}</span></div>`.value;
      expectInert(out, p);
      // Exactly the four tags written; the value opened none.
      expect(out.match(/</g), p).toHaveLength(4);
      expect(out).not.toMatch(/="[^"]*"[^ >]/);
    }
  });

  it('every page helper escapes what it is given (reflected XSS)', () => {
    for (const p of PAYLOADS) {
      const pages: [string, string][] = [
        ['loginPage', loginPage({ error: p, notice: p, next: p, email: p, csrf: p }).value],
        ['loginPage sent', loginPage({ sent: true, error: p }).value],
        ['confirmSignInPage', confirmSignInPage(p, p, p).value],
        ['onboardingPage', onboardingPage(p, p).value],
        ['errorPage 400', errorPage(400, p).value],
        ['errorPage 404', errorPage(404, p).value],
        ['errorPage 500', errorPage(500, p).value],
        ['serverErrorPage', serverErrorPage('internal', p).value],
        ['confirmPage', confirmPage({ email: p, csrf: p, next: p, hasPasskey: true, sent: false, error: p }).value],
        ['otherSignInMethods', otherSignInMethods({ google: true, microsoft: true, sso: true }, p, p).value],
        ['email', email(p).value],
      ];
      for (const [name, page] of pages) expectInert(page, `${name}: ${p}`);
    }
  });

  it('the layout escapes every field of the page context', () => {
    for (const p of PAYLOADS) {
      const ctx: PageContext = {
        title: p, flash: p, csrf: p, refresh: p, scripts: false,
        user: { email: p }, org: { id: p, name: p, role: 'owner' }, project: { slug: p, name: p },
        projects: [{ slug: p, name: p }, { slug: 'b', name: p }], nav: 'overview', counts: { open: 2, beforeClose: 1 },
        integrations: 'failing', trail: [{ href: p, label: p }, { label: p }],
      };
      expectInert(layout(ctx, html`<p>${p}</p>`), p);
    }
  });
});

describe('meta refresh', () => {
  const evil = [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', '\njavascript:alert(1)',
    'javascript://%0aalert(1)', 'data:text/html,<script>alert(1)</script>', 'DATA:text/html;base64,PHNjcmlwdD4=', 'vbscript:msgbox(1)',
    '//evil.test', '///evil.test', '//evil.test/sso', '/\\evil.test', '\\\\evil.test', '/\t/evil.test', '/ /evil.test', '\t//evil.test',
    'https://evil.test', 'http://evil.test', 'https://api.workos.com.evil.test/sso', 'https://evil.test/https://api.workos.com',
    'https://api.workos.com@evil.test', 'https://user:pw@api.workos.com/sso', 'http://api.workos.com/sso', 'https://api.workos.com:444/sso',
    'https:/api.workos.com', 'https:api.workos.com', 'https://api.workos.com\\@evil.test', 'ftp://api.workos.com', 'blob:https://api.workos.com/x',
    '', `/${'a'.repeat(2001)}`,
  ];

  it('refuses javascript:, data:, protocol-relative and other sites, whatever the allowlist', () => {
    for (const u of evil) {
      expect(safeRefresh(u, [WORKOS]), JSON.stringify(u)).toBeNull();
      expect(safeRefresh(u), JSON.stringify(u)).toBeNull();
    }
  });

  it('allows a path on this hub, and the allowed sign-in origin only', () => {
    for (const u of ['/', '/login', '/o/abc/settings?x=1&y=2', '/%2F%2Fevil.test', '/%5Cevil.test']) {
      expect(safeRefresh(u)).toBe(u);
      // An encoded slash stays a path on this hub: a browser does not decode it into another host.
      expect(new URL(u, BASE).origin).toBe(HUB);
    }
    const sso = 'https://api.workos.com/sso/authorize?client_id=c&state=s&redirect_uri=https%3A%2F%2Fhub.test%2Fsso%2Fcallback';
    expect(safeRefresh(sso, [WORKOS])).toBe(sso);
    expect(safeRefresh(sso)).toBeNull();
    expect(safeRefresh('https://auth.example.com/x', [WORKOS, 'https://auth.example.com'])).toBe('https://auth.example.com/x');
  });

  it('the layout writes a refresh only when safeRefresh accepts it, escaped', () => {
    for (const u of evil) expect(layout({ title: 't', refresh: u, refreshOrigins: [WORKOS] }, html``), u).not.toContain('http-equiv="refresh"');
    const sso = 'https://api.workos.com/sso/authorize?a=1&b="2"';
    expect(layout({ title: 't', refresh: sso, refreshOrigins: [WORKOS] }, html``)).toContain('<meta http-equiv="refresh" content="0;url=https://api.workos.com/sso/authorize?a=1&amp;b=&quot;2&quot;">');
    expect(layout({ title: 't', refresh: sso }, html``)).not.toContain('http-equiv');
  });

  it('HUB_SSO_REDIRECT_ORIGINS takes bare https origins only; the default is the WorkOS API', () => {
    expect(WORKOS_API_DEFAULT).toBe(WORKOS_API);
    const good = readConfig({ HUB_SSO_REDIRECT_ORIGINS: 'https://auth.example.com, https://login.example.org/' });
    expect(good.errors).toEqual([]);
    expect(good.ssoRedirectOrigins).toEqual(['https://auth.example.com', 'https://login.example.org']);
    for (const bad of ['http://auth.example.com', 'https://auth.example.com/path', 'https://*.example.com', 'javascript:alert(1)', '//auth.example.com', 'https://u:p@auth.example.com']) {
      const r = readConfig({ HUB_SSO_REDIRECT_ORIGINS: bad });
      expect(r.errors.some((e) => e.startsWith('HUB_SSO_REDIRECT_ORIGINS')), bad).toBe(true);
      expect(r.ssoRedirectOrigins, bad).toEqual([]);
    }
    expect(readConfig({}).ssoRedirectOrigins).toEqual([]);
  });
});

describe('next: this hub only', () => {
  const evil = [
    'https://evil.com', 'http://evil.com', '//evil.com', '///evil.com', '/\\evil.com', '\\\\evil.com', 'javascript:alert(1)',
    'JAVASCRIPT:alert(1)', 'data:text/html,x', '%2F%2Fevil.com', '/%2F%2Fevil.com', '/%2f%2fevil.com', '/%5C%5Cevil.com', '/%252F%252Fevil.com',
    '/o/x%2F..%2F..%2Fevil', '/o/x/%2e%2e/%2e%2e/evil', '/o/%2e%2e', '%68ttps://evil.com', '／／evil.com', '/o/x ', '/o/x\u0000',
    '/o/x?u=https://evil.com', '/o/x?u=//evil.com', '/o/x#//evil.com', '/o/x/../../../evil.com', '/account/../../evil.com', '/o/x@evil.com',
    '/o/x:evil.com', 'https:evil.com', '/\t/evil.com', '/o/x\r\nSet-Cookie: a=b',
  ];

  it('safeNext and localRedirect refuse every bypass attempt', () => {
    for (const n of evil) {
      expect(safeNext(n), JSON.stringify(n)).toBeNull();
      expect(localRedirect(n), JSON.stringify(n)).toBe('/');
    }
  });

  it('passkey.js follows only a path on this hub', () => {
    const js = readFileSync(join(__dirname, '../static/passkey.js'), 'utf8');
    const line = /const localPath = (.+);\n/.exec(js)![1]!;
    const localPath = new Function(`return ${line};`)() as (to: unknown) => string;
    for (const n of [...evil.filter((e) => !e.startsWith('/') || /^\/[/\\]|\s/.test(e)), undefined, null, 42, { toString: () => '//evil.com' }]) {
      expect(localPath(n), JSON.stringify(n)).toBe('/');
    }
    expect(localPath('/o/abc/settings')).toBe('/o/abc/settings');
    expect(localPath('/account?done=added')).toBe('/account?done=added');
  });

  describe('through the hub', () => {
    let hub: Awaited<ReturnType<typeof startHub>>;
    beforeAll(async () => { hub = await startHub(); });
    const post = (path: string, form: Record<string, string>) => hub.app.request(`${BASE}${path}`, { method: 'POST', body: new URLSearchParams(form), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });

    it('is never put on a page, in an emailed link, or in a redirect', async () => {
      for (const n of evil) {
        const q = encodeURIComponent(n);
        for (const path of [`/login?next=${q}`, `/auth/verify?token=kbl_${'A'.repeat(43)}&next=${q}`]) {
          const text = await (await hub.app.request(`${BASE}${path}`)).text();
          expect(text, `${path}`).not.toContain('name="next"');
          expect(text, `${path}`).not.toMatch(/evil\.com/);
        }
      }
      // The emailed link (a few: sign-in links are rate limited per address and per client address).
      for (const [i, n] of ['https://evil.com', '//evil.com', 'javascript:alert(1)', '/%2F%2Fevil.com'].entries()) {
        const to = `next-mail-${i}@hardening.test`;
        expect((await post('/login', { email: to, next: n })).status, n).toBe(200);
        expect(hub.mailer.sent.filter((m) => m.to === to).at(-1)!.text, n).not.toContain('next=');
      }
      // Signing in with a crafted form: every value.
      for (const n of evil) {
        const token = await createLoginToken(hub.db, 'next-evil@hardening.test', new Date());
        const res = await post('/auth/verify', { token, next: n });
        expect(res.status, n).toBe(303);
        expect(res.headers.get('location'), n).toBe('/');
      }
    }, 60_000);

    it('a signed-out visit to an odd address does not carry it to the login page', async () => {
      for (const path of ['/o/x/%2F%2Fevil.com', '/o/x?next=https://evil.com', '/o/x/..%2F..%2Fevil']) {
        const loc = (await hub.app.request(`${BASE}${path}`)).headers.get('location') ?? '';
        expect(loc, path).not.toMatch(/evil/);
      }
    });
  });
});

describe('the Content-Security-Policy', () => {
  it('has no inline-script, eval or wildcard exception, and allows scripts only when asked', () => {
    const none = contentSecurityPolicy({ scripts: false, formTargets: [] });
    const some = contentSecurityPolicy({ scripts: true, formTargets: ['https://marketplace.stripe.com'] });
    for (const csp of [none, some]) {
      expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes|\*|data:|blob:|http:/);
      for (const d of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'"]) expect(csp).toContain(d);
    }
    expect(none).not.toContain('script-src');
    expect(none).not.toContain('connect-src');
    expect(some).toContain("script-src 'self'");
    expect(some).toContain("form-action 'self' https://marketplace.stripe.com;");
  });

  it('pages carry no inline script, style attribute or handler; only sign-in pages load passkey.js', async () => {
    const hub = await startHub();
    const b = await new hub.Browser().signIn('csp@hardening.test');
    const org = await b.setUp('CSP Co');
    for (const path of ['/login', '/account', org.base, `${org.base}/discrepancies?active=1`, `/o/${org.orgId}/settings`, '/nothing-here']) {
      const { res, text } = await (path === '/login' ? new hub.Browser() : b).get(path);
      const csp = res.headers.get('content-security-policy') ?? '';
      const scripts = text.match(/<script\b[^>]*>/g) ?? [];
      for (const s of scripts) expect(s, path).toBe('<script src="/static/passkey.js" defer>');
      expect(text, path).not.toMatch(/<script\b[^>]*>[^<]+<\/script>/);
      expect(text, path).not.toMatch(/\sstyle="/);
      expect(handlerAttributes(text), path).toEqual([]);
      expect(csp.includes("script-src 'self'"), path).toBe(scripts.length > 0);
    }
  }, 60_000);
});

describe('stored values on every page (stored XSS)', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  beforeAll(async () => { hub = await startHub(); }, 60_000);

  it('report contents, names and failure messages render as text', async () => {
    // Report texts are at most 200 characters: four payloads fit.
    const P = PAYLOADS.slice(0, 4).join(' ');
    const b = await new hub.Browser().signIn('stored@hardening.test');
    // An organization and project named with the payloads (the forms accept any text).
    const { res } = await b.post('/onboarding', { org: P.slice(0, 120), project: P.slice(0, 80) });
    const base = res.headers.get('location')!;
    const orgId = /\/o\/([0-9a-f-]+)\//.exec(base)![1]!;
    const [{ id: projectId }] = await hub.db.tenant(orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const r = reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z',
      usage: parseLedger('customer,quantity,timestamp\ncus_1,100,2026-01-05T00:00:00Z\ncus_2,100,2026-01-05T00:00:00Z\n'),
      providerTotals: { cus_1: '1', cus_2: '2' },
    });
    // Every text a client uploads, replaced by the payloads: the hub stores report contents as given.
    const report = { ...r, generatedAt: '2026-02-03T00:00:00Z', discrepancies: r.discrepancies.map((d) => ({ ...d, title: P, customer: `${P} ${d.customer}`, ...(d.recovery ? { recovery: { ...d.recovery, text: P } } : {}) })) };
    const ingested = await ingestReport(hub.db, { orgId, projectId, actor: { type: 'system' } }, JSON.stringify(report));
    expect(ingested.newIds.length).toBeGreaterThan(0);
    const list = await b.get(`${base}/discrepancies?active=1`);
    const unentity = (h: string) => h.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const finding = unentity(/href="([^"]*\/discrepancies\/[^"?]+)"/.exec(list.text)![1]!);
    const customer = /href="([^"]*\/customers\/[^"?]+)"/.exec(list.text)?.[1];
    const pages = [base, `${base}/discrepancies?active=1`, finding, `${base}/customers`, ...(customer ? [unentity(customer)] : []), `${base}/runs`, `${base}/runs/${ingested.runId}`, `${base}/close`, `${base}/reports`, `${base}/connect`, `/o/${orgId}/settings`, `/o/${orgId}/audit`, '/account'];
    let sawPayload = 0;
    for (const path of pages) {
      const { res: pr, text } = await b.get(path);
      expect(pr.status, path).toBe(200);
      expectInert(text, path);
      if (text.includes('&lt;script&gt;alert(1)&lt;/script&gt;')) sawPayload++;
    }
    // The payloads were on the pages, as text: the test looked where they are shown.
    expect(sawPayload).toBeGreaterThanOrEqual(5);
  }, 60_000);
});
