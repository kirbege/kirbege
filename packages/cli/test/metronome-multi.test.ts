/**
 * Several meters on Metronome, shaped like the sandbox check of 3 December 2026 (docs/metronome-verification.md):
 * API requests (metric REQ, sums `value`, 10¢) and output tokens (metric TOK, sums `tokens`, 0.2¢), one plan each,
 * `dimension: { key: event_name }`. One token event was never sent. December's invoice is a DRAFT; November's,
 * FINALIZED, ends where December starts and is not part of the run.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const CUST = '6410b767-5e62-43ff-b8aa-e5d2ca386f0e';
const REQ = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
const TOK = 'cde97f98-6d14-4b04-9f43-2e1d7890980e';
const P_REQ = '0ddfb2f4-9c7d-403b-9051-3361ebe6bcf3';
const P_TOK = 'f0a300c2-35b9-4a95-863a-9fb1e06bcc75';
const USD = { id: 'c', name: 'USD (cents)' };

function fake(contracts?: unknown[]) {
  const calls: string[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const body = (() => {
      if (u.pathname === '/v1/customers') return { data: [{ id: CUST }], next_page: null };
      if (u.pathname === `/v1/billable-metrics/${REQ}`) return { data: { id: REQ, aggregation_type: 'sum', aggregation_key: 'value', event_type_filter: { in_values: ['api_requests'] } } };
      if (u.pathname === `/v1/billable-metrics/${TOK}`) return { data: { id: TOK, aggregation_type: 'sum', aggregation_key: 'tokens', event_type_filter: { in_values: ['api_tokens'] } } };
      if (u.pathname === '/v1/usage') {
        const metric = (JSON.parse(init.body ?? '{}') as { billable_metrics?: { id: string }[] }).billable_metrics?.[0]?.id;
        return { data: [{ customer_id: CUST, billable_metric_id: metric, value: metric === TOK ? 5000 : 60 }], next_page: null };
      }
      if (u.pathname === `/v1/customers/${CUST}/invoices`) {
        return { data: [
          { id: 'inv-nov', customer_id: CUST, status: 'FINALIZED', type: 'USAGE', total: 0, credit_type: USD, start_timestamp: '2026-11-01T00:00:00+00:00', end_timestamp: '2026-12-01T00:00:00+00:00', line_items: [{ name: 'API requests', type: 'usage', product_id: P_REQ, quantity: 0, total: 0, credit_type: USD }] },
          { id: 'inv-dec', customer_id: CUST, status: 'DRAFT', type: 'USAGE', total: 1600, credit_type: USD, start_timestamp: '2026-12-01T00:00:00+00:00', end_timestamp: '2027-01-01T00:00:00+00:00', line_items: [
            { name: 'API requests', type: 'usage', product_id: P_REQ, quantity: 60, total: 600, credit_type: USD },
            { name: 'mt-output-tokens', type: 'usage', product_id: P_TOK, quantity: 5000, total: 1000, credit_type: USD },
          ] },
        ], next_page: null };
      }
      if (u.pathname === '/v2/contracts/list' && contracts) return { data: contracts, next_page: null };
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => '{"message":"not found"}' } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetch };
}

type MultiReport = { discrepancies: { confidence: string; cause: string; customer: string; dimension?: { value: string }; impact: { amountMinor: number | null }; recovery: { action: string } }[]; warnings: string[]; notChecked: string[]; close: { state: string } };

/** The run; `contracts` is what POST /v2/contracts/list answers (null: 404, as a token that may not read them). */
async function runMulti(contracts: unknown[] | null = []): Promise<{ code: number; r: MultiReport; err: string; calls: string[] }> {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-metronome-multi-'));
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,event_name,quantity,timestamp\nmt-dec,mt-acme,api_requests,50,2026-12-02T12:00:00Z\nmt-req-9,mt-acme,api_requests,10,2026-12-03T04:17:51Z\nmt-tok-1,mt-acme,api_tokens,5000,2026-12-03T04:16:51Z\nmt-tok-lost,mt-acme,api_tokens,1000,2026-12-02T09:00:00Z\n');
    writeFileSync(join(dir, 'sent.jsonl'), [
      { provider: 'metronome', sentAt: '2026-12-03T03:51:00Z', body: [{ transaction_id: 'mt-dec', customer_id: 'mt-acme', event_type: 'api_requests', timestamp: '2026-12-02T12:00:00Z', properties: { value: 50 } }] },
      { provider: 'metronome', sentAt: '2026-12-03T04:37:00Z', body: [{ transaction_id: 'mt-tok-1', customer_id: 'mt-acme', event_type: 'api_tokens', timestamp: '2026-12-03T04:16:51Z', properties: { tokens: 5000 } }, { transaction_id: 'mt-req-9', customer_id: 'mt-acme', event_type: 'api_requests', timestamp: '2026-12-03T04:17:51Z', properties: { value: 10 } }] },
    ].map((x) => JSON.stringify(x)).join('\n'));
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: metronome }
dimension: { key: event_name, plans: { api_requests: requests, api_tokens: tokens } }
plans:
  requests: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, metronome: { billableMetric: ${REQ}, product: ${P_REQ} } }
  tokens: { currency: usd, usage: { type: per_unit, unitPrice: "0.002" }, metronome: { billableMetric: ${TOK}, product: ${P_TOK} } }
