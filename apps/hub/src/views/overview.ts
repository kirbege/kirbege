/** Reports, the list of reconciliations and one reconciliation's page, with their sections. */
import { html, type Raw } from './html.js';
import { trendChart } from './chart.js';
import type { TrendRow } from '../queries.js';
import { money } from '../money.js';
import type { Overview, RunRow } from '../queries.js';
import { categoryLabel, DELIVERY_PERCENTILE_MIN, deliverySummary, type Exposure } from '@kirbege/core';
import { countWords, when, otherCurrenciesNote, period, exposure, amountIn, csrfField, PATHS, until, COVERAGE_MARK, PROVIDER, secs, SOURCE_LABEL } from './parts.js';


/**
 * Revenue at risk: what the open issues are worth, and how each can be recovered (core exposure.ts, the same
 * numbers as the CLI report). Every number links to the issues behind it.
 */
export function riskSection(base: string, e: Exposure, digits: number, now: Date): Raw {
  const c = e.currency;
  const m = (minor: number) => money(minor, digits, c);
  const link = (q: string, label: string | Raw) => html`<a href="${base}/discrepancies?active=1${q ? `&${q}` : ''}">${label}</a>`;
  const both = (x: { underMinor: number; overMinor: number }) => html`${x.underMinor ? html`<span class="under">${m(x.underMinor)}</span> not billed` : ''}${x.underMinor && x.overMinor ? ', ' : ''}${x.overMinor ? html`<span class="over">${m(x.overMinor)}</span> over-billed` : ''}${!x.underMinor && !x.overMinor ? html`<span class="muted">no money</span>` : ''}`;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  return html`<section class="risk" aria-labelledby="risk-title">
<h2 id="risk-title">Revenue at risk</h2>
<div class="tiles">
  <div class="tile big"><span class="label">Confirmed, not billed</span><strong class="under">${m(e.revenueAtRisk.confirmedMinor)}</strong><small>${link('confidence=confirmed', n(e.confirmed.count, 'confirmed issue', 'confirmed issues'))}, proven by the data</small></div>
  <div class="tile big"><span class="label">Potential, not billed</span><strong>${m(e.revenueAtRisk.potentialMinor)}</strong><small>${link('confidence=potential', 'Not yet confirmed')}: never added to the confirmed amount</small></div>
  <div class="tile"><span class="label">Confirmed, over-billed</span><strong class="over">${m(e.confirmed.overMinor)}</strong><small>refund and dispute exposure${e.potential.overMinor ? `; ${m(e.potential.overMinor)} more potential` : ''}</small></div>
  ${e.investigateCount ? html`<div class="tile"><span class="label">To investigate</span><strong class="muted">${both(e.investigate)}</strong><small>${link('confidence=investigate', n(e.investigateCount, 'difference', 'differences'))} of this size, not yet explained: not counted as confirmed or potential</small></div>` : ''}
  <div class="tile"><span class="label">Recovered</span><strong class="ok-text">${m(e.recoveredMinor)}</strong><small>billed after all${e.refundedMinor ? `; ${m(e.refundedMinor)} credited back` : ''}${e.unevidencedMinor ? `; ${m(e.unevidencedMinor)} recorded without a provider document, not counted` : ''}</small></div>
</div>
<p class="muted">${link('', n(e.openCount, 'open issue', 'open issues'))} across <a href="${base}/customers">${n(e.customers, 'customer', 'customers')}</a> and ${n(e.periods, 'billing period', 'billing periods')}${e.investigateCount ? html`; ${link('confidence=investigate', `${e.investigateCount} to investigate`)}, sized above and counted in neither amount` : ''}.</p>
<h2>How it can be recovered</h2>
<div class="paths">${PATHS.map((p) => {
    const t = e.paths[p.key];
    return html`<a class="path${t.count ? '' : ' empty'}${p.key === 'before_close' && t.count ? ' urgent' : ''}" href="${base}/discrepancies?active=1&amp;path=${p.key}">
  <span class="label">${p.title}</span>
  <strong>${both(t)}</strong>
  <small>${n(t.count, 'issue', 'issues')}${t.nextDeadline ? html` · first deadline ${when(t.nextDeadline)}, <b>${until(t.nextDeadline, now)}</b>` : ''}</small>
  <small class="muted">${p.how}</small>
</a>`;
  })}</div>
${e.byCategory.length ? html`<h2>Where the money is</h2>
<div class="scroll"><table>
<thead><tr><th>Category</th><th class="num">Confirmed, not billed</th><th class="num">Confirmed, over-billed</th><th class="num">Potential</th><th class="num">Issues</th></tr></thead>
<tbody>${e.byCategory.map((k) => html`<tr>
  <td>${link(`category=${encodeURIComponent(k.category)}`, categoryLabel(k.category))}</td>
  <td class="num">${k.confirmed.underMinor ? html`<span class="under">${m(k.confirmed.underMinor)}</span>` : ''}</td>
  <td class="num">${k.confirmed.overMinor ? html`<span class="over">${m(k.confirmed.overMinor)}</span>` : ''}</td>
  <td class="num muted">${k.potential.underMinor || k.potential.overMinor ? both(k.potential) : ''}</td>
  <td class="num">${k.confirmed.count + k.potential.count}</td>
</tr>`)}</tbody></table></div>` : ''}
${e.byProvider.length > 1 ? html`<h2>By provider</h2>
<div class="scroll"><table><thead><tr><th>Provider</th><th class="num">Confirmed</th><th class="num">Potential</th></tr></thead>
<tbody>${e.byProvider.map((p) => html`<tr><td>${p.provider === 'unknown' ? 'unknown' : link(`provider=${encodeURIComponent(p.provider)}`, PROVIDER[p.provider] ?? p.provider)}</td><td class="num">${both(p.confirmed)}</td><td class="num muted">${both(p.potential)}</td></tr>`)}</tbody></table></div>` : ''}
${outcomesSection(base, e, m)}
<details class="defs"><summary>How these numbers are counted</summary>
<ul>
  <li><b>Confirmed</b> issues are proven by your data: an event no request carried, a total the provider itself reports, an invoice that disagrees with your plan. Only they count as confirmed money.</li>
  <li><b>Potential</b> issues rest on Kirbege's model of the provider's rules or a heuristic match, or something a confirmed amount needs is not known (the issue's evidence says what). They are shown beside the confirmed amount and never added to it. Differences to investigate are shown with their size, in a box of their own, and are part of neither amount.</li>
  <li>Each issue is counted once, however many reconciliations report it, and each sits on exactly one recovery path. Amounts are priced at the margin, so a customer's issues add up to their difference exactly.</li>
  <li>A deadline comes from the provider's rules: when the invoice closes, and the provider's age and cancellation limits. Past it, the issue moves to billing by hand or a credit.</li>
  <li><b>Outcomes</b> are what people recorded when settling issues. Prevented, billed after and credited are the amounts entered as actually recovered; written off counts the impact of confirmed issues only.</li>
</ul></details>
</section>`;
}

