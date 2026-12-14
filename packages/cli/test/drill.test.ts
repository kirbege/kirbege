import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DrillResult } from '@kirbege/core';
import { main } from '../src/cli.js';

const APP = fileURLToPath(new URL('../../../examples/drill/reporter.mjs', import.meta.url));
const PERIOD = ['--period-start', '2026-01-01T00:00:00Z', '--period-end', '2026-02-01T00:00:00Z'];
const dir = () => mkdtempSync(join(tmpdir(), 'kirbege-drill-'));
function io(app: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), color: false, env: { ...process.env, APP: app } } };
}
const run = async (app: string, args: string[] = []) => {
  const out = dir();
  const t = io(app);
  const code = await main(['drill', ...PERIOD, '--out', out, ...args, '--', process.execPath, APP], t.io);
  const result = JSON.parse(readFileSync(join(out, 'drill.json'), 'utf8')) as DrillResult;
  return { code, out, text: t.out.join(''), err: t.err.join(''), result, by: Object.fromEntries(result.runs.map((r) => [r.scenario, r])) };
};

describe('kirbege drill', () => {
  it('lists the scenarios for a period, placed around its end and sized by how often the job runs', async () => {
    const t = io('hourly');
    expect(await main(['drill', ...PERIOD, '--every', '12h', '--list'], t.io)).toBe(0);
    const text = t.out.join('');
    expect(text.split('\n').filter((l) => /^\S/.test(l))).toEqual(['baseline', 'request-faults', 'outage-across-period-end', 'long-outage-across-period-end', 'unanswered-run', 'unanswered-at-period-end', 'rate-limited-at-period-end', 'job-down-across-period-end']);
    expect(text).toContain('The provider is down from 2026-01-31T12:00:00Z to 2026-02-01T12:00:00Z, across the end of the period');
    expect(text).toContain('The provider accepts every request from 2026-01-31T00:00:00Z to 2026-01-31T12:00:00Z and no answer arrives');
  });

  it('an application that reports growth under an identifier made from its starting point: what each failure costs', async () => {
    const r = await run('growing');
    expect(r.code).toBe(1);
    expect(Object.fromEntries(r.result.runs.map((x) => [x.scenario, x.status]))).toEqual({
      baseline: 'baseline', 'request-faults': 'differs', 'outage-across-period-end': 'differs', 'long-outage-across-period-end': 'differs',
      'unanswered-run': 'differs', 'unanswered-at-period-end': 'differs', 'rate-limited-at-period-end': 'differs', 'job-down-across-period-end': 'differs',
    });
    // With nothing failing, the last 55 minutes of the period are sent, undated, five minutes into the next one.
    expect(r.result.ledger!.differences.map((d) => [d.customer, d.moved, d.lost])).toEqual([['cus_a', '55', '0'], ['cus_b', '55', '0']]);
    expect(r.text).toContain('✗ Against your own record of usage');
    expect(r.text).toContain('110 units billed in the next period instead, for 2 customers');
    // An hour of answers that never arrive: the next run sends two hours under the same identifier, the provider
    // refuses it as a repeat, and the application moves on. One hour for each customer is on no bill.
    const unanswered = r.by['unanswered-run']!;
    expect(unanswered.differences!.map((d) => [d.customer, d.lost, d.extra, d.moved])).toEqual([['cus_a', '60', '0', '0'], ['cus_b', '60', '0', '0']]);
    expect(unanswered.problems).toEqual([{ check: 'resend_grew', title: '2 sends repeated an identifier Stripe already held, carrying more units than the first: 120 units were not counted' }]);
    expect(r.text).toContain('✗ unanswered-run: The provider accepts every request from 2026-01-31T00:00:00Z to 2026-01-31T01:00:00Z and no answer arrives\n  120 units not billed, for 2 customers.');
    // An outage across the end loses nothing, and moves the usage it held back into the next period.
    expect(r.by['outage-across-period-end']!.differences!.map((d) => [d.lost, d.moved])).toEqual([['0', '60'], ['0', '60']]);
    // The recordings are kept, one for each scenario, with what the faults kept from the provider.
    expect(readFileSync(join(r.out, 'outage-across-period-end.jsonl'), 'utf8')).toContain('"outcome":"failed","fault":"outage"');
    expect(existsSync(join(r.out, 'drill.txt'))).toBe(true);
    // Even one lost answer does it: this application has no retry of its own, so the next run's larger report is refused.
    expect(r.by['request-faults']!.problems!.map((p) => p.check)).toContain('resend_grew');
    expect(r.text).toContain('7 of 7 scenarios differ from the baseline.');
  }, 120_000);

  it('a ledger with an event_name column is compared meter by meter; a meter it does not name is left to the baseline', async () => {
    // Two meters an hour before the period ends: 7 queries and 3 seats. The ledger records the queries only.
    const app = join(dir(), 'two-meters.mjs');
    writeFileSync(app, [
      "import { writeFileSync } from 'node:fs';",
      'const url = process.env.KIRBEGE_RECORDER_URL;',
      'const at = Date.parse(process.env.KIRBEGE_DRILL_PERIOD_END) - 3_600_000;',
      "await fetch(url + '/__kirbege/clock', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ now: new Date(at).toISOString() }) });",
      "const send = (name, id, value) => fetch(url + '/v1/billing/meter_events', { method: 'POST', body: new URLSearchParams({ event_name: name, identifier: id, timestamp: String(at / 1000), 'payload[stripe_customer_id]': 'cus_a', 'payload[value]': String(value) }) }).catch(() => null);",
      "await send('queries', 'q1', 7);",
      "await send('seats', 's1', 3);",
      "writeFileSync(process.env.KIRBEGE_DRILL_DIR + '/ledger.csv', 'customer,quantity,timestamp,event_name\\ncus_a,' + process.env.LEDGER_QUERIES + ',' + new Date(at).toISOString() + ',queries\\n');",
    ].join('\n'));
    const drill = async (queries: string, ledger: string | null) => {
      const out = dir();
      const t = io('');
      if (ledger !== null) writeFileSync(join(out, 'own.csv'), ledger);
      await main(['drill', ...PERIOD, '--out', out, '--scenario', 'unanswered-run', ...(ledger !== null ? ['--ledger', join(out, 'own.csv')] : []), '--', process.execPath, app], { ...t.io, env: { ...t.io.env, LEDGER_QUERIES: queries } });
      return { result: JSON.parse(readFileSync(join(out, 'drill.json'), 'utf8')) as DrillResult, text: t.out.join('') };
    };
    const same = await drill('7', null);
    expect(same.result.ledger!.differences).toEqual([]);
    expect(same.text).toContain('✓ Matches your own record of usage');
    expect(same.result.runs[0]!.note).toMatch(/has no rows for seats: that meter is compared with the baseline only\.$/);
    // The ledger says 9 queries were used and 7 were sent: two are missing, and the seats are not held against it.
    const short = await drill('9', null);
    expect(short.result.ledger!.differences.map((d) => [d.customer, d.eventName, d.lost])).toEqual([['cus_a', 'queries', '2']]);
    // Without the column a ledger cannot be shared out between two meters, and the note says what to add.
    const plain = await drill('7', 'customer,quantity,timestamp\ncus_a,7,2026-01-31T23:00:00Z\n');
    expect(plain.result.ledger).toBeUndefined();
    expect(plain.result.runs[0]!.note).toContain('the recording holds 2 meters (queries, seats). Add an event_name column');
  }, 60_000);

  it('an application that sends each hour once, dated, and resends it unchanged: the same bill in every scenario, given a grace period that covers the outage', async () => {
    const config = join(dir(), 'billing.yml');
    writeFileSync(config, 'version: 1\nmeter: { eventName: units, profile: stripe, lateArrivalGraceSeconds: 259200 }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } } }\n');
    const r = await run('hourly', ['-c', config]);
    expect(r.result.runs.map((x) => [x.scenario, x.status]).filter(([, s]) => s !== 'same')).toEqual([['baseline', 'baseline']]);
    expect(r.result.ledger!.differences).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.text).toContain('✓ Matches your own record of usage');
    expect(r.text).toContain('All 7 scenarios billed the same as the baseline.');
  }, 120_000);

  it('with Stripe\'s default grace of one hour, the same application bills the period\'s last hours on no invoice after an outage', async () => {
    const r = await run('hourly', ['--scenario', 'long-outage-across-period-end', '--scenario', 'job-down-across-period-end']);
    expect(r.result.runs.map((x) => x.scenario)).toEqual(['baseline', 'long-outage-across-period-end', 'job-down-across-period-end']);
    const outage = r.by['long-outage-across-period-end']!;
    // Down from three hours before the end to three after: the last four hours of the period arrive after the invoice closed.
    expect(outage.differences!.map((d) => [d.customer, d.lost, d.lostLate])).toEqual([['cus_a', '240', '240'], ['cus_b', '240', '240']]);
    expect(r.text).toContain('480 units not billed (arrived after the invoice closed), for 2 customers.');
    expect(outage.problems![0]!.check).toBe('after_invoice_closed');
    expect(r.by['job-down-across-period-end']!.status).toBe('differs');
  }, 120_000);

  it('says so when the command cannot be scored: no usage sent, a failing command, a job that ran while it was meant to be down', async () => {
    const out = dir();
    const quiet = io('hourly');
    expect(await main(['drill', ...PERIOD, '--out', out, '--', process.execPath, '-e', '0'], quiet.io)).toBe(1);
    expect(quiet.err.join('')).toContain('the baseline did not run (the command sent no usage request to KIRBEGE_RECORDER_URL)');
    const failing = io('hourly');
    expect(await main(['drill', ...PERIOD, '--out', dir(), '--', process.execPath, '-e', 'process.exit(3)'], failing.io)).toBe(1);
    expect(failing.err.join('')).toContain('the baseline did not run (the command exited 3)');
    // The fixture ignores the down window when the variable is taken away from it.
    const ignoring = dir();
    const wrapper = join(ignoring, 'ignore-down.mjs');
    writeFileSync(wrapper, `delete process.env.KIRBEGE_DRILL_DOWN_FROM; await import(${JSON.stringify(APP)});`);
    const t = io('hourly');
    expect(await main(['drill', ...PERIOD, '--out', ignoring, '--scenario', 'job-down-across-period-end', '--', process.execPath, wrapper], t.io)).toBe(1);
    expect(t.out.join('')).toContain('? job-down-across-period-end');
    expect(t.out.join('')).toContain('Not run: requests arrived while the job was meant to be down.');
  }, 120_000);

  it('bad arguments exit 2', async () => {
    const t = io('hourly');
    expect(await main(['drill', '--', 'true'], t.io)).toBe(2);
    expect(t.err.join('')).toContain('The drill needs the billing period under test');
    expect(await main(['drill', ...PERIOD], io('hourly').io)).toBe(2);
    expect(await main(['drill', ...PERIOD, '--scenario', 'nope', '--', 'true'], io('hourly').io)).toBe(2);
    expect(await main(['drill', ...PERIOD, '--every', 'often', '--', 'true'], io('hourly').io)).toBe(2);
    expect(await main(['drill', '--period-start', '2026-02-01T00:00:00Z', '--period-end', '2026-01-01T00:00:00Z', '--', 'true'], io('hourly').io)).toBe(2);
  });
});

