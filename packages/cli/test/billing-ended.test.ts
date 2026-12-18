/**
 * `assure` with Stripe usage and invoices for a subscription cancelled inside the period, shaped like the test-mode
 * run W6 of 14 December 2026 (docs/stripe-verification.md, "Billing window edges"): cancelled at once on 15 January,
 * one invoice for the 100 units before it, its line ending at 00:01; the meter counted 160 for January, 20 of them
 * after the line's end.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const unix = (iso: string) => Date.parse(iso) / 1000;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-billing-ended-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\ne1,cus_x,100,2027-01-05T12:00:00Z\ne2,cus_x,40,2027-01-12T12:00:00Z\ne3,cus_x,20,2027-01-16T12:00:00Z\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: units, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_a } }
assure: { ledger: ledger.csv, period: 2027-01, plan: a, usage: stripe, invoices: stripe, failOn: never }
`);
  return join(dir, 'kirbege.yml');
}

function fake(lineEnd: string) {
  const windows: string[] = [];
  const fetch = async (url: string) => {
    const u = new URL(url);
    const body = (() => {
      if (u.pathname === '/v1/prices/price_a') return { id: 'price_a', currency: 'usd', recurring: { usage_type: 'metered', meter: 'mtr_1', interval: 'month' } };
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') {
        const from = Number(u.searchParams.get('start_time'));
        windows.push(new Date(from * 1000).toISOString());
        return { data: [{ id: 's1', aggregated_value: from === unix('2027-01-01T00:00:00Z') ? 160 : 20 }], has_more: false };
      }
      if (u.pathname === '/v1/invoices') return { data: [{
        id: 'in_1', customer: 'cus_x', currency: 'usd', status: 'open', total: 1000, period_start: unix('2027-01-01T00:00:00Z'), period_end: unix('2027-01-15T00:00:00Z'),
        lines: { data: [{ id: 'il_1', amount: 1000, quantity: 100, period: { start: unix('2027-01-01T00:00:00Z'), end: unix(lineEnd) }, pricing: { price_details: { price: 'price_a' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } }], has_more: false },
      }], has_more: false };
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { windows, fetch };
}

async function run(f: ReturnType<typeof fake>) {
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2027-02-01T02:00:00Z'), env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch: f.fetch };
  const code = await main(['assure', '-c', setup(), '--json'], io);
  return { code, report: JSON.parse(out) as AssuranceReport };
}

describe('assure: a Stripe subscription cancelled inside the period', () => {
  it('reads the meter after the last line, confirms only the 40 units before the end, and leaves the 20 after it to investigate', async () => {
    const f = fake('2027-01-15T00:01:00Z');
    const r = await run(f);
    expect(r.code).toBe(0);
    expect(f.windows).toEqual(['2027-01-01T00:00:00.000Z', '2027-01-15T00:01:00.000Z']);
    expect(r.report.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([
      ['investigate', 'usage_after_billing_ended', 200],
      ['confirmed', 'invoice_quantity', 400],
    ]);
    expect(r.report.summary.confirmedUnderBilledMinor).toBe(400);
  });

  it('a line that runs to the period end is not read again', async () => {
    const f = fake('2027-02-01T00:00:00Z');
    await run(f);
    expect(f.windows).toEqual(['2027-01-01T00:00:00.000Z']);
  });
});

/**
 * The same cancellation where usage is split: by value (per-model pricing, a meter each) or by a price change inside
 * the period. Each value or part is read again on its own over what is left of it after the customer's last line.
 */
