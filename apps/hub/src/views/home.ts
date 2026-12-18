/**
 * The overview: the page a project opens on. It answers, in order: is billing accounted for, how much money is at
 * stake (with its scale: the share of what was invoiced, and what changed since the reconciliation before), what to
 * do first, whether the data is arriving, and what happened lately. Depth (recovery paths, outcomes, coverage) lives
 * in Reports; each issue's evidence on its own page.
 *
 * A project with no report yet gets its set-up steps instead, each checked off from what the hub actually has.
 */
import { categoryLabel, type Exposure } from '@kirbege/core';
import { html, type Raw } from './html.js';
import { money } from '../money.js';
import type { DiscrepancyRow, Overview, CauseRow, TrendRow } from '../queries.js';
import type { Materiality } from '../totals.js';
import type { ActivityRow, ProjectHealth, SinceLastRun } from '../workspace.js';
import { percent, periodParam } from '../close.js';
import { trendChart } from './chart.js';
import { WORKFLOW_LABELS, workflowOf } from '../queries.js';
import { counted, csrfField, otherCurrenciesNote, reopenedText, period, until, time, urgency, urgencyTag, nextStep, causeTitle, causeMoney, isSmallCause, smallLine, when, ago, SOURCE_LABEL, CONFIDENCE_LABEL } from './parts.js';
import { anomaliesTable, closeBanner, type AnomalyRow } from './overview.js';

export interface HomeData {
  o: Overview;
  exposure: Exposure | null;
  health: ProjectHealth;
  priority: DiscrepancyRow[];
  activity: ActivityRow[];
  causes: CauseRow[];
  anomalies: AnomalyRow[];
  counts: { open: number; beforeClose: number };
  sample: boolean;
  pending: number;
  csrf: string;
  now: Date;
  canUpload: boolean;
  canReview: boolean;
  materiality: Materiality;
  /** Organization settings, for the set-up steps (alerts, schedule). */
  settingsHref: string;
  alertChannels: number;
  /**
   * The latest period as the close page counts it: confirmed under-billing found, what was invoiced, and the first as
   * basis points of the second (null when the reconciliation did not read invoices).
   */
  latestPeriod?: { foundUnderMinor: number; invoicedMinor: number | null; foundBp: number | null } | null;
  /** What changed since the reconciliation before the latest one. */
  since?: SinceLastRun | null;
  /** Confirmed found and recovered per billing period, for the chart (shown from three periods). */
  trend?: TrendRow[];
}

