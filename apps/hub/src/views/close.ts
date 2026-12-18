/**
 * The Close page: one billing period as finance closes it. What was invoiced against what your records say should
 * have been, the confirmed under- and over-billing found and where it went, what is still open and how old it is,
 * per customer, and the sign-off. Prints cleanly for the close file.
 */
import { PROVIDER_NAMES as PROVIDER } from '@kirbege/core';
import { email, html, raw, type Raw } from './html.js';
import { money } from '../money.js';
import { day, when, invoiced, otherCurrenciesNote, period, planUnknown, printHint, versusExpected } from './parts.js';
import { comparable, percent, periodParam, type CloseSummary, type PeriodRow } from '../close.js';

export function closePage(base: string, s: CloseSummary | null, periods: PeriodRow[], ctx: { csrf: string; canSign: boolean; now: Date; error?: string; materialitySet: boolean; requireSecond?: boolean; meId?: string; pendingDecisions?: number; /** A Stripe scan has run in this project. */ scans?: boolean }): Raw {
  if (!s) {
    return html`<header class="page-head"><h1>Month-end close</h1><p class="sub">One billing period's numbers for finance, ready to sign off.</p></header><p class="empty-note">${ctx.scans ? html`No billing period has been reconciled yet. The Stripe scan reads a moving window of the last months, not a billing period, so there is nothing to sign off from it alone: <a href="${base}/discrepancies?active=1">see the issues it found</a>. Once <code>kirbege assure --upload</code> runs, each billing period gets its numbers here.` : 'No reconciliations yet. Once one is uploaded, each billing period gets its numbers here.'}</p>`;
  }
  const d = s.digits;
  const c = s.currency;
  const m = (minor: number) => money(minor, d, c);
  const q = encodeURIComponent(periodParam(s.period));
  const findings = (extra: string) => `${base}/discrepancies?period=${q}${extra}`;
  const P = PROVIDER[s.run.provider ?? ''] ?? 'the provider';
  const invoiceOpen = s.run.closesAt && s.run.invoiceState !== 'closed' && Date.parse(s.run.closesAt) > ctx.now.getTime();
  const rate = (bp: number | null) => (bp === null ? '' : html` <span class="muted">(${percent(bp)} of invoiced)</span>`);
  // Colour carries direction only when there is money: a zero stays in plain ink.
  const tone = (minor: number, cls: 'under' | 'over') => (minor ? html`<span class="${cls}">${m(minor)}</span>` : html`<span class="muted">${m(0)}</span>`);
  const u = s.unconfirmed;
  const otherOutcomes = [u.recoveredMinor ? `${m(u.recoveredMinor)} not billed was recovered` : '', u.overPreventedMinor ? `${m(u.overPreventedMinor)} over-billed was stopped before the invoice closed` : '', u.creditedMinor ? `${m(u.creditedMinor)} was credited back` : ''].filter(Boolean);
  const anyConfirmed = s.found.underMinor + s.found.overMinor > 0;

  return html`<div class="close-head">
  <h1>Month-end close: ${period(s.period.start, s.period.end)}</h1>
  <form method="get" class="inline no-print" aria-label="Choose a period">
    <label for="period" class="sr">Billing period</label>
    <select id="period" name="period">${periods.map((p) => html`<option value="${periodParam({ start: p.period_start, end: p.period_end })}"${day(p.period_start) === day(s.period.start) && day(p.period_end) === day(s.period.end) ? raw` selected` : ''}>${period(p.period_start, p.period_end)}</option>`)}</select>
    <button class="btn ghost">Show</button>
    <a class="btn ghost" href="${base}/close.csv?period=${q}">Download CSV</a>
  </form>
</div>
${signoffBanner(s, ctx.requireSecond ?? false)}
<p class="muted">From the latest reconciliation for this period, made ${when(s.run.generated_at)}. ${s.customers} customer${s.customers === 1 ? '' : 's'}${s.invoicedCustomers < s.customers ? `; invoices read for ${s.invoicedCustomers}` : ''}.${s.unpricedCustomers ? ` Which plan ${s.unpricedCustomers === 1 ? '1 customer is' : `${s.unpricedCustomers} customers are`} billed on could not be told: ${s.unpricedCustomers === 1 ? 'it is' : 'they are'} in no expected amount and compared with nothing. Name the plan with --customer-plans.` : ''}${s.otherCurrencyCustomers ? ` ${s.otherCurrencyCustomers === 1 ? '1 customer was' : `${s.otherCurrencyCustomers} customers were`} invoiced in another currency than ${c.toUpperCase()}: those invoices are in no amount here, and ${s.otherCurrencyCustomers === 1 ? 'the customer is' : 'the customers are'} compared with nothing.` : ''}${invoiceOpen ? html` <strong>${P === 'the provider' ? 'The provider' : P} has not closed this period's invoice yet</strong> (closes ${when(s.run.closesAt!)}): numbers can still change.` : ''}</p>

${ctx.scans ? html`<p class="muted">The Stripe scan reads a moving window, not a billing period, so it is not closed here. An issue it found is counted below when its invoice line covers exactly this period, or when a reconciliation of this period found the same line. <a href="${base}/discrepancies?active=1">See every open issue</a>.</p>` : ''}
<div class="tiles">
  <div class="tile big"><span class="label">Invoiced</span>${s.invoicedMinor === null ? html`${s.otherCurrencyCustomers ? html`<strong class="muted">none in ${c.toUpperCase()}</strong><small>The invoices read for this period are in another currency.</small>` : html`<strong class="muted">not read</strong><small>The reconciliations for this period did not read invoices. Add them to the config to compare charges.</small>`}` : html`<strong>${m(s.invoicedMinor)}</strong><small>what ${P} charged for the period</small>`}</div>
  <div class="tile big"><span class="label">Expected from your records</span><strong>${m(s.expectedMinor)}</strong><small>${s.invoicedMinor === null ? 'your plans, priced on the usage you recorded' : diffText(s, m)}</small></div>
  <div class="tile"><span class="label">Confirmed, not billed</span><strong class="${s.found.underMinor ? 'under' : ''}">${m(s.found.underMinor)}</strong><small>found this period${s.rates.foundBp === null ? '' : `, ${percent(s.rates.foundBp)} of invoiced`}</small></div>
  <div class="tile"><span class="label">Still open</span><strong>${s.open.count}</strong><small>${s.open.confirmedCount ? html`<a href="${findings('&confidence=confirmed&active=1')}">${s.open.confirmedCount} confirmed</a>, ` : ''}<a href="${findings('&active=1')}">see all</a></small></div>
</div>
${otherCurrenciesNote(s.others)}
<h2>Where the money went</h2>
${anyConfirmed ? html`<div class="scroll"><table class="ledger">
<thead><tr><th>Confirmed issues</th><th class="num">Amount</th><th></th></tr></thead>
<tbody>
  <tr class="sum"><td>Not billed, found</td><td class="num">${tone(s.found.underMinor, 'under')}</td><td>${rate(s.rates.foundBp)}</td></tr>
  <tr><td class="indent"><a href="${findings('&confidence=confirmed&resolution=usage_corrected')}">Prevented</a>: fixed before the invoice closed</td><td class="num">${m(s.outcomes.preventedMinor)}</td><td></td></tr>
  <tr><td class="indent"><a href="${findings('&confidence=confirmed&resolution=invoiced')}">Billed after</a>, with the provider's invoice</td><td class="num">${m(s.outcomes.billedAfterMinor)}</td><td></td></tr>
  <tr><td class="indent"><a href="${findings('&status=accepted_risk')}">Written off</a></td><td class="num">${m(s.outcomes.writtenOffUnderMinor)}</td><td></td></tr>
  ${s.outcomes.notRecoveredMinor ? html`<tr><td class="indent"><a href="${findings('&confidence=confirmed&status=recovered&direction=under')}">Settled, and not recovered</a></td><td class="num">${tone(s.outcomes.notRecoveredMinor, 'under')}</td><td class="muted">settled with less than the amount found, or without the provider's document</td></tr>` : ''}
  <tr><td class="indent"><a href="${findings('&confidence=confirmed&active=1')}">Still open</a></td><td class="num">${tone(s.open.confirmedUnderMinor, 'under')}</td><td>${s.rates.unrecoveredBp === null ? '' : html`<span class="muted">unrecovered so far (open, written off or settled without it): ${percent(s.rates.unrecoveredBp)} of invoiced</span>`}</td></tr>
  <tr class="sum"><td>Over-billed, found</td><td class="num">${tone(s.found.overMinor, 'over')}</td><td>${rate(s.rates.overBp)}</td></tr>
  <tr><td class="indent"><a href="${findings('&confidence=confirmed&resolution=usage_corrected')}">Stopped</a> before the invoice closed</td><td class="num">${m(s.outcomes.overPreventedMinor)}</td><td class="muted">not revenue recovered</td></tr>
  <tr><td class="indent"><a href="${findings('&confidence=confirmed&resolution=credited')}">Credited back</a>, with the credit note</td><td class="num">${m(s.outcomes.creditedMinor)}</td><td></td></tr>
  <tr><td class="indent">Written off</td><td class="num">${m(s.outcomes.writtenOffOverMinor)}</td><td></td></tr>
  ${s.outcomes.notCreditedMinor ? html`<tr><td class="indent"><a href="${findings('&confidence=confirmed&status=recovered&direction=over')}">Settled, and not credited</a></td><td class="num">${tone(s.outcomes.notCreditedMinor, 'over')}</td><td class="muted">settled with less than the amount found, or without the provider's document</td></tr>` : ''}
  <tr><td class="indent">Still open</td><td class="num">${tone(s.open.confirmedOverMinor, 'over')}</td><td class="muted">refund and dispute exposure</td></tr>
</tbody></table></div>` : html`<p class="empty-note">No confirmed issues for this period, in either direction.</p>`}
${otherOutcomes.length ? html`<p class="muted">Apart from the confirmed issues, issues that were not confirmed were settled for this period: ${otherOutcomes.join(', ')}. <a href="${findings('&status=recovered')}">See them</a>.</p>` : ''}
${s.outcomes.billedBeyondMinor || s.outcomes.creditedBeyondMinor ? html`<p class="muted" data-beyond>${[s.outcomes.billedBeyondMinor ? `${m(s.outcomes.billedBeyondMinor)} was billed by hand` : '', s.outcomes.creditedBeyondMinor ? `${m(s.outcomes.creditedBeyondMinor)} was credited` : ''].filter(Boolean).join(' and ')} beyond what those issues come to now: a later reconciliation found less than was settled. Check whether it has to be undone. <a href="${findings('&status=recovered')}">See them</a>.</p>` : ''}
${s.outcomes.unevidencedMinor ? html`<p class="muted">${m(s.outcomes.unevidencedMinor)} was marked billed after or credited without the provider's document, so it is not counted as recovered above. <a href="${findings('&status=recovered')}">Add the document IDs</a>.</p>` : ''}
<p class="muted">Not counted above: ${s.open.potentialUnderMinor || s.open.potentialOverMinor ? html`<a href="${findings('&confidence=potential&active=1')}">potential issues</a>, not yet confirmed: ${[s.open.potentialUnderMinor ? `${m(s.open.potentialUnderMinor)} not billed` : '', s.open.potentialOverMinor ? `${m(s.open.potentialOverMinor)} over-billed` : ''].filter(Boolean).join(', ')}` : 'no potential issues'}${s.open.investigate ? html`; <a href="${findings('&confidence=investigate&active=1')}">${s.open.investigate} unexplained</a>, with no amount counted` : ''}${s.outcomes.falsePositives ? `; ${s.outcomes.falsePositives} marked not an issue` : ''}.</p>
${s.small.count ? html`<p class="muted">${s.small.count} open issue${s.small.count === 1 ? ' is' : 's are'} below your materiality threshold of ${money(s.materiality.minor, s.materiality.digits, s.materiality.currency)}. They are folded into one line elsewhere in the dashboard and stay in every export.</p>` : ''}

<h2>Open issues by age</h2>
${s.open.count ? html`<div class="scroll"><table>
<thead><tr><th>Since first found</th><th class="num">Issues</th><th class="num">Confirmed, not billed</th><th class="num">Confirmed, over-billed</th></tr></thead>
<tbody>${s.ageing.map((a) => html`<tr class="${a.count ? '' : 'gone'}"><td>${a.label}</td><td class="num">${a.count || ''}</td><td class="num">${a.confirmedUnderMinor ? m(a.confirmedUnderMinor) : ''}</td><td class="num">${a.confirmedOverMinor ? m(a.confirmedOverMinor) : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty-note">Nothing open for this period.</p>`}

<h2>Customers</h2>
<div class="scroll"><table>
<thead><tr><th>Customer</th><th class="num">Expected</th><th class="num">Invoiced</th><th class="num">Invoiced vs expected</th><th class="num">Confirmed, not billed</th><th class="num">Confirmed, over-billed</th><th class="num">Potential</th><th class="num">Open issues</th></tr></thead>
<tbody>${s.byCustomer.map((k) => html`<tr>
  <td><a href="${base}/customers/${encodeURIComponent(k.customer)}">${k.name ?? html`<span class="mono">${k.customer}</span>`}</a>${k.name ? html`<br><span class="muted mono">${k.customer}</span>` : ''}</td>
  <td class="num">${k.expectedMinor === null ? planUnknown : money(k.expectedMinor, d, null)}</td>
  <td class="num">${invoiced(k.invoicedMinor, k.otherCurrencies, d)}</td>
  <td class="num">${!comparable(k) ? '' : versusExpected(k.invoicedMinor - k.expectedMinor, d, null)}</td>
  <td class="num">${k.confirmedUnderMinor ? html`<span class="under">${money(k.confirmedUnderMinor, d, null)}</span>` : ''}</td>
  <td class="num">${k.confirmedOverMinor ? html`<span class="over">${money(k.confirmedOverMinor, d, null)}</span>` : ''}</td>
  <td class="num muted">${potentialWords(k.potentialUnderMinor, k.potentialOverMinor, d)}</td>
  <td class="num">${k.open ? html`<a href="${findings(`&customer=${encodeURIComponent(k.customer)}&active=1`)}">${k.open}</a>` : ''}</td>
</tr>`)}</tbody>
<tfoot><tr><th>Total, ${c.toUpperCase()}</th><th class="num">${money(s.expectedMinor, d, null)}</th><th class="num">${s.invoicedMinor === null ? '—' : money(s.invoicedMinor, d, null)}</th><th class="num">${s.invoicedMinor === null ? '' : s.differences.lessMinor || s.differences.moreMinor ? html`${s.differences.lessMinor ? html`<span class="under">${money(s.differences.lessMinor, d, null)} less</span>` : ''}${s.differences.lessMinor && s.differences.moreMinor ? html`<br>` : ''}${s.differences.moreMinor ? html`<span class="over">${money(s.differences.moreMinor, d, null)} more</span>` : ''}` : html`<span class="muted">none</span>`}</th>
<th class="num">${money(s.open.confirmedUnderMinor, d, null)}</th><th class="num">${money(s.open.confirmedOverMinor, d, null)}</th><th class="num">${potentialWords(s.open.potentialUnderMinor, s.open.potentialOverMinor, d)}</th><th class="num">${s.open.count}</th></tr></tfoot>
</table></div>
${s.invoicedMinor === null ? '' : html`<p class="muted">Expected is your plan's price for the usage in your records; “less” means the customer was invoiced less than that, and customers invoiced less and more are never netted. A difference with no issue behind it is usually something your plan file does not describe (a tax line, a one-off charge, a discount); the issues name what Kirbege can explain.</p>`}

${ctx.pendingDecisions ? html`<p class="flash banner"><span>${ctx.pendingDecisions} decision${ctx.pendingDecisions === 1 ? ' on an issue in this period is' : 's on issues in this period are'} waiting for a second approval. Until approved, they count as open here. <a href="${findings('&pending=1')}">Review ${ctx.pendingDecisions === 1 ? 'it' : 'them'}</a></span></p>` : ''}
${signoffForm(base, s, ctx)}

${periods.length > 1 ? html`<h2>All periods</h2>
<div class="scroll"><table>
<thead><tr><th>Period</th><th class="num">Invoiced</th><th class="num">Expected</th><th class="num">Confirmed, not billed, open</th><th class="num">Open</th><th>Sign-off</th></tr></thead>
<tbody>${periods.map((p) => html`<tr>
  <td><a href="${base}/close?period=${encodeURIComponent(periodParam({ start: p.period_start, end: p.period_end }))}">${period(p.period_start, p.period_end)}</a></td>
  <td class="num">${p.invoicedMinor === null ? html`<span class="muted">not read</span>` : money(p.invoicedMinor, p.minor_unit_digits, p.currency)}</td>
  <td class="num">${money(p.expectedMinor, p.minor_unit_digits, p.currency)}</td>
  <td class="num">${p.confirmedUnderOpenMinor ? html`<span class="under">${money(p.confirmedUnderOpenMinor, p.minor_unit_digits, p.currency)}</span>` : ''}</td>
  <td class="num">${p.openCount || ''}</td>
  <td>${p.signed_at ? html`${p.changed ? html`<span class="chip warn">changed since</span> ` : p.kind === 'prepared' ? html`<span class="chip warn">waiting for approval</span> ` : html`<span class="chip ok">${p.kind === 'approved' ? 'approved' : 'signed off'}</span> `}${day(p.signed_at)}${p.signed_by ? html`, ${email(p.signed_by)}` : ''}` : html`<span class="muted">not signed off</span>`}</td>
</tr>`)}</tbody></table></div>` : ''}

<details class="defs"><summary>How these numbers are counted</summary>
<ul>
  <li><b>Invoiced</b> is what the provider's invoices charged for this period, as the latest reconciliation read them. <b>Expected</b> is your plans' price for the usage your records hold.</li>
  <li><b>Confirmed</b> issues are proven by your data. Potential issues rest on Kirbege's model of the provider's rules, or on something that is not known, and are never added to confirmed amounts. Issues marked not an issue count nowhere.</li>
  <li><b>Billed after</b> and <b>credited back</b> count only with the provider's invoice or credit note ID. <b>Prevented</b> is usage sent before the invoice closed, so the invoice itself billed it.</li>
  <li>Shares of invoiced revenue are rounded to a hundredth of a percent. ${ctx.materialitySet ? 'The materiality threshold is set per project in Settings → Review rules.' : 'Set a materiality threshold per project in Settings → Review rules to fold small issues into one line.'}</li>
  <li>Signing off records the numbers on this page as they are. If a later reconciliation or a status change moves any of them, the period shows as changed since sign-off, with what changed.</li>
</ul></details>
${printHint}`;
}

/** Potential amounts in a cell: each direction named, on its own line, never a sign. */
const potentialWords = (underMinor: number, overMinor: number, digits = 2): Raw => html`${underMinor ? `${money(underMinor, digits, null)} not billed` : ''}${underMinor && overMinor ? html`<br>` : ''}${overMinor ? `${money(overMinor, digits, null)} over-billed` : ''}`;

/** Customers billed less and more than expected, each on its own: a net of zero can hide both. */
function diffText(s: CloseSummary, m: (minor: number) => string): Raw {
  const x = s.differences;
  if (!x.lessCustomers && !x.moreCustomers) return html`invoices match your records for every customer${s.unpricedCustomers ? ' whose plan is known' : ''}`;
  const part = (k: number, minor: number, word: string) => `${word} ${m(minor)} for ${k} customer${k === 1 ? '' : 's'}`;
  return html`invoiced ${[x.lessCustomers ? part(x.lessCustomers, x.lessMinor, 'less by') : '', x.moreCustomers ? part(x.moreCustomers, x.moreMinor, 'more by') : ''].filter(Boolean).join('; ')}`;
}

function signoffBanner(s: CloseSummary, requireSecond: boolean): Raw {
  const so = s.signoff;
  if (!so) return html`<p class="flash banner">Not signed off yet.${requireSecond ? ' One member prepares the sign-off; a different member approves it.' : ''}</p>`;
  const who = so.email ? html` by ${email(so.email)}` : '';
  const note = so.note ? html` Note: “${so.note}”` : '';
  if (s.changed.length) {
    const what = so.kind === 'prepared' ? 'Prepared' : so.kind === 'approved' ? 'Approved' : 'Signed off';
    return html`<div class="flash banner warn" role="status"><span><strong>Changed since ${so.kind === 'prepared' ? 'it was prepared' : 'sign-off'}.</strong> ${what} ${when(so.signed_at)}${who}; since then: ${s.changed.join(', ')}. Review and ${so.kind === 'prepared' || requireSecond ? 'prepare it again' : 'sign off again'}.</span></div>`;
  }
  if (so.kind === 'prepared') return html`<div class="flash banner warn" role="status"><span><strong>Waiting for a second approval.</strong> Prepared ${when(so.signed_at)}${who}.${note}</span></div>`;
  if (so.kind === 'approved') return html`<div class="flash banner ok" role="status"><span><strong>Approved</strong> ${when(so.signed_at)}${who}; prepared ${so.prepared_at ? when(so.prepared_at) : ''}${so.prepared_by_email ? html` by ${email(so.prepared_by_email)}` : ''}.${note}</span></div>`;
  return html`<div class="flash banner ok" role="status"><span><strong>Signed off</strong> ${when(so.signed_at)}${who}.${note}</span></div>`;
}

function signoffForm(base: string, s: CloseSummary, ctx: { csrf: string; canSign: boolean; error?: string; requireSecond?: boolean; meId?: string }): Raw {
  const P = PROVIDER[s.run.provider ?? ''] ?? 'the provider';
  if (!ctx.canSign) return html`<h2>Sign-off</h2><p class="muted">Members, admins and owners can sign off a period.</p>`;
  const panel = (inner: Raw) => html`<div class="panel signoff no-print">${inner}</div>`;
  const so = s.signoff;
  const error = ctx.error ? html`<p class="error" role="alert">${ctx.error}</p>` : '';
  const waiting = so && so.kind === 'prepared' && s.changed.length === 0;
  if (waiting && so.signed_by === ctx.meId) {
    return html`<h2 id="sign-off">Sign-off</h2>${error}<p>You prepared this sign-off, so a different member approves it. They see an Approve button here.</p>`;
  }
  if (waiting) {
    return html`<h2 id="sign-off">Approve the sign-off</h2>
${error}
${panel(html`<form method="post" action="${base}/close/approve" class="stack"><input type="hidden" name="csrf" value="${ctx.csrf}">
  <input type="hidden" name="period" value="${periodParam(s.period)}"><input type="hidden" name="signoff" value="${so.id}">
  <p>${so.email ? html`${email(so.email)} prepared` : 'Prepared'} this sign-off on the numbers above. Approving records your name, the time and the same numbers. It changes no issue and sends nothing to ${P}.</p>
  <label for="ap-note">Note, optional</label>
  <textarea id="ap-note" name="note" maxlength="2000" rows="2"></textarea>
  <button>Approve</button>
</form>`)}`;
  }
  const openConfirmed = s.open.confirmedCount;
  const verb = ctx.requireSecond ? (so ? 'Prepare again' : 'Prepare the sign-off') : (so ? 'Sign off again' : 'Sign off this period');
  return html`<h2 id="sign-off">Sign-off</h2>
${error}
${panel(html`<form method="post" action="${base}/close/sign-off" class="stack"><input type="hidden" name="csrf" value="${ctx.csrf}">
  <input type="hidden" name="period" value="${periodParam(s.period)}">
  <p>${ctx.requireSecond ? 'Preparing records these numbers, your name and the time; a different member then approves it.' : 'Signing off records these numbers, your name and the time.'} It changes no issue and sends nothing to ${P}.</p>
  <label for="so-note">Note${openConfirmed ? ' (required while material confirmed issues are open)' : ', optional'}</label>
  <textarea id="so-note" name="note" maxlength="2000" rows="3" placeholder="${openConfirmed ? 'For example: billed by hand on the January invoice; ticket FIN-123' : ''}"></textarea>
  <button>${verb}</button>
</form>`)}`;
}