describe('assure: a cancelled subscription with the usage split by value or by price', () => {
  const JAN = '2027-01-01T00:00:00Z';
  const FEB = '2027-02-01T00:00:00Z';
  const END = '2027-01-15T00:01:00Z';
  type Row = { at: string; units: number; model?: string; meter: string };
  type Line = { price: string; units: number; start: string; end: string };

  /** Stripe with the given events on its meters and one invoice; each price bills the meter of its letter (price_a, mtr_a) unless `meterOf` says otherwise. */
  function stripe(rows: Row[], lines: Line[], meterOf: (price: string) => string = (p) => p.replace('price_', 'mtr_')) {
    const reads: string[] = [];
    const fetch = async (url: string) => {
      const u = new URL(url);
      const body = (() => {
        const price = /^\/v1\/prices\/(price_\w+)$/.exec(u.pathname)?.[1];
        if (price) return { id: price, currency: 'usd', recurring: { usage_type: 'metered', meter: meterOf(price), interval: 'month' } };
        const meter = /^\/v1\/billing\/meters\/(mtr_\w+)\/event_summaries$/.exec(u.pathname)?.[1];
        if (meter) {
          const [from, to] = [Number(u.searchParams.get('start_time')), Number(u.searchParams.get('end_time'))];
          reads.push(`${meter} ${new Date(from * 1000).toISOString().slice(0, 16)} ${new Date(to * 1000).toISOString().slice(0, 16)}`);
          const counted = rows.filter((r) => r.meter === meter && unix(r.at) >= from && unix(r.at) < to).reduce((n, r) => n + r.units, 0);
          return { data: [{ id: 's1', aggregated_value: counted }], has_more: false };
        }
        if (u.pathname === '/v1/invoices') return { data: [{
          id: 'in_1', customer: 'cus_x', currency: 'usd', status: 'open', total: lines.reduce((n, l) => n + l.units * 10, 0), period_start: unix(JAN), period_end: unix('2027-01-15T00:00:00Z'),
          lines: { data: lines.map((l, i) => ({ id: `il_${i + 1}`, amount: l.units * 10, quantity: l.units, period: { start: unix(l.start), end: unix(l.end) }, pricing: { price_details: { price: l.price } }, parent: { type: 'subscription_item_details', subscription_item_details: { subscription_item: `si_${i}` } } })), has_more: false },
        }], has_more: false };
        return undefined;
      })();
      return body === undefined ? { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } : { status: 200, text: async () => JSON.stringify(body) };
    };
    return { reads, fetch };
  }

  async function assure(rows: Row[], config: string, f: ReturnType<typeof stripe>) {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-billing-ended-'));
    writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp,model\n${rows.map((r, i) => `e${i},cus_x,${r.units},${r.at},${r.model ?? ''}`).join('\n')}\n`);
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: units, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_a } }
  b: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_b } }
${config}
`);
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2027-02-01T02:00:00Z'), env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch: f.fetch };
    await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], io);
    return JSON.parse(out) as AssuranceReport;
  }
  const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.dimension?.value, d.confidence, d.cause, d.impact.amountMinor]).sort();
  const assureLine = 'assure: { ledger: ledger.csv, period: 2027-01, usage: stripe, invoices: stripe, failOn: never';

  const models: Row[] = [
    { at: '2027-01-05T12:00:00Z', units: 100, model: 'small', meter: 'mtr_a' },
    { at: '2027-01-12T12:00:00Z', units: 40, model: 'small', meter: 'mtr_a' },
    { at: '2027-01-16T12:00:00Z', units: 20, model: 'small', meter: 'mtr_a' },
    { at: '2027-01-06T12:00:00Z', units: 50, model: 'large', meter: 'mtr_b' },
    { at: '2027-01-20T12:00:00Z', units: 10, model: 'large', meter: 'mtr_b' },
  ];
  const byModel = `dimension: { key: model, plans: { small: a, large: b } }\n${assureLine} }`;

  it('per-model pricing: each model claims only what it counted before the end', async () => {
    const f = stripe(models, [{ price: 'price_a', units: 100, start: JAN, end: END }, { price: 'price_b', units: 50, start: JAN, end: END }]);
    const r = await assure(models, byModel, f);
    expect(found(r)).toEqual([
      ['large', 'investigate', 'usage_after_billing_ended', 100],
      ['small', 'investigate', 'usage_after_billing_ended', 200],
      ['small', 'potential', 'invoice_quantity', 400],
    ]);
    expect([r.summary.confirmedUnderBilledMinor, r.summary.potentialUnderBilledMinor]).toEqual([0, 400]);
    expect(r.discrepancies.find((d) => d.cause === 'invoice_quantity')!.notKnown).toEqual(['pricing']);
    expect(f.reads).toEqual([
      'mtr_a 2027-01-01T00:00 2027-02-01T00:00', 'mtr_b 2027-01-01T00:00 2027-02-01T00:00',
      'mtr_a 2027-01-15T00:01 2027-02-01T00:00', 'mtr_b 2027-01-15T00:01 2027-02-01T00:00',
    ]);
  });

  it('per-model pricing: one model\'s line ending early is not a cancellation while another is billed to the period end', async () => {
    const f = stripe(models, [{ price: 'price_a', units: 100, start: JAN, end: END }, { price: 'price_b', units: 60, start: JAN, end: FEB }]);
    const r = await assure(models, byModel, f);
    expect(found(r)).toEqual([['small', 'potential', 'invoice_quantity', 600]]);
    expect(f.reads).toHaveLength(2);
  });

  const changes = (from: string) => `priceChanges: [{ from: "${from}", plan: b }]\n${assureLine}, plan: a }`;
  const one: Row[] = [
    { at: '2027-01-05T12:00:00Z', units: 60, meter: 'mtr_1' },
    { at: '2027-01-11T12:00:00Z', units: 40, meter: 'mtr_1' },
    { at: '2027-01-12T12:00:00Z', units: 40, meter: 'mtr_1' },
    { at: '2027-01-16T12:00:00Z', units: 20, meter: 'mtr_1' },
    { at: '2027-01-25T12:00:00Z', units: 5, meter: 'mtr_1' },
  ];

  it('cancelled after a price change: the part it ended in is compared up to the end', async () => {
    const CHANGE = '2027-01-10T00:00:00Z';
    const f = stripe(one, [{ price: 'price_a', units: 60, start: JAN, end: CHANGE }, { price: 'price_b', units: 40, start: CHANGE, end: END }], () => 'mtr_1');
    const r = await assure(one, changes(CHANGE), f);
    expect(found(r)).toEqual([
      [CHANGE, 'investigate', 'usage_after_billing_ended', 250],
      [CHANGE, 'potential', 'invoice_quantity', 400],
    ]);
    expect(f.reads).toEqual(['mtr_1 2027-01-01T00:00 2027-01-10T00:00', 'mtr_1 2027-01-10T00:00 2027-02-01T00:00', 'mtr_1 2027-01-15T00:01 2027-02-01T00:00']);
  });

  it('cancelled before a price change: everything in the later part came after the end, and none of it is claimed', async () => {
    const CHANGE = '2027-01-20T00:00:00Z';
    const f = stripe(one, [{ price: 'price_a', units: 100, start: JAN, end: END }], () => 'mtr_1');
    const r = await assure(one, changes(CHANGE), f);
    expect(found(r)).toEqual([
      [JAN, 'investigate', 'usage_after_billing_ended', 200],
      [JAN, 'potential', 'invoice_quantity', 400],
      [CHANGE, 'investigate', 'usage_after_billing_ended', 50],
    ]);
    expect(f.reads.slice(2)).toEqual(['mtr_1 2027-01-15T00:01 2027-01-20T00:00', 'mtr_1 2027-01-20T00:00 2027-02-01T00:00']);
    // Each finding says which stretch was counted: a part's own, not "to the period's end".
    const evidence = r.discrepancies.filter((d) => d.cause === 'usage_after_billing_ended').map((d) => d.evidence.find((e) => e.kind === 'provider_total')!.detail);
    expect(evidence.sort()).toEqual([
      'counted 20 units from 2027-01-15T00:01:00Z to 2027-01-20T00:00:00Z',
      `counted 5 units from ${CHANGE} to ${FEB}`,
    ]);
  });
});
