import { describe, expect, it } from 'vitest';
import { PROVIDER_IDS } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { GENERIC_PROVIDERS } from '../src/providers.js';

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false };
  return { code: await main(args, io), out, err };
}

describe('kirbege providers', () => {
  it('covers every provider the CLI can read', () => {
    for (const p of [...GENERIC_PROVIDERS, 'stripe', 'metronome']) expect(PROVIDER_IDS).toContain(p);
  });

  it('prints the overview with what each basis means', async () => {
    const r = await cli(['providers']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Stripe\s+ingest rules modelled\s+\d+ verified/);
    expect(r.out).toMatch(/Chargebee\s+reads only/);
    expect(r.out).toContain('measured against the real provider');
  });

  it('prints one provider in full, each fact tagged with its basis', async () => {
    const r = await cli(['providers', 'stripe']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Oldest event accepted [verified]\n  35 days before the send time, exactly');
    expect(r.out).toContain('How long identifiers are remembered [from docs]');
    expect(r.out).toContain('When the invoice closes [verified]');
    expect((await cli(['providers', 'metronome'])).out).toContain('When the invoice closes [from docs]');
  });

  it('refuses an unknown name', async () => {
    const r = await cli(['providers', 'paddle']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('Unknown provider "paddle"');
  });
});
