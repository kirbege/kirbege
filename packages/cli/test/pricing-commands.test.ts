/** `kirbege drift` and `kirbege import` for Metronome and Lago, with fakes shaped like the sandbox answers. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const RC = '0f059076-30d9-4baa-87d0-e92b8a6c7545';
const PROD = 'f1142a1e-d966-4f5e-96bd-aa817585d46a';
const BM = 'b79dbd80-8e12-44cb-a9bd-88337c523090';

function metronomeFake() {
  const calls: string[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method} ${path}`);
    const body = path === '/v1/contract-pricing/rate-cards/getRates'
      ? { data: [{ product_id: PROD, product_name: 'mt-tiered', rate: { rate_type: 'TIERED', tiers: [{ price: 0, size: 1000 }, { price: 20, size: 9000 }, { price: 10 }], credit_type: { id: 'c', name: 'USD (cents)' } } }], next_page: null }
      : path === '/v1/contract-pricing/products/get' ? { data: { id: PROD, type: 'USAGE', archived_at: null, current: { name: 'mt-tiered', billable_metric_id: BM } } } : null;
    return body ? { status: 200, text: async () => JSON.stringify(body) } : { status: 404, text: async () => '{"message":"not found"}' };
  };
  return { calls, fetch };
}

function lagoFake() {
  const calls: string[] = [];
  const fetch = async (url: string, init: { method: string }) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method} ${path}`);
    const body = path.endsWith('/plans/mt_package')
      ? { plan: { code: 'mt_package', amount_cents: 4900, amount_currency: 'USD', charges: [{ billable_metric_code: 'tokens', charge_model: 'package', properties: { amount: '5', free_units: 100, package_size: 1000 } }] } }
      : null;
    return body ? { status: 200, text: async () => JSON.stringify(body) } : { status: 404, text: async () => '{"status":404,"error":"Not Found"}' };
  };
  return { calls, fetch };
}

function setup(yml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-pricing-'));
  writeFileSync(join(dir, 'kirbege.yml'), yml);
  return join(dir, 'kirbege.yml');
}

async function run(args: string[], extra: Record<string, unknown>) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-12-03T00:00:00Z'), ...extra };
  return { code: await main(args, io as never), out, err };
}

describe('kirbege import and drift, Metronome', () => {
  it('imports a rate card\'s tiered rate as a graduated plan, then finds no drift; a changed price is drift', async () => {
    const cfg = setup('version: 1\nmeter: { eventName: api_requests, profile: metronome }\nplans:\n  old: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\n');
    const m = metronomeFake();
    const env = { env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: m.fetch };
    const imp = await run(['import', cfg, '--from', 'metronome', '--plan', `tiered=${RC}:${PROD}`, '--allow-live-read'], env);
    expect(imp.code).toBe(0);
    expect(imp.err).toContain('plan tiered: added from Metronome');
    const text = readFileSync(cfg, 'utf8');
    expect(text).toContain('- { upTo: "10000", unitPrice: "0.2" }');
    expect(text).toContain(`metronome: { billableMetric: ${BM}, product: ${PROD}, rateCard: ${RC} }`);
    const ok = await run(['drift', cfg, '--plan', 'tiered', '--allow-live-read'], env);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('No drift: the Metronome catalog matches the config.');
    writeFileSync(cfg, text.replace('unitPrice: "0.2"', 'unitPrice: "0.25"'));
    const bad = await run(['drift', cfg, '--plan', 'tiered', '--allow-live-read'], env);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('at 1001 units: file 0.25, Metronome 0.20');
    // Only Metronome's pricing reads were sent.
    expect(new Set(m.calls)).toEqual(new Set(['POST /v1/contract-pricing/rate-cards/getRates', 'POST /v1/contract-pricing/products/get']));
  });

  it('without consent, nothing is read', async () => {
    const cfg = setup(`version: 1\nmeter: { eventName: api_requests, profile: metronome }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.1" }, metronome: { product: ${PROD}, rateCard: ${RC} } }\n`);
    const m = metronomeFake();
    const r = await run(['drift', cfg], { env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: m.fetch });
    expect(r.code).toBe(2);
    expect(m.calls).toEqual([]);
  });
});

describe('kirbege import and drift, Lago', () => {
  it('imports a package charge with free units and the subscription fee; GET only', async () => {
    const cfg = setup('version: 1\nmeter: { eventName: tokens, profile: lago }\nplans: {}\n');
    const l = lagoFake();
    const env = { env: { LAGO_API_KEY: 'k', LAGO_API_URL: 'https://lago.test/api/v1' }, providerFetch: l.fetch };
    expect((await run(['import', cfg, '--from', 'lago', '--plan', 'pkg=mt_package', '--allow-live-read'], env)).code).toBe(0);
    const text = readFileSync(cfg, 'utf8');
    expect(text).toContain('baseFee: "49"');
    expect(text).toContain('includedUnits: 100');
    expect(text).toContain('usage: { type: package, packageSize: "1000", packagePrice: "5", round: up }');
    const d = await run(['drift', cfg, '--allow-live-read'], env);
    expect(d.out).toContain('No drift: the Lago catalog matches the config.');
    const missing = await run(['import', cfg, '--from', 'lago', '--plan', 'x=nope', '--allow-live-read'], env);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('--plan x=nope: Lago has no plan nope');
    expect(l.calls.every((c) => c.startsWith('GET '))).toBe(true);
  });
});
