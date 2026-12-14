/** Reporting drills: the scorecards `kirbege drill --upload` sent, as a list and one by one. */
import { describeDifferenceTotals, drillRegressions, drillVerdict, PROVIDER_NAMES, type DrillScorecard, type DrillScorecardRun } from '@kirbege/core';
import { html, type Raw } from './html.js';
import { period, when } from './parts.js';
import { drillRowVerdict, type DrillRow } from '../drills.js';

const WHAT = 'A drill runs your usage reporting through a fixed set of failures around the end of a billing period, against a stand-in for your billing provider, and compares what each one would bill with a run where nothing failed.';
const NOT = 'It tests your reporting code against the provider\'s rules as Kirbege models them. It is not a finding about a real invoice, and a difference is not a measured loss.';

const commit = (r: Pick<DrillRow, 'commit_sha' | 'ref_name'>): Raw => html`${r.commit_sha ? html`<span class="mono">${r.commit_sha.slice(0, 10)}</span>` : html`<span class="muted">—</span>`}${r.ref_name ? html` <span class="muted">${r.ref_name}</span>` : ''}`;
const result = (r: Pick<DrillRow, 'scenarios' | 'differing' | 'not_run' | 'ledger_differs'>): Raw => html`${r.scenarios > 0 && r.differing === 0 && r.not_run === 0
  ? html`<span class="tag ok">${drillRowVerdict(r)}</span>` : drillRowVerdict(r)}${r.ledger_differs ? html`<br><span class="muted">The baseline does not match the usage record</span>` : ''}`;

export function drillsPage(base: string, drills: DrillRow[]): Raw {
  return html`<header class="page-head"><h1>Reporting drills</h1><p class="sub">${WHAT} Each drill uploaded with <code>kirbege drill --upload</code> is kept here: when, which commit, and how each failure came out.</p></header>
<p class="muted">${NOT} Only verdicts and totals are kept: no customer, event or recording.</p>
${drills.length === 0 ? html`<p class="empty-note">No drills yet. Run <code>kirbege drill --period-start … --period-end … --upload -- &lt;your command&gt;</code> in the pipeline that tests your usage reporting, with this project's token.</p>`
    : html`<div class="scroll"><table>
<thead><tr><th>Run</th><th>Commit</th><th>Period under test</th><th>Provider</th><th>Result</th></tr></thead>
<tbody>${drills.map((r) => html`<tr>
  <td class="nowrap"><a href="${base}/drills/${r.id}">${when(r.generated_at)}</a></td><td class="nowrap">${commit(r)}</td>
  <td class="nowrap">${period(r.period_start, r.period_end)}</td><td>${r.provider ? PROVIDER_NAMES[r.provider] ?? r.provider : html`<span class="muted">—</span>`}</td>
  <td>${result(r)}</td>
</tr>`)}</tbody></table></div>`}
<p class="muted"><a href="${base}/runs">Reconciliations</a> compare real usage with real invoices; drills test the code that reports the usage.</p>`;
}

function scenarioResult(run: DrillScorecardRun): Raw {
  if (run.status === 'baseline') return html`<span class="muted">Baseline:</span> ${run.requests} requests, ${run.units ?? '0'} units billed across the period and the next, for ${run.customers ?? 0} customer${run.customers === 1 ? '' : 's'}`;
  if (run.status === 'same') return html`<span class="tag ok">Same as the baseline</span>`;
  if (run.status === 'not_run') return html`<span class="chip">Not run</span>${run.note ? html` <span class="muted">${run.note}</span>` : ''}`;
  const d = run.differences;
  return html`<span class="chip fail">Differs</span> ${d ? html`${describeDifferenceTotals(d)}, for ${d.customers} customer${d.customers === 1 ? '' : 's'}` : ''}`;
}

export function drillPage(base: string, r: DrillRow & { scorecard: DrillScorecard }, before: (DrillRow & { scorecard: DrillScorecard }) | null = null): Raw {
  const worse = before ? drillRegressions(before.scorecard, r.scorecard) : [];
  const card = r.scorecard;
  const v = drillVerdict(card);
  const clean = v.compared > 0 && v.differs === 0 && v.notRun === 0 && !v.ledgerDiffers;
  return html`<header class="page-head"><h1>Reporting drill of ${when(r.generated_at)}</h1><p class="sub">${WHAT}</p></header>
<p class="status-line ${clean ? 'ok' : 'fail'}" role="status"><b>${v.text}.</b>${v.ledgerDiffers ? ' With nothing failing, the baseline does not match the usage record.' : ''}</p>
${before ? html`<p class="${worse.length ? 'status-line fail' : 'muted'}"${worse.length ? html` role="status"` : ''}>${worse.length
    ? html`<b>Worse than <a href="${base}/drills/${before.id}">the drill before it</a>${r.ref_name ? html` on ${r.ref_name}` : ''} (${when(before.generated_at)}):</b> ${worse.map((line, i) => html`${i ? html`<br>` : ''}${line}`)}`
    : html`No scenario got worse since <a href="${base}/drills/${before.id}">the drill before it</a>${r.ref_name ? html` on ${r.ref_name}` : ''} (${when(before.generated_at)}).`}</p>` : ''}
<dl class="facts">
  <dt>Period under test</dt><dd>${period(r.period_start, r.period_end)} <span class="muted mono">${new Date(r.period_start).toISOString().slice(0, 10)} to ${new Date(r.period_end).toISOString().slice(0, 10)}</span></dd>
  <dt>Commit</dt><dd>${commit(r)}</dd>
  <dt>Provider stood in for</dt><dd>${r.provider ? PROVIDER_NAMES[r.provider] ?? r.provider : html`<span class="muted">not stated</span>`}</dd>
  <dt>Uploaded</dt><dd>${when(r.uploaded_at)}${r.cli_version ? ` · CLI ${r.cli_version}` : ''}</dd>
  ${card.ledger ? html`<dt>Baseline against the usage record</dt><dd>${v.ledgerDiffers ? html`${describeDifferenceTotals(card.ledger)}, for ${card.ledger.customers} customer${card.ledger.customers === 1 ? '' : 's'}` : 'Matches in both periods'}</dd>` : ''}
</dl>
<h2>Scenarios</h2>
<div class="scroll"><table>
<thead><tr><th>What was done to the reporting</th><th>What it would bill</th><th>What the send log shows</th></tr></thead>
<tbody>${card.runs.map((run) => html`<tr>
  <td>${run.title}<br><span class="muted mono">${run.scenario}</span></td>
  <td>${scenarioResult(run)}</td>
  <td>${run.problems?.length ? run.problems.map((p, i) => html`${i ? html`<br>` : ''}${p.title}`) : html`<span class="muted">—</span>`}</td>
</tr>`)}</tbody></table></div>
<p class="muted">${NOT} The recordings behind each scenario stay where the drill ran: <code>kirbege check &lt;scenario&gt;.jsonl</code> there shows the events. <a href="${base}/drills">All reporting drills</a></p>`;
}
