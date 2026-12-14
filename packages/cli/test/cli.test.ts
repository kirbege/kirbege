import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { main, type Io } from '../src/cli.js';

let dir: string;
let out: string;
let err: string;
const io: Io = { stdout: (s) => void (out += s), stderr: (s) => void (err += s), color: false };
const cli = (...args: string[]) => main(args, io);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kirbege-'));
  out = '';
  err = '';
});

describe('kirbege CLI', () => {
  it('init creates a starter file that passes, and refuses to overwrite', async () => {
    const file = join(dir, 'billing-tests.yml');
    expect(await cli('init', file)).toBe(0);
    expect(await cli('run', file)).toBe(0);
    expect(out).toMatch(/\d+ passed, 0 failed/);
    expect(await cli('init', file)).toBe(2);
    expect(err).toMatch(/already exists/);
  });

  it('run exits 1 on failures and writes junit output', async () => {
    const file = join(dir, 't.yml');
    writeFileSync(file, `
version: 1
meter: { eventName: api_call }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }
scenarios:
  - name: wrong expectation
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: c }
    events: [{ id: e, quantity: 3, timestamp: "2026-01-02T00:00:00Z" }]
    expect: { total: "2.00" }
`);
    const report = join(dir, 'report.xml');
    expect(await cli('run', file, '--format', 'junit', '--output', report)).toBe(1);
    expect(out).toMatch(/total: expected 2.00, got 3.00 \(\+1.00\)/);
    expect(readFileSync(report, 'utf8')).toMatch(/<failure message="total: expected 2.00, got 3.00">/);
  });

  it('run --format json prints machine-readable results', async () => {
    const file = join(dir, 'b.yml');
    await cli('init', file);
    out = '';
    expect(await cli('run', file, '--format', 'json', '--only', 'customer reaches usage limit')).toBe(0);
    const json = JSON.parse(out);
    expect(json).toMatchObject({ format: 'kirbege-results', passed: 1, failed: 0 });
    expect(json.scenarios[0].customers[0].invoice.total).toBe('10.00');
  });

  it('simulate prices usage with a named plan', async () => {
    const file = join(dir, 'b.yml');
    await cli('init', file);
    out = '';
    expect(await cli('simulate', file, '--plan', 'pro', '--usage', '110000')).toBe(0);
    expect(out).toMatch(/TOTAL\s+127\.00 USD/);
    expect(out).toMatch(/Tier 2/);
  });

  it('reports config errors with exit code 2', async () => {
    const file = join(dir, 'bad.yml');
    writeFileSync(file, 'version: 1\nmeter: {}\nplans: {}\nscenarios: []\n');
    expect(await cli('run', file)).toBe(2);
    expect(err).toMatch(/Invalid .*bad\.yml/);
    expect(await cli('run', join(dir, 'missing.yml'))).toBe(2);
    expect(err).toMatch(/there is no .*missing\.yml here\. Create one with `npx kirbege init`/);
  });

  it('reports unknown plans and --only mismatches clearly', async () => {
    const file = join(dir, 'b.yml');
    await cli('init', file);
    expect(await cli('simulate', file, '--plan', 'nope', '--usage', '1')).toBe(2);
    expect(err).toMatch(/Unknown plan "nope".*pro/);
    expect(await cli('run', file, '--only', 'typo')).toBe(2);
    expect(err).toMatch(/--only matched no scenarios/);
  });

  it('rejects an invalid --format choice', async () => {
    expect(await cli('run', 'x.yml', '--format', 'xml')).toBe(2);
    expect(err).toMatch(/Allowed choices are text, json, junit, markdown/);
  });
});