assure: { ledger: ledger.csv, period: this-month, recording: sent.jsonl, usage: metronome, invoices: metronome, allowLiveRead: true, failOn: never }
`);
    const { calls, fetch } = fake(contracts ?? undefined);
    let out = '';
    let err = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-12-03T05:00:00Z'), env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: fetch };
    const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], io);
    return { code, r: (out ? JSON.parse(out) : {}) as MultiReport, err, calls };
}

describe('several meters on Metronome (dimension by event_name, one billable metric per plan)', () => {
  it('reads each metric, takes each event type\'s quantity from its own metric, and finds the lost token event fixable before the close', async () => {
    const { code, r, calls } = await runMulti();
    expect(code).toBe(0);
    expect(r.discrepancies).toEqual([expect.objectContaining({ confidence: 'potential', notKnown: ['pricing'], cause: 'never_sent', dimension: { key: 'event_name', value: 'api_tokens' }, impact: expect.objectContaining({ amountMinor: 200 }), recovery: expect.objectContaining({ action: 'resend' }) })]);
    expect(r.close.state).toBe('period_open'); // a DRAFT invoice is not a closed one
    expect(r.warnings.join('\n')).not.toMatch(/several plans|counted as 1 each|inv-nov/);
    expect(calls).toContain(`GET /v1/billable-metrics/${TOK}`);
    expect(calls.every((c) => c.startsWith('GET ') || c === 'POST /v1/usage' || c === 'POST /v2/contracts/list')).toBe(true);
  });

  // The run has no single plan, and the contracts call used to be answered 404 in this file: once Metronome answered
  // it, the run stopped with 'Unknown plan "undefined"'.
  it('runs when Metronome answers the contracts call, with or without contracts', async () => {
    for (const contracts of [[], [{ id: 'con-1', starting_at: '2026-01-01T00:00:00Z', ending_before: null, overrides: [], commits: [], credits: [] }]]) {
      const { code, r, err } = await runMulti(contracts);
      expect(err).not.toMatch(/Unknown plan/);
      expect(code).toBe(0);
      expect(r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['potential', 'never_sent', 200]]);
    }
  });

  it('contracts that could not be read leave the price unknown: the lost event is still found, with no amount', async () => {
    const { r } = await runMulti(null);
    expect(r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['potential', 'never_sent', null]]);
    expect(r.warnings.join('\n')).toMatch(/Metronome contracts could not be read for 1 customer \(mt-acme: /);
  });

  it('an override on one value\'s product leaves that customer\'s prices unknown: no amount priced with the plan', async () => {
    const override = { id: 'ov-1', created_at: '2026-01-02T00:00:00Z', starting_at: '2026-01-01T00:00:00Z', ending_before: null, product: { id: P_TOK }, type: 'MULTIPLIER', multiplier: 0.5 };
    const { code, r } = await runMulti([{ id: 'con-1', starting_at: '2026-01-01T00:00:00Z', ending_before: null, overrides: [override], commits: [], credits: [] }]);
    expect(code).toBe(0);
    expect(r.notChecked.join('\n')).toMatch(/Prices for 1 customer[\s\S]*override ov-1[\s\S]*dimension pricing/);
    // The event is still missing, but what it is worth is not the plan's to say.
    expect(r.discrepancies.map((d) => [d.cause, d.impact.amountMinor])).toEqual([['never_sent', null]]);
  });
});

// Two ingest aliases of one Metronome customer, both in the records (AI financial review, 2026-12-16): the customer's
// 150 units and its invoice were given to each of the two, as 50 and 100 units billed too much.
it('two of your IDs on one Metronome customer: neither is compared, and the run says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-metronome-shared-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\na,acme,100,2026-12-02T12:00:00Z\nb,acme-legacy,50,2026-12-02T13:00:00Z\nc,bolt,10,2026-12-02T13:00:00Z\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: metronome }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, metronome: { billableMetric: ${REQ}, product: ${P_REQ} } } }
assure: { ledger: ledger.csv, period: last-month, usage: metronome, invoices: metronome, allowLiveRead: true, failOn: never }
`);
  const BOLT = '7410b767-5e62-43ff-b8aa-e5d2ca386f0e';
  const units: Record<string, number> = { [CUST]: 150, [BOLT]: 10 };
  const metronomeFetch = async (url: string) => {
    const u = new URL(url);
    const id = /^\/v1\/customers\/([^/]+)\/invoices$/.exec(u.pathname)?.[1];
    const body = u.pathname === '/v1/customers' ? { data: [{ id: u.searchParams.get('ingest_alias') === 'bolt' ? BOLT : CUST }], next_page: null }
      : u.pathname === `/v1/billable-metrics/${REQ}` ? { data: { id: REQ, aggregation_type: 'sum', aggregation_key: 'value', event_type_filter: { in_values: ['api_requests'] } } }
        : u.pathname === '/v1/usage' ? { data: Object.entries(units).map(([customer_id, value]) => ({ customer_id, billable_metric_id: REQ, value })), next_page: null }
          : u.pathname === '/v2/contracts/list' ? { data: [], next_page: null }
            : id ? { data: [{ id: `inv-${id.slice(0, 4)}`, customer_id: id, status: 'FINALIZED', type: 'USAGE', total: units[id]! * 10, credit_type: USD, start_timestamp: '2026-12-01T00:00:00Z', end_timestamp: '2027-01-01T00:00:00Z', line_items: [{ name: 'API requests', type: 'usage', product_id: P_REQ, quantity: units[id]!, total: units[id]! * 10, credit_type: USD }] }], next_page: null } : undefined;
    return body === undefined ? { status: 404, text: async () => '{}' } : { status: 200, text: async () => JSON.stringify(body) };
  };
  let out = '';
  let err = '';
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2027-01-03T05:00:00Z'), env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch });
  expect([code, err.includes('Error')]).toEqual([0, false]);
  const r = JSON.parse(out) as MultiReport;
  // Nothing said about money lost or billed twice: each is listed as not compared, to investigate.
  expect(r.discrepancies.map((d) => [d.customer, d.confidence, d.cause])).toEqual([['acme', 'investigate', 'provider_unread'], ['acme-legacy', 'investigate', 'provider_unread']]);
  expect(r.warnings.join('\n')).toContain(`acme, acme-legacy are one Metronome customer (${CUST})`);
  expect(r.notChecked.join('\n')).toContain('is the same Metronome customer, which is counted and invoiced as one');
});