export function homePage(base: string, x: HomeData): Raw {
  if (!x.o.lastRun) return setupPage(base, x);
  const d = x.o.minorUnitDigits;
  const cur = x.o.currency;
  const m = (minor: number) => money(minor, d, cur);
  const e = x.exposure;
  const run = x.o.lastRun;
  const now = x.now;
  const closeCount = e?.paths.before_close.count ?? 0;
  const closeDeadline = e?.paths.before_close.nextDeadline ?? null;
  const confirmedUnder = e?.revenueAtRisk.confirmedMinor ?? x.o.confirmedUnderMinor;
  const potential = e?.revenueAtRisk.potentialMinor ?? x.o.potentialUnderMinor;
  const over = e?.confirmed.overMinor ?? x.o.confirmedOverMinor;
  const potentialOver = x.o.potentialOverMinor;
  // Fixable before the close, by direction: an amount not billed and one over-billed are never added together.
  const closeUnder = e?.paths.before_close.underMinor ?? 0;
  const closeOver = e?.paths.before_close.overMinor ?? 0;
  const closeValue = [closeUnder ? `${m(closeUnder)} not billed` : '', closeOver ? `${m(closeOver)} over-billed` : ''].filter(Boolean).join(' · ') || m(0);

  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const lp = x.latestPeriod;
  const thisPeriod = period(run.period_start, run.period_end);
  const closeHref = `${base}/close?period=${encodeURIComponent(periodParam({ start: run.period_start, end: run.period_end }))}`;
  const since = x.since?.previousAt ? x.since : null;
  const recovered = e?.recoveredMinor ?? x.o.recoveredMinor;
  const chart = trendChart(x.trend ?? [], d, cur, { chartOnly: true });
  const causesPart = causesSection(base, x);
  // A figure with nothing in it steps back (muted, smaller), so the ones with money stand out.
  const minor = (label: string, href: string, value: Raw | string, empty: boolean, note: Raw | string) => html`<div class="figure${empty ? ' zero' : ''}"><dt>${label}</dt><dd><a class="figure-value" href="${href}">${value}</a><small>${note}</small></dd></div>`;

  return html`${x.sample ? sampleBanner(base, x) : ''}
<header class="page-head">
  <h1>Billing overview</h1>
  <p class="sub">Latest reconciliation: ${thisPeriod}, uploaded ${time(run.uploaded_at, now)}. Amounts in ${(cur ?? '').toUpperCase()}.</p>
  ${since ? html`<p class="sub since">Since the reconciliation before it (${time(since.previousAt, now)}): <a href="${base}/runs/${run.id}">${n(run.new_count, 'new issue')}</a>${since.gone ? `, ${since.gone} no longer detected` : ''}.</p>` : ''}
</header>
${x.pending ? html`<p class="flash banner"><span>${x.pending} decision${x.pending === 1 ? ' is' : 's are'} waiting for a second approval. <a href="${base}/discrepancies?pending=1">Review ${x.pending === 1 ? 'it' : 'them'}</a></span></p>` : ''}
${statusLine(base, x, m, closeCount, closeDeadline, confirmedUnder)}
${closeBanner(base, run, now)}
<dl class="figures">
  <div class="figure"><dt>Confirmed, not billed</dt><dd><a class="figure-value${confirmedUnder ? ' under' : ''}" href="${base}/discrepancies?active=1&amp;confidence=confirmed&amp;direction=under">${m(confirmedUnder)}</a><small>Revenue earned and not invoiced, in open issues your data proves.</small></dd></div>
  <div class="figure"><dt>Not billed, share of invoiced</dt><dd>${lp && lp.foundBp !== null && lp.invoicedMinor !== null
    ? html`<a class="figure-value" href="${closeHref}">${percent(lp.foundBp)}</a><small>${thisPeriod}: ${m(lp.foundUnderMinor)} confirmed not billed was found, against ${m(lp.invoicedMinor)} invoiced.</small>`
    : run.plan === 'stripe scan' ? html`<span class="figure-value none">Not known</span><small>The latest run is a Stripe scan. It reads a moving window, not one billing period, so there is no period's total to compare with.</small>`
    : html`<span class="figure-value none">Not known</span><small>The reconciliation for ${thisPeriod} did not read invoices, so there is nothing to compare with. <a href="${base}/connect">Add invoices</a></small>`}</dd></div>
  <div class="figure"><dt>Confirmed, over-billed</dt><dd><a class="figure-value${over ? ' over' : ''}" href="${base}/discrepancies?active=1&amp;confidence=confirmed&amp;direction=over">${m(over)}</a><small>Customers charged too much: refund and dispute exposure.</small></dd></div>
</dl>
<dl class="figures minor">
  ${minor('Potential', `${base}/discrepancies?active=1&confidence=potential`, potential || potentialOver ? [potential ? `${m(potential)} not billed` : '', potentialOver ? `${m(potentialOver)} over-billed` : ''].filter(Boolean).join(' · ') : 'None', !potential && !potentialOver, 'Not yet confirmed: never added to the confirmed amounts.')}
  ${minor('Fixable before invoice close', `${base}/discrepancies?active=1&path=before_close&sort=deadline&dir=asc`, closeCount ? closeValue : 'None', !closeCount, closeCount ? html`${n(closeCount, 'issue')}; first deadline <b>${until(closeDeadline!, now)}</b>.` : 'No confirmed issue can still be fixed the normal way.')}
  ${minor('Recovered', `${base}/discrepancies?status=recovered`, recovered ? m(recovered) : 'None yet', !recovered, 'Billed after all, in settled issues: usage corrected, or invoiced with the provider\'s document.')}
</dl>
${otherCurrenciesNote(x.o.others)}
${prioritySection(base, x)}
<div class="split">
  ${healthSection(base, x.health, now)}
  ${activitySection(base, x.activity, now)}