describe('kirbege run --baseline', () => {
  const write = (price: string, extra = '') => {
    const file = join(dir, 'b.yml');
    writeFileSync(file, `
version: 1
meter: { eventName: api_call }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "${price}" } } }
scenarios:
  - name: s1
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: c }
    events: [{ id: e, quantity: 1000, timestamp: "2026-01-02T00:00:00Z" }]
    expect: { usage: 1000 }
${extra}`);
    return file;
  };
  const s2 = `  - name: s2
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: c }
    events: [{ id: e, quantity: 10, timestamp: "2026-01-02T00:00:00Z" }]
    expect: { usage: 10 }
`;

  it('creates, detects drift, tolerates, and accepts changes', async () => {
    const baseline = join(dir, 'baseline.json');
    let file = write('0.01');
    expect(await cli('run', file, '--baseline', baseline)).toBe(2);
    expect(err).toMatch(/not found.*--update-baseline/);

    expect(await cli('run', file, '--baseline', baseline, '--update-baseline')).toBe(0);
    expect(out).toMatch(/Baseline created: .*baseline\.json \(1 scenarios\)/);
    expect(JSON.parse(readFileSync(baseline, 'utf8')).scenarios.s1.customers.c.total).toBe('10.00');

    out = '';
    expect(await cli('run', file, '--baseline', baseline)).toBe(0);
    expect(out).toMatch(/Baseline: no changes/);

    file = write('0.0115'); // scenario still passes (usage unchanged), but the invoice rose 15%
    out = '';
    expect(await cli('run', file, '--baseline', baseline)).toBe(1);
    expect(out).toMatch(/1 passed, 0 failed/);
    expect(out).toContain('✗ s1 › c total: 10.00 → 11.50 (+1.50, +15.00%)');
    expect(await cli('run', file, '--baseline', baseline, '--tolerance', '15')).toBe(0);

    expect(await cli('run', file, '--baseline', baseline, '--update-baseline')).toBe(0);
    out = '';
    expect(await cli('run', file, '--baseline', baseline)).toBe(0);
    expect(out).toMatch(/no changes/);
  });

  it('--update-baseline with --only merges instead of dropping other scenarios', async () => {
    const baseline = join(dir, 'baseline.json');
    let file = write('0.01', s2);
    await cli('run', file, '--baseline', baseline, '--update-baseline');
    file = write('0.02', s2);
    await cli('run', file, '--baseline', baseline, '--update-baseline', '--only', 's2');
    const b = JSON.parse(readFileSync(baseline, 'utf8'));
    expect(b.scenarios.s1.customers.c.total).toBe('10.00'); // untouched
    expect(b.scenarios.s2.customers.c.total).toBe('0.20'); // updated
  });

  it('drops deleted scenarios on update and reports them before', async () => {
    const baseline = join(dir, 'baseline.json');
    await cli('run', write('0.01', s2), '--baseline', baseline, '--update-baseline');
    const file = write('0.01');
    out = '';
    expect(await cli('run', file, '--baseline', baseline)).toBe(0);
    expect(out).toContain('scenario "s2" is in the baseline but was not produced');
    await cli('run', file, '--baseline', baseline, '--update-baseline');
    expect(Object.keys(JSON.parse(readFileSync(baseline, 'utf8')).scenarios)).toEqual(['s1']);
  });

  it('validates baseline flags', async () => {
    const file = write('0.01');
    expect(await cli('run', file, '--update-baseline')).toBe(2);
    expect(err).toMatch(/requires --baseline/);
    expect(await cli('run', file, '--baseline', join(dir, 'x.json'), '--update-baseline', '--tolerance', '-1')).toBe(2);
    expect(err).toMatch(/--tolerance must be/);
    writeFileSync(join(dir, 'bad.json'), '{"format":"kirbege-results"}');
    expect(await cli('run', file, '--baseline', join(dir, 'bad.json'))).toBe(2);
    expect(err).toMatch(/not a kirbege baseline/);
  });
});

