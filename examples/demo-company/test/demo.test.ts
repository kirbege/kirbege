/**
 * The end-to-end demo runs in CI and fails if any number in its story changes: what the app lost, what Kirbege
 * finds inside the grace hour and two days later, the corrections it prepares, and the test that prevents it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../../packages/core/src/index.js';
// @ts-expect-error plain JavaScript example
import { runDemo } from '../demo.mjs';

let r: { simulate: { gaveUp: string[]; recorded: number; counted: Record<string, string> }; grace: AssuranceReport; late: AssuranceReport; graceText: string; lateText: string; buggy: { code: number; text: string }; fixed: { code: number; text: string } };
const dir = join(__dirname, '..');

beforeAll(async () => { r = await runDemo({ log: false }); }, 60_000);

describe('the Quillmark demo, from usage to prevention', () => {
  it('January: the outage drops two events and the lost response bills one twice', () => {
    expect(r.simulate.gaveUp).toEqual(['req_a4', 'req_c3']);
    expect(r.simulate.recorded).toBe(11);
    expect(r.simulate.counted).toEqual({ cus_atlas: '1300', cus_birch: '3100', cus_cedar: '1700', cus_delta: '3000' });
  });

  it('inside the grace hour: 160.00 still billable the normal way, the duplicate kept as potential', () => {
    const e = r.grace.exposure!;
    expect(e.revenueAtRisk).toEqual({ confirmedMinor: 16_000, potentialMinor: 0 });
    expect(e.paths.before_close).toEqual({ underMinor: 16_000, overMinor: 0, count: 2, nextDeadline: '2026-02-01T01:00:00Z' });
    expect(e.paths.credit).toEqual({ underMinor: 0, overMinor: 20_000, count: 1 });
    expect(e.paths.investigate).toEqual({ underMinor: 0, overMinor: 18_000, count: 1 });
    expect(r.graceText).toContain('Stripe closes this period\'s invoice at 2026-02-01 01:00 UTC, in 40m');
    const resend = readFileSync(join(dir, 'out/corrections/resend.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).body.identifier);
    expect(resend).toEqual(['req_a4', 'req_c3']);
  });

  it('two days later: the same money, only by hand', () => {
    const e = r.late.exposure!;
    expect(e.revenueAtRisk).toEqual({ confirmedMinor: 16_000, potentialMinor: 0 });
    expect(e.paths.before_close.count).toBe(0);
    expect(e.paths.manual).toEqual({ underMinor: 16_000, overMinor: 0, count: 2 });
    expect(e.paths.credit.overMinor).toBe(20_000);
  });

  it('the billing test fails on the shipped reporter and passes with the one-line fix', () => {
    expect(r.buggy.code).toBe(1);
    expect(r.buggy.text).toContain('customers.cus_test.usage: expected 1600, got 2500 (+900)');
    expect(r.fixed.code).toBe(0);
    expect(r.fixed.text).toContain('1 passed, 0 failed');
  });
});