</div>
${chart.value ? html`<div class="split even"><section aria-labelledby="trend-h"><div class="section-head"><h2 id="trend-h">By billing period</h2><a href="${base}/reports">Reports</a></div>${chart}</section>${causesPart}</div>` : causesPart}
${x.anomalies.length ? html`<section aria-labelledby="unusual-h"><h2 id="unusual-h">Unusual usage, ${period(x.anomalies[0]!.period_start, x.anomalies[0]!.period_end)}</h2>${anomaliesTable(x.anomalies, x.canReview ? { base, csrf: x.csrf } : undefined)}</section>` : ''}
<p class="more-links"><a href="${base}/reports">Reports</a>: recovery paths, outcomes and coverage. <a href="${base}/close">Month-end close</a>: a period's numbers and sign-off.</p>`;
}

/** One sentence, worst news first: data not arriving, a deadline today, money to recover, or all accounted for. */
function statusLine(base: string, x: HomeData, m: (minor: number) => string, closeCount: number, closeDeadline: string | null, confirmedUnder: number): Raw {
  const h = x.health;
  const now = x.now;
  if (h.state === 'failing') {
    const why = h.failures.latest ? `the last reconciliation failed ${ago(h.failures.latest.at, now)}` : h.scan?.lastError ? 'the last Stripe scan failed' : 'a source reported an error';
    return html`<p class="status-line fail" role="status"><b>Data is not arriving: ${why}.</b> Figures below are from the last successful reconciliation. <a href="${base}/connect">See what failed</a></p>`;
  }
  if (h.state === 'overdue') return html`<p class="status-line warn" role="status"><b>The scheduled reconciliation is overdue.</b> Nothing has arrived for ${ago(h.lastUploadAt, now).replace(' ago', '')}, against every ${h.expectedEveryHours} hours. <a href="${base}/connect">Check the integration</a></p>`;
  if (closeCount && closeDeadline) {
    const hours = (Date.parse(closeDeadline) - now.getTime()) / 3_600_000;
    return html`<p class="status-line ${hours <= 24 ? 'fail' : 'warn'}" role="status"><b>${closeCount} issue${closeCount === 1 ? '' : 's'} can still be fixed before the invoice closes</b>: the first deadline is ${until(closeDeadline, now)}. After it, the money can only be billed or credited by hand. <a href="${base}/discrepancies?active=1&amp;path=before_close&amp;sort=deadline&amp;dir=asc">Fix them now</a></p>`;
  }
  if (x.counts.open > 0) return html`<p class="status-line warn" role="status"><b>${confirmedUnder ? `${m(confirmedUnder)} is confirmed not billed` : `${x.counts.open} open issue${x.counts.open === 1 ? '' : 's'}`}.</b> ${x.counts.open} issue${x.counts.open === 1 ? ' is' : 's are'} open; the ones to act on first are listed below.</p>`;
  if (h.partlyChecked > 0) return html`<p class="status-line warn" role="status"><b>No open issue was found, but ${h.partlyChecked} customer${h.partlyChecked === 1 ? '' : 's'} could not be checked in full.</b> The latest reconciliation could not read or price everything of theirs. <a href="${base}/runs/${h.lastRun!.id}">See what it could not read</a></p>`;
  if (h.scan?.note) return html`<p class="status-line warn" role="status"><b>No open issue was found, but the last Stripe scan did not read every invoice.</b> ${h.scan.note}</p>`;
  return html`<p class="status-line ok" role="status"><b>Billing is accounted for.</b> The latest reconciliation found no open issue${h.lastRun?.coverage ? html`, checking ${h.lastRun.coverage.checked} of ${h.lastRun.coverage.of} links of the billing chain (<a href="${base}/connect">which ones</a>)` : ''}.</p>`;
}

