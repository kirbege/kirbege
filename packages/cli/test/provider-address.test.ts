/**
 * An address for a provider's API that holds a password, a token or nonsense is refused before anything is sent, and
 * its text is on neither stream: these lines end up in CI logs (AI security review of 90f84dc, 2026-12-15).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { hubTarget } from '../src/hub-client.js';
import { hubAddress } from '../../mcp/src/sources.js';

const SECRET = 's3cret-word';
const REFUSED = { 'a user name and password': `https://me:${SECRET}@api.example.com`, 'a user name alone': `https://${SECRET}@api.example.com`, 'a query': `https://api.example.com/?token=${SECRET}`, 'a fragment': `https://api.example.com/#${SECRET}`, 'no URL at all': `${SECRET} me@host`, 'plain http': `http://${SECRET}.example.com` };
const PROVIDERS: Record<string, { address: string; link: string; env: Record<string, string> }> = {
  stripe: { address: 'STRIPE_API_URL', link: 'stripe: { price: x }', env: { STRIPE_SECRET_KEY: 'sk_test_fake' } },
  metronome: { address: 'METRONOME_API_URL', link: 'metronome: { billableMetric: b79dbd80-8e12-44cb-a9bd-88337c523090, product: 0ddfb2f4-9c7d-403b-9051-3361ebe6bcf3 }', env: { METRONOME_API_TOKEN: 'tok' } },
  lago: { address: 'LAGO_API_URL', link: 'lago: { billableMetric: x }', env: { LAGO_API_KEY: 'k' } },
  orb: { address: 'ORB_API_URL', link: 'orb: { billableMetric: x }', env: { ORB_API_KEY: 'k' } },
  openmeter: { address: 'OPENMETER_URL', link: 'openmeter: { meter: x }', env: { OPENMETER_API_KEY: 'k' } },
  polar: { address: 'POLAR_API_URL', link: 'polar: { meter: x, price: y }', env: { POLAR_ACCESS_TOKEN: 'k' } },
  chargebee: { address: 'CHARGEBEE_API_URL', link: 'chargebee: { itemPrice: x }', env: { CHARGEBEE_API_KEY: 'k', CHARGEBEE_SITE: 'acme-test' } },
  threescale: { address: 'THREESCALE_ADMIN_URL', link: 'threescale: { metric: x }', env: { THREESCALE_ACCESS_TOKEN: 'k' } },
};

async function assure(provider: string, address: string) {
  const p = PROVIDERS[provider]!;
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-address-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\ne1,a,1,2026-01-10T00:00:00Z\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1\nmeter: { eventName: api }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, ${p.link} }\n`);
  let said = '';
  let sent = 0;
  const say = (s: string) => { said += s; };
  const fetch = async () => { sent++; return { status: 500, text: async () => '{}' }; };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--ledger', join(dir, 'ledger.csv'), '--period', '2026-01', '--usage-from', provider, '--invoices-from', provider, '--allow-live-read'],
    { stdout: say, stderr: say, color: false, now: () => new Date('2026-02-05T00:00:00Z'), env: { ...p.env, [p.address]: address }, fetch, metronomeFetch: fetch, providerFetch: fetch } as never);
  return { code, said, sent };
}

describe('a provider address that may hold a secret', () => {
  for (const provider of Object.keys(PROVIDERS)) {
    it(`${provider}: refused, nothing sent, and the address is not repeated`, async () => {
      for (const [what, address] of Object.entries(REFUSED)) {
        const r = await assure(provider, address);
        expect(r.code, what).toBe(2);
        expect(r.sent, what).toBe(0);
        expect(r.said, what).not.toContain(SECRET);
        expect(r.said, what).toMatch(/address (is not a URL|must be a host and a path only|must use https)/);
      }
    });
  }

  it('one that is taken is said by its host alone: a path can be a proxy\'s token', async () => {
    const { said } = await assure('metronome', `http://127.0.0.1:9/${SECRET}/`);
    expect(said).toContain('Using Metronome at http://127.0.0.1:9 (METRONOME_API_URL).');
    expect(said).not.toContain(SECRET);
  });

  it('the hub\'s address is not repeated either when it is no URL', () => {
    for (const f of [() => hubTarget(REFUSED['no URL at all'], {}), () => hubAddress(REFUSED['no URL at all'])]) {
      expect(f).toThrow(/not a URL/);
      try { f(); } catch (err) { expect((err as Error).message).not.toContain(SECRET); }
    }
  });
});