/** Settled issues by outcome: the numbers a revenue-assurance team reports upward. Each links to its issues. */
function outcomesSection(base: string, e: Exposure, m: (minor: number) => string): Raw {
  const o = e.outcomes;
  if (!o) return html``;
  const settled = o.prevented.count + o.overPrevented.count + o.billedAfter.count + o.credited.count + o.writtenOff.count + o.falsePositive + o.ignored;
  if (settled === 0) return html``;
  const n = (k: number) => `${k} ${k === 1 ? 'issue' : 'issues'}`;
  const tile = (resolution: string, label: string, x: { minor: number; count: number }, note: string, cls = '') => html`<a class="path${x.count ? '' : ' empty'}" href="${base}/discrepancies?resolution=${resolution}">
  <span class="label">${label}</span><strong class="${cls}">${m(x.minor)}</strong><small>${n(x.count)} · ${note}</small></a>`;
  return html`<h2>Outcomes</h2>
<div class="paths">
  ${tile('usage_corrected', 'Prevented', o.prevented, 'usage not billed, fixed in the provider before the invoice', 'ok-text')}
  ${o.overPrevented.count ? tile('usage_corrected', 'Over-billing stopped', o.overPrevented, 'fixed in the provider before the invoice; not revenue recovered') : ''}
  ${tile('invoiced', 'Billed after the invoice', o.billedAfter, 'invoice items, one-off charges', 'ok-text')}
  ${tile('credited', 'Credited back', o.credited, 'over-billing returned')}
  ${tile('written_off', 'Written off', o.writtenOff, 'confirmed issues\' impact')}
</div>
${o.falsePositive || o.ignored ? html`<p class="muted">${o.falsePositive ? html`<a href="${base}/discrepancies?resolution=not_an_issue">${o.falsePositive} not an issue</a>` : ''}${o.falsePositive && o.ignored ? '; ' : ''}${o.ignored ? html`<a href="${base}/discrepancies?status=ignored">${o.ignored} ignored</a>` : ''}.</p>` : ''}`;
}

