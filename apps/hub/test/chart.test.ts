/** The overview's trend chart: server-rendered SVG, read against the numbers it draws. */
import { describe, expect, it } from 'vitest';
import { trendChart } from '../src/views/chart.js';
import type { TrendRow } from '../src/queries.js';

const row = (month: number, found: number, over: number | null, recovered: number): TrendRow =>
  ({ period_start: new Date(Date.UTC(2026, month - 1, 1)), period_end: new Date(Date.UTC(2026, month, 1)), found: String(found), over: over as unknown as string, recovered });
const render = (rows: TrendRow[]) => trendChart(rows, 2, 'usd').toString();
/** Each bar's height (its path runs from the baseline up), by series class, in drawing order. */
const heights = (svg: string, cls: string) => [...svg.matchAll(new RegExp(`<path class="${cls}" d="([^"]*)"`, 'g'))].map(([, d]) => {
  if (!d) return 0;
  const [, base] = /^M[\d.]+,([\d.]+)/.exec(d)!;
  const top = Math.min(...[...d.matchAll(/[VQ,]\s?([\d.]+)/g)].map((m) => Number(m[1])).filter((n) => n <= Number(base)));
  return Math.round(Number(base) - top);
});

describe('trend chart', () => {
  it('draws nothing without periods, or when every period found and recovered nothing', () => {
    expect(render([])).toBe('');
    expect(render([row(1, 0, 0, 0), row(2, 0, null, 0), row(3, 0, 0, 0)])).toBe('');
  });

  it('with one or two periods, shows the same numbers as a table and says when a chart appears', () => {
    const out = render([row(1, 12345, 0, 0), row(2, 0, 500, 100)]);
    expect(out).not.toContain('<svg');
    expect(out).toContain('Found and recovered, per billing period, USD');
    expect(out).toMatch(/<td>2026-01<\/td><td class="num">123\.45<\/td>/);
    expect(out).toContain('A chart appears once there are three billing periods');
  });

  it('draws each series to scale on a rounded axis, with a tooltip per bar and the table behind it', () => {
    // The largest value, 80.00, rounds the axis up to 100.00; bars are drawn at their share of the 144px plot.
    const out = render([row(1, 8000, 0, 0), row(2, 4000, 2000, 1000), row(3, 0, null, 8000)]);
    expect(out).toContain('<svg');
    expect([...out.matchAll(/<text class="tick"[^>]*text-anchor="end">([^<]+)</g)].map((m) => m[1])).toEqual(['0.00', '50.00', '100.00']);
    expect(heights(out, 's1')).toEqual([115, 58, 0]); // found: 80, 40, 0 of 100
    expect(heights(out, 's2')).toEqual([0, 29, 0]); //   over: 0, 20, none (null counts as 0)
    expect(heights(out, 's3')).toEqual([0, 14, 115]); // recovered
    expect(out).toContain('<title>2026-02: 40.00 USD not billed · 20.00 USD over-billed · 10.00 USD recovered</title>');
    expect(out).toMatch(/<details><summary>Show as a table<\/summary>/);
    expect([...out.matchAll(/text-anchor="middle">(2026-\d\d)</g)].map((m) => m[1])).toEqual(['2026-01', '2026-02', '2026-03']);
  });
});
