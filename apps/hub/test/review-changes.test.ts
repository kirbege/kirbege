/**
 * The design review's changes (2026-12-11): one word for an issue and for a reconciliation,
 * directions in words and never a sign, periods by name, the overview's share of invoiced and what changed since the
 * reconciliation before, Settings as one page per subject, and a menu on narrow screens.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { amountIn, period, versusExpected } from '../src/views/parts.js';
import { SETTINGS_SECTIONS } from '../src/views/settings.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
beforeAll(async () => { hub = await startHub(); }, 60_000);

const upload = (token: string, body: unknown) => hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}` } });
const january = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const report = (discs: Record<string, unknown>[], generatedAt = '2026-02-02T00:00:00Z') => ({
  version: 1, generatedAt, period: january, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: { usage: 'ledger.csv', billed: 'Stripe meter mtr_1' },
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '1', billedUnits: '1', discrepancies: discs.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: [], discrepancies: discs, warnings: [], notChecked: [],
});
const disc = (n: number) => ({
  id: `disc_${String(n).padStart(16, '0')}`, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: `cus_${n}`, period: january,
  title: `Event e${n} was never sent to the provider`, expected: '10', actual: '0', measure: 'units', units: '10',
  impact: { amountMinor: n * 100, amount: `${n}.00`, currency: 'usd', direction: 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
});

describe('periods and amounts in words', () => {
  it('names a calendar month, a run of months, and anything else by its days', () => {
    expect(period('2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')).toBe('January 2026');
    expect(period('2025-12-01T00:00:00Z', '2026-01-01T00:00:00Z')).toBe('December 2025');
    expect(period('2026-01-01T00:00:00Z', '2026-04-01T00:00:00Z')).toBe('January – March 2026');
    expect(period('2025-11-01T00:00:00Z', '2026-02-01T00:00:00Z')).toBe('November 2025 – January 2026');
    expect(period('2026-01-15T00:00:00Z', '2026-02-15T00:00:00Z')).toBe('15 Jan → 15 Feb 2026');
    expect(period('2025-12-20T00:00:00Z', '2026-01-20T00:00:00Z')).toBe('20 Dec 2025 → 20 Jan 2026');
    // A period that starts on the first but not at midnight UTC is not a calendar month.
    expect(period('2026-01-01T08:00:00Z', '2026-02-01T08:00:00Z')).not.toBe('January 2026');
    expect(period('not a date', 'nor this')).toBe('not a date → nor this');
  });

  it('says less or more, and never writes a sign', () => {
    expect(text(versusExpected(-20_000, 2, 'usd').value)).toBe(' 200.00 USD less ');
    expect(text(versusExpected(30_000, 2, 'usd').value)).toBe(' 300.00 USD more ');
    expect(versusExpected(-1, 2, null).value).toContain('class="under"');
    expect(versusExpected(1, 2, null).value).toContain('class="over"');
    expect(text(versusExpected(0, 2, 'usd').value)).toBe(' none ');
    // Under a heading that states the direction, the amount alone; nothing where there is none.
    const cell = amountIn(-12_000, 'over', 2, null);
    expect(typeof cell === 'string' ? cell : text(cell.value)).toBe(' 120.00 ');
    expect(amountIn(0, 'under', 2, null)).toBe('');
  });
});

describe('the overview', () => {
  it('shows what was found as a share of what was invoiced, and steps the empty figures back', async () => {
    const b = await new hub.Browser().signIn('share@changes.test');
    const org = await b.setUp('Share Co');
    await b.post(`${org.base}/sample`, {});
    const html = (await b.get(org.base)).text;
    const page = text(html);
    // The close page's figure for the latest period: 300.00 confirmed not billed against 567.00 invoiced.
    expect(page).toMatch(/Not billed, share of invoiced 52\.91% January 2026: 300\.00 USD confirmed not billed was found, against 567\.00 USD invoiced\./);
    expect(text((await b.get(`${org.base}/close`)).text)).toContain('52.91% of invoiced');
    expect(page).toMatch(/Fixable before invoice close None /);
    expect(page).toMatch(/Recovered None yet /);
    expect(html.match(/class="figure zero"/g)).toHaveLength(2);
    // Confirmed and potential stay apart, each direction in words.
    expect(page).toMatch(/Confirmed, not billed 300\.00 USD /);
    expect(page).toMatch(/Confirmed, over-billed 120\.00 USD /);
    expect(page).toMatch(/Potential 180\.00 USD over-billed /);
    expect(page).not.toMatch(/[−+]\d/);
    // The first reconciliation has nothing before it to compare with.
    expect(page).not.toContain('Since the reconciliation before it');
  });

  it('says the share is not known when the reconciliation read no invoices', async () => {
    const b = await new hub.Browser().signIn('noinvoices@changes.test');
    const org = await b.setUp('No Invoices Co');
    expect((await upload(org.token, report([disc(1)]))).status).toBe(201);
    const page = text((await b.get(org.base)).text);
    expect(page).toMatch(/Not billed, share of invoiced Not known The reconciliation for January 2026 did not read invoices/);
    expect(page).not.toMatch(/share of invoiced \d/);
  });

  it('says what changed since the reconciliation before the latest', async () => {
    const b = await new hub.Browser().signIn('since@changes.test');
    const org = await b.setUp('Since Co');
    expect((await upload(org.token, report([disc(1), disc(2)]))).status).toBe(201);
    expect((await upload(org.token, report([disc(2), disc(3)], '2026-02-03T00:00:00Z'))).status).toBe(201);
    const page = text((await b.get(org.base)).text);
    expect(page).toMatch(/Since the reconciliation before it \([^)]+\): 1 new issue , 1 no longer detected\./);
    // A job that uploads two periods in turn (the closing one, then the current one): the upload before the latest is
    // then of the other period, and what the latest no longer finds is still counted.
    const february = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    expect((await upload(org.token, { ...report([], '2026-02-04T00:00:00Z'), period: february })).status).toBe(201);
    expect((await upload(org.token, report([disc(3)], '2026-02-05T00:00:00Z'))).status).toBe(201);
    expect(text((await b.get(org.base)).text)).toMatch(/Since the reconciliation before it \([^)]+\): 0 new issues , 1 no longer detected\./);
    // Another organization's overview says nothing of it.
    const other = await new hub.Browser().signIn('since-other@changes.test');
    const theirs = await other.setUp('Since Other Co');
    expect((await upload(theirs.token, report([disc(9)]))).status).toBe(201);
    expect(text((await other.get(theirs.base)).text)).not.toContain('Since the reconciliation before it');
  });
});

describe('one word for each thing', () => {
  it('pages say issue and reconciliation, not finding, discrepancy or run', async () => {
    const b = await new hub.Browser().signIn('words@changes.test');
    const org = await b.setUp('Words Co');
    await b.post(`${org.base}/sample`, {});
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from runs'));
    const pages = [org.base, `${org.base}/discrepancies?active=1`, `${org.base}/discrepancies?active=1&view=causes`, `${org.base}/discrepancies/${d!.id}`, `${org.base}/customers`, `${org.base}/customers/cus_acme`,
      `${org.base}/runs`, `${org.base}/runs/${run!.id}`, `${org.base}/close`, `${org.base}/reports`, `/o/${org.orgId}/coverage`, ...Object.values(SETTINGS_SECTIONS).map((s) => `/o/${org.orgId}/settings${s.path}`)];
    for (const path of pages) {
      const res = await b.get(path);
      expect(res.res.status, path).toBe(200);
      // What a person reads: the page without code samples, the ticket text (which quotes the report) and addresses.
      const read = text(res.text.replace(/<(pre|code|textarea|details class="tech[^"]*")[\s\S]*?<\/(pre|code|textarea|details)>/g, ' '));
      expect(read, path).not.toMatch(/\b(findings?|discrepanc(y|ies))\b/i);
      expect(read, path).not.toMatch(/\b(a|the|each|latest|last|failed|this|no|every) runs?\b/i);
    }
  });

  it('the reconciliation page names what was read, not the report\'s field names', async () => {
    const b = await new hub.Browser().signIn('fields@changes.test');
    const org = await b.setUp('Fields Co');
    await b.post(`${org.base}/sample`, {});
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from runs'));
    const html = (await b.get(`${org.base}/runs/${run!.id}`)).text;
    for (const label of ['Your usage records', 'Counted by the provider', 'Sent to the provider', 'Invoices', 'Usage compared']) expect(html).toContain(`<dt>${label}</dt>`);
    for (const raw of ['usage', 'billed', 'submitted', 'Ledger', 'Findings']) expect(html).not.toContain(`<dt>${raw}</dt>`);
    expect(text(html)).toContain('Reconciliation for January 2026');
    expect(text(html)).toMatch(/Confirmed 300\.00 USD not billed · 120\.00 USD over-billed/);
  });
});

describe('Settings, one page per subject', () => {
  it('each page holds its own subject, and a form returns to the page it is on', async () => {
    const owner = await new hub.Browser().signIn('owner@settings-pages.test');
    const org = await owner.setUp('Pages Co');
    const s = `/o/${org.orgId}/settings`;
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const has: Record<string, string[]> = {
      '': ['id="plan-h"', 'id="projects-h"', 'id="security"'],
      '/members': ['id="members-h"', 'id="owner-h"', 'id="memail"'],
      '/access': ['id="tokens"', 'id="ci-rules"'],
      '/alerts': ['id="my-alerts-h"', 'id="slack-h"', 'id="schedule-h"', 'id="unusual-h"'],
      '/rules': ['id="second-h"', 'id="materiality-h"'],
      '/data': ['id="retention-h"', 'id="export-h"', 'id="delete-h"', 'id="audit-h"'],
    };
    const all = Object.values(has).flat();
    for (const [path, ids] of Object.entries(has)) {
      const page = (await owner.get(`${s}${path}`)).text;
      for (const id of ids) expect(page, `${path} ${id}`).toContain(id);
      for (const id of all.filter((x) => !ids.includes(x))) expect(page, `${path} without ${id}`).not.toContain(id);
      // The tabs, with this page marked as the current one.
      expect(page).toContain(`<a href="${s}${path}" aria-current="page">`);
      expect(page.match(/aria-current="page">(Organization|Members|API access|Alerts|Review rules|Data)</g), path).toHaveLength(1);
    }
    const back = async (action: string, body: Record<string, string>) => (await owner.post(`${s}/${action}`, body)).res.headers.get('location');
    expect(await back('retention', { days: '400' })).toBe(`${s}/data`);
    expect(await back('second-approval', { on: '1' })).toBe(`${s}/rules`);
    expect(await back(`projects/${p!.id}/materiality`, { amount: '25' })).toBe(`${s}/rules`);
    expect(await back(`projects/${p!.id}/schedule`, { hours: '24' })).toBe(`${s}/alerts`);
    expect(await back(`projects/${p!.id}/anomaly-thresholds`, { drop_pct: '40', spike: '4' })).toBe(`${s}/alerts`);
    expect(await back('alert-rule', { min_amount: '50', min_confidence: 'confirmed' })).toBe(`${s}/alerts`);
    expect(await back('members', { email: 'viewer@settings-pages.test', role: 'viewer' })).toBe(`${s}/members`);
    const [me] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ user_id: string }>("select m.user_id from memberships m join users u on u.id = m.user_id where u.email = 'owner@settings-pages.test'"));
    // A member's own alert switch is on Alerts; roles are on Members.
    expect(await back(`members/${me!.user_id}`, { alerts: 'off' })).toBe(`${s}/alerts`);
    const created = await owner.post(`${s}/tokens`, { name: 'CI', project: p!.id });
    expect(created.text).toContain('Copy this token now');
    expect(created.text).toContain(`<a href="${s}/access" aria-current="page">`);
    expect(await back('ci-rules', { provider: 'github', repository: 'acme/billing', ref: 'main', project: p!.id, scope: 'write' })).toBe(`${s}/access#ci-rules`);
    // What was saved shows on the page it belongs to.
    expect((await owner.get(`${s}/rules`)).text).toContain('value="25.00"');
    expect((await owner.get(`${s}/alerts`)).text).toContain('value="24"');
  });

  it('a viewer reads every page and changes nothing; the scan tab shows only where the hub offers the scan', async () => {
    const owner = await new hub.Browser().signIn('owner2@settings-pages.test');
    const org = await owner.setUp('Viewer Pages Co');
    const s = `/o/${org.orgId}/settings`;
    await owner.post(`${s}/members`, { email: 'reader@settings-pages.test', role: 'viewer' });
    const viewer = await new hub.Browser().signIn('reader@settings-pages.test');
    for (const section of Object.values(SETTINGS_SECTIONS)) {
      const page = await viewer.get(`${s}${section.path}`);
      expect(page.res.status, section.path).toBe(200);
      // No form but the viewer's own alert switches and rule, and signing out.
      const forms = [...page.text.matchAll(/<form method="post" action="([^"]+)"/g)].map((m) => m[1]!).filter((a) => !a.startsWith('/logout'));
      expect(forms.every((a) => /\/settings\/(members\/[0-9a-f-]{36}|alert-rule)$/.test(a)), `${section.path}: ${forms.join(' ')}`).toBe(true);
    }
    expect((await viewer.post(`${s}/second-approval`, { on: '1' })).res.status).toBe(403);
    // This hub runs without the hosted scan: no tab, and the page says why it is empty.
    expect((await owner.get(s)).text).not.toContain(`href="${s}/scan"`);
    expect(text((await owner.get(`${s}/scan`)).text)).toContain('The hosted Stripe scan is not turned on for this hub.');
  });
});

describe('the page shell', () => {
  it('carries a menu for narrow screens that needs no script, and the account page has a way back', async () => {
    const b = await new hub.Browser().signIn('shell@changes.test');
    const org = await b.setUp('Shell Co');
    const page = (await b.get(org.base)).text;
    expect(page).toContain('<button type="button" class="menu-btn" popovertarget="menu">');
    expect(page).toMatch(/<div class="menu" id="menu" popover>[\s\S]*<nav class="main" aria-label="Main">[\s\S]*<form class="who"[\s\S]*<\/div>\s*<\/header>/);
    expect(page).toContain('popovertargetaction="hide"');
    expect(page).not.toMatch(/<script(?![^>]*src="\/static\/passkey\.js")/);
    const account = (await b.get('/account')).text;
    expect(account).toMatch(/<nav class="trail" aria-label="Breadcrumb"><ol><li><a href="\/">Workspace<\/a><\/li><li><span aria-current="page">Your account<\/span><\/li><\/ol><\/nav>/);
    // The breadcrumb's first step leads back into the workspace.
    const home = await b.get('/');
    expect(home.res.status).toBe(303);
    expect(home.res.headers.get('location')).toMatch(new RegExp(`^/o/${org.orgId}`));
  });

  it('an issue page marks the decision so a narrow screen can place it under the recommended action; the list has a bar for several', async () => {
    const b = await new hub.Browser().signIn('issue@changes.test');
    const org = await b.setUp('Issue Co');
    await b.post(`${org.base}/sample`, {});
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const issue = (await b.get(`${org.base}/discrepancies/${d!.id}`)).text;
    expect(issue.indexOf('<section class="what"')).toBeLessThan(issue.indexOf('<section class="next"'));
    expect(issue).toContain('<section class="panel decide" aria-labelledby="decide-h">');
    const list = (await b.get(`${org.base}/discrepancies?active=1`)).text;
    expect(list).toMatch(/<div class="bulk-bar" role="group" aria-labelledby="bulk-h">\s*<b id="bulk-h">Decide for the selected issues<\/b>/);
    // The bar and the ticks are one form, so "Apply to selected" sends the ticked issues.
    const form = list.slice(list.indexOf('discrepancies/bulk"'), list.indexOf('</form>', list.indexOf('class="bulk-bar"')));
    expect(form).toContain('<td class="pick">');
    expect(form).toContain('class="bulk-bar"');
    // A viewer can decide nothing, so sees no bar.
    await b.post(`/o/${org.orgId}/settings/members`, { email: 'reader@changes.test', role: 'viewer' });
    const viewer = await new hub.Browser().signIn('reader@changes.test');
    expect((await viewer.get(`${org.base}/discrepancies?active=1`)).text).not.toContain('bulk-bar');
  });
});
