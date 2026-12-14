/**
 * Passkeys in a real browser (`npm run test:e2e`): Chromium with a virtual authenticator (DevTools WebAuthn domain),
 * so the hub's one script (/static/passkey.js) runs under the real Content-Security-Policy and talks to the real
 * WebAuthn API. Adds a passkey on the Account page, signs out, signs in with it, and confirms a sensitive action.
 * Served on "localhost": a passkey's relying party must be a host name, not an IP address.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';

let browser: Browser;
let server: ReturnType<typeof serve>;
let base = '';
let t = Date.now();
const mailer = new MemoryMailer();
const problems: string[] = [];

beforeAll(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  let app: ReturnType<typeof createHubApp> | null = null;
  server = serve({ fetch: (req) => app!.fetch(req), port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  app = createHubApp({ db, mailer, log: silentLogger, baseUrl: base, secure: false, now: () => new Date(t) });
  browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ['--host-resolver-rules=MAP localhost 127.0.0.1'] });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

async function withAuthenticator(): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 500) problems.push(`${r.status()} ${r.url()}`); });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return page;
}

async function signInByLink(page: Page, email: string) {
  await page.goto(`${base}/login`);
  await page.fill('#email', email);
  await page.click('form[action="/login"] button');
  await expect.poll(() => page.locator('.flash').first().innerText()).toContain('a link is on its way');
  const link = /(https?:\/\/\S+\/auth\/verify\?token=\S+)/.exec(mailer.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await page.goto(link);
  await page.click('form[action="/auth/verify"] button');
  await page.waitForURL((u) => !u.pathname.startsWith('/auth/'));
}

describe('passkeys in the browser', () => {
  it('adds a passkey, signs in with it after signing out, and confirms a sensitive action with it', async () => {
    const page = await withAuthenticator();
    await signInByLink(page, 'pk@e2e.test');
    await page.fill('#org', 'Passkey Co');
    await page.click('form[action="/onboarding"] button');
    await page.waitForURL(/\/o\/[^/]+\/p\//);
    const orgId = /\/o\/([^/]+)\//.exec(page.url())![1]!;

    await page.goto(`${base}/account`);
    await page.fill('#pk-name', 'Virtual key');
    await page.click('form[data-passkey="register"] button');
    await page.waitForURL(/\/account\?done=added/);
    await expect.poll(() => page.locator('main').innerText()).toContain('Virtual key');

    await page.click('header form.who button:has-text("Sign out")');
    await page.waitForURL(/\/login$/);
    await page.click('form[data-passkey="signin"] button');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'));
    await page.goto(`${base}/account`);
    await expect.poll(() => page.locator('main').innerText()).toMatch(/this browser[\s\S]*Passkey/);

    // Eleven minutes on, deleting nothing but asking for the export needs a confirmation: by passkey, in one click.
    t += 11 * 60_000;
    await page.goto(`${base}/o/${orgId}/settings/export`).catch(() => undefined);
    await page.waitForURL(/\/confirm\?next=/);
    const download = page.waitForEvent('download');
    await page.click('form[data-passkey="confirm"] button');
    expect((await download).suggestedFilename()).toBe(`kirbege-${orgId}.json`);

    expect(problems).toEqual([]);
  });
});
