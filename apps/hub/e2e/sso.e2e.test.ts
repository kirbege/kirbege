/**
 * Single sign-on in a real browser (`npm run test:e2e`): Chromium under the hub's real Content-Security-Policy, a
 * fake WorkOS and a fake identity provider, each on an origin of its own, as in production (api.workos.com, then
 * the customer's Okta or Entra). Proves the trip /sso/start → WorkOS → identity provider → /sso/callback completes.
 *
 * Why it needs a browser: the CSP's form-action applies to every redirect after a form post, and the identity
 * provider's address cannot be listed. The first test shows Chromium does block such a chain, so the second, which
 * goes through, shows the hub's answer page (a meta refresh, not a redirect) is what gets it there.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { chromium, type Browser } from 'playwright-core';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate, type Db } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import type { WorkosFetch } from '../src/enterprise.js';
import { enterprise } from '../src/ee/index.js';

let browser: Browser;
let hub: ReturnType<typeof serve>;
let db: Db;
let base = '';
const others: Server[] = [];
const mailer = new MemoryMailer();

/** A plain HTTP server on its own port (its own origin); returns its address. */
async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(handler);
  others.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

let idp = '';
let workos = '';

beforeAll(async () => {
  // The identity provider: a sign-in page whose button returns to wherever WorkOS said.
  idp = await listen((req, res) => {
    const back = new URL(req.url!, 'http://x').searchParams.get('back') ?? '';
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Acme IdP</title><h1>Acme sign-in</h1><a id="ok" href="${back.replace(/"/g, '&quot;')}">Sign in</a>`);
  });
  // WorkOS's authorize endpoint: on to the identity provider, carrying where to come back to with a code.
  workos = await listen((req, res) => {
    const q = new URL(req.url!, 'http://x').searchParams;
    const back = `${q.get('redirect_uri')}?code=c1&state=${encodeURIComponent(q.get('state') ?? '')}`;
    res.writeHead(302, { Location: `${idp}/login?back=${encodeURIComponent(back)}` }).end();
  });
  // WorkOS's API as the hub calls it, server to server.
  const workosFetch: WorkosFetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/sso/token') return { status: 200, json: async () => ({ profile: { id: 'prof_e2e', email: 'ann@acme.test', organization_id: 'org_ACME' } }) };
    if (path.startsWith('/organizations/')) return { status: 200, json: async () => ({ id: 'org_ACME', domains: [{ domain: 'acme.test', state: 'verified' }] }) };
    return { status: 404, json: async () => ({}) };
  };

  db = await createPgliteDb();
  await migrate(db);
  let app: ReturnType<typeof createHubApp> | null = null;
  hub = serve({ fetch: (req) => app!.fetch(req), port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((r) => hub.once('listening', () => r()));
  base = `http://localhost:${(hub.address() as AddressInfo).port}`;
  app = createHubApp({ db, mailer, log: silentLogger, baseUrl: base, secure: false, enterprise, workos: { apiKey: 'sk_test_x', clientId: 'client_x', apiBase: workos }, workosFetch });
  browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ['--host-resolver-rules=MAP localhost 127.0.0.1'] });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  hub?.close();
  for (const s of others) s.close();
});

describe('single sign-on in the browser', () => {
  it('(the problem) Chromium stops a form post redirected through one allowed origin on to another', async () => {
    const site = await listen((req, res) => {
      if (req.method === 'POST') return res.writeHead(303, { Location: `${workos}/sso/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:9/x')}&state=s` }).end();
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': `default-src 'none'; form-action 'self' ${workos}` })
        .end('<!doctype html><form method="post" action="/go"><button>Go</button></form>');
    });
    const page = await browser.newPage();
    const blocked: string[] = [];
    page.on('console', (m) => { if (/form-action/.test(m.text())) blocked.push(m.text()); });
    await page.goto(site);
    await page.click('button');
    await expect.poll(() => blocked.length, { timeout: 5_000 }).toBeGreaterThan(0);
    expect(page.url()).not.toContain(idp);
    await page.close();
  });

  it('signs in by work email: the hub\'s page moves on to WorkOS, the identity provider, and back, signed in', async () => {
    // An organization with single sign-on set up and on a plan that includes it.
    const ctx = await browser.newContext();
    const owner = await ctx.newPage();
    await owner.goto(`${base}/login`);
    await owner.fill('#email', 'boss@acme.test');
    await owner.click('form[action="/login"] button');
    await expect.poll(() => mailer.sent.length).toBe(1);
    await owner.goto(/(https?:\/\/\S+\/auth\/verify\?token=\S+)/.exec(mailer.sent[0]!.text)![1]!);
    await owner.click('form[action="/auth/verify"] button');
    await owner.fill('#org', 'Acme');
    await owner.click('form[action="/onboarding"] button');
    await owner.waitForURL(/\/o\/[^/]+\/p\//);
    const orgId = /\/o\/([^/]+)\//.exec(owner.url())![1]!;
    await db.system((tx) => tx.query("update organizations set plan = 'business', workos_org_id = 'org_ACME', sso_domains = '{acme.test}', sso_default_role = 'member' where id = $1", [orgId]));

    const page = await (await browser.newContext()).newPage();
    const csp: string[] = [];
    page.on('console', (m) => { if (/Content Security Policy|form-action/.test(m.text())) csp.push(m.text()); });
    await page.goto(`${base}/login`);
    await page.fill('#sso-email', 'ann@acme.test');
    await page.click('form[action="/sso/start"] button');
    await page.waitForURL((u) => u.href.startsWith(idp));
    await page.click('#ok');
    // Back on the hub, signed in, inside the organization (which opens its project).
    await page.waitForURL((u) => u.href.startsWith(`${base}/o/${orgId}/`));
    expect(await page.locator('header .org').innerText()).toBe('Acme');
    expect(csp).toEqual([]);
  });
});
