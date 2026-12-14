/**
 * The grid in examples/drill/README.md: four ways of reporting usage, drilled on Stripe and on Metronome. This test
 * runs the example and holds the README to what it printed.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DrillDifference, DrillResult } from '@kirbege/core';
import { main } from '../src/cli.js';

const EXAMPLE = fileURLToPath(new URL('../../../examples/drill/', import.meta.url));
const README = readFileSync(join(EXAMPLE, 'README.md'), 'utf8');
const SCENARIOS = ['request-faults', 'outage-across-period-end', 'long-outage-across-period-end', 'unanswered-run', 'unanswered-at-period-end', 'rate-limited-at-period-end', 'job-down-across-period-end'];

const sum = (ds: DrillDifference[], k: 'lost' | 'lostLate' | 'extra' | 'moved') => ds.reduce((t, d) => t + Number(d[k]), 0);
/** One cell of the grid, as the README writes it. */
function cell(ds: DrillDifference[] | undefined): string {
  if (!ds?.length) return '✓';
  const lost = sum(ds, 'lost');
  const late = sum(ds, 'lostLate');
  return [late ? `${late} late` : '', lost - late ? `${lost - late} lost` : '', sum(ds, 'extra') ? `${sum(ds, 'extra')} twice` : '', sum(ds, 'moved') ? `${sum(ds, 'moved')} next period` : ''].filter(Boolean).join(', ');
}
async function drill(pattern: string, provider: 'stripe' | 'metronome') {
  const out = mkdtempSync(join(tmpdir(), 'kirbege-patterns-'));
  await main(['drill', '--period-start', '2026-01-01T00:00:00Z', '--period-end', '2026-02-01T00:00:00Z', '--out', out, '--fail-on', 'never', ...(provider === 'metronome' ? ['--quantity-property', 'units'] : []),
    '--', process.execPath, join(EXAMPLE, 'reporter.mjs'), pattern, provider], { stdout: () => undefined, stderr: () => undefined, color: false, env: { ...process.env, APP: undefined, PROVIDER: undefined } });
  const r = JSON.parse(readFileSync(join(out, 'drill.json'), 'utf8')) as DrillResult;
  const by = new Map(r.runs.map((x) => [x.scenario, x]));
  return { baseline: cell(r.ledger?.differences), cells: SCENARIOS.map((s) => (by.get(s)!.status === 'not_run' ? 'not run' : cell(by.get(s)!.differences))) };
}

describe('examples/drill: four ways of reporting usage, on Stripe and on Metronome', () => {
  it('each pattern comes out as the README says', async () => {
    const patterns = ['growing', 'hourly', 'hourly-drop', 'hourly-new-id'] as const;
    const runs = await Promise.all(patterns.flatMap((p) => (['stripe', 'metronome'] as const).map(async (provider) => ({ p, provider, ...(await drill(p, provider)) }))));
    const got = Object.fromEntries(runs.map((r) => [`${r.p} ${r.provider}`, [r.baseline, ...r.cells]]));
    expect(got).toEqual({
      'growing stripe': ['110 next period', '180 lost', '120 next period', '360 next period', '120 lost', '120 lost', '120 next period', '600 next period'],
      'growing metronome': ['110 next period', '180 lost', '120 next period', '360 next period', '120 lost', '120 lost', '120 next period', '600 next period'],
      'hourly stripe': ['✓', '✓', '240 late', '480 late', '✓', '✓', '✓', '720 late'],
      'hourly metronome': ['✓', '✓', '✓', '✓', '✓', '✓', '✓', '✓'],
      'hourly-drop stripe': ['✓', '240 lost', '240 lost', '720 lost', '✓', '✓', '120 lost', '720 late'],
      'hourly-drop metronome': ['✓', '240 lost', '240 lost', '720 lost', '✓', '✓', '120 lost', '✓'],
      'hourly-new-id stripe': ['✓', '60 twice', '240 late', '480 late', '120 twice', '120 twice', '✓', '720 late'],
      'hourly-new-id metronome': ['✓', '60 twice', '✓', '✓', '120 twice', '120 twice', '✓', '✓'],
    });
    // The README's two tables are these rows.
    for (const [key, cells] of Object.entries(got)) {
      const [pattern, provider] = key.split(' ') as [string, string];
      const table = README.slice(README.indexOf(provider === 'stripe' ? '### On Stripe' : '### On Metronome'));
      expect(table, key).toContain(`| \`${pattern}\` | ${cells.join(' | ')} |`);
    }
  }, 120_000);
});
