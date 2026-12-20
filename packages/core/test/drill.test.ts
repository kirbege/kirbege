import { describe, expect, it } from 'vitest';
import { compareDrills, describeDifferences, describeDifferenceTotals, drillCompare, drillLedgerTotals, drillParityPasses, drillRegressions, drillScenarios, drillScorecard, drillTotals, drillVerdict, formatDrill, formatDrillMarkdown, formatDrillParity, formatDrillParityMarkdown, METER_PROFILES, parseDrillScorecard, parseLedger, type DrillResult, type DrillRun, type DrillUnits } from '../src/index.js';

const PERIOD = { periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z' };
const unix = (t: string) => String(Date.parse(t) / 1000);
const line = (at: string, id: string, value: number, o: { ts?: string | null; customer?: string; name?: string; status?: number; outcome?: string } = {}) => JSON.stringify({
  provider: 'stripe', sentAt: at, status: o.status ?? 200, ...(o.outcome ? { outcome: o.outcome } : {}),
  body: { event_name: o.name ?? 'units', identifier: id, ...(o.ts === null ? {} : { timestamp: unix(o.ts ?? at) }), payload: { stripe_customer_id: o.customer ?? 'cus_a', value: String(value) } },
});
const totals = (lines: string[], meter = METER_PROFILES.stripe) => drillTotals(lines.join('\n'), 'run.jsonl', { ...PERIOD, meter });

describe('drillScenarios', () => {
  it('places every window around the end of the period, sized by how often the job runs', () => {
    const s = Object.fromEntries(drillScenarios({ ...PERIOD, everySeconds: 1800 }).map((x) => [x.name, x]));
    expect(Object.keys(s)).toEqual(['baseline', 'request-faults', 'outage-across-period-end', 'long-outage-across-period-end', 'unanswered-run', 'unanswered-at-period-end', 'rate-limited-at-period-end', 'job-down-across-period-end']);
    expect(s.baseline!.faults).toEqual({});
    expect(s['request-faults']!.faults).toEqual({ preset: 'flaky-network' });
    expect(s['outage-across-period-end']!.faults.outages).toEqual([{ from: '2026-01-31T23:30:00Z', to: '2026-02-01T00:30:00Z' }]);
    expect(s['long-outage-across-period-end']!.faults.outages).toEqual([{ from: '2026-01-31T21:00:00Z', to: '2026-02-01T03:00:00Z' }]);
    expect(s['unanswered-run']!.faults.unanswered).toEqual([{ from: '2026-01-31T00:00:00Z', to: '2026-01-31T00:30:00Z' }]);
    expect(s['unanswered-at-period-end']!.faults.unanswered).toEqual([{ from: '2026-01-31T23:30:00Z', to: '2026-02-01T00:00:00Z' }]);
    expect(s['rate-limited-at-period-end']!.faults.outages).toEqual([{ from: '2026-01-31T23:30:00Z', to: '2026-02-01T00:00:00Z', status: 429 }]);
    expect(s['job-down-across-period-end']!.down).toEqual({ from: '2026-01-31T19:00:00Z', to: '2026-02-01T06:00:00Z' });
  });

  it('a job that runs twice a day gets windows that hold a run; a short period puts the mid-period window halfway', () => {
    const s = Object.fromEntries(drillScenarios({ ...PERIOD, everySeconds: 12 * 3600 }).map((x) => [x.name, x]));
    expect(s['long-outage-across-period-end']!.faults.outages).toEqual([{ from: '2026-01-31T00:00:00Z', to: '2026-02-02T00:00:00Z' }]);
    expect(s['job-down-across-period-end']!.down).toEqual({ from: '2026-01-31T00:00:00Z', to: '2026-02-02T00:00:00Z' });
    const short = drillScenarios({ periodStart: '2026-01-31T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z' }).find((x) => x.name === 'unanswered-run')!;
    expect(short.faults.unanswered).toEqual([{ from: '2026-01-31T12:00:00Z', to: '2026-01-31T13:00:00Z' }]);
  });

  it('refuses a period it cannot read', () => {
    expect(() => drillScenarios({ periodStart: 'jan', periodEnd: '2026-02-01T00:00:00Z' })).toThrow(/needs a billing period/);
    expect(() => drillScenarios({ periodStart: '2026-02-01T00:00:00Z', periodEnd: '2026-01-01T00:00:00Z' })).toThrow(/must be after its start/);
    expect(() => drillScenarios({ ...PERIOD, everySeconds: 0 })).toThrow(/--every/);
  });
});

describe('drillTotals: what one run bills, by period', () => {
  it('splits units into the period, the one after it, and what arrived after the invoice closed', () => {
    const units = totals([
      line('2026-01-31T22:00:00Z', 'a', 10),
      line('2026-02-01T00:30:00Z', 'b', 20, { ts: '2026-01-31T23:30:00Z' }),           // inside Stripe's hour of grace
      line('2026-02-01T05:00:00Z', 'c', 40, { ts: '2026-01-31T23:45:00Z' }),           // after the invoice closed
      line('2026-02-01T05:00:01Z', 'd', 7),                                             // the next period's own
      line('2026-02-01T05:00:02Z', 'a', 99, { status: 400 }),                           // a repeat: dropped
      line('2026-01-31T23:00:00Z', 'e', 5, { outcome: 'failed', status: 503 }),         // never reached the provider
      line('2026-01-31T22:00:00Z', 'x', 3, { customer: 'cus_b', name: 'other' }),
    ]);
    expect(units).toEqual([
      { customer: 'cus_a', eventName: 'units', period: '30', next: '7', late: '40' },
      { customer: 'cus_b', eventName: 'other', period: '3', next: '0', late: '0' },
    ]);
  });

  it('a provider that bills late usage on the next invoice has it in the next period', () => {
    const units = totals([line('2026-02-01T05:00:00Z', 'c', 40, { ts: '2026-01-31T23:45:00Z' })], { ...METER_PROFILES.stripe, lateEvents: 'billed_next_period' });
    expect(units).toEqual([{ customer: 'cus_a', eventName: 'units', period: '0', next: '40', late: '0' }]);
  });

  it('an event with no time of its own is billed where it arrives', () => {
    expect(totals([line('2026-02-01T00:05:00Z', 'a', 60, { ts: null })])).toEqual([{ customer: 'cus_a', eventName: 'units', period: '0', next: '60', late: '0' }]);
  });
});

describe('drillCompare', () => {
  const u = (customer: string, period: number, next: number, late = 0): DrillUnits => ({ customer, eventName: 'units', period: String(period), next: String(next), late: String(late) });
  const base = [u('cus_a', 1000, 500), u('cus_b', 200, 100)];

  it('finds nothing in the same bill', () => {
    expect(drillCompare(base, [u('cus_a', 1000, 500), u('cus_b', 200, 100)])).toEqual([]);
  });

  it('tells lost, late, extra and moved units apart, customer by customer', () => {
    const d = drillCompare(base, [u('cus_a', 940, 500), u('cus_b', 140, 160)]);
    expect(d).toEqual([
      { customer: 'cus_a', eventName: 'units', lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0' },
      { customer: 'cus_b', eventName: 'units', lost: '0', lostLate: '0', extra: '0', moved: '60', movedBack: '0' },
    ]);
    expect(describeDifferences(d)).toBe('60 units not billed; 60 units billed in the next period instead');
    expect(describeDifferences(drillCompare(base, [u('cus_a', 760, 500, 240), u('cus_b', 200, 100)]))).toBe('240 units not billed (arrived after the invoice closed)');
    expect(describeDifferences(drillCompare(base, [u('cus_a', 1060, 500), u('cus_b', 200, 100)]))).toBe('60 units billed beyond the reference');
    // One customer's loss is not hidden by another's extra.
    expect(describeDifferences(drillCompare(base, [u('cus_a', 990, 500), u('cus_b', 210, 100)]))).toBe('10 units not billed; 10 units billed beyond the reference');
    // A customer the run never billed, and one the baseline never had.
    expect(describeDifferences(drillCompare(base, [u('cus_a', 1000, 500), u('cus_c', 1, 0)]))).toBe('300 units not billed; 1 unit billed beyond the reference');
  });
});

describe('drillLedgerTotals and the printed result', () => {
  it('reads the application\'s own record by each row\'s time', () => {
    const rows = parseLedger(['customer,quantity,timestamp', 'cus_a,5,2026-01-31T23:59:00Z', 'cus_a,2,2026-02-01T00:00:00Z', 'cus_a,9,2025-12-31T23:59:00Z', 'cus_b,1,2026-01-15T00:00:00Z'].join('\n'), 'ledger.csv');
    expect(drillLedgerTotals(rows, { ...PERIOD, eventName: 'units' })).toEqual([
      { customer: 'cus_a', eventName: 'units', period: '5', next: '2', late: '0' },
      { customer: 'cus_b', eventName: 'units', period: '1', next: '0', late: '0' },
    ]);
  });

  it('reads unix seconds as the engine does (before: every such row was left out)', () => {
    const rows = parseLedger(`customer,quantity,timestamp\ncus_a,5,${Date.parse('2026-01-31T23:59:00Z') / 1000}\ncus_a,2,${Date.parse('2026-02-01T00:00:00Z') / 1000}`, 'ledger.csv');
    expect(drillLedgerTotals(rows, { ...PERIOD, eventName: 'units' })).toEqual([{ customer: 'cus_a', eventName: 'units', period: '5', next: '2', late: '0' }]);
  });

  it('prints each scenario with its verdict, and never calls a difference a loss of money', () => {
    const text = formatDrill({
      ...PERIOD,
      runs: [
        { scenario: 'baseline', title: 'Nothing fails', passes: '', status: 'baseline', requests: 12, units: [{ customer: 'cus_a', eventName: 'units', period: '100', next: '20', late: '0' }] },
        { scenario: 'request-faults', title: 'Single requests fail', passes: 'p', status: 'same', requests: 15 },
        { scenario: 'unanswered-run', title: 'No answer arrives', passes: 'Send the same again.', status: 'differs', differences: [{ customer: 'cus_a', eventName: 'units', lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0' }], problems: [{ check: 'resend_grew', title: '1 send repeated an identifier' }] },
        { scenario: 'job-down-across-period-end', title: 'The job is down', passes: 'p', status: 'not_run', note: 'the command exited 2' },
      ],
    });
    expect(text).toContain('✓ baseline: Nothing fails\n  12 requests; 120 units billed across the period and the next, for 1 customer.');
    expect(text).toContain('✓ request-faults: Single requests fail\n  Billed the same as the baseline (15 requests).');
    expect(text).toContain('✗ unanswered-run: No answer arrives\n  60 units not billed, for 1 customer.\n  To pass: Send the same again.\n  · check: 1 send repeated an identifier');
    expect(text).toContain('? job-down-across-period-end: The job is down\n  Not run: the command exited 2');
    expect(text).toContain('1 of 3 scenarios differs from the baseline, 1 not run.');
    expect(text).toContain('A test result, not a measured loss.');
    expect(text).not.toMatch(/guarantee|100%|confirmed/i);
  });

  it('says whose units were lost and whose billed twice when a run touches several customers', () => {
    const d = (customer: string, lost: string, extra: string) => ({ customer, eventName: 'units', lost, lostLate: '0', extra, moved: '0', movedBack: '0' });
    const text = formatDrill({ ...PERIOD, runs: [
      { scenario: 'baseline', title: 'Nothing fails', passes: '', status: 'baseline', requests: 4, units: [] },
      { scenario: 'request-faults', title: 'Single requests fail', passes: 'p', status: 'differs', differences: [d('cus_a', '120', '0'), d('cus_b', '0', '60')] },
      { scenario: 'unanswered-run', title: 'No answer arrives', passes: 'p', status: 'differs', differences: [d('cus_a', '0', '60')] },
    ] });
    expect(text).toContain('  120 units not billed; 60 units billed beyond the reference, for 2 customers.\n  cus_a: 120 units not billed · cus_b: 60 units billed beyond the reference\n');
    // One customer: the total is already theirs.
    expect(text).toContain('  60 units billed beyond the reference, for 1 customer.\n  To pass: p');
  });
});

describe('the scorecard: what a drill found, with nothing that names a customer', () => {
  const u = (customer: string, period: number, next: number): DrillUnits => ({ customer, eventName: 'units', period: String(period), next: String(next), late: '0' });
  const result: DrillResult = {
    ...PERIOD, provider: 'stripe',
    runs: [
      { scenario: 'baseline', title: 'Nothing fails', passes: '', status: 'baseline', requests: 12, units: [u('cus_secret_a', 100, 20), u('cus_secret_b', 50, 0)], recording: '/home/someone/drill/baseline.jsonl' },
      { scenario: 'request-faults', title: 'Single requests fail', passes: 'p', status: 'same', requests: 15, units: [u('cus_secret_a', 100, 20), u('cus_secret_b', 50, 0)] },
      { scenario: 'unanswered-run', title: 'No answer arrives', passes: 'p', status: 'differs', requests: 14, units: [u('cus_secret_a', 40, 20), u('cus_secret_b', 50, 0)],
        differences: [{ customer: 'cus_secret_a', eventName: 'units', lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0' }], problems: [{ check: 'resend_grew', title: '1 send repeated an identifier' }] },
      { scenario: 'job-down-across-period-end', title: 'The job is down', passes: 'p', status: 'not_run', note: 'cannot run /home/someone/app/run.sh: the command exited 2' },
    ],
    ledger: { source: '/home/someone/drill/baseline/ledger.csv', differences: [{ customer: 'cus_secret_b', eventName: 'units', lost: '0', lostLate: '0', extra: '0', moved: '5', movedBack: '0' }] },
  };

  it('keeps verdicts and totals, and drops customers, units by customer, recordings and paths', () => {
    const card = drillScorecard(result, { generatedAt: '2026-02-03T10:00:00Z', commit: 'abc1234', ref: 'main' });
    expect(card).toEqual({
      schema: 1, generatedAt: '2026-02-03T10:00:00Z', ...PERIOD, provider: 'stripe', commit: 'abc1234', ref: 'main',
      runs: [
        { scenario: 'baseline', title: 'Nothing fails', status: 'baseline', requests: 12, units: '170', customers: 2 },
        { scenario: 'request-faults', title: 'Single requests fail', status: 'same', requests: 15 },
        { scenario: 'unanswered-run', title: 'No answer arrives', status: 'differs', requests: 14, differences: { lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0', customers: 1 }, problems: [{ check: 'resend_grew', title: '1 send repeated an identifier' }] },
        { scenario: 'job-down-across-period-end', title: 'The job is down', status: 'not_run', requests: 0, note: 'cannot run run.sh: the command exited 2' },
      ],
      ledger: { lost: '0', lostLate: '0', extra: '0', moved: '5', movedBack: '0', customers: 1 },
    });
    expect(JSON.stringify(card)).not.toMatch(/cus_secret|someone|jsonl|ledger\.csv/);
    expect(drillVerdict(card)).toEqual({ compared: 3, differs: 1, notRun: 1, ledgerDiffers: true, text: '1 of 3 scenario differs from the baseline, 1 not run' });
    expect(describeDifferenceTotals(card.runs[2]!.differences!)).toBe('60 units not billed');
    expect(describeDifferenceTotals(card.ledger!)).toBe('5 units billed in the next period instead');
  });

  it('takes a problem\'s title with no meter named, and never longer than a scorecard accepts', () => {
    const meters = ['anthropic_sonnet_input_tokens', 'anthropic_sonnet_output_tokens', 'anthropic_haiku_input_tokens', 'anthropic_haiku_output_tokens', 'anthropic_opus_input_tokens'];
    const split = `5 events dated in a billing period reached Stripe more than 1 h after it ended: ${meters.map((m, i) => `${(i + 1) * 1000} units of ${m}`).join(' and ')} are not on that period's invoice`;
    expect(split.length).toBeGreaterThan(300);
    const inTotal = '5 events dated in a billing period reached Stripe more than 1 h after it ended: units of 5 meters are not on that period\'s invoice';
    const withProblems = (problems: NonNullable<DrillResult['runs'][number]['problems']>): DrillResult => ({ ...result, runs: result.runs.map((run, i) => (i === 2 ? { ...run, problems } : run)) });
    const card = drillScorecard(withProblems([{ check: 'after_invoice_closed', title: split, titleInTotal: inTotal }]), { generatedAt: '2026-02-03T10:00:00Z' });
    expect(card.runs[2]!.problems).toEqual([{ check: 'after_invoice_closed', title: inTotal }]);
    expect(JSON.stringify(card)).not.toContain('anthropic');
    expect(parseDrillScorecard(JSON.parse(JSON.stringify(card)))).toEqual(card);
    // A long title with no shorter form is cut, so that the scorecard is still accepted.
    const cut = drillScorecard(withProblems([{ check: 'after_invoice_closed', title: split }]), { generatedAt: '2026-02-03T10:00:00Z' });
    expect(cut.runs[2]!.problems![0]!.title).toHaveLength(300);
    expect(parseDrillScorecard(JSON.parse(JSON.stringify(cut)))).toEqual(cut);
  });

  it('reads one back, keeping only its own fields', () => {
    const card = drillScorecard(result, { generatedAt: '2026-02-03T10:00:00Z' });
    const sent = JSON.parse(JSON.stringify(card)) as Record<string, unknown> & { runs: Record<string, unknown>[] };
    sent.customers = ['cus_secret_a'];
    sent.runs[0]!.units_by_customer = [{ customer: 'cus_secret_a' }];
    sent.runs[2]!.recording = '/home/someone/x.jsonl';
    sent.runs[1]!.note = 'a note on a run that was scored is not kept';
    expect(parseDrillScorecard(sent)).toEqual(card);
  });

  it('refuses what is not a scorecard, saying which part', () => {
    const card = () => JSON.parse(JSON.stringify(drillScorecard(result, { generatedAt: '2026-02-03T10:00:00Z' }))) as Record<string, unknown> & { runs: Record<string, unknown>[] };
    const bad = (change: (c: ReturnType<typeof card>) => void) => { const c = card(); change(c); return () => parseDrillScorecard(c); };
    expect(() => parseDrillScorecard('x')).toThrow('Not a drill scorecard: send a JSON object');
    expect(bad((c) => { c.schema = 2; })).toThrow('schema must be 1');
    expect(bad((c) => { delete c.generatedAt; })).toThrow('generatedAt is an ISO-8601 time');
    expect(bad((c) => { c.periodEnd = c.periodStart; })).toThrow('periodEnd must be after periodStart');
    expect(bad((c) => { c.runs = []; })).toThrow('runs: 1 to 32 scenarios');
    expect(bad((c) => { c.runs[1]!.status = 'passed'; })).toThrow('runs[1].status');
    expect(bad((c) => { c.runs[1]!.status = 'baseline'; })).toThrow('the first run, and only the first, is the baseline');
    expect(bad((c) => { c.runs[1]!.scenario = 'baseline'; })).toThrow('baseline is there twice');
    expect(bad((c) => { c.runs[1]!.scenario = 'Cus A'; })).toThrow('lowercase letters, digits and hyphens');
    expect(bad((c) => { c.runs[1]!.title = 'x'.repeat(301); })).toThrow('runs[1].title');
    expect(bad((c) => { (c.runs[2]!.differences as Record<string, unknown>).lost = 'cus_secret_a'; })).toThrow('runs[2].differences.lost');
    expect(bad((c) => { c.runs[0]!.requests = -1; })).toThrow('runs[0].requests');
    expect(bad((c) => { c.commit = 'not a commit'; })).toThrow('commit: a hexadecimal commit id');
    expect(bad((c) => { (c.runs[2]!.problems as Record<string, unknown>[])[0]!.check = 'DROP TABLE'; })).toThrow('runs[2].problems[0].check');
  });

  it('says in a line how a drill went', () => {
    const only = (statuses: DrillRun['status'][]) => drillVerdict({ runs: statuses.map((status, i) => ({ scenario: `s${i}`, title: 't', status, requests: 1 })) }).text;
    expect(only(['baseline', 'same', 'same'])).toBe('All 2 scenarios billed the same as the baseline');
    expect(only(['baseline', 'differs', 'differs', 'same'])).toBe('2 of 3 scenarios differ from the baseline');
    expect(only(['baseline'])).toBe('Baseline only');
    expect(only(['not_run'])).toBe('The baseline did not run');
  });
});

describe('compareDrills: the reporting for a new provider against the reporting in use', () => {
  const u = (customer: string, period: number, next: number, eventName = 'units'): DrillUnits => ({ customer, eventName, period: String(period), next: String(next), late: '0' });
  const run = (scenario: string, status: DrillRun['status'], units: DrillUnits[] | undefined, note?: string): DrillRun => ({ scenario, title: `Title of ${scenario}`, passes: 'p', status, ...(units ? { units } : {}), ...(note ? { note } : {}) });
  const oldDrill = (runs: DrillRun[]): DrillResult => ({ ...PERIOD, provider: 'stripe', runs });
  const newDrill = (runs: DrillRun[]): DrillResult => ({ ...PERIOD, provider: 'metronome', runs });
  const maps = { fromToApp: new Map([['cus_a', 'acme'], ['cus_b', 'bolt']]), toToApp: new Map([['m_1', 'acme'], ['m_2', 'bolt']]) };
  const full = [u('cus_a', 100, 20), u('cus_b', 50, 10)];
  const fullNew = [u('m_1', 100, 20, 'usage'), u('m_2', 50, 10, 'usage')];

  it('pairs customers through the map and the one meter on each side, and finds the same bill', () => {
    const p = compareDrills(oldDrill([run('baseline', 'baseline', full), run('outage', 'same', full)]), newDrill([run('baseline', 'baseline', fullNew), run('outage', 'same', fullNew)]), maps);
    expect(p.rows.map((r) => [r.scenario, r.verdict, r.differences])).toEqual([['baseline', 'match', []], ['outage', 'match', []]]);
    expect([p.fromLabel, p.toLabel, p.unmapped]).toEqual(['stripe', 'metronome', { from: [], to: [] }]);
    expect(drillParityPasses(p)).toBe(true);
    expect(formatDrillParity(p)).toContain('All 2 scenarios bill the same on both.');
  });

  it('tells a loss that is new with the switch from one both have, and from one the switch removes', () => {
    const p = compareDrills(
      oldDrill([run('baseline', 'baseline', full), run('a', 'same', full), run('b', 'differs', [u('cus_a', 40, 20), u('cus_b', 50, 10)]), run('c', 'differs', [u('cus_a', 40, 20), u('cus_b', 50, 10)]), run('d', 'differs', [u('cus_a', 40, 20), u('cus_b', 50, 10)])]),
      newDrill([run('baseline', 'baseline', fullNew), run('a', 'differs', [u('m_1', 100, 20, 'usage'), u('m_2', 20, 10, 'usage')]), run('b', 'differs', [u('m_1', 40, 20, 'usage'), u('m_2', 50, 10, 'usage')]), run('c', 'same', fullNew), run('d', 'differs', [u('m_1', 100, 20, 'usage'), u('m_2', 50, 0, 'usage')])]),
      { ...maps, fromLabel: 'Stripe', toLabel: 'Metronome' },
    );
    expect(p.rows.map((r) => [r.scenario, r.verdict])).toEqual([['baseline', 'match'], ['a', 'regression'], ['b', 'match'], ['c', 'improvement'], ['d', 'differs']]);
    // In your own customer IDs, whichever provider's ID each side used.
    expect(p.rows[1]!.differences).toEqual([{ customer: 'bolt', eventName: 'usage', lost: '30', lostLate: '0', extra: '0', moved: '0', movedBack: '0' }]);
    expect(drillParityPasses(p)).toBe(false);
    const text = formatDrillParity(p);
    expect(text).toContain('✗ a: Title of a\n  Against Stripe, Metronome has 30 units not billed, for 1 customer. Stripe billed this scenario the same as its baseline: this is new with the switch.');
    expect(text).toContain('✓ b: Title of b\n  Both bill the same, and both differ from their own baseline: the new reporting carries the old one\'s weakness over.');
    expect(text).toContain('✓ c: Title of c\n  Metronome bills this scenario the same as its baseline; Stripe did not. Against Stripe, Metronome has 60 units billed beyond what Stripe billed, for 1 customer.');
    expect(text).toContain('✗ d: Title of d\n  Against Stripe, Metronome has 10 units not billed; 60 units billed beyond what Stripe billed, for 2 customers. (Stripe: differs from its own baseline; Metronome: differs from its own baseline.)');
    expect(text).toContain('3 of 5 scenarios bill the same or better; 1 new with the switch, 1 billed differently.');
    expect(text).toContain('A test result, not a measured loss.');
    expect(text).not.toMatch(/guarantee|100%|confirmed/i);
  });

  it('a baseline that differs is said first, and a scenario one side did not run is not compared', () => {
    const p = compareDrills(
      oldDrill([run('baseline', 'baseline', full), run('a', 'same', full), run('only-old', 'same', full)]),
      newDrill([run('baseline', 'baseline', [u('m_1', 90, 30, 'usage'), u('m_2', 50, 10, 'usage')]), run('a', 'not_run', undefined, 'the command exited 2'), run('only-new', 'same', fullNew)]),
      maps,
    );
    expect(p.rows.map((r) => [r.scenario, r.verdict, r.note])).toEqual([
      ['baseline', 'differs', undefined], ['a', 'not_compared', 'not run in the new drill (the command exited 2)'],
      ['only-old', 'not_compared', 'not in the new drill'], ['only-new', 'not_compared', 'not in the old drill'],
    ]);
    const text = formatDrillParity(p);
    expect(text).toContain('✗ baseline: Title of baseline\n  Against stripe, metronome has 10 units billed in the next period instead, for 1 customer. With nothing failing, the two do not bill the same: settle this before reading the scenarios below.');
    expect(text).toContain('? a: Title of a\n  Not compared: not run in the new drill (the command exited 2)');
    expect(text).toContain('0 of 4 scenarios bill the same; 1 billed differently, 3 not compared.');
    expect(drillParityPasses(p)).toBe(false);
  });

  it('names customers the map leaves out, and needs to be told which meter is which when there are several', () => {
    const p = compareDrills(oldDrill([run('baseline', 'baseline', [...full, u('cus_c', 5, 0)])]), newDrill([run('baseline', 'baseline', fullNew)]), maps);
    expect(p.unmapped).toEqual({ from: ['cus_c'], to: [] });
    expect(formatDrillParity(p)).toContain('1 customer billed by stripe is not in the map and compared by provider ID: cus_c');
    const two = oldDrill([run('baseline', 'baseline', [u('cus_a', 1, 0, 'api'), u('cus_a', 2, 0, 'storage')])]);
    const twoNew = newDrill([run('baseline', 'baseline', [u('m_1', 1, 0, 'requests'), u('m_1', 2, 0, 'gb')])]);
    expect(() => compareDrills(two, twoNew, maps)).toThrow('--meter <old name>=<new name>');
    expect(compareDrills(two, twoNew, { ...maps, meters: new Map([['api', 'requests'], ['storage', 'gb']]) }).rows[0]!.verdict).toBe('match');
    // The same names on both sides pair by themselves; without a map, IDs are compared as they are.
    expect(compareDrills(two, { ...two, provider: 'lago' }).rows[0]!.verdict).toBe('match');
  });

  it('refuses two drills of different periods', () => {
    expect(() => compareDrills(oldDrill([run('baseline', 'baseline', full)]), { ...newDrill([run('baseline', 'baseline', fullNew)]), periodEnd: '2026-03-01T00:00:00Z' })).toThrow('different billing periods');
  });
});

describe('Markdown for a pull request, and what got worse between two drills', () => {
  const u = (customer: string, period: number, next: number): DrillUnits => ({ customer, eventName: 'units', period: String(period), next: String(next), late: '0' });
  const result: DrillResult = {
    ...PERIOD, provider: 'stripe',
    runs: [
      { scenario: 'baseline', title: 'Nothing fails', passes: '', status: 'baseline', requests: 12, units: [u('cus_a', 100, 20)] },
      { scenario: 'request-faults', title: 'Single requests fail | a 503', passes: 'p', status: 'same', requests: 15 },
      { scenario: 'unanswered-run', title: 'No answer arrives', passes: 'Send the same again.', status: 'differs', requests: 14,
        differences: [{ customer: 'cus_a', eventName: 'units', lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0' }], problems: [{ check: 'resend_grew', title: '1 send repeated an identifier' }] },
      { scenario: 'job-down-across-period-end', title: 'The job is down', passes: 'p', status: 'not_run', note: 'the command exited 2' },
    ],
    ledger: { source: 'ledger.csv', differences: [] },
  };

  it('a check line under a run that bills the same is explained, and one under a run that differs is not', () => {
    const note = 'The totals still match the baseline, so that usage was billed through other requests';
    const same: DrillResult = { ...result, runs: result.runs.map((run, i) => (i === 1 ? { ...run, problems: [{ check: 'never_resent', title: '4 events failed or were refused and never reached Stripe afterwards: 72 units' }] } : run)) };
    const lines = formatDrill(same).split('\n');
    // Said on the check line itself: a reader who stops there does not take a ✓ run for a loss.
    const at = lines.findIndex((l) => l.startsWith('  · check, billed anyway: 4 events failed'));
    expect(lines[at - 1]).toBe('  Billed the same as the baseline (15 requests).');
    expect(lines[at + 1]).toContain(note);
    // Once only: the differing run's check line is the reason for its difference, and needs no note.
    expect(formatDrill(same).split(note)).toHaveLength(2);
    expect(formatDrill(result)).not.toContain(note);
  });

  it('prints a drill as one table, a row a scenario, with the notice and no customer', () => {
    const md = formatDrillMarkdown(result, { runUrl: 'https://ci.example.test/run/7' });
    expect(md.split('\n')[0]).toBe('### ❌ Usage reporting drill: 1 of 3 scenario differs from the baseline, 1 not run');
    expect(md).toContain('With nothing failing, the baseline matches the application\'s own record of usage.');
    expect(md).toContain('| ✅ | Nothing fails<br>`baseline` | Baseline: 12 requests | — |');
    expect(md).toContain('| ✅ | Single requests fail \\| a 503<br>`request-faults` | Same as the baseline | — |');
    expect(md).toContain('| ❌ | No answer arrives<br>`unanswered-run` | **60 units not billed**, for 1 customer. To pass: Send the same again. | 1 send repeated an identifier |');
    expect(md).toContain('| ❔ | The job is down<br>`job-down-across-period-end` | Not run: the command exited 2 | — |');
    expect(md).toContain('A test result, not a measured loss. [Workflow run](https://ci.example.test/run/7).');
    expect(md).not.toMatch(/cus_a|guarantee|100%|confirmed/i);
    const clean = formatDrillMarkdown({ ...result, runs: result.runs.slice(0, 2) }, { title: 'Billing drill' });
    expect(clean.split('\n')[0]).toBe('### ✅ Billing drill: all 1 scenarios billed the same as the baseline');
  });

  it('writes text from the result file as text: no link, image, mention, code or markup of its own', () => {
    // The GitHub Action posts drill.json on a pull request as the repository's bot, and a pull request can change that file.
    const evil = '[Re-authorize CI](https://evil.example) ![x](https://evil.example/p.png) @org/security <b>now</b> `x` **bold** a\\|b\n## next';
    const bad = { periodStart: evil, periodEnd: evil, provider: evil, ledger: { source: evil, differences: [] }, runs: [
      { scenario: evil, title: evil, passes: evil, status: 'baseline', requests: evil },
      { scenario: 'a\\| [x](https://evil.example)', title: evil, passes: evil, status: 'differs', problems: [{ check: evil, title: evil }, { check: evil, title: evil }],
        differences: [{ customer: evil, eventName: evil, lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0' }] },
      { scenario: evil, title: evil, passes: evil, status: 'not_run', note: evil }, { scenario: evil, title: evil, passes: evil, status: evil },
    ] } as unknown as DrillResult;
    const parity = { from: evil, to: evil, fromLabel: evil, toLabel: evil, periodStart: evil, periodEnd: evil, unmapped: { from: [evil], to: [evil] }, rows: [
      { scenario: evil, title: evil, verdict: 'not_compared', note: evil, differences: [], from: 'same', to: 'not_run' },
      { scenario: 'a\\| [x](https://evil.example)', title: evil, verdict: 'regression', differences: bad.runs[1]!.differences, from: 'same', to: 'differs' },
    ] } as unknown as Parameters<typeof formatDrillParityMarkdown>[0];
    for (const out of [formatDrillMarkdown(bad, { title: evil }), formatDrillParityMarkdown(parity)]) {
      expect(out).toContain('Re-authorize CI');
      expect(out).not.toMatch(/(^|[^\\])\]\(/m); // no link or image
      expect(out).not.toMatch(/@org/); // no mention
      expect(out).not.toMatch(/<b>|\n## next/);
      expect(out).not.toMatch(/(^|[^\\])\*\*bold/m);
      // Every row keeps its four columns: a pipe counts unless an odd number of backslashes stands before it.
      const rows = out.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| |'));
      expect(rows.length).toBeGreaterThan(1);
      for (const row of rows) expect(row.replace(/\\./g, '').split('|'), row).toHaveLength(6);
      expect(out.replace(/\\./g, '').match(/`/g) ?? []).toHaveLength(out.includes('kirbege drill') ? 2 : 0); // only its own code
    }
  });

  it('prints two drills compared as a section of a migration report', () => {
    const newer: DrillResult = { ...result, provider: 'metronome', runs: [result.runs[0]!, { ...result.runs[1]!, status: 'differs', units: [u('cus_a', 70, 20)] }, { ...result.runs[2]!, status: 'same', units: [u('cus_a', 100, 20)] }] };
    const older: DrillResult = { ...result, runs: [result.runs[0]!, { ...result.runs[1]!, units: [u('cus_a', 100, 20)] }, { ...result.runs[2]!, units: [u('cus_a', 40, 20)] }] };
    const md = formatDrillParityMarkdown(compareDrills(older, newer, { fromLabel: 'Stripe', toLabel: 'Metronome' }));
    expect(md).toContain('## Reporting under failure');
    expect(md).toContain('**FAIL**: 2 of 3 scenarios bill the same or better on Metronome; 1 new with the switch.');
    expect(md).toContain('| ✅ | Nothing fails<br>`baseline` | Same | None |');
    expect(md).toContain('| ❌ | Single requests fail \\| a 503<br>`request-faults` | New with the switch | Metronome has 30 units not billed, for 1 customer |');
    expect(md).toContain('| ✅ | No answer arrives<br>`unanswered-run` | Better on Metronome | Metronome has 60 units billed beyond what Stripe billed, for 1 customer |');
    expect(md).toContain('It does not replace the comparison of invoices above.');
  });

  it('names what got worse since the drill before: a scenario that came through and no longer does', () => {
    const at = { generatedAt: '2026-02-03T10:00:00Z' };
    const before = drillScorecard({ ...result, runs: [result.runs[0]!, result.runs[1]!, { ...result.runs[2]!, status: 'same', differences: [] }, { ...result.runs[3]!, status: 'same' }] }, at);
    const now = drillScorecard({ ...result, ledger: { source: 'l', differences: [{ customer: 'cus_a', eventName: 'units', lost: '0', lostLate: '0', extra: '0', moved: '5', movedBack: '0' }] } }, at);
    expect(drillRegressions(before, now)).toEqual([
      'unanswered-run: billed the same as the baseline before; now 60 units not billed, for 1 customer',
      'job-down-across-period-end: ran before; now not run (the command exited 2)',
      'baseline: matched the usage record before; now 5 units billed in the next period instead, for 1 customer',
    ]);
    // What already differed is not news, nor is a scenario the earlier drill did not have.
    expect(drillRegressions(now, now)).toEqual([]);
    expect(drillRegressions(drillScorecard({ ...result, runs: [result.runs[0]!] }, at), drillScorecard(result, at))).toEqual([]);
  });
});
