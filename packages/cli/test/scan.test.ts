import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const KEY = 'sk_test_51FakeKeyForUnitTestsOnly000000000000000000000000000000';
async function cli(args: string[], env: Record<string, string>) {
  let out = '', err = '';
  const calls: string[] = [];
  const fetch = async (url: string, init: { method: string }) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    return { status: 200, text: async () => JSON.stringify({ data: [], has_more: false }) };
  };
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-10T00:00:00Z'), env, fetch };
  return { code: await main(args, io as never), out, err, calls };
}

describe('kirbege scan', () => {
  it('runs with nothing but a key, reads only, and says what it cannot see', async () => {
    const r = await cli(['scan'], { STRIPE_SECRET_KEY: KEY });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(['GET /v1/invoices']);
    // An account with no invoices: nothing was compared, and the report does not call that a clean result.
    expect(r.out).toContain('No metered lines were found on these invoices, so nothing was compared.');
    expect(r.out).not.toContain('Every metered line billed');
    expect(r.out).toContain('run `kirbege assure` with your usage export');
  });

  it('refuses a live key without consent, and bad options', async () => {
    expect((await cli(['scan'], { STRIPE_SECRET_KEY: 'rk_live_abc' })).code).not.toBe(0);
    const bad = await cli(['scan', '--days', '0'], { STRIPE_SECRET_KEY: KEY });
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--days');
  });
});

describe('kirbege scan, the exit code', () => {
  const JAN = 1767225600, FEB = 1769904000; // 2026-01-01 and 2026-02-01, UTC
  /** One invoice whose metered line bills 1,250 units, on a meter that counted `counted`. */
  async function scan(counted: number, args: string[] = []) {
    let out = '', err = '';
    const fetch = async (url: string) => {
      const { pathname } = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
      if (pathname === '/v1/invoices') return reply({ has_more: false, data: [{ id: 'in_a', customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
        lines: { has_more: false, data: [{ id: 'il_a', amount: 25000, quantity: 1250, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_metered' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } }] } }] });
      if (pathname === '/v1/prices/price_metered') return reply({ id: 'price_metered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
      if (pathname === '/v1/billing/meters/mtr_1/event_summaries') return reply({ has_more: false, data: [{ id: 'sum_1', aggregated_value: counted }] });
      if (pathname === '/v1/billing/meters/mtr_1') return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
      return { status: 404, text: async () => JSON.stringify({ error: { message: 'no' } }) };
    };
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-10T00:00:00Z'), env: { STRIPE_SECRET_KEY: KEY }, fetch };
    return { code: await main(['scan', ...args], io as never), out, err };
  }

  it('says in words that 1 is the result of a scan that completed, with --json too', async () => {
    const text = await scan(1300);
    expect(text.code).toBe(1);
    expect(text.err).toBe('Exit code 1: 1 confirmed finding. The scan itself completed: the 1 is its result, so that a scheduled job can fail on it.\n');
    const json = await scan(1300, ['--json']);
    expect(json.code).toBe(1);
    expect(json.err).toBe(text.err);
    // Standard output stays the report alone, so that `scan --json > file` is a file of JSON.
    expect((JSON.parse(json.out) as { findings: { confidence: string }[] }).findings.map((f) => f.confidence)).toEqual(['confirmed']);
  });

  it('writes the result to a file with -o, and still prints the report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-scan-o-'));
    try {
      const file = join(dir, 'scan.json');
      const text = await scan(1300, ['-o', file]);
      expect(text.code).toBe(1);
      // The screen keeps the report in words; the file is the JSON that --json prints, and nothing else.
      expect(text.out).toContain('[confirmed] cus_a');
      const json = await scan(1300, ['--json']);
      expect(readFileSync(file, 'utf8')).toBe(json.out);
      // With --drafts the file holds what --drafts --json prints.
      await scan(1300, ['--drafts', '-o', file]);
      expect(readFileSync(file, 'utf8')).toBe((await scan(1300, ['--drafts', '--json'])).out);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('says nothing of the exit code when the scan ends with 0', async () => {
    const r = await scan(1250);
    expect(r.code).toBe(0);
    expect(r.err).toBe('');
  });
});

describe('kirbege scan --upload', () => {
  it('sends one report per currency to the hub, never the key', async () => {
    const posts: { url: string; body: string; auth: string }[] = [];
    const io = {
      stdout: () => {}, stderr: () => {}, color: false, now: () => new Date('2026-02-10T00:00:00Z'),
      env: { STRIPE_SECRET_KEY: KEY, KIRBEGE_HUB_TOKEN: `kbk_${'a'.repeat(43)}`, KIRBEGE_HUB_URL: 'https://hub.test' },
      fetch: async () => ({ status: 200, text: async () => JSON.stringify({ data: [], has_more: false }) }),
      hubFetch: async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
        posts.push({ url, body: init.body ?? '', auth: init.headers.Authorization ?? '' });
        return { status: 201, text: async () => JSON.stringify({ url: 'https://hub.test/o/x/p/y/runs/1' }) };
      },
    };
    expect(await main(['scan', '--upload'], io as never)).toBe(0);
    expect(posts.map((p) => p.url)).toEqual(['https://hub.test/api/v1/reports']);
    const report = JSON.parse(posts[0]!.body) as { version: number; plan: string; discrepancies: unknown[]; notChecked: string[] };
    expect(report).toMatchObject({ version: 1, plan: 'stripe scan', discrepancies: [] });
    expect(report.notChecked[0]).toContain('usage your app never sent');
    expect(posts[0]!.body).not.toContain(KEY);
  });
});