/** Which links of the billing chain the latest reconciliation checked: a clean result means only as much as this. */
function coverageSection(r: RunRow, orgHref?: string): Raw {
  const c = r.coverage;
  if (!c) return html``;
  return html`<section aria-labelledby="coverage-title">
<h2 id="coverage-title">Chain coverage: ${c.checked} of ${c.of} links checked${c.partial ? `, ${c.partial} in part` : ''}</h2>
<p class="muted">The billing chain runs from the usage your application recorded to the invoice. The latest reconciliation checked a link when it had both sides to compare, so a clean result means only as much as the links it checked.${orgHref ? html` <a href="${orgHref}">Coverage across all projects</a>` : ''}</p>
<ul class="coverage">${c.checks.map((k) => html`<li class="cov-${k.state}"><span class="cov-mark" aria-hidden="true">${COVERAGE_MARK[k.state]?.mark ?? ''}</span><b>${k.label}</b> <span class="cov-state">${COVERAGE_MARK[k.state]?.word ?? k.state}</span><br><small>${k.detail}</small></li>`)}</ul>
</section>`;
}

/** The latest period's path from usage to invoice, with the close time and how fast events arrive. */
function closeTimeline(r: RunRow, now: Date): Raw {
  const c = r.close;
  if (!c) return html``;
  const P = PROVIDER[c.provider ?? ''] ?? 'The provider';
  const closed = c.state === 'closed' || Date.parse(c.closesAt) <= now.getTime();
  const d = c.delivery;
  const slow = d && (d.events >= DELIVERY_PERCENTILE_MIN ? d.p95Seconds : d.maxSeconds) > c.graceSeconds;
  // The billed units are the provider's own only when the report read them; from a send log alone they are a prediction.
  const counted = r.coverage?.checks.find((k) => k.key === 'counted')?.state;
  const predicted = counted === 'partial';
  return html`<section class="timeline-wrap" aria-label="Invoice close for the latest period">
<h2>Invoice close, ${period(r.period_start, r.period_end)}</h2>
<ol class="timeline">
  <li><span class="label">Usage happens</span><strong>${period(r.period_start, r.period_end)}</strong><small>${r.summary.ledgerUnits} units recorded</small></li>
  <li class="${slow ? 'warn' : ''}"><span class="label">Sent to ${P}</span><strong>${d ? `median ${secs(d.p50Seconds)}` : '—'}</strong><small>${d ? `${d.events >= DELIVERY_PERCENTILE_MIN ? `95% within ${secs(d.p95Seconds)}` : `${d.events} event${d.events === 1 ? '' : 's'}, slowest ${secs(d.maxSeconds)}`}${slow ? ', longer than the grace period' : ''}` : 'needs a send log'}</small></li>
  <li><span class="label">${predicted ? 'Predicted for' : 'Counted by'} ${P}</span><strong>${r.summary.billedUnits ?? '—'}</strong><small>${counted === 'checked' ? 'units billed, from the provider\'s totals' : predicted ? 'units billed, predicted from what was sent: not read from the provider' : 'units billed'}</small></li>
  <li class="${closed ? 'done' : 'urgent'}"><span class="label">Invoice finalized</span><strong>${when(c.closesAt)}</strong><small>${closed ? 'closed: what is still wrong is billed or credited by hand' : `${until(c.closesAt, now)}; grace ${secs(c.graceSeconds)} after the period`}</small></li>
</ol>
${!closed && (c.fixable.length || c.notYetSent.events) ? html`<p>${c.fixable.length ? `${c.fixable.length} issue${c.fixable.length === 1 ? '' : 's'} can still be fixed the normal way${fixableMoney(r)}. ` : ''}${c.notYetSent.events ? `${c.notYetSent.events} event${c.notYetSent.events === 1 ? ' is' : 's are'} not in the send log yet and may still be on ${c.notYetSent.events === 1 ? 'its' : 'their'} way.` : ''}</p>` : ''}
</section>`;
}

