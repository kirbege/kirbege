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