describe('kirbege drill --upload: the scorecard goes to the hub, and nothing else', () => {
  const TOKEN = `kbk_${'A'.repeat(43)}`;
  it('sends verdicts and totals with the commit under test, and never a customer, a path or a recording', async () => {
    const out = dir();
    const t = io('growing');
    const sent: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const hubFetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      sent.push({ url, ...init });
      return { status: 201, text: async () => JSON.stringify({ id: 'd1', url: 'https://hub.example.test/o/1/p/app/drills/d1', duplicate: false }) };
    };
    const env = { ...process.env, APP: 'growing', KIRBEGE_HUB_URL: 'https://hub.example.test', KIRBEGE_HUB_TOKEN: TOKEN, GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567', GITHUB_REF_NAME: 'release/4.2', CI_COMMIT_SHA: undefined };
    const code = await main(['drill', ...PERIOD, '--out', out, '--scenario', 'unanswered-run', '--upload', '--', process.execPath, APP], { ...t.io, env, hubFetch });
    expect(code).toBe(1);
    expect(sent.map((s) => [s.method, s.url])).toEqual([['POST', 'https://hub.example.test/api/v1/drills']]);
    const body = JSON.parse(sent[0]!.body!) as { runs: { scenario: string; status: string; differences?: unknown; problems?: unknown }[] } & Record<string, unknown>;
    expect(body).toMatchObject({ schema: 1, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z', provider: 'stripe', commit: '0123456789abcdef0123456789abcdef01234567', ref: 'release/4.2', ledger: { moved: '110', customers: 2 } });
    expect(body.runs).toEqual([
      { scenario: 'baseline', title: 'Nothing fails', status: 'baseline', requests: expect.any(Number), units: expect.any(String), customers: 2 },
      { scenario: 'unanswered-run', title: expect.stringContaining('no answer arrives'), status: 'differs', requests: expect.any(Number),
        differences: { lost: '120', lostLate: '0', extra: '0', moved: '0', movedBack: '0', customers: 2 },
        problems: [{ check: 'resend_grew', title: '2 sends repeated an identifier Stripe already held, carrying more units than the first: 120 units were not counted' }] },
    ]);
    expect(sent[0]!.body).not.toMatch(/cus_a|cus_b|jsonl|ledger\.csv/);
    expect(sent[0]!.body).not.toContain(out);
    expect(t.err.join('')).toContain('Scorecard uploaded: https://hub.example.test/o/1/p/app/drills/d1 (verdicts and totals only)');
    expect(t.err.join('') + t.out.join('')).not.toContain(TOKEN);
  }, 60_000);

  it('is refused before anything runs when there is no hub address or token', async () => {
    const t = io('hourly');
    const env = { ...process.env, APP: 'hourly', KIRBEGE_HUB_URL: undefined, KIRBEGE_HUB_TOKEN: undefined, ACTIONS_ID_TOKEN_REQUEST_URL: undefined, KIRBEGE_ID_TOKEN: undefined };
    const out = dir();
    expect(await main(['drill', ...PERIOD, '--out', out, '--upload', '--', process.execPath, APP], { ...t.io, env })).not.toBe(0);
    expect(t.err.join('')).toContain('--upload needs the hub address');
    expect(existsSync(join(out, 'baseline.jsonl'))).toBe(false);
  });
});

describe('kirbege migrate drill: the reporting for a new provider against the reporting in use', () => {
  const few = ['--scenario', 'request-faults', '--scenario', 'outage-across-period-end', '--scenario', 'rate-limited-at-period-end'];
  const drillOf = async (app: string, provider: 'stripe' | 'metronome') => {
    const out = dir();
    const t = io(app);
    const env = { ...process.env, APP: app, ...(provider === 'metronome' ? { PROVIDER: 'metronome' } : {}) };
    await main(['drill', ...PERIOD, '--out', out, ...few, '--fail-on', 'never', ...(provider === 'metronome' ? ['--quantity-property', 'units'] : []), '--', process.execPath, APP], { ...t.io, env });
    return out;
  };
  const compare = async (args: string[]) => {
    const t = io('hourly');
    const code = await main(['migrate', 'drill', ...args], t.io);
    return { code, text: t.out.join(''), err: t.err.join('') };
  };

  it('the same reporting on Stripe and on Metronome bills the same or better; one that gives up on a failed send is new with the switch', async () => {
    const [stripe, metronome, dropping] = await Promise.all([drillOf('hourly', 'stripe'), drillOf('hourly', 'metronome'), drillOf('hourly-drop', 'metronome')]);
    const map = join(dir(), 'map.csv');
    writeFileSync(map, 'customer,from,to\nacme,cus_a,m_cus_a\nbolt,cus_b,m_cus_b\n');

    const same = await compare(['--from', stripe, '--to', join(metronome, 'drill.json'), '--map', map]);
    expect(same.text).toContain('Drill parity · Stripe → Metronome · billing period 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z');
    expect(same.text).toContain('✓ baseline: Nothing fails\n  With nothing failing, both bill the same.');
    // Usage held back by an outage across the period's end reaches Stripe after its invoice closed, and Metronome before.
    expect(same.text).toContain('Metronome bills this scenario the same as its baseline; Stripe did not. Against Stripe, Metronome has 240 units billed beyond what Stripe billed, for 2 customers.');
    expect(same.text).toContain('All 4 scenarios bill the same on both or better on Metronome (1).');
    expect(same.code).toBe(0);

    const output = join(dir(), 'parity.json');
    const drop = await compare(['--from', stripe, '--to', dropping, '--map', map, '-f', 'json', '-o', output]);
    expect(drop.code).toBe(1);
    expect(drop.text).toContain('✗ request-faults');
    expect(drop.text).toContain('Stripe billed this scenario the same as its baseline: this is new with the switch.');
    const saved = JSON.parse(readFileSync(output, 'utf8')) as { pass: boolean; rows: { scenario: string; verdict: string; differences: { customer: string }[] }[] };
    expect(saved.pass).toBe(false);
    expect(Object.fromEntries(saved.rows.map((r) => [r.scenario, r.verdict]))).toMatchObject({ baseline: 'match', 'request-faults': 'regression', 'rate-limited-at-period-end': 'regression' });
    // Customers are named by your own IDs, from the map.
    expect(new Set(saved.rows.flatMap((r) => r.differences.map((d) => d.customer)))).toEqual(new Set(['acme', 'bolt']));
    expect((await compare(['--from', stripe, '--to', dropping, '--map', map, '--fail-on', 'never'])).code).toBe(0);

    // Without the map the two sides' customer IDs do not pair, and every customer is on one side only.
    const unmapped = await compare(['--from', stripe, '--to', metronome]);
    expect(unmapped.code).toBe(1);
    expect(unmapped.text).toContain('With nothing failing, the two do not bill the same');
  }, 120_000);

  it('migrate compare takes both drills: one sign-off of the invoices and of the reporting under failure', async () => {
    const example = fileURLToPath(new URL('../../../examples/migration/', import.meta.url));
    const [stripe, metronome, dropping] = await Promise.all([drillOf('hourly', 'stripe'), drillOf('hourly', 'metronome'), drillOf('hourly-drop', 'metronome')]);
    const drillMap = fileURLToPath(new URL('../../../examples/drill/map.csv', import.meta.url));
    // Invoices that match: each side compared with itself.
    const invoices = ['migrate', 'compare', '--from', join(example, 'stripe-invoices.json'), '--to', join(example, 'stripe-invoices.json'), '--period', '2026-11'];
    const both = async (to: string, more: string[] = []) => {
      const t = io('hourly');
      const code = await main([...invoices, '--drill-from', stripe, '--drill-to', to, '--drill-map', drillMap, ...more], t.io);
      return { code, text: t.out.join(''), err: t.err.join('') };
    };
    const good = await both(metronome);
    expect([good.code, good.err]).toEqual([0, '']);
    expect(good.text).toContain('Drill parity · Stripe → Metronome');
    expect(good.text).not.toContain('The invoices match; the reporting under failure does not.');

    const out = join(dir(), 'signoff.md');
    const bad = await both(dropping, ['-f', 'markdown', '-o', out]);
    expect(bad.code).toBe(1);
    expect(bad.text).toContain('The invoices match; the reporting under failure does not.');
    const md = readFileSync(out, 'utf8');
    expect(md).toContain('## Reporting under failure');
    expect(md).toContain('New with the switch');
    expect(md).toContain('It does not replace the comparison of invoices above.');
    const json = join(dir(), 'signoff.json');
    await both(dropping, ['-f', 'json', '-o', json]);
    expect((JSON.parse(readFileSync(json, 'utf8')) as { reportingUnderFailure: { pass: boolean; rows: unknown[] } }).reportingUnderFailure).toMatchObject({ pass: false });
    // One drill without the other is refused.
    const t = io('hourly');
    expect(await main([...invoices, '--drill-from', stripe], t.io)).toBe(2);
    expect(t.err.join('')).toContain('--drill-from and --drill-to go together');
  }, 120_000);

  it('drill -o and -f markdown write the scorecard a pull request shows; --sdk-retries leaves outage answers alone', async () => {
    const out = dir();
    const file = join(out, 'drill.md');
    const t = io('hourly-drop');
    expect(await main(['drill', ...PERIOD, '--out', out, '--scenario', 'request-faults', '--fail-on', 'never', '-f', 'markdown', '-o', file, '--', process.execPath, APP], t.io)).toBe(0);
    const md = readFileSync(file, 'utf8');
    expect(md.split('\n')[0]).toBe('### ❌ Usage reporting drill: 1 of 1 scenario differs from the baseline');
    expect(md).toContain('**240 units not billed**, for 2 customers');
    expect(md).not.toMatch(/cus_a|cus_b/);
    const bad = io('hourly');
    expect(await main(['drill', ...PERIOD, '--out', dir(), '-f', 'pdf', '--', process.execPath, APP], bad.io)).toBe(2);
  }, 60_000);

  it('refuses a folder with no drill in it, and a drill whose baseline did not run', async () => {
    const empty = dir();
    await expect(compare(['--from', empty, '--to', empty])).resolves.toMatchObject({ code: 2 });
    const broken = dir();
    writeFileSync(join(broken, 'drill.json'), JSON.stringify({ periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z', runs: [{ scenario: 'baseline', status: 'not_run' }] }));
    const r = await compare(['--from', broken, '--to', broken]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('its baseline did not run');
  });
});