/**
 * Reports: where the money is across periods, how it can be recovered, what was recovered, trends, coverage, exports.
 * The overview links here for depth; finance reads it for the numbers it reports upward.
 */
export function reportsPage(base: string, o: Overview, extra: { exposure: Exposure | null; trend: TrendRow[]; now: Date; runs: RunRow[]; orgCoverageHref: string; auditHref: string | null }): Raw {
  const d = o.minorUnitDigits;
  const c = o.currency;
  if (!o.lastRun) return html`<header class="page-head"><h1>Reports</h1><p class="sub">Revenue exposure, recovery and trends, across billing periods.</p></header><p class="empty-note">Reports fill in once the first reconciliation is uploaded. <a href="${base}">See how to start</a>.</p>`;
  return html`<header class="page-head"><h1>Reports</h1><p class="sub">Revenue exposure, recovery and trends across billing periods, as of the latest reconciliation (${period(o.lastRun.period_start, o.lastRun.period_end)}). Amounts in ${(c ?? '').toUpperCase()}.</p></header>
<div class="toolbar no-print"><span class="muted">Download:</span>
  <a class="btn ghost" href="${base}/discrepancies.csv">All issues (CSV)</a>
  <a class="btn ghost" href="${base}/charges.csv" title="Open, confirmed issues, proposed to bill or credit by hand after checking each against the contract">Charges to bill (CSV)</a>
  <a class="btn ghost" href="${base}/close">Month-end close</a>
  ${extra.auditHref ? html`<a class="btn ghost" href="${extra.auditHref}">Audit log</a>` : ''}
</div>
${otherCurrenciesNote(o.others)}
${extra.exposure ? riskSection(base, extra.exposure, d, extra.now) : ''}
${trendChart(extra.trend, d, c)}
${closeTimeline(o.lastRun, extra.now)}
${coverageSection(o.lastRun, extra.orgCoverageHref)}
<h2>Recent reconciliations</h2>
${runsTable(base, extra.runs.slice(0, 10))}`;
}

function runsTable(base: string, runs: RunRow[]): Raw {
  const zero = html`<span class="muted">0</span>`;
  if (runs.length === 0) return html`<p class="empty-note">No reconciliations yet. Each one appears here when <code>kirbege assure --upload</code> runs, or the Stripe scan does.</p>`;
  return html`<div class="scroll"><table>
<thead><tr><th>Uploaded</th><th>Billing period</th><th>Result</th><th class="num">Customers</th><th class="num">Confirmed, not billed</th><th class="num">Confirmed, over-billed</th></tr></thead>
<tbody>${runs.map((r) => html`<tr>
  <td class="nowrap"><a href="${base}/runs/${r.id}">${when(r.uploaded_at)}</a></td><td class="nowrap">${period(r.period_start, r.period_end)}</td>
  <td>${r.summary.discrepancies === 0 ? html`<span class="tag ok">No issues</span>` : html`${r.summary.discrepancies} issue${r.summary.discrepancies === 1 ? '' : 's'}${r.new_count ? html`, <b>${r.new_count} new</b>` : ''}`}</td>
  <td class="num">${r.summary.customers}</td>
  <td class="num">${amountIn(r.summary.confirmedUnderBilledMinor, 'under', r.minor_unit_digits, r.currency) || zero}</td>
  <td class="num">${amountIn(r.summary.confirmedOverBilledMinor, 'over', r.minor_unit_digits, r.currency) || zero}</td>
</tr>`)}</tbody></table></div>`;
}