describe('end-to-end: shipped example suites', () => {
  const root = new URL('../../../', import.meta.url).pathname;
  it.each([
    ['examples/basic-usage/billing-tests.yml', 16],
    ['examples/edge-cases/billing-tests.yml', 17],
    ['examples/metronome-rules/billing-tests.yml', 13],
    ['examples/metronome-tutorial/billing-tests.yml', 9],
    ['examples/vbilling/billing-tests.yml', 12],
    ['examples/backfill-and-corrections/billing-tests.yml', 9],
  ])('%s passes completely through the CLI', async (file, count) => {
    expect(await cli('run', join(root, file))).toBe(0);
    expect(out).toContain(`${count} passed, 0 failed (${count} scenarios)`);
  });

  it('the edge-case suite catches a regression: dropping the Metronome profile double-bills the crash replay', async () => {
    const src = readFileSync(join(root, 'examples/edge-cases/billing-tests.yml'), 'utf8');
    const mutated = join(dir, 'mutated.yml');
    writeFileSync(mutated, src.replace(/meter: \{ profile: metronome \}/g, 'meter: { profile: stripe }'));
    expect(await cli('run', mutated)).toBe(1);
    expect(out).toMatch(/✗ Metronome: crash recovery replays after 25 hours[\s\S]*usage: expected 100, got 200/);
  });

  // Each mutation removes one Metronome rule; the suite built from that rule must catch it.
  it.each([
    ['examples/metronome-rules/billing-tests.yml', 'Stripe\'s 5-minute future limit', 'profile: metronome\n', 'profile: metronome\n  maxFutureSkewMinutes: 5\n',
      /✗ a timestamp up to 24 hours ahead is accepted/],
    ['examples/metronome-rules/billing-tests.yml', 'independent events instead of all-or-nothing requests', 'profile: metronome\n', 'profile: metronome\n  batchAtomic: false\n',
      /✗ PITFALL: one too-old event fails the whole batch[\s\S]*total: expected 0\.00, got 0\.10/],
    ['examples/metronome-rules/billing-tests.yml', 'a metric that always existed', /meter: \{ metricActiveFrom: "[^"]+" \}/g, 'meter: {}',
      /✗ PITFALL: usage sent before the billable metric exists is never billed/],
    ['examples/vbilling/billing-tests.yml', 'Stripe dedupe for a Metronome pipeline', 'profile: metronome\n', 'profile: stripe\n',
      /✗ a ledger replay 10 days later bills nothing new on Metronome[\s\S]*total: expected 0\.67, got 1\.33/],
    ['examples/metronome-tutorial/billing-tests.yml', 'per-customer instead of account-wide identifiers', 'nova-high-res-20261103-ab0be-0001, customer: 77d0', 'nova-high-res-20261103-aab0be-0001, customer: 77d0',
      /✗ PITFALL: two customers whose IDs end in the same 5 characters collide[\s\S]*not billed \(not in expect\.customers\)/],
    ['examples/backfill-and-corrections/billing-tests.yml', 'a provider without cancellations', 'profile: stripe\n', 'profile: stripe\n  cancelWindowHours: null\n',
      /✗ correction: cancel the wrong event and resend under a new identifier[\s\S]*usage: expected 10, got 110[\s\S]*no per-event cancellation/],
    ['examples/backfill-and-corrections/billing-tests.yml', 'an unlimited cancellation window', 'profile: stripe\n', 'profile: stripe\n  cancelWindowHours: 1000\n',
      /✗ correction: a cancellation more than 24 hours later is refused[\s\S]*usage: expected 100, got 0/],
    ['examples/backfill-and-corrections/billing-tests.yml', 'keeping the copy sent first', 'receivedAt: "2026-01-10T10:00:00Z"', 'receivedAt: "2026-01-10T09:00:30Z"',
      /✗ out of order: the copy that ARRIVES first is kept[\s\S]*usage: expected 12, got 10/],
    ['examples/backfill-and-corrections/billing-tests.yml', 'unlimited backfills', 'profile: stripe\n', 'profile: stripe\n  maxEventAgeDays: 400\n',
      /✗ backfill: events up to 35 days old are accepted[\s\S]*usage: expected 5, got 12/],
  ] as const)('%s catches a regression to %s', async (file, _label, from, to, failure) => {
    const src = readFileSync(join(root, file), 'utf8');
    const mutated = src.replace(from as string | RegExp, to);
    expect(mutated).not.toBe(src);
    const path = join(dir, 'mutated.yml');
    writeFileSync(path, mutated);
    expect(await cli('run', path)).toBe(1);
    expect(out).toMatch(failure);
  });
});