function prioritySection(base: string, x: HomeData): Raw {
  if (x.priority.length === 0) {
    return html`<section aria-labelledby="act-h"><h2 id="act-h">Act on these first</h2><p class="empty-note">Nothing with money is open. ${x.counts.open ? html`<a href="${base}/discrepancies?active=1">${x.counts.open} open issue${x.counts.open === 1 ? '' : 's'}</a> carry no amount (setup problems or unexplained differences).` : 'New issues appear here when a reconciliation finds them.'}</p></section>`;
  }
  return html`<section aria-labelledby="act-h">
<div class="section-head"><h2 id="act-h">Act on these first</h2><a href="${base}/discrepancies?active=1">All ${x.counts.open} open issues</a></div>
<ol class="priority">${x.priority.map((f) => {
    const u = urgency(f, x.now);
    const fixable = (f.recovery_action === 'resend' || f.recovery_action === 'cancel') && f.recovery_deadline && new Date(f.recovery_deadline) > x.now;
    return html`<li>
  <div class="pr-main">
    <div class="pr-tags">${urgencyTag(u)}${f.confidence !== 'confirmed' ? html`<span class="tag neutral">${CONFIDENCE_LABEL[f.confidence] ?? f.confidence}</span>` : ''}</div>
    <a class="pr-title" href="${base}/discrepancies/${f.id}">${f.title}</a>
    <p class="pr-meta">${f.customer_name ?? f.customer} · ${categoryLabel(f.category)} · ${period(f.period_start, f.period_end)}</p>
  </div>
  <div class="pr-money">${counted(f)}</div>
  <div class="pr-next"><b>${nextStep(f)}</b>${fixable ? html`<span>by ${when(f.recovery_deadline!)}, ${until(new Date(f.recovery_deadline!).toISOString(), x.now)}</span>` : f.assignee_email ? html`<span>with ${f.assignee_email}</span>` : html`<span>Status: ${WORKFLOW_LABELS[workflowOf(f.status, f.resolution)]}</span>`}</div>
</li>`;
  })}</ol>
</section>`;
}

/** Whether data is arriving: the latest reconciliation and its freshness, failed ones, the hosted scan, chain coverage. */
export function healthSection(base: string, h: ProjectHealth, now: Date, heading = true): Raw {
  const row = (state: 'ok' | 'warn' | 'fail' | 'info', what: string, detail: Raw | string) => html`<li class="hl ${state}"><span class="hl-mark" aria-hidden="true"></span><span class="hl-what">${what}<span class="sr">: ${({ ok: 'working', warn: 'needs attention', fail: 'failing', info: 'note' })[state]}</span></span><span class="hl-detail">${detail}</span></li>`;
  const run = h.lastRun;
  const items: Raw[] = [];
  items.push(run
    ? row(h.overdue ? 'warn' : 'ok', 'Latest reconciliation', html`${time(run.uploaded_at, now)}, for ${period(run.period_start, run.period_end)}${h.expectedEveryHours ? html`; expected every ${h.expectedEveryHours} hours${h.overdue ? html`, <b>overdue</b>` : ''}` : html`; <a href="${base.replace(/\/p\/[^/]+$/, '')}/settings/alerts">no schedule set</a>, so a missed reconciliation goes unnoticed`}`)
    : row('info', 'Latest reconciliation', 'None yet'));
  items.push(h.failures.count
    ? row('fail', 'Failed reconciliations', html`${h.failures.count} since the last successful upload; latest ${time(h.failures.latest?.at ?? null, now)}: <span class="mono">${h.failures.latest?.message ?? ''}</span>`)
    : row('ok', 'Failed reconciliations', 'None since the last upload'));
  if (h.scan) {
    items.push(h.scan.lastError
      ? row('fail', 'Stripe scan', html`Failed ${time(h.scan.lastScanAt, now)}: ${h.scan.lastError}`)
      : h.scan.connected
        ? row(h.scan.note ? 'warn' : 'ok', 'Stripe scan', html`Connected (${h.scan.mode === 'live' ? 'live, read-only' : 'test mode'}); last scan ${time(h.scan.lastScanAt, now)}${h.scan.everyHours ? `, every ${h.scan.everyHours} hours` : ', on request'}${h.scan.note ? html`. ${h.scan.note}` : ''}`)
        : row('info', 'Stripe scan', 'Not connected'));
  }
  const cov = run?.coverage;
  if (cov) items.push(row(cov.checked === cov.of ? 'ok' : 'warn', 'Chain coverage', html`${cov.checked} of ${cov.of} links between your usage records and the invoice checked${cov.partial ? `, ${cov.partial} in part` : ''}: ${cov.checks.filter((k) => k.state !== 'checked').map((k) => k.label).join(', ') || 'every link'}${cov.checked === cov.of ? '' : ' not fully checked'}`));
  if (run?.sources) {
    const kinds = Object.entries(run.sources).map(([k, v]) => html`<li><span class="muted">${SOURCE_LABEL[k] ?? k}</span> ${v}</li>`);
    items.push(html`<li class="hl sources"><details><summary>Sources the latest reconciliation read (${Object.keys(run.sources).length})</summary><ul>${kinds}</ul></details></li>`);
  }
  return html`<section aria-labelledby="health-h">${heading ? html`<div class="section-head"><h2 id="health-h">Data sources</h2><a href="${base}/connect">Integrations</a></div>` : ''}<ul class="health">${items}</ul></section>`;
}