export interface FailureRow { id: string; reported_at: Date; period_start: Date | null; period_end: Date | null; message: string; cli_version: string | null }

export function runsPage(base: string, runs: RunRow[], failures: FailureRow[] = []): Raw {
  const latest = runs[0];
  const failedSince = latest ? failures.filter((f) => new Date(f.reported_at) > new Date(latest.uploaded_at)) : failures;
  return html`<header class="page-head"><h1>Reconciliations</h1><p class="sub">Each time Kirbege compared your usage records with what your billing provider counted and invoiced: when, for which period, and what it found. One with no issues means everything it checked was billed.</p></header>
${failedSince.length ? html`<p class="status-line fail" role="status"><b>${failedSince.length} reconciliation${failedSince.length === 1 ? '' : 's'} failed since the last successful upload.</b> <span class="mono">${failedSince[0]!.message}</span> <a href="${base}/connect">Integrations</a></p>` : ''}
${runsTable(base, runs)}
${failures.length ? html`<h2>Failed reconciliations</h2>
<p class="muted">Reconciliations that stopped before they could upload a report, as reported by the CLI.</p>
<div class="scroll"><table><thead><tr><th>When</th><th>Period</th><th>Error</th></tr></thead>
<tbody>${failures.map((f) => html`<tr><td>${when(f.reported_at)}</td><td>${f.period_start && f.period_end ? period(f.period_start, f.period_end) : '—'}</td><td class="mono">${f.message}</td></tr>`)}</tbody></table></div>` : ''}
<p class="muted">Tests of the code that reports your usage, through outages and lost answers, are under <a href="${base}/drills">Reporting drills</a>.</p>`;
}

export interface AnomalyRow {
  customer: string; kind: string; previous: string; current: string; change_pct: number | null; period_start: Date; period_end: Date;
  baseline_periods?: number; review?: 'problem' | 'expected' | null; review_note?: string | null; reviewed_at?: Date | null;
}

/** The columns every anomaly list selects. */
export const ANOMALY_COLUMNS = 'customer, kind, previous, current, change_pct, period_start, period_end, baseline_periods, review, review_note, reviewed_at';

export function anomaliesTable(rows: AnomalyRow[], review?: { base: string; csrf: string; back?: string }): Raw {
  const what: Record<string, string> = { stopped: 'stopped', dropped: 'fell', spiked: 'jumped', submitted_stopped: 'stopped reaching the provider', submitted_dropped: 'fell at the provider' };
  const reviewed = (a: AnomalyRow) => html`<span class="chip">${a.review === 'problem' ? 'A problem' : 'Expected'}</span>${a.reviewed_at ? html` <span class="muted">${when(a.reviewed_at)}</span>` : ''}${a.review_note ? html`<br><span class="muted">${a.review_note}</span>` : ''}`;
  const form = (a: AnomalyRow) => html`<form method="post" action="${review!.base}/anomalies/review" class="inline">${csrfField(review!.csrf)}
${review!.back ? html`<input type="hidden" name="back" value="${review!.back}">` : ''}<input type="hidden" name="customer" value="${a.customer}"><input type="hidden" name="kind" value="${a.kind}">
<input type="hidden" name="period_start" value="${new Date(a.period_start).toISOString()}"><input type="hidden" name="period_end" value="${new Date(a.period_end).toISOString()}">
<input name="note" size="16" maxlength="1000" placeholder="Why (optional)" aria-label="Why, for ${a.customer}">
<button class="link" name="review" value="problem">A problem</button> <button class="link" name="review" value="expected">Expected</button></form>`;
  return html`<div class="scroll"><table><thead><tr><th>Customer</th><th>Change</th><th class="num">Usual</th><th class="num">This period</th><th>Review</th></tr></thead>
<tbody>${rows.map((a) => html`<tr><td class="mono">${a.customer}</td><td><span class="${a.kind === 'spiked' ? 'over' : 'under'}">${what[a.kind] ?? a.kind}${a.change_pct === null || a.kind.endsWith('stopped') ? '' : ` by ${Math.abs(a.change_pct)}%`}</span></td><td class="num">${a.previous}</td><td class="num">${a.current}</td>
<td>${a.review ? reviewed(a) : review ? form(a) : html`<span class="muted">Not reviewed</span>`}</td></tr>`)}</tbody></table></div>
<p class="muted">Recorded usage, against each customer's usual: the median of up to six earlier periods${rows[0]?.baseline_periods ? ` (here ${rows[0].baseline_periods})` : ''}. A real change, or usage no longer recorded (or recorded twice): your records and the provider can agree while both are wrong. Mark each one a problem or expected, so the next person knows; the thresholds are in Settings.</p>`;
}

