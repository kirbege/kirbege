/**
 * Browser tests (`npm run test:e2e`): the hub served on a local port and driven through Chromium, the way people use
 * it: sign in by link, set up, load the sample, work a finding, close a period with a second approval, approve a
 * write-off, set materiality, and read the audit log. Route tests (apps/hub/test) cover the rules; these check the pages click
 * through: forms post where they should, links lead somewhere, and no page fails or breaks the CSP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';

let browser: Browser;
let server: ReturnType<typeof serve>;
let base = '';
const mailer = new MemoryMailer();
const problems: string[] = [];
/** Pages answered 4xx: only the ones the steps provoke on purpose (a form missing what it needs). */
const refused: string[] = [];

beforeAll(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  // The address is only known once listening; the app reads it for links and the origin check.
  let app: ReturnType<typeof createHubApp> | null = null;
  server = serve({ fetch: (req) => app!.fetch(req), port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createHubApp({ db, mailer, log: silentLogger, baseUrl: base, secure: false });
  browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** A signed-in browser context for one person, collecting console errors, CSP violations and failed pages. */
async function person(email: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // Chrome logs every 4xx page as a console error; those are tracked by status below instead.
  page.on('console', (m) => { if (m.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d/.test(m.text())) problems.push(`${email}: console: ${m.text()}`); });
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`${email}: ${r.status()} ${r.url()}`);
    else if (r.status() >= 400) refused.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname.replace(/\/o\/[^/]+\/p\/[^/]+/, '/o/:org/p/:project').replace(/disc_[0-9a-f]+/, ':id')}`);
  });
  await page.goto(`${base}/login`);
  await page.fill('#email', email);
  await page.click('form[action="/login"] button');
  await expect.poll(() => page.locator('.flash').first().innerText()).toContain('a link is on its way');
  const link = /(https?:\/\/\S+\/auth\/verify\?token=\S+)/.exec(mailer.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await page.goto(link);
  await page.click('form[action="/auth/verify"] button');
  await page.waitForURL((u) => !u.pathname.startsWith('/auth/'));
  return { ctx, page };
}

describe('a finance team closes a month in the browser', () => {
  let controller: Page;
  let checker: Page;
  let projectUrl = '';
  let orgUrl = '';

  it('signs in by link, sets up an organization and loads the sample', async () => {
    controller = (await person('controller@e2e.test')).page;
    await controller.waitForURL(/\/onboarding$/);
    await controller.fill('#org', 'E2E Co');
    await controller.click('form[action="/onboarding"] button');
    await controller.waitForURL(/\/o\/[0-9a-f-]+\/p\/production-billing$/);
    projectUrl = controller.url();
    orgUrl = projectUrl.replace(/\/p\/.*$/, '');
    await controller.click('text=Load sample data');
    await expect.poll(async () => (await controller.locator('h1').first().innerText()).trim()).toBe('Billing overview');
    await expect.poll(() => controller.locator('.figure-value').first().innerText()).toContain('300.00 USD');
  });

  it('opens a finding from the list and reads it in plain language', async () => {
    await controller.click('nav.main >> text=Issues');
    await controller.click('text=Event evt_3 was never sent to the provider');
    await expect.poll(async () => (await controller.locator('h1').first().innerText()).trim()).toBe('Event evt_3 was never sent to the provider');
    await expect.poll(() => controller.locator('dl.head-facts').first().innerText()).toContain('Missing usage');
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('Your data proves this difference.');
    await controller.click('text=The calculation as Kirbege ran it');
    await expect.poll(() => controller.locator('details.tech').first().innerText()).toContain('price(');
  });

  it('needs the provider document to record money billed after, then counts it', async () => {
    await controller.selectOption('#status', 'recovered');
    await controller.click('text=Recording money recovered');
    await controller.selectOption('#dres', 'invoiced');
    await controller.click('form[action$="/status"] button');
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('Enter the invoice or invoice item ID');
    await controller.goBack();
    await controller.selectOption('#status', 'recovered');
    if (!(await controller.locator('details.recovered-fields[open]').count())) await controller.click('text=Recording money recovered');
    await controller.selectOption('#dres', 'invoiced');
    await controller.fill('#dref', 'ii_1QxE2E');
    await controller.click('form[action$="/status"] button');
    await controller.goto(`${projectUrl}/reports`);
    await expect.poll(() => controller.locator('.tile', { hasText: 'Recovered' }).first().innerText()).toContain('100.00 USD');
  });

  it('turns on a second approval and adds a colleague and an auditor', async () => {
    // Settings is one page per subject, with tabs between them.
    await controller.click('nav.main >> text=Settings');
    await controller.click('nav.tabs >> text=Review rules');
    await controller.click('text=Require a second approval');
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('A second person must approve each period sign-off');
    await controller.click('nav.tabs >> text=Members');
    for (const [email, role] of [['checker@e2e.test', 'member'], ['auditor@e2e.test', 'auditor']] as const) {
      await controller.fill('#memail', email);
      await controller.selectOption('form[action$="/settings/members"] select[name=role]', role);
      await controller.click('form[action$="/settings/members"] button');
      await expect.poll(() => controller.locator('main').first().innerText()).toContain(email);
    }
  });

  it('prepares the sign-off; a note is required while material confirmed findings are open', async () => {
    await controller.click('nav.main >> text=Month-end close');
    await expect.poll(() => controller.locator('h1').first().innerText()).toContain('Month-end close: January 2026');
    await expect.poll(() => controller.locator('.tiles').first().innerText()).toContain('invoiced less by');
    await controller.click('text=Prepare the sign-off');
    await expect.poll(() => controller.locator('.error').first().innerText()).toContain('still open for this period');
    await controller.fill('#so-note', 'Billing cus_cove by hand on the February invoice');
    await controller.click('text=Prepare the sign-off');
    await expect.poll(() => controller.locator('.flash').first().innerText()).toContain('Waiting for a second approval');
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('You prepared this sign-off');
  });

  it('a colleague approves it, and the CSV downloads', async () => {
    checker = (await person('checker@e2e.test')).page;
    await checker.goto(`${projectUrl}/close`);
    await checker.fill('#ap-note', 'Checked against the invoices');
    await checker.click('form[action$="/close/approve"] button');
    await expect.poll(() => checker.locator('.flash').first().innerText()).toContain('Approved');
    await expect.poll(() => checker.locator('.flash').first().innerText()).toContain('prepared');
    const [download] = await Promise.all([checker.waitForEvent('download'), checker.click('text=Download CSV')]);
    expect(download.suggestedFilename()).toMatch(/^close-production-billing-2026-01-01\.csv$/);
  });

  it('a write-off is proposed by one person and applied when another approves it', async () => {
    await controller.goto(`${projectUrl}/discrepancies?active=1`);
    const href = (await controller.locator('table a[href*="/discrepancies/disc_"]').first().getAttribute('href'))!;
    await controller.goto(new URL(href, base).href);
    await controller.selectOption('#status', 'accepted_risk');
    await controller.fill('#note', 'Below the cost of chasing');
    await controller.click('form[action$="/status"] button');
    await expect.poll(() => controller.locator('section.pending').first().innerText()).toContain('You proposed this');
    await controller.goto(projectUrl);
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('1 decision is waiting for a second approval');
    await checker.goto(`${projectUrl}/discrepancies?pending=1`);
    await checker.click('table a[href*="/discrepancies/disc_"]');
    await checker.click('form[action$="/approve"] button');
    await expect.poll(() => checker.locator('main').first().innerText()).toContain('approved');
    expect(await checker.locator('section.pending').count()).toBe(0);
  });

  it('folds small findings once materiality is set, and shows them on request', async () => {
    await controller.goto(`${orgUrl}/settings/rules`);
    await controller.locator('form[action$="/materiality"] input[name=amount]').fill('150');
    await controller.locator('form[action$="/materiality"] button').click();
    await controller.goto(`${projectUrl}/discrepancies?active=1`);
    await expect.poll(() => controller.locator('tr.folded').first().innerText()).toContain('under 150.00 USD each');
    await controller.click('tr.folded >> text=Show');
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('Fold the small ones');
  });

  it('accepts small findings by rule once turned on, and shows chain coverage across projects', async () => {
    await controller.goto(`${orgUrl}/settings/rules`);
    await controller.click('form[action$="/auto-accept"] button');
    await expect.poll(() => controller.locator('form[action$="/auto-accept"]').first().innerText()).toContain('Turn off');
    // With second approval on, the rule proposes; the findings list shows what waits.
    await controller.goto(`${projectUrl}/discrepancies?pending=1`);
    await expect.poll(() => controller.locator('main').first().innerText()).toContain('Accepted risk: waiting for approval');
    await controller.goto(`${projectUrl}/reports`);
    await controller.click('text=Coverage across all projects');
    await expect.poll(async () => (await controller.locator('h1').first().innerText()).trim()).toBe('Chain coverage');
    await expect.poll(() => controller.locator('.flash').first().innerText()).toMatch(/Latest reconciliations, all projects: \d+ of \d+ links checked/);
  });

  it('an auditor reads the audit log with its chain checked, and cannot sign off', async () => {
    const auditor = (await person('auditor@e2e.test')).page;
    await auditor.goto(`${orgUrl}/audit`);
    await expect.poll(() => auditor.locator('.flash').first().innerText()).toContain('chained entries check out');
    await expect.poll(() => auditor.locator('table').first().innerText()).toContain('period.sign_off_approved');
    await auditor.goto(`${projectUrl}/close`);
    await expect.poll(() => auditor.locator('main').first().innerText()).toContain('Members, admins and owners can sign off a period');
    expect(await auditor.locator('form[action$="/close/sign-off"]').count()).toBe(0);
  });

  it('no page failed, logged an error or broke the content security policy', () => {
    expect(problems).toEqual([]);
    expect(refused).toEqual(['400 POST /o/:org/p/:project/discrepancies/:id/status', '400 POST /o/:org/p/:project/close/sign-off']);
  });
});
