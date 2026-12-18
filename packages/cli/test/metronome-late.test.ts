/**
 * A Metronome run shaped like the sandbox check of 3 December 2026 (docs/metronome-verification.md): a November
 * event sent after November's invoice was finalized is counted by /v1/usage (200) and billed on no invoice
 * (November's stays at 0; December's draft holds only December's 50).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const CUST = '6410b767-5e62-43ff-b8aa-e5d2ca386f0e';
const METRIC = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
const PRODUCT = '0ddfb2f4-9c7d-403b-9051-3361ebe6bcf3';
const USD = { id: '2714e483-4ff1-48e4-9e25-ac732e8f24f2', name: 'USD (cents)' };
const invoice = (id: string, status: string, start: string, end: string, qty: number) => ({
  id, customer_id: CUST, status, type: 'USAGE', total: qty * 10, credit_type: USD, start_timestamp: start, end_timestamp: end,
  line_items: [{ name: 'API requests', type: 'usage', product_id: PRODUCT, quantity: qty, total: qty * 10, credit_type: USD }],
});

function sandbox(aggregation: { aggregation_type: string; aggregation_key: string | null }) {
  const calls: string[] = [];
  const fetch = async (url: string, init: { method: string }) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const body = (() => {
      if (u.pathname === '/v1/customers') return { data: u.searchParams.get('ingest_alias') === 'mt-acme' ? [{ id: CUST }] : [], next_page: null };
      if (u.pathname === `/v1/billable-metrics/${METRIC}`) return { data: { id: METRIC, name: 'mt-api-requests', ...aggregation } };
      if (u.pathname === '/v1/usage') return { data: [{ customer_id: CUST, billable_metric_id: METRIC, value: 200 }], next_page: null };
      if (u.pathname === `/v1/customers/${CUST}/invoices`) {
        return { data: [
          invoice('inv-nov', 'FINALIZED', '2026-11-01T00:00:00+00:00', '2026-12-01T00:00:00+00:00', 0),
          invoice('inv-dec', 'DRAFT', '2026-12-01T00:00:00+00:00', '2027-01-01T00:00:00+00:00', 50),
        ], next_page: null };
      }
      if (u.pathname === '/v2/contracts/list') return { data: [], next_page: null };
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => '{"message":"not found"}' } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetch };
}

async function run(aggregation: { aggregation_type: string; aggregation_key: string | null }, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-metronome-late-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nmt-late-nov,mt-acme,200,2026-11-10T12:00:00Z\n');
  writeFileSync(join(dir, 'sent.jsonl'), `${JSON.stringify({ provider: 'metronome', sentAt: '2026-12-03T03:51:00Z', body: [{ transaction_id: 'mt-late-nov', customer_id: 'mt-acme', event_type: 'api_requests', timestamp: '2026-11-10T12:00:00Z', properties: { value: 200 } }] })}\n`);
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: metronome }
plans:
  growth:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }
assure: { ledger: ledger.csv, period: 2026-11, recording: sent.jsonl, usage: metronome, invoices: metronome, failOn: never }
`);
  const { calls, fetch } = sandbox(aggregation);
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-12-03T04:00:00Z'), env: { METRONOME_API_TOKEN: 'tok_test_only' }, metronomeFetch: fetch };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--allow-live-read', '--json', ...extra], io);
  return { code, err, calls, report: JSON.parse(out) as { discrepancies: { confidence: string; cause: string; impact: { amountMinor: number }; evidence: { source: string; detail: string }[] }[]; warnings: string[] } };
}

describe('Metronome: late usage is counted and billed on no invoice', () => {
  it('reports the late event once, with the finalized invoice as evidence', async () => {
    const { code, report } = await run({ aggregation_type: 'sum', aggregation_key: 'value' });
    expect(code).toBe(0);
    expect(report.discrepancies).toHaveLength(1);
    expect(report.discrepancies[0]).toMatchObject({ confidence: 'potential', notKnown: ['discount', 'credit'], cause: 'late_not_invoiced', impact: { amountMinor: 2000 } }); // the invoice charges 0.00
    expect(report.discrepancies[0]!.evidence.map((e) => e.detail).join('\n')).toContain('the invoice bills 0 units; the provider counted 200');
  });

  it('reads the quantity property from the billable metric, so the sent event carries 200, not 1', async () => {
    const { report, calls } = await run({ aggregation_type: 'sum', aggregation_key: 'value' });
    expect(calls).toContain(`GET /v1/billable-metrics/${METRIC}`);
    expect(report.discrepancies[0]!.evidence.map((e) => e.detail).join('\n')).toContain('mt-acme: 200 at 2026-11-10T12:00:00Z → late');
    expect(report.warnings.join('\n')).not.toMatch(/counted as 1 each/);
  });

  it('a count metric keeps 1 per event; --quantity-property is not overridden', async () => {
    const count = await run({ aggregation_type: 'count', aggregation_key: null });
    expect(count.report.warnings.join('\n')).toMatch(/counted as 1 each/);
    const flag = await run({ aggregation_type: 'sum', aggregation_key: 'other' }, ['--quantity-property', 'value']);
    expect(flag.report.discrepancies[0]!.evidence.map((e) => e.detail).join('\n')).toContain('mt-acme: 200 at 2026-11-10T12:00:00Z → late');
  });

  it('leaves out invoices for later periods (December\'s draft is not part of November)', async () => {
    const { report } = await run({ aggregation_type: 'sum', aggregation_key: 'value' });
    expect(report.warnings.join('\n')).not.toContain('inv-dec');
  });

  it('only reads: every request is a GET or the usage query', async () => {
    const { calls } = await run({ aggregation_type: 'sum', aggregation_key: 'value' });
    expect(calls.every((c) => c.startsWith('GET ') || c === 'POST /v1/usage' || c === 'POST /v2/contracts/list')).toBe(true);
  });
});

describe('one flag for every provider', () => {
  it('--usage-from metronome --invoices-from metronome is the same run as the config\'s sources', async () => {
    const viaConfig = await run({ aggregation_type: 'sum', aggregation_key: 'value' });
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-usage-from-'));
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nmt-late-nov,mt-acme,200,2026-11-10T12:00:00Z\n');
    writeFileSync(join(dir, 'sent.jsonl'), `${JSON.stringify({ provider: 'metronome', sentAt: '2026-12-03T03:51:00Z', body: [{ transaction_id: 'mt-late-nov', customer_id: 'mt-acme', event_type: 'api_requests', timestamp: '2026-11-10T12:00:00Z', properties: { value: 200 } }] })}\n`);
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: metronome }
plans:
  growth:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }
assure: { ledger: ledger.csv, period: 2026-11, recording: sent.jsonl, failOn: never }
`);
    const { fetch } = sandbox({ aggregation_type: 'sum', aggregation_key: 'value' });
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2026-12-03T04:00:00Z'), env: { METRONOME_API_TOKEN: 'tok_test_only' }, metronomeFetch: fetch };
    expect(await main(['assure', '-c', join(dir, 'kirbege.yml'), '--usage-from', 'metronome', '--invoices-from', 'metronome', '--allow-live-read', '--json'], io)).toBe(0);
    const viaFlags = JSON.parse(out) as typeof viaConfig.report;
    expect(viaFlags.discrepancies.map((d) => [d.cause, d.impact.amountMinor])).toEqual(viaConfig.report.discrepancies.map((d) => [d.cause, d.impact.amountMinor]));
  });
});