/** " (50.00 USD not billed and 500.00 USD over-billed, confirmed)": what can still be put right before the close, each way apart. */
function fixableMoney(r: RunRow): string {
  const c = r.close!;
  const parts = [c.fixableUnderMinor ? `${money(c.fixableUnderMinor, r.minor_unit_digits, r.currency)} not billed` : '', c.fixableOverMinor ? `${money(c.fixableOverMinor, r.minor_unit_digits, r.currency)} over-billed` : ''].filter(Boolean);
  return parts.length ? ` (${parts.join(' and ')}, confirmed)` : '';
}

/** The reconciliation's close window: when the invoice closes, what could be fixed before it, how fast events arrived. */
function closeSection(r: RunRow): Raw {
  const c = r.close;
  if (!c) return html``;
  const P = PROVIDER[c.provider ?? ''] ?? 'The provider';
  const d = r.minor_unit_digits;
  return html`<h2>Invoice close</h2>
<p>${c.state === 'closed' ? `${P} had closed this period's invoice (${when(c.closesAt)}) when this reconciliation was made: corrections are by hand.` : `${P} closes this period's invoice at ${when(c.closesAt)}.`}
${c.state !== 'closed' ? (c.fixable.length ? ` ${c.fixable.length} issue${c.fixable.length === 1 ? '' : 's'} could be fixed the normal way before then${fixableMoney(r)}.` : ' Nothing needed fixing before then.') : ''}
${c.notYetSent.events ? ` ${c.notYetSent.events} event${c.notYetSent.events === 1 ? ' was' : 's were'} not in the send log yet.` : ''}</p>
${c.state !== 'closed' && c.fixable.length ? html`<table><thead><tr><th>By</th><th>Customer</th><th>Do</th><th class="num">Amount</th></tr></thead><tbody>
${c.fixable.slice(0, 50).map((f) => html`<tr><td>${when(f.deadline)}</td><td>${f.customer}</td><td>${f.action === 'cancel' ? 'Cancel the duplicate' : 'Send the usage'}${f.confidence === 'potential' ? ' (potential)' : ''}</td><td class="num">${exposure(f.amountMinor, d, r.currency)}</td></tr>`)}
</tbody></table>` : ''}
${c.delivery ? html`<p>Delivery to ${P === 'The provider' ? 'the provider' : P}: ${c.delivery.events} event${c.delivery.events === 1 ? '' : 's'} · ${deliverySummary(c.delivery, secs)}${c.delivery.afterClose ? ` · ${c.delivery.afterClose} arrived after the close` : ''}</p>` : ''}
${c.notes.length ? html`<ul>${c.notes.map((n) => html`<li>${n}</li>`)}</ul>` : ''}`;
}

