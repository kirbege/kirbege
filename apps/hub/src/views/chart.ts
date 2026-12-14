/**
 * The trend chart: per billing period, confirmed revenue found not billed, confirmed over-billing, and revenue recovered. Server-rendered
 * SVG (the hub allows no scripts): colors from CSS classes (validated for light and dark), one money axis, 4px
 * rounded bar tops on a shared baseline, a 2px gap between a period's bars, native tooltips, a legend, and the runs
 * table on the same page as its table view.
 */
import { html, type Raw } from './html.js';
import { money } from '../money.js';
import type { TrendRow } from '../queries.js';
import { exactMinor } from '@kirbege/core';

const W = 480;
const H = 180;
const PAD = { left: 60, right: 6, top: 10, bottom: 26 };

/** A bar with a 4px rounded top, anchored square to the baseline. */
function bar(x: number, y: number, w: number, h: number): string {
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((n) => n >= v)!;
}

const SERIES = [
  { key: 'found', cls: 's1', label: 'Confirmed, not billed' },
  { key: 'over', cls: 's2', label: 'Confirmed, over-billed' },
  { key: 'recovered', cls: 's3', label: 'Recovered' },
] as const;

/** The same numbers as a table: the chart's table view, and the whole view while there are too few periods to chart. */
function trendTable(data: { label: string; found: number; over: number; recovered: number }[], digits: number, currency: string | null): Raw {
  return html`<div class="scroll"><table><thead><tr><th>Billing period</th>${SERIES.map((s) => html`<th class="num">${s.label}</th>`)}</tr></thead>
<tbody>${data.map((d) => html`<tr><td>${d.label}</td>${SERIES.map((s) => html`<td class="num">${money(d[s.key], digits, currency)}</td>`)}</tr>`)}</tbody></table></div>`;
}

/**
 * `chartOnly` (the overview): the figure alone, and nothing while there are too few periods to chart; Reports has the
 * table for those.
 */
export function trendChart(rows: TrendRow[], digits: number, currency: string | null, opts: { chartOnly?: boolean } = {}): Raw {
  const data = rows.map((r) => ({ label: new Date(r.period_start).toISOString().slice(0, 7), found: exactMinor(r.found), over: exactMinor(r.over ?? 0), recovered: exactMinor(r.recovered), r }));
  if (data.length === 0 || data.every((d) => d.found === 0 && d.over === 0 && d.recovered === 0)) return html``;
  const title = `Found and recovered, per billing period${currency ? `, ${currency.toUpperCase()}` : ''}`;
  // A chart of one or two periods shows no trend: the table says the same, plainly.
  if (data.length < 3 && opts.chartOnly) return html``;
  if (data.length < 3) return html`<section class="trend"><h2 class="trend-title">${title}</h2>${trendTable(data, digits, null)}<p class="muted">A chart appears once there are three billing periods.</p></section>`;
  const max = niceMax(Math.max(...data.flatMap((d) => [d.found, d.over, d.recovered])));
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = plotW / data.length;
  const bw = Math.max(3, Math.min(20, (slot - 14) / 3));
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const ticks = [0, max / 2, max];
  const fmt = (minor: number) => money(Math.round(minor), digits, null);
  // Built with html``, like the rest of the page: the tooltips carry money and labels, which are escaped here too.
  const parts: Raw[] = [];
  for (const t of ticks) {
    parts.push(html`<line class="grid" x1="${PAD.left}" x2="${W - PAD.right}" y1="${y(t)}" y2="${y(t)}"/>`);
    parts.push(html`<text class="tick" x="${PAD.left - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`);
  }
  // Wide invisible hit targets first, under the bars: a period is easy to reach, and a bar keeps its own tooltip.
  data.forEach((d, i) => {
    parts.push(html`<rect class="hit" x="${PAD.left + slot * i}" y="${PAD.top}" width="${slot}" height="${plotH}"><title>${d.label}: ${money(d.found, digits, currency)} not billed · ${money(d.over, digits, currency)} over-billed · ${money(d.recovered, digits, currency)} recovered</title></rect>`);
  });
  data.forEach((d, i) => {
    const cx = PAD.left + slot * i + slot / 2;
    const left = cx - (bw * 3 + 4) / 2;
    SERIES.forEach((s, k) => {
      const v = d[s.key];
      parts.push(html`<path class="${s.cls}" d="${bar(left + k * (bw + 2), y(v), bw, PAD.top + plotH - y(v))}"><title>${d.label}: ${money(v, digits, currency)} ${s.label.toLowerCase()}</title></path>`);
    });
    if (data.length <= 12) parts.push(html`<text class="tick" x="${cx}" y="${H - 8}" text-anchor="middle">${d.label}</text>`);
  });
  parts.push(html`<line class="axis" x1="${PAD.left}" x2="${W - PAD.right}" y1="${PAD.top + plotH}" y2="${PAD.top + plotH}"/>`);
  return html`<figure class="trend">
  <figcaption><b>${title}</b>
    <span class="legend">${SERIES.map((s) => html`<span class="key ${s.cls}"></span>${s.label} `)}</span></figcaption>
  <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Confirmed revenue not billed, confirmed over-billing and revenue recovered, per billing period">${parts}</svg>
  <details><summary>Show as a table</summary>${trendTable(data, digits, null)}</details>
</figure>`;
}
