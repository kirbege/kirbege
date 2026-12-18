/**
 * "Stripe doesn't bill for usage recorded during the trial period", though the meter counts it, and a trial is invoiced
 * "with an amount of 0" (docs.stripe.com/billing/subscriptions/trials/free-trials, read 2026-12-16). Up to the 2026-12-16
 * review both a scan and assure called what a customer used in a free trial a confirmed loss. Shaped from Stripe's
 * documentation; a trial was not run in test mode.
 */
import { describe, expect, it } from 'vitest';
import { fetchStripeInvoices, formatScan, scanStripe, StripeClient, type FetchLike, scanToReports } from '../src/index.js';
import { KEY } from './fake-catalog.js';

const at = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;
const [DEC, JAN, MID, FEB] = [at('2025-12-18'), at('2026-01-01'), at('2026-01-15'), at('2026-02-01')];
const line = (id: string, price: string, quantity: number, amount: number, from: number, to: number) => ({ id, amount, quantity, period: { start: from, end: to }, pricing: { price_details: { price } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } });
const inv = (lines: object[], created = FEB + 3600) => ({ id: 'in_1', customer: 'acme', currency: 'usd', status: 'paid', created, period_start: JAN, period_end: FEB, total: 0, status_transitions: { finalized_at: created }, lines: { data: lines, has_more: false } });
type Trial = { trial_start: number; trial_end: number } | { trial_start: null; trial_end: null } | 'refused';
const NONE = { trial_start: null, trial_end: null };

function client(invoices: object[], trial: Trial, counted = 1000) {
  const paths: string[] = [];
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    paths.push(u.pathname);
    const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
    if (u.pathname === '/v1/invoices') return reply({ data: invoices, has_more: false });
    if (u.pathname === '/v1/invoices/in_1') {
      // The subscription comes with the invoice, and only when asked for.
      expect(u.searchParams.get('expand[0]')).toBe('parent.subscription_details.subscription');
      return trial === 'refused' ? reply({ error: { type: 'invalid_request_error', message: 'The provided key does not have the required permissions' } }, 403) : reply({ id: 'in_1', parent: { subscription_details: { subscription: { id: 'sub_1', ...trial } } } });
    }
    if (u.pathname.startsWith('/v1/prices/')) return reply({ id: u.pathname.split('/').at(-1), active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '10', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
    if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: counted }], has_more: false });
    return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  };
  return { stripe: new StripeClient(KEY, { fetch }), paths, fetch };
}

describe('scan: a line of a free trial', () => {
  const scan = async (trial: Trial, units = 0, amount = 0) => {
    const c = client([inv([line('il_1', 'price_u', units, amount, JAN, FEB)])], trial);
    return { r: await scanStripe(c.stripe, { now: new Date('2026-02-10T00:00:00Z') }), paths: c.paths };
  };

  it('1,000 units counted in it and 0 billed are no finding: not compared, and said so', async () => {
    const { r } = await scan({ trial_start: JAN, trial_end: FEB });
    expect([r.findings, r.compared, r.notCompared]).toEqual([[], 0, 1]);
    expect(r.skipped.join('\n')).toContain('in a free trial (2026-01-01 to 2026-02-01), which Stripe does not bill');
    // Also where the line shows units it does not charge for.
    expect((await scan({ trial_start: JAN, trial_end: FEB }, 900)).r.findings).toEqual([]);
  });

  it('the same line with no trial, or one that was over, is 100.00: potential, for a line that charges nothing shows no coupon and no credit', async () => {
    for (const trial of [NONE, { trial_start: DEC, trial_end: JAN }]) {
      const { r } = await scan(trial);
      expect(r.findings.map((f) => [f.confidence, f.amountMinor, f.missing!.map((m) => m.fact)])).toEqual([['potential', 10000, ['discount', 'credit']]]);
      expect(r.findings[0]!.why).toContain('a discount or billing credit that would have covered this usage does not show');
      const [report] = scanToReports(r, '2026-02-10T00:00:00Z');
      expect(report!.discrepancies[0]).toMatchObject({ confidence: 'potential', notKnown: ['discount', 'credit'] });
    }
  });

  it('a key that may not read the subscription: potential, with the reason', async () => {
    const { r } = await scan('refused');
    expect(r.findings.map((f) => [f.confidence, f.amountMinor, f.missing!.map((m) => m.fact)])).toEqual([['potential', 10000, ['subscribed', 'discount', 'credit']]]);
    expect(scanToReports(r, '2026-02-10T00:00:00Z')[0]!.discrepancies[0]!.evidence.filter((e) => e.kind === 'not_known').map((e) => e.ref)).toEqual(['subscribed', 'discount', 'credit']);
    expect(r.findings[0]!.why).toContain('the key needs Read on Subscriptions');
    expect(formatScan(r)).toContain('potential: 100.00 USD');
  });

  it('a line that charges for its units is not looked up', async () => {
    const { r, paths } = await scan('refused', 900, 9000);
    expect(r.findings.map((f) => [f.confidence, f.amountMinor])).toEqual([['confirmed', 1000]]);
    expect(paths).not.toContain('/v1/invoices/in_1');
  });
});

