/**
 * The 2026-12-10 review: amounts kept apart by confidence and direction on every page, the next step of a potential
 * finding, the provider picker on Integrations, a finding as ticket text, and the Stripe customer link.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
beforeAll(async () => { hub = await startHub(); }, 60_000);
/** The ID of the finding whose title follows it in a list page. */
const idBefore = (page: string, title: string) => [...page.slice(0, page.indexOf(title)).matchAll(/disc_[0-9a-f]{16}/g)].at(-1)![0];

/** A signed-in admin with the sample loaded: cus_bolt has 120.00 confirmed and 180.00 potential over-billing. */
async function withSample(email: string) {
  const b = await new hub.Browser().signIn(email);
  const org = await b.setUp('Review Co');
  await b.post(`${org.base}/sample`, {});
  return { b, org };
}

describe('amounts are never added across confidence or direction', () => {
  it('the customers page shows confirmed and potential apart, and invoiced minus expected', async () => {
    const { b, org } = await withSample('customers@review.test');
    const page = (await b.get(`${org.base}/customers`)).text;
    const bolt = text(page.slice(page.indexOf('cus_bolt'), page.indexOf('</tr>', page.indexOf('cus_bolt'))));
    expect(bolt).toContain('120.00'); // confirmed over-billed
    expect(bolt).toContain('180.00 over-billed'); // potential, in its own column, its direction in words
    expect(bolt).toContain('300.00 more'); // invoiced 409.00 against expected 109.00
    // No amount carries a sign: the direction is a word.
    expect(text(page)).not.toMatch(/[−+]\d/);
    expect(text(page)).toContain('Open issues are those for this period');
    // Columns sit under group headings.
    expect(page).toContain('<th colspan="4" scope="colgroup">Open issues</th>');
  });

  it('the customers page sorts and searches', async () => {
    const { b, org } = await withSample('sort@review.test');
    const byName = text((await b.get(`${org.base}/customers?sort=customer&dir=asc`)).text);
    expect(byName.indexOf('cus_acme')).toBeLessThan(byName.indexOf('cus_bolt'));
    expect(byName.indexOf('cus_bolt')).toBeLessThan(byName.indexOf('cus_cove'));
    const found = text((await b.get(`${org.base}/customers?q=cove`)).text);
    expect(found).toContain('cus_cove');
    expect(found).not.toContain('cus_bolt');
    expect(text((await b.get(`${org.base}/customers?q=nobody`)).text)).toContain('No customer matches');
    expect((await b.get(`${org.base}/customers?sort=%3Cscript%3E&dir=sideways`)).res.status).toBe(200);
  });

  it('the close page ages not billed and over-billed in separate columns', async () => {
    const { b, org } = await withSample('close@review.test');
    const page = (await b.get(`${org.base}/close`)).text;
    const ageing = text(page.slice(page.indexOf('Open issues by age'), page.indexOf('</table>', page.indexOf('Open issues by age'))));
    expect(ageing).toContain('Confirmed, not billed Confirmed, over-billed');
    expect(ageing).toContain('Up to 7 days 4 300.00 USD 120.00 USD');
    expect(ageing).not.toContain('420.00');
  });

  it('the overview names potential over-billing, apart from the confirmed amount', async () => {
    const { b, org } = await withSample('overview@review.test');
    const page = text((await b.get(org.base)).text);
    expect(page).toMatch(/Potential 180\.00 USD over-billed Not yet confirmed: never added to the confirmed amounts\./);
  });
});

describe('a potential finding', () => {
  it('is confirmed with the provider before anyone is credited', async () => {
    const { b, org } = await withSample('potential@review.test');
    const page = text((await b.get(org.base)).text);
    const row = page.slice(page.indexOf('Event retry-9f2c'), page.indexOf('Status:', page.indexOf('Event retry-9f2c')));
    expect(row).toContain('Confirm with the provider');
    expect(row).not.toContain('Credit the customer');
  });
});