/** On the overview, while the latest reconciliation's invoice is still open. */
export function closeBanner(base: string, r: RunRow, now: Date): Raw {
  const c = r.close;
  if (!c || c.state === 'closed' || Date.parse(c.closesAt) <= now.getTime() || c.fixable.length === 0) return html``;
  const P = PROVIDER[c.provider ?? ''] ?? 'The provider';
  return html`<div class="flash banner warn"><span><strong>${P} closes the invoice for ${period(r.period_start, r.period_end)} at ${when(c.closesAt)}.</strong>
${c.fixable.length} issue${c.fixable.length === 1 ? '' : 's'}${fixableMoney(r)} can still be fixed the normal way until then, as of the reconciliation at ${when(r.generated_at)}.
<a href="${base}/runs/${r.id}">See what to send</a></span></div>`;
}

export function runPage(base: string, r: RunRow & { warnings: string[]; not_checked: string[] }, anomalies: AnomalyRow[] = [], review?: { csrf: string }): Raw {
  const s = r.summary;
  const d = r.minor_unit_digits;
  const confirmed = [amountIn(s.confirmedUnderBilledMinor, 'under', d, r.currency), amountIn(s.confirmedOverBilledMinor, 'over', d, r.currency)];
  return html`<header class="page-head"><h1>Reconciliation for ${period(r.period_start, r.period_end)}</h1><p class="sub">Uploaded ${when(r.uploaded_at)}. ${s.discrepancies === 0 ? 'No issues: everything this reconciliation compared was billed as recorded.' : `${s.discrepancies} issue${s.discrepancies === 1 ? '' : 's'}, ${r.new_count} new.`}</p></header>
<dl class="facts">
  <dt>Billing period</dt><dd>${period(r.period_start, r.period_end)} <span class="muted mono">${new Date(r.period_start).toISOString().slice(0, 10)} to ${new Date(r.period_end).toISOString().slice(0, 10)}</span></dd>
  <dt>Generated</dt><dd>${when(r.generated_at)}${r.cli_version ? ` · CLI ${r.cli_version}` : ''}</dd>
  <dt>Plan</dt><dd>${r.plan}</dd>
  ${Object.entries(r.sources).map(([k, v]) => html`<dt>${SOURCE_LABEL[k] ?? k}</dt><dd>${v}</dd>`)}
  <dt>Usage compared</dt><dd>${s.ledgerRecords} records in your usage records, ${s.ledgerUnits} units${s.billedUnits === null ? '' : html`; ${s.billedUnits} units ${countWords((r as RunRow & { customers?: { billedSource?: string | null }[] }).customers)}`}</dd>
  <dt>Issues</dt><dd>${s.discrepancies}, ${r.new_count} new</dd>
  <dt>Confirmed</dt><dd>${confirmed[0] ? html`${confirmed[0]} not billed` : ''}${confirmed[0] && confirmed[1] ? ' · ' : ''}${confirmed[1] ? html`${confirmed[1]} over-billed` : ''}${!confirmed[0] && !confirmed[1] ? html`<span class="muted">no money</span>` : ''}</dd>
</dl>
<p>${r.plan === 'stripe scan' ? html`A scan reads a window of time, and each issue it found keeps its own billing period. <a href="${base}/discrepancies?active=1">See open issues</a>` : html`<a href="${base}/discrepancies?period=${encodeURIComponent(`${new Date(r.period_start).toISOString()}/${new Date(r.period_end).toISOString()}`)}">Issues for this period</a>`}</p>
${closeSection(r)}
${anomalies.length ? html`<h2>Unusual usage</h2>${anomaliesTable(anomalies, review ? { base, csrf: review.csrf, back: `runs/${r.id}` } : undefined)}` : ''}
${r.warnings.length ? html`<h2>Warnings</h2><ul>${r.warnings.map((w) => html`<li>${w}</li>`)}</ul>` : ''}
${(r as RunRow & { compared?: string[] }).compared?.length ? html`<h2>Compared</h2><ul>${(r as RunRow & { compared?: string[] }).compared!.map((w) => html`<li>${w}</li>`)}</ul>` : ''}
<h2>Not compared</h2><ul>${r.not_checked.map((w) => html`<li>${w}</li>`)}</ul>`;
}