const ACTIVITY: Record<string, (a: ActivityRow) => string> = {
  'report.uploaded': (a) => `Reconciliation uploaded: ${(a.detail.discrepancies as number) ?? 0} issue${a.detail.discrepancies === 1 ? '' : 's'}, ${(a.detail.new as number) ?? 0} new`,
  'run.failed': () => 'A reconciliation failed before it could upload',
  'run.missing': (a) => `No reconciliation arrived within ${a.detail.hours as number} hours`,
  'discrepancy.status_changed': (a) => `Set to ${WORKFLOW_LABELS[(a.detail.workflow as keyof typeof WORKFLOW_LABELS)] ?? a.detail.status}`,
  'discrepancy.assigned': () => 'Assigned',
  'discrepancy.commented': () => 'Commented',
  'discrepancy.decision_proposed': (a) => `Proposed ${WORKFLOW_LABELS[(a.detail.workflow as keyof typeof WORKFLOW_LABELS)] ?? 'a decision'}, waiting for approval`,
  'discrepancy.decision_approved': () => 'Approved a decision',
  'discrepancy.reopened': (a) => reopenedText(a.detail),
  'discrepancy.rule_accepted': () => 'Accepted as small by the materiality rule',
  'project.stripe_connected': () => 'Stripe connected',
  'project.stripe_disconnected': (a) => `Stripe disconnected${a.detail.reason ? `: ${a.detail.reason as string}` : ''}`,
  'project.created': () => 'Project created',
};

function activitySection(base: string, rows: ActivityRow[], now: Date): Raw {
  const who = (a: ActivityRow) => (a.actor_type === 'user' ? a.email ?? 'A former member' : a.actor_type === 'token' ? 'API token' : 'Kirbege');
  return html`<section aria-labelledby="activity-h"><h2 id="activity-h">Recent activity</h2>
${rows.length ? html`<ol class="activity">${rows.map((a) => html`<li>
  <span class="act-what">${(ACTIVITY[a.action] ?? ((x: ActivityRow) => x.action.replace(/[._]/g, ' ')))(a)}${a.title ? html`: <a href="${base}/discrepancies/${a.target}">${a.title}</a>` : a.action === 'report.uploaded' && a.target ? html` · <a href="${base}/runs/${a.target}">view</a>` : ''}</span>
  <span class="act-meta">${who(a)} · ${time(a.at, now)}</span>
</li>`)}</ol>` : html`<p class="empty-note">Nothing yet.</p>`}</section>`;
}

function causesSection(base: string, x: HomeData): Raw {
  const top = x.causes.filter((g) => !isSmallCause(g, x.materiality)).slice(0, 3);
  const small = x.causes.filter((g) => isSmallCause(g, x.materiality));
  const smallNote = small.length ? html`<p class="muted folded">${smallLine(small.length, x.materiality, `${base}/discrepancies?active=1&view=causes&small=1`, 'smaller cause')}</p>` : '';
  if (!top.length) return small.length ? html`<section aria-labelledby="causes-h"><h2 id="causes-h">Top causes</h2>${smallNote}</section>` : html``;
  return html`<section aria-labelledby="causes-h"><div class="section-head"><h2 id="causes-h">Top causes</h2><a href="${base}/discrepancies?active=1&amp;view=causes">All causes</a></div>
<ol class="causes">${top.map((g) => html`<li><a href="${base}/discrepancies?active=1&amp;group=${g.group_id}">${causeTitle(g)}</a><br>${causeMoney(g)}</li>`)}</ol>${smallNote}</section>`;
}

