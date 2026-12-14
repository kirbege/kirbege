/**
 * One send log, several histories: an app that reports to two providers logs both in one file, and a recorder file
 * holds one session per reset. A run reads one provider's requests and one session, and can be told which.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const T = '2026-01-10T12:00:00Z';
const unix = String(Date.parse(T) / 1000);
const stripe = (identifier: string, extra: Record<string, unknown> = {}) => ({ provider: 'stripe', sentAt: T, body: { event_name: 'api', identifier, timestamp: unix, payload: { stripe_customer_id: 'c1', value: '10' } }, ...extra });
const metronome = (tx: string) => ({ provider: 'metronome', sentAt: T, body: [{ transaction_id: tx, customer_id: 'c1', event_type: 'api', timestamp: T, properties: { value: 10 } }] });

type Report = { discrepancies: { cause: string; confidence: string }[]; warnings: string[] };

async function run(lines: unknown[], o: { profile?: string; assure?: string; args?: string[]; command?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-recording-choice-'));
  writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp\ne1,c1,10,${T}\ne2,c1,10,${T}\n`);
  writeFileSync(join(dir, 'sent.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api${o.profile ? `, profile: ${o.profile}` : ''} }
plans:
  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }
assure: { ledger: ledger.csv, period: 2026-01, recording: sent.jsonl, failOn: never${o.assure ? `, ${o.assure}` : ''} }
`);
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-02T09:00:00Z') };
  const code = await main([...(o.command ?? ['assure']), '-c', join(dir, 'kirbege.yml'), '--json', ...(o.args ?? [])], io);
  let report: Report | undefined;
  try { report = JSON.parse(out) as Report; } catch { /* the run stopped before a report */ }
  return { code, err, out, report };
}

describe('a send log with requests for two providers', () => {
  // e1 went to both providers (a migration); e2 only to Metronome.
  const both = [stripe('e1'), metronome('e1'), metronome('e2')];

  it('is read for the run\'s provider, and the run says the others were left out', async () => {
    const { code, report } = await run(both, { profile: 'stripe' });
    expect(code).toBe(0);
    expect(report!.warnings.join('\n')).toMatch(/sent\.jsonl holds requests for stripe and metronome: this run reads the stripe requests/);
    // Judged by Stripe's requests alone: e2 never went to Stripe.
    expect(report!.discrepancies.map((d) => d.cause)).toEqual(['never_sent']);
  });

  it('reads the other provider\'s when the meter\'s profile says so', async () => {
    const { code, report } = await run(both, { profile: 'metronome', args: ['--quantity-property', 'value'] });
    expect(code).toBe(0);
    expect(report!.discrepancies).toEqual([]);
  });

  it('stops when none of them is the provider the run checks', async () => {
    const { code, err } = await run(both, { profile: 'lago' });
    expect(code).toBe(2);
    expect(err).toMatch(/holds requests for stripe and metronome, and this run checks lago/);
  });
});

describe('a send log read without meter.profile', () => {
  it('is judged by the rules of the provider it was sent to', async () => {
    // Before: the unset profile counted as Stripe, and a Metronome log was refused as "meter.profile is stripe".
    const { code, err, report } = await run([metronome('e1'), metronome('e2')], { args: ['--quantity-property', 'value'] });
    expect(err).not.toMatch(/meter\.profile is stripe/);
    expect(code).toBe(0);
    expect(report!.discrepancies).toEqual([]);
  });
});

describe('a recorder file with several sessions', () => {
  // Session 1 sent e1 only; session 2 sent both.
  const sessions = [stripe('e1', { session: '1' }), stripe('e1', { session: '2' }), stripe('e2', { session: '2' })];

  it('is refused until one is named, and the message names this command\'s option', async () => {
    const { code, err } = await run(sessions);
    expect(code).toBe(2);
    expect(err).toMatch(/holds 2 sessions \(1, 2\)[\s\S]*--recording-session/);
  });

  it('--recording-session reads that session alone', async () => {
    expect((await run(sessions, { args: ['--recording-session', '2'] })).report!.discrepancies).toEqual([]);
    expect((await run(sessions, { args: ['--recording-session', '1'] })).report!.discrepancies.map((d) => d.cause)).toEqual(['never_sent']);
  });

  it('a send log that cannot be read is said plainly, not thrown as a crash', async () => {
    const { code, err } = await run(['not json']);
    expect(code).toBe(2);
    expect(err).toMatch(/^kirbege: .*sent\.jsonl/);
  });

  it('assure.recordingSession in the config does the same, for assure and for ledger check', async () => {
    expect((await run(sessions, { assure: 'recordingSession: "2"' })).report!.discrepancies).toEqual([]);
    const check = await run(sessions, { assure: 'recordingSession: "2"', command: ['ledger', 'check'] });
    expect(check.err).not.toMatch(/holds 2 sessions/);
    expect((await run(sessions, { command: ['ledger', 'check'] })).err).toMatch(/holds 2 sessions/);
    expect((await run(sessions, { command: ['ledger', 'check'], args: ['--recording-session', '2'] })).err).not.toMatch(/holds 2 sessions/);
  });
});