describe('the integrations page', () => {
  it('writes the steps for the provider picked, Stripe by default', async () => {
    const { b, org } = await withSample('connect@review.test');
    const stripe = text((await b.get(`${org.base}/connect`)).text);
    expect(stripe).toContain('STRIPE_SECRET_KEY: ${{ secrets.STRIPE_READ_ONLY_KEY }}');
    expect(stripe).toContain('npx kirbege import --from stripe');
    const lago = text((await b.get(`${org.base}/connect?provider=lago`)).text);
    expect(lago).toContain('usage: lago');
    expect(lago).toContain('lago: { billableMetric: your_code }');
    expect(lago).toContain('LAGO_API_KEY: ${{ secrets.LAGO_API_KEY }}');
    expect(lago).not.toContain('STRIPE_SECRET_KEY');
    expect([stripe, lago].every((t) => t.includes(' failOn: confirmed upload:'))).toBe(true);
    // Nothing read from Orb is confirmed yet: a job set to fail on that would stay green.
    expect(text((await b.get(`${org.base}/connect?provider=orb`)).text)).toContain('failOn: potential # nothing read from Orb is confirmed yet upload:');
    expect(text((await b.get(`${org.base}/connect?provider=chargebee`)).text)).toContain('CHARGEBEE_SITE');
    // Anything else falls back to Stripe, a provider no longer read among them.
    expect(text((await b.get(`${org.base}/connect?provider=threescale`)).text)).toContain('usage: stripe');
    expect(text((await b.get(`${org.base}/connect?provider=__proto__`)).text)).toContain('usage: stripe');
  });
});

describe('a finding page', () => {
  it('offers the finding as ticket text, with its confidence and a link back', async () => {
    const { b, org } = await withSample('ticket@review.test');
    const list = (await b.get(`${org.base}/discrepancies?active=1`)).text;
    const id = idBefore(list, 'Event retry-9f2c');
    const page = (await b.get(`${org.base}/discrepancies/${id}`)).text;
    const ticket = page.slice(page.indexOf('<textarea id="ticket"'), page.indexOf('</textarea>', page.indexOf('<textarea id="ticket"')));
    expect(ticket).toContain('potential (not yet confirmed: check with the provider first)');
    expect(ticket).toContain('Next step: Confirm with the provider');
    expect(ticket).toContain(`/discrepancies/${id}`);
    expect(ticket).toMatch(/^<textarea id="ticket"[^>]*readonly/);
  });

  it('says how sure it is once', async () => {
    const { b, org } = await withSample('once@review.test');
    const list = (await b.get(`${org.base}/discrepancies?active=1`)).text;
    const id = idBefore(list, 'Event evt_3 was never sent');
    const page = text((await b.get(`${org.base}/discrepancies/${id}`)).text);
    expect(page.split('proves this difference').length - 1).toBe(1);
  });
});

describe('the Stripe customer link', () => {
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const report = (discs: Record<string, unknown>[]) => ({
    version: 1, generatedAt: '2026-02-02T00:00:00Z', period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: { usage: 'ledger.csv', billed: 'Stripe meter mtr_1' },
    summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '1', billedUnits: '1', discrepancies: discs.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
    customers: [], discrepancies: discs, warnings: [], notChecked: [],
  });
  const disc = (id: string, confidence: string, mode: 'test' | '') => ({
    id, category: 'wrong_price', confidence, severity: 'high', customer: 'cus_Q1abc', period,
    title: 'The invoice charges a different price', expected: '100', actual: '200', measure: 'amount_minor',
    impact: { amountMinor: -100, amount: '-1.00', currency: 'usd', direction: 'over_billed', method: 'm' },
    evidence: [{ kind: 'invoice', ref: 'in_1Abc', detail: 'the invoice', url: `https://dashboard.stripe.com/${mode ? `${mode}/` : ''}invoices/in_1Abc` }],
    detectedAt: '2026-02-02T00:00:00Z', status: 'open',
    recovery: { action: 'credit', text: 'Credit 1.00 USD to cus_Q1abc.' },
  });

  it('links a confirmed credit to the customer in the mode the run read, and a potential one not at all', async () => {
    const b = await new hub.Browser().signIn('link@review.test');
    const org = await b.setUp('Link Co');
    const res = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` },
      body: JSON.stringify(report([disc('disc_00000000000000a1', 'confirmed', 'test'), disc('disc_00000000000000a2', 'potential', 'test')])) });
    expect(res.status).toBeLessThan(300);
    const confirmed = (await b.get(`${org.base}/discrepancies/disc_00000000000000a1`)).text;
    expect(confirmed).toContain('href="https://dashboard.stripe.com/test/customers/cus_Q1abc"');
    expect(text(confirmed)).toContain('in the Stripe Dashboard to issue the credit');
    const potential = (await b.get(`${org.base}/discrepancies/disc_00000000000000a2`)).text;
    expect(potential).not.toContain('dashboard.stripe.com/test/customers/');
  });
});
