/**
 * The redesigned workspace (2026-12): what each page tells a person, from real data only.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
beforeAll(async () => { hub = await startHub(); }, 60_000);

const upload = (token: string, body: unknown) => hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}` } });
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const report = (discs: Record<string, unknown>[]) => ({
  version: 1, generatedAt: '2026-02-02T00:00:00Z', period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: { usage: 'ledger.csv', billed: 'Stripe meter mtr_1' },
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '1', billedUnits: '1', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: [], discrepancies: discs, warnings: [], notChecked: [],
});
const disc = (n: number, over: Record<string, unknown> = {}) => ({
  id: `disc_${String(n).padStart(16, '0')}`, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: `cus_${n}`, period,
  title: `Event e${n} was never sent to the provider`, expected: '10', actual: '0', measure: 'units', units: '10',
  impact: { amountMinor: n * 100, amount: `${n}.00`, currency: 'usd', direction: 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open', ...over,
});

describe('a new project', () => {
  it('shows its set-up steps, checked off from what it has, and says nothing is connected', async () => {
    const b = await new hub.Browser().signIn('new@redesign.test');
    const org = await b.setUp('New Co');
    // setUp creates an upload token: step 1 is done, the first run is next.
    const page = text((await b.get(org.base)).text);
    expect(page).toContain('Set up revenue assurance');
    expect(page).toContain('Connected, waiting for the first reconciliation.');
    expect(page).toMatch(/Connect your billing provider \(done\)/);
    expect(page).toMatch(/Run the first reconciliation \(next\)/);
    expect((await b.get(`${org.base}/reports`)).text).toContain('Reports fill in once the first reconciliation is uploaded');
  });
});

describe('the overview', () => {
  it('says billing is accounted for after a clean reconciliation, not that nothing ran', async () => {
    const b = await new hub.Browser().signIn('clean@redesign.test');
    const org = await b.setUp('Clean Co');
    await upload(org.token, report([]));
    const page = text((await b.get(org.base)).text);
    expect(page).toContain('Billing is accounted for.');
    expect(page).toContain('Billing overview');
    expect((await b.get(`${org.base}/runs`)).text).toContain('No issues');
  });

  it('leads with a failed run, on the overview, in the navigation and on Integrations', async () => {
    const b = await new hub.Browser().signIn('fail@redesign.test');
    const org = await b.setUp('Fail Co');
    await upload(org.token, report([]));
    await hub.app.request('http://hub.test/api/v1/failures', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify({ message: 'HTTP 401 from Stripe (invalid API key)' }) });
    const overview = (await b.get(org.base)).text;
    expect(text(overview)).toContain('Data is not arriving: the last reconciliation failed');
    expect(overview).toContain('<span class="nav-note fail"><span class="sr">: </span>Failing</span>');
    const integrations = text((await b.get(`${org.base}/connect`)).text);
    expect(integrations).toContain('A source is failing.');
    expect(integrations).toContain('HTTP 401 from Stripe (invalid API key)');
  });

  it('lists what to act on first: a deadline before money, and says why and what to do', async () => {
    const b = await new hub.Browser().signIn('act@redesign.test');
    const org = await b.setUp('Act Co');
    const soon = new Date(Date.now() + 5 * 3600_000).toISOString();
    await upload(org.token, report([disc(9), disc(1, { recovery: { action: 'resend', text: 'Send it now', deadline: soon } })]));
    const page = (await b.get(org.base)).text;
    const first = page.indexOf('Event e1 was never sent');
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(page.indexOf('Event e9 was never sent'));
    expect(text(page)).toContain('Action required');
    expect(text(page)).toContain('1 issue can still be fixed before the invoice closes');
    expect(text(page)).toContain('Send the usage');
    // The navigation counts open issues and marks the urgent one.
    expect(page).toContain('class="nav-count urgent"');
  });
});

describe('the issue list', () => {
  let b: InstanceType<Awaited<ReturnType<typeof startHub>>['Browser']>;
  let base = '';
  beforeAll(async () => {
    b = await new hub.Browser().signIn('list@redesign.test');
    const org = await b.setUp('List Co');
    base = org.base;
    await upload(org.token, report(Array.from({ length: 60 }, (_, i) => disc(i + 1, i === 4 ? { customerName: 'Zebra Corp', confidence: 'potential' } : {}))));
  });

  it('searches by customer name, ID or description, and shows the search as a removable chip', async () => {
    const page = (await b.get(`${base}/discrepancies?active=1&q=zebra`)).text;
    expect(text(page)).toContain('Event e5 was never sent');
    expect(text(page)).not.toContain('Event e6 was never sent');
    expect(page).toContain('Search: zebra');
    // A literal % matches only a literal %.
    expect(text((await b.get(`${base}/discrepancies?active=1&q=%25`)).text)).toContain('No issues match');
  });

  it('sorts by a column and says so, and pages through the rest', async () => {
    const asc = (await b.get(`${base}/discrepancies?active=1&sort=impact&dir=asc`)).text;
    expect(asc).toContain('aria-sort="ascending"');
    expect(asc.indexOf('Event e1 was never sent')).toBeLessThan(asc.indexOf('Event e2 was never sent'));
    expect(text(asc)).toContain('Showing 1–50');
    expect(asc).toContain('Next page');
    const two = text((await b.get(`${base}/discrepancies?active=1&sort=impact&dir=asc&page=2`)).text);
    expect(two).toContain('Showing 51–60');
    expect(two).toContain('Event e60 was never sent');
    // The export is every match, whatever the page.
    expect((await b.get(`${base}/discrepancies.csv?active=1&page=2&preamble=0`)).text.trim().split('\n')).toHaveLength(61);
  });

  it('has views as tabs, with counts', async () => {
    const page = (await b.get(`${base}/discrepancies?active=1&path=investigate`)).text;
    expect(page).toMatch(/aria-current="page">Confirm first/);
    expect(text(page)).toContain('Event e5 was never sent');
    expect(text(page)).not.toContain('Event e7 was never sent');
    expect(page).toMatch(/Open <span class="tab-count">60<\/span>/);
  });

  it('an issue page explains it in plain words, with a breadcrumb and a recorded history', async () => {
    const page = (await b.get(`${base}/discrepancies/${disc(3).id}`)).text;
    expect(text(page)).toContain('Your application recorded usage for this customer that the billing provider did not count or bill.');
    expect(text(page)).toContain('Why it matters. Revenue you earned is not being collected.');
    expect(page).toContain('aria-label="Breadcrumb"');
    expect(text(page)).toContain('Found by a reconciliation');
    await b.post(`${base}/discrepancies/${disc(3).id}/status`, { status: 'investigating', note: 'looking' });
    expect(text((await b.get(`${base}/discrepancies/${disc(3).id}`)).text)).toContain('Status set to Investigating');
  });
});