describe('assure: invoices of a free trial', () => {
  const PERIOD = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const read = async (lines: object[], trial: Trial) => {
    const c = client([inv(lines)], trial);
    return { ...(await fetchStripeInvoices(c.stripe, ['acme'], PERIOD, [{ plan: 'pro', usagePrice: 'price_u', basePrice: 'price_b', charges: (q) => Number(q) > 500 }])), paths: c.paths };
  };
  const usage = (units: number, amount: number) => line('il_1', 'price_u', units, amount, JAN, FEB);

  it('are left out, with why, and the time that is billed', async () => {
    for (const l of [usage(0, 0), usage(1000, 0), line('il_b', 'price_b', 1, 0, JAN, FEB)]) {
      const r = await read([l], { trial_start: JAN, trial_end: MID });
      expect(r.invoices).toEqual([]);
      expect(r.heldBack.acme).toBe('they were in a free trial from 2026-01-01T00:00:00Z to 2026-01-15T00:00:00Z, and Stripe does not bill usage recorded in one');
      expect(r.subscribed).toEqual({ acme: [{ start: '2026-01-15T00:00:00.000Z', end: '2026-02-01T00:00:00.000Z' }] });
    }
    expect((await read([usage(0, 0)], { trial_start: DEC, trial_end: FEB })).subscribed).toEqual({ acme: [] });
  });

  it('no trial: compared as ever', async () => {
    for (const l of [usage(0, 0), usage(1000, 0)]) expect(await read([l], NONE)).toMatchObject({ heldBack: {}, invoices: [{ id: 'in_1' }] });
  });

  it('not known: units missing from the invoice prove nothing; a charge of 0 for units the plan charges for is left out', async () => {
    const none = await read([usage(0, 0)], 'refused');
    expect([none.invoices.length, none.heldBack.acme]).toEqual([1, 'invoice in_1 charges nothing for usage, and whether that is a free trial could not be read (the key needs Read on Subscriptions)']);
    expect((await read([usage(1000, 0)], 'refused')).invoices).toEqual([]);
  });

  it('another subscription than the line\'s says nothing about it', async () => {
    const r = await read([{ ...usage(0, 0), parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_2' } } }], { trial_start: JAN, trial_end: FEB });
    expect([r.invoices.length, r.heldBack.acme]).toEqual([1, expect.stringContaining('could not be read')]);
  });

  it('a charge needs no look at the subscription', async () => {
    const r = await read([usage(1000, 10000)], 'refused');
    expect([r.invoices.length, r.heldBack, r.paths.includes('/v1/invoices/in_1')]).toEqual([1, {}, false]);
  });

  it('units the plan gives free do: later ones past the allowance are the trial\'s too (2026-12-16 review)', async () => {
    expect((await read([usage(400, 0)], { trial_start: JAN, trial_end: FEB })).invoices).toEqual([]);
    expect(await read([usage(400, 0)], NONE)).toMatchObject({ heldBack: {}, invoices: [{ id: 'in_1' }] });
    // Not known: still compared, since the charge of 0 is right either way; units missing from it prove nothing.
    const unknown = await read([usage(400, 0)], 'refused');
    expect([unknown.invoices.length, unknown.heldBack.acme]).toEqual([1, expect.stringContaining('could not be read')]);
  });

  describe('on an older API version: the line and the invoice have `subscription`, and `parent` is empty', () => {
    const older = (units: number) => { const { pricing: _p, parent: _q, ...l } = usage(units, 0); return { ...l, price: { id: 'price_u' }, type: 'subscription', subscription: 'sub_1', parent: null }; };
    const readOlder = async (trial: object, answers: (where: string | null) => [status: number, body: object]) => {
      const asked: (string | null)[] = [];
      const base = client([inv([older(0)])], NONE);
      const fetch: FetchLike = async (url, init) => {
        const u = new URL(url);
        if (u.pathname !== '/v1/invoices/in_1') return base.fetch(url, init);
        const where = u.searchParams.get('expand[0]');
        asked.push(where);
        const [status, body] = where === 'subscription' ? [200, { id: 'in_1', parent: null, subscription: { id: 'sub_1', ...trial } }] : answers(where);
        return { status, text: async () => JSON.stringify(body) } as never;
      };
      return { ...(await fetchStripeInvoices(new StripeClient(KEY, { fetch }), ['acme'], PERIOD, [{ plan: 'pro', usagePrice: 'price_u', charges: (q) => Number(q) > 500 }])), asked };
    };
    const BOTH = ['parent.subscription_details.subscription', 'subscription'];

    it('the trial is read there: the invoice is left out, not 100.00 confirmed', async () => {
      for (const first of [[200, { id: 'in_1', parent: null, subscription: 'sub_1' }], [400, { error: { type: 'invalid_request_error', message: 'This property cannot be expanded (parent).' } }]] as [number, object][]) {
        const r = await readOlder({ trial_start: JAN, trial_end: FEB }, () => first);
        expect([r.invoices, r.subscribed, r.asked]).toEqual([[], { acme: [] }, BOTH]);
        const none = await readOlder(NONE, () => first);
        expect([none.invoices.map((i) => i.subscription), none.heldBack]).toEqual([['sub_1'], {}]);
      }
    });

    it('a key without the permission is not asked twice', async () => {
      const r = await readOlder({ trial_start: JAN, trial_end: FEB }, () => [403, { error: { message: 'no permission' } }]);
      expect([r.asked, r.heldBack.acme]).toEqual([BOTH.slice(0, 1), expect.stringContaining('could not be read')]);
    });
  });
});