function sampleBanner(base: string, x: HomeData): Raw {
  return html`<div class="flash banner"><span>You are looking at sample data: made-up customers with planted faults. When you are ready, <a href="${base}/connect">connect your own billing</a>.</span>
${x.canUpload ? html`<form method="post" action="${base}/sample/remove">${csrfField(x.csrf)}<button class="btn ghost">Remove the sample</button></form>` : ''}</div>`;
}

/** A new project: what Kirbege needs, in order, each step checked off from what the hub actually has. */
function setupPage(base: string, x: HomeData): Raw {
  const h = x.health;
  const connected = h.uploadTokens > 0 || Boolean(h.scan?.connected);
  const steps: { done: boolean; title: string; body: Raw; action?: Raw }[] = [
    {
      done: connected, title: 'Connect your billing provider',
      body: html`Kirbege reads what your provider counted and invoiced, read-only: Stripe, Metronome, Lago, Orb, OpenMeter, Polar, Chargebee or 3scale. It runs where your data is, with a key you keep; the hub only receives the report.`,
      action: html`<a class="btn" href="${base}/connect">Set up a connection</a>`,
    },
    {
      done: connected, title: 'Point it at your usage records',
      body: html`Your application's own record of usage (a CSV, JSON Lines or a database query) is what the provider's numbers are checked against. Without it, only Stripe can be compared with itself.`,
    },
    { done: Boolean(h.lastRun), title: 'Run the first reconciliation', body: html`<code>kirbege assure --upload</code> compares the period and sends what it found here. ${h.failures.count ? html`<span class="under">The last attempt failed: <span class="mono">${h.failures.latest?.message ?? ''}</span></span>` : ''}` },
    { done: false, title: 'Review what it found', body: html`Each issue says what happened, who it affects, how much money is involved and what to do next, with its evidence.` },
    {
      done: h.expectedEveryHours !== null && x.alertChannels > 0, title: 'Turn on monitoring',
      body: html`Run it daily from CI, and tell the hub how often to expect it: a missed reconciliation is then an alert, not silence. ${h.expectedEveryHours ? `Expected every ${h.expectedEveryHours} hours.` : ''} ${x.alertChannels ? `${x.alertChannels} alert channel${x.alertChannels === 1 ? '' : 's'} set.` : ''}`,
      action: html`<a class="btn ghost" href="${x.settingsHref}">Schedule and alerts</a>`,
    },
  ];
  const next = steps.findIndex((s) => !s.done);
  return html`<header class="page-head">
  <h1>Set up revenue assurance</h1>
  <p class="sub">Kirbege checks that every unit of usage your application recorded was counted and invoiced by your billing provider, and prices every gap. Five steps, in order.</p>
</header>
${h.state === 'failing' ? html`<p class="status-line fail" role="status"><b>The first reconciliation failed.</b> <span class="mono">${h.failures.latest?.message ?? h.scan?.lastError ?? ''}</span> <a href="${base}/connect">See how to fix it</a></p>` : h.state === 'awaiting_first_run' ? html`<p class="status-line info" role="status"><b>Connected, waiting for the first reconciliation.</b> Issues appear here as soon as it uploads.</p>` : ''}
<ol class="checklist">${steps.map((s, i) => html`<li class="${s.done ? 'done' : i === next ? 'next' : ''}">
  <span class="step-mark" aria-hidden="true">${s.done ? '✓' : String(i + 1)}</span>
  <div><h2>${s.title}<span class="sr">${s.done ? ' (done)' : i === next ? ' (next)' : ''}</span></h2><p>${s.body}</p>${s.action && !s.done ? s.action : ''}</div>
</li>`)}</ol>
${x.canUpload ? html`<section class="try" aria-labelledby="try-h"><h2 id="try-h">Or look around first</h2>
<p>Sample data has three made-up customers with four planted faults, so you can see issues, recovery advice and deadlines before connecting anything. One click removes it.</p>
<form method="post" action="${base}/sample">${csrfField(x.csrf)}<button class="btn ghost">Load sample data</button></form></section>` : ''}
<p class="muted small">Only the report reaches the hub: issues, customer IDs and amounts. Your keys and your usage data stay where the command runs, and providers are only ever read.</p>`;
}
