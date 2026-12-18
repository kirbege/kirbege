/** Issues (findings, in the CLI and the API): the list, one issue and its decisions, customers, evidence packs. */
import { email, html, raw, type Raw } from './html.js';
import { exactMinor, isStripeDashboardUrl, stripeDashboardUrl } from '@kirbege/core';
import type { CustomerDetail } from '../queries.js';
import { NO_THRESHOLD, type Materiality, type OtherCurrency } from '../totals.js';
import { money } from '../money.js';
import type { CustomerRow, CustomerSort, DiscrepancyRow, Filters, RunRow, SameLines } from '../queries.js';
import { RESOLUTION_LABELS, WORKFLOW, WORKFLOW_HELP, WORKFLOW_LABELS, isActiveStatus, isOpen, workflowOf, type CauseRow } from '../queries.js';
import { categoryLabel, causeInfo, CONFIDENCE_MEANING } from '@kirbege/core';
import type { EvidenceRow } from '../evidence.js';
import { counted, reopenedText, tiny, tinyWords, invoiced, planUnknown, day, when, otherCurrenciesNote, period, printHint, csrfField, chip, confidenceChip, CONFIDENCE_LABEL, statusChip, isSmall, isSmallCause, smallLine, evidenceLabel, workflowOptions, causeTitle, causeMoney, resolutionFields, customerCell, versusExpected, amountIn, PATHS, urgency, urgencyTag, exposure, nextStep, until } from './parts.js';


/** Billed by hand or credited for the finding beyond what it is worth now (totals.ts BEYOND_SQL); 0 where it is not. */
const beyondNow = (d: { resolution: string | null; recovered_ref: string | null; recovered_minor: string | number | null; impact_minor: string | number | null; part_counted_in?: string | null }): number =>
  ((d.resolution === 'invoiced' || d.resolution === 'credited') && d.recovered_ref && !d.part_counted_in ? Math.max(0, exactMinor(d.recovered_minor ?? 0) - Math.abs(exactMinor(d.impact_minor ?? 0))) : 0);

/** Saved views of the issue list: each a tab, each a plain link (the filters behind it stay visible). */
type IssueView = 'open' | 'close' | 'confirm' | 'mine' | 'pending' | 'all' | 'causes';
function viewOf(f: Filters, causesView: boolean): IssueView {
  if (causesView) return 'causes';
  if (f.pending) return 'pending';
  if (f.assignee) return 'mine';
  if (f.active && f.path === 'before_close') return 'close';
  if (f.active && f.path === 'investigate') return 'confirm';
  if (f.active) return 'open';
  return 'all';
}

export interface IssueListContext {
  causes: CauseRow[]; csrf: string; canEdit: boolean; materiality?: Materiality; showSmall?: boolean;
  /** Counts for the view tabs. */
  counts?: { open: number; beforeClose: number; pending: number };
  now?: Date;
  /** The list continues on a next page. */
  hasMore?: boolean;
  page?: number;
  /** The cause list instead of the table. */
  causesView?: boolean;
}

export function discrepanciesPage(base: string, rows: DiscrepancyRow[], f: Filters, facets: { categories: string[]; customers: string[]; periods: { start: Date; end: Date }[] }, query: string,
  extra: IssueListContext = { causes: [], csrf: '', canEdit: false }): Raw {
  const now = extra.now ?? new Date();
  // The waiting-for-approval view is a queue of decisions to make: nothing in it is folded away as small.
  const mat = extra.showSmall || f.pending ? NO_THRESHOLD : (extra.materiality ?? NO_THRESHOLD);
  const small = rows.filter((d) => isSmall(d, mat));
  const shown = mat.minor ? rows.filter((d) => !isSmall(d, mat)) : rows;
  const smallCauses = extra.causes.filter((g) => isSmallCause(g, mat));
  const causesShown = mat.minor && !f.group ? extra.causes.filter((g) => !isSmallCause(g, mat)) : extra.causes;
  const params = new URLSearchParams(query);
  const href = (change: Record<string, string | null>) => {
    const p = new URLSearchParams(params);
    p.delete('page');
    for (const [k, v] of Object.entries(change)) { if (v === null) p.delete(k); else p.set(k, v); }
    const qs = p.toString();
    return `${base}/discrepancies${qs ? `?${qs}` : ''}`;
  };
  const showSmallHref = href({ small: '1' });
  const view = viewOf(f, Boolean(extra.causesView));
  const c = extra.counts;
  const tabs: { key: IssueView; label: string; href: string; count?: number }[] = [
    { key: 'open', label: 'Open', href: `${base}/discrepancies?active=1`, ...(c ? { count: c.open } : {}) },
    { key: 'close', label: 'Before invoice close', href: `${base}/discrepancies?active=1&path=before_close&sort=deadline&dir=asc`, ...(c ? { count: c.beforeClose } : {}) },
    { key: 'confirm', label: 'Confirm first', href: `${base}/discrepancies?active=1&path=investigate` },
    { key: 'mine', label: 'Assigned to me', href: `${base}/discrepancies?active=1&assignee=me` },
    { key: 'pending', label: 'Waiting for approval', href: `${base}/discrepancies?pending=1`, ...(c ? { count: c.pending } : {}) },
    { key: 'all', label: 'All', href: `${base}/discrepancies` },
    { key: 'causes', label: 'By cause', href: `${base}/discrepancies?active=1&view=causes` },
  ];
  // Filters a person set beyond the view: each shown as a chip that removes it.
  const chips: { label: string; key: string }[] = [];
  if (f.q) chips.push({ label: `Search: ${f.q}`, key: 'q' });
  if (f.status) chips.push({ label: `Status: ${WORKFLOW_LABELS[f.status as keyof typeof WORKFLOW_LABELS] ?? f.status}`, key: 'status' });
  if (f.confidence) chips.push({ label: `Confidence: ${CONFIDENCE_LABEL[f.confidence] ?? f.confidence}`, key: 'confidence' });
  if (f.category) chips.push({ label: `Type: ${categoryLabel(f.category)}`, key: 'category' });
  if (f.customer) chips.push({ label: `Customer: ${f.customer}`, key: 'customer' });
  if (f.period) chips.push({ label: `Period: ${(() => { const [a, b] = f.period!.split('/'); return period(a!, b!); })()}`, key: 'period' });
  if (f.path && view !== 'close' && view !== 'confirm') chips.push({ label: `Recovery: ${PATHS.find((p) => p.key === f.path)?.title ?? 'Setup fixes, no money'}`, key: 'path' });
  if (f.direction) chips.push({ label: f.direction === 'under' ? 'Not billed' : 'Over-billed', key: 'direction' });
  if (f.resolution) chips.push({ label: `Resolved as: ${RESOLUTION_LABELS[f.resolution as keyof typeof RESOLUTION_LABELS] ?? f.resolution.replace(/_/g, ' ')}`, key: 'resolution' });
  if (f.provider) chips.push({ label: `Provider: ${f.provider}`, key: 'provider' });
  if (f.group) chips.push({ label: 'One cause', key: 'group' });
  const opt = (v: string, cur: string | undefined, label = v) => html`<option value="${v}"${v === (cur ?? '') ? raw` selected` : ''}>${label}</option>`;
  // Hidden fields keep the view (and sort) when the search or filters are changed.
  const keep = ['active', 'path', 'pending', 'assignee', 'sort', 'dir', 'group', 'provider', 'resolution', 'direction', 'small', 'view'].filter((k) => params.has(k)).map((k) => html`<input type="hidden" name="${k}" value="${params.get(k) ?? ''}">`);
  const moreFilters = [f.status, f.confidence, f.category, f.customer, f.period].filter(Boolean).length;
  const sortLink = (key: string, label: string, defaultDir: 'asc' | 'desc') => {
    const current = f.sort === key;
    const dir = current ? (f.dir === 'asc' ? 'desc' : 'asc') : defaultDir;
    const ariaSort = current ? (f.dir === 'asc' ? 'ascending' : 'descending') : null;
    return { th: (cls = '') => html`<th class="${cls}"${ariaSort ? html` aria-sort="${ariaSort}"` : ''}><a class="sort${current ? ' current' : ''}" href="${href({ sort: key, dir })}">${label}<span class="sort-mark" aria-hidden="true">${current ? (f.dir === 'asc' ? '▲' : '▼') : '↕'}</span><span class="sr">, sort ${dir === 'asc' ? 'ascending' : 'descending'}</span></a></th>` };
  };
  const total = shown.length;
  const pageNo = extra.page ?? 1;
  const first = (pageNo - 1) * 50 + 1;

  const head = html`<header class="page-head with-actions">
  <div><h1>Issues</h1>
  <p class="sub">Every billing difference Kirbege found, with what it is worth and what to do. ${view === 'close' ? 'These can still be fixed the normal way: soonest deadline first.' : view === 'confirm' ? 'These rest on the provider\'s rules or a heuristic: confirm with the provider before acting, or you may bill twice.' : view === 'pending' ? 'Decisions a member proposed, waiting for a second person to approve.' : ''}</p></div>
  <div class="toolbar"><a class="btn ghost" href="${base}/discrepancies.csv${query ? `?${query}` : ''}">Export these (CSV)</a><a class="btn ghost" href="${base}/charges.csv${f.period ? `?period=${encodeURIComponent(f.period)}` : ''}" title="Open, confirmed issues, proposed to bill or credit by hand after checking each against the contract">Charges to bill (CSV)</a></div>
</header>
<nav class="tabs" aria-label="Issue views"><ul>${tabs.map((t) => html`<li><a href="${t.href}"${t.key === view ? raw` aria-current="page"` : ''}>${t.label}${t.count ? html` <span class="tab-count">${t.count}</span>` : ''}</a></li>`)}</ul></nav>
<form class="search" method="get" role="search" aria-label="Search and filter issues">
  ${keep}
  <label for="q" class="sr">Search issues</label>
  <input id="q" name="q" type="search" value="${f.q ?? ''}" placeholder="Search by customer, ID or description" maxlength="100">
  <details class="more"${moreFilters ? raw` open` : ''}><summary>Filters${moreFilters ? ` (${moreFilters})` : ''}</summary>
    <div class="filter-grid">
      <label>Status <select name="status">${opt('', f.status, 'Any')}${WORKFLOW.map((w) => opt(w, f.status, WORKFLOW_LABELS[w]))}</select></label>
      <label>Confidence <select name="confidence">${opt('', f.confidence, 'Any')}${['confirmed', 'potential', 'investigate'].map((s) => opt(s, f.confidence, CONFIDENCE_LABEL[s]))}</select></label>
      <label>Type <select name="category">${opt('', f.category, 'Any')}${facets.categories.map((s) => opt(s, f.category, categoryLabel(s)))}</select></label>
      <label>Customer <select name="customer">${opt('', f.customer, 'Any')}${facets.customers.map((s) => opt(s, f.customer))}</select></label>
      <label>Billing period <select name="period">${opt('', f.period, 'Any')}${facets.periods.map((p) => opt(`${new Date(p.start).toISOString()}/${new Date(p.end).toISOString()}`, f.period, period(p.start, p.end)))}</select></label>
    </div>
  </details>
  <button>Search</button>
</form>
${chips.length ? html`<ul class="chips" aria-label="Active filters">${chips.map((k) => html`<li><a href="${href({ [k.key]: null })}" title="Remove this filter">${k.label}<span aria-hidden="true"> ✕</span><span class="sr"> (remove)</span></a></li>`)}${chips.length > 1 ? html`<li><a class="clear" href="${tabs.find((t) => t.key === view)?.href ?? `${base}/discrepancies`}">Clear filters</a></li>` : ''}</ul>` : ''}`;

  if (view === 'causes') {
    return html`${head}
${causesShown.length || smallCauses.length ? html`<h2 class="sr">Open issues by cause</h2><div class="cause-list">${causesShown.map((g) => html`<section class="cause">
  <h3><a href="${base}/discrepancies?active=1&amp;group=${g.group_id}">${causeTitle(g)}</a></h3>
  <p>${causeMoney(g)}</p>
  ${causeInfo(g.cause).advice ? html`<p class="muted">${causeInfo(g.cause).advice}</p>` : ''}
  ${extra.canEdit ? html`<details><summary>Decide for all ${g.findings} open issue${g.findings === 1 ? '' : 's'}</summary>
  <form method="post" action="${base}/discrepancies/bulk" class="inline"><input type="hidden" name="csrf" value="${extra.csrf}"><input type="hidden" name="group" value="${g.group_id}">
    <select name="status" aria-label="Status">${workflowOptions(undefined, false)}</select>
    ${resolutionFields(`g${g.group_id}`)}
    <input name="note" maxlength="2000" placeholder="Note" aria-label="Note"><button>Apply</button>
  </form><p class="muted">Issues already recovered, accepted or marked false positive are left as they are. Recovered records each issue's own amount.</p></details>` : ''}
</section>`)}${smallCauses.length && !f.group ? html`<p class="muted folded">${smallLine(smallCauses.length, mat, null, 'smaller cause')}</p>` : ''}</div>` : html`<p class="empty-note">No open issues to group.</p>`}`;
  }

  const empty = view === 'open' && !chips.length ? 'Nothing is open: every issue found has been settled, or none was found. A clean reconciliation is good news.'
    : view === 'close' ? 'Nothing can be fixed before an invoice closes right now.'
    : view === 'pending' ? 'No decision is waiting for approval.'
    : view === 'mine' ? 'Nothing open is assigned to you.'
    : 'No issues match. Remove a filter to see more.';
  const sorts = { impact: sortLink('impact', 'Exposure', 'desc'), deadline: sortLink('deadline', 'Deadline', 'asc'), customer: sortLink('customer', 'Customer', 'asc'), detected: sortLink('detected', 'Last seen', 'desc') };
  return html`${head}
${f.group && causesShown[0] ? html`<section class="cause single"><h2>${causeTitle(causesShown[0])}</h2><p>${causeMoney(causesShown[0])}</p>${causeInfo(causesShown[0].cause).advice ? html`<p class="muted">${causeInfo(causesShown[0].cause).advice}</p>` : ''}</section>` : ''}
${rows.length === 0 ? html`<p class="empty-note">${empty}</p>` : html`
<form method="post" action="${base}/discrepancies/bulk"><input type="hidden" name="csrf" value="${extra.csrf}">
<div class="scroll issues"><table>
<caption class="sr">Issues${chips.length ? ', filtered' : ''}</caption>
<thead><tr>${extra.canEdit ? html`<th class="pick"><span class="sr">Select</span></th>` : ''}<th>Issue</th>${sorts.customer.th()}${sorts.impact.th('num')}${sorts.deadline.th()}<th>Status</th>${sorts.detected.th()}</tr></thead>
<tbody>${shown.map((d) => {
    const u = urgency(d, now);
    const fixable = (d.recovery_action === 'resend' || d.recovery_action === 'cancel') && d.recovery_deadline && new Date(d.recovery_deadline) > now;
    return html`<tr class="${d.still_detected ? '' : 'gone'}">
  ${extra.canEdit ? html`<td class="pick"><input type="checkbox" name="id" value="${d.id}" aria-label="Select: ${d.title}"${isActiveStatus(d.status) && !d.counted_in ? '' : raw` disabled`}></td>` : ''}
  <td class="issue"><a href="${base}/discrepancies/${d.id}">${d.title}</a><span class="issue-meta">${categoryLabel(d.category)} · ${period(d.period_start, d.period_end)}${d.dimension ? html` · <span class="mono">${d.dimension}</span>` : ''}${d.still_detected ? '' : ' · no longer detected'}${d.counted_in ? html` · <a href="${base}/discrepancies/${d.counted_in}">counted in another issue</a>` : ''}</span></td>
  <td class="cust">${customerCell(base, d.customer, d.customer_name)}</td>
  <td class="num money">${counted(d)}<br>${confidenceChip(d.confidence)}</td>
  <td class="when">${urgencyTag(u)}${fixable ? html`<span class="deadline-at" title="${nextStep(d)} by ${when(d.recovery_deadline!)}">${until(new Date(d.recovery_deadline!).toISOString(), now)} · ${day(d.recovery_deadline!)}</span>` : ''}</td>
  <td class="state">${statusChip(d.status, d.resolution)}${d.pending ? html`<br>${chip(`${WORKFLOW_LABELS[workflowOf(d.pending.status, d.pending.resolution)]}: waiting for approval`, 'warn')}` : ''}${d.assignee_email ? html`<span class="assignee">${email(d.assignee_email)}</span>` : ''}</td>
  <td class="seen"><time datetime="${new Date(d.last_seen_at).toISOString()}" title="${when(d.last_seen_at)}">${day(d.last_seen_at)}</time></td>
</tr>`;
  })}${small.length ? html`<tr class="folded"><td colspan="${extra.canEdit ? 7 : 6}">${smallLine(small.length, mat, showSmallHref)}</td></tr>` : ''}</tbody></table></div>
<div class="list-foot">
  <p class="muted">${total ? `Showing ${first}–${first + total - 1}` : ''}${extra.canEdit && total ? html`<span class="bulk-hint">. Tick issues to decide several at once.</span>` : ''}${extra.showSmall && mat.minor === 0 && (extra.materiality?.minor ?? 0) > 0 ? html` · <a href="${href({ small: null })}">Fold the small ones</a>` : ''}</p>
  ${pageNo > 1 || extra.hasMore ? html`<nav class="pager" aria-label="Pages">${pageNo > 1 ? html`<a class="btn ghost" href="${href({ page: String(pageNo - 1) })}">Previous page</a>` : ''}${extra.hasMore ? html`<a class="btn ghost" href="${href({ page: String(pageNo + 1) })}">Next page</a>` : ''}</nav>` : ''}
</div>
${extra.canEdit ? html`<div class="bulk-bar" role="group" aria-labelledby="bulk-h">
  <b id="bulk-h">Decide for the selected issues</b>
  <div class="inline">
    <select name="status" aria-label="Status">${workflowOptions(undefined, false)}</select>
    <input name="note" maxlength="2000" placeholder="Note" aria-label="Note"><button>Apply to selected</button>
  </div>
  <details class="recovered-fields"><summary>Recording money recovered</summary>${resolutionFields('sel')}</details>
</div>` : ''}
</form>
<p class="muted small">Exposure is what an issue is worth: not billed (revenue missing) or over-billed (charged too much). Confirmed amounts are proven by your data; potential ones rest on the provider's rules and are never added to the confirmed total; issues to investigate carry no amount.</p>`}`;
}

/** A quantity in its unit, or an amount in money (findings measured in minor units). */
const measured = (v: string, d: DiscrepancyRow, digits: number) => (d.measure !== 'amount_minor' ? `${v} units` : /^-?\d+$/.test(v) ? money(v, digits, d.currency) : v);

/** How the amount was worked out, in words; the formula itself stays under Technical detail. */
function plainMethod(d: DiscrepancyRow, digits: number): Raw {
  // How sure Kirbege is follows on its own line (confWords), so it is not said twice.
  if (d.impact_minor === null) return html`Not priced.`;
  const amt = money(BigInt(d.impact_minor) < 0n ? -BigInt(d.impact_minor) : BigInt(d.impact_minor), digits, d.currency);
  if (tiny(d)) return html`Should have been ${measured(d.expected, d, digits)}, was ${measured(d.actual, d, digits)}. Priced with your plan, that is ${tinyWords(digits, d.currency)}: this customer's issues with this cause carry the amount together.`;
  const dir = BigInt(d.impact_minor) > 0n ? 'not billed' : BigInt(d.impact_minor) < 0n ? 'billed too much' : 'no money either way';
  if (d.measure === 'amount_minor') return html`The charge should have been ${measured(d.expected, d, digits)} and was ${measured(d.actual, d, digits)}: ${amt} ${dir}.`;
  return html`Should have been ${measured(d.expected, d, digits)}, was ${measured(d.actual, d, digits)}. The difference is priced with your plan, at the tier where those units fall: ${amt} ${dir}.`;
}

/** One issue as Markdown for a ticket tracker: what, who, how much, how sure, what to do, the evidence and a link back. */
export function ticketMarkdown(d: DiscrepancyRow, digits: number, url: string): string {
  const size = (minor: string | number) => money(BigInt(minor) < 0n ? -BigInt(minor) : BigInt(minor), digits, d.currency);
  const amount = d.amount_minor === null ? 'not priced'
    : tiny(d) ? `${tinyWords(digits, d.currency)}; counted in the total for its cause`
    : BigInt(d.amount_minor) === 0n ? 'no money impact'
    : `${size(d.amount_minor)} ${BigInt(d.amount_minor) > 0n ? 'not billed' : 'over-billed'}`;
  const sure = d.confidence === 'confirmed' ? 'confirmed (the data proves it)' : d.confidence === 'potential' ? 'potential (not yet confirmed: check with the provider first)' : 'to investigate (no amount counted)';
  return [
    `**${categoryLabel(d.category)}: ${d.customer_name ? `${d.customer_name} (${d.customer})` : d.customer}, ${amount}**`,
    '',
    d.title,
    '',
    `- Billing period: ${period(d.period_start, d.period_end)}`,
    `- Confidence: ${sure}`,
    ...(d.part_counted_in && d.impact_minor !== null ? [`- It found ${size(d.impact_minor)} in all: the rest is counted in issue \`${d.part_counted_in}\``] : []),
    ...(d.conflicts_with ? [`- Issue \`${d.conflicts_with}\` says the opposite about the same invoice line: settle which is right first`] : []),
    `- Next step: ${nextStep(d)}${d.recovery_deadline ? `, by ${when(d.recovery_deadline)}` : ''}`,
    ...(d.recovery_text ? ['', d.recovery_text] : []),
    '',
    'Evidence:',
    ...d.evidence.map((e) => `- ${evidenceLabel(e.kind)} \`${e.ref}\`: ${e.detail}`),
    '',
    `Kirbege issue \`${d.id}\`: ${url}`,
  ].join('\n');
}

/** A settling decision proposed and waiting for a second person: what it would record, and approve / reject. */
function pendingDecision(base: string, d: DiscrepancyRow, digits: number, csrf: string, canEdit: boolean, meId: string | undefined): Raw {
  const p = d.pending!;
  const w = workflowOf(p.status, p.resolution);
  const amount = p.recovered_minor !== null ? BigInt(p.recovered_minor) : (BigInt(p.impact_minor) < 0n ? -BigInt(p.impact_minor) : BigInt(p.impact_minor));
  const how = w === 'recovered' ? html` (${RESOLUTION_LABELS[p.resolution as keyof typeof RESOLUTION_LABELS] ?? p.resolution}, ${money(amount, digits, d.currency)}${p.reference ? html`, document <span class="mono">${p.reference}</span>` : ''})` : '';
  const mine = meId !== undefined && d.pending_by === meId;
  const field = csrfField(csrf);
  return html`<section class="pending" aria-labelledby="pending-h">
  <h3 id="pending-h">Waiting for a second approval</h3>
  <p>${p.rule === 'materiality' ? "The project's materiality rule" : p.source === 'upload' ? 'An uploaded report' : d.pending_by_email ? email(d.pending_by_email) : 'A former member'} proposed <b>${WORKFLOW_LABELS[w]}</b>${how}${d.pending_at ? html` ${when(d.pending_at)}` : ''}. Until a different member approves it, the issue stays ${WORKFLOW_LABELS[workflowOf(d.status, d.resolution)]} and counts as open.</p>
  ${p.note ? html`<blockquote>${p.note}</blockquote>` : ''}
  ${!canEdit ? '' : mine ? html`<p class="muted">You proposed this, so a different member approves it.</p>
  <form method="post" action="${base}/discrepancies/${d.id}/reject" class="inline">${field}<button class="btn ghost">Withdraw the proposal</button></form>`
    : html`<form method="post" action="${base}/discrepancies/${d.id}/approve" class="stack narrow">${field}
    <label for="ap-note">Note, optional</label><textarea id="ap-note" name="note" maxlength="2000" rows="2"></textarea>
    <p class="muted">Approving applies it as proposed and records your name with it. Nothing is sent to the billing provider.</p>
    <button>Approve</button>
  </form>
  <form method="post" action="${base}/discrepancies/${d.id}/reject" class="inline">${field}<input name="note" maxlength="2000" placeholder="Why, optional" aria-label="Reason for rejecting"><button class="btn ghost">Reject</button></form>`}
</section>`;
}

/** What each kind of finding means, in plain words, before any detail. */
const EXPLAIN: Record<string, string> = {
  missing_usage: 'Your application recorded usage for this customer that the billing provider did not count or bill.',
  delayed_usage: 'Usage reached the billing provider too late for this period\'s invoice, or outside the window it bills from.',
  duplicate_usage: 'The billing provider counted the same usage more than once.',
  quantity_mismatch: 'Usage was sent to the billing provider with a different quantity from your records.',
  customer_attribution: 'Usage was billed to a different customer from the one your records name.',
  identifier_mismatch: 'Usage was sent under a different identifier from your records. It was billed, but retries under new identifiers can bill twice.',
  unmapped_customer: 'This customer has usage in your records, and no customer at the billing provider is known to be them: map your customer IDs to the provider\'s.',
  unpriced_usage: 'This customer has usage under a value of the pricing dimension (a model, a tier) that your config has no plan for, so it was not priced or compared.',
  not_in_ledger: 'The billing provider billed usage your records do not have.',
  non_billable_usage: 'The billing provider billed usage your records hold but mark as not billable.',
  unexplained_difference: 'Your records and the billing provider disagree on the total, and no single event explains the difference.',
  invoice_quantity: 'The invoice bills a different quantity from what the billing provider itself counted.',
  pricing: 'The invoice charges a different amount from your plan\'s price for the same usage.',
  unbilled_overage: 'Usage above the customer\'s allowance appears on no invoice line.',
  missing_invoice: 'This customer has billable usage for the period but no invoice covers it.',
  duplicate_invoice: 'Two finalized invoices bill the same usage for the same period.',
  unexpected_charge: 'An invoice carries a one-off charge that no plan describes.',
};

/** One line of the finding's history: when, what, who. */
interface HistoryItem { at: Date; what: Raw | string; who?: string }

export function discrepancyPage(base: string, d: DiscrepancyRow, history: { run_id: string; uploaded_at: Date; confidence: string; impact_minor: string | number | null; below_minor_unit: boolean; is_new: boolean }[], sameLines: SameLines[], digits: number, csrf: string, canEdit: boolean,
  assignees: { id: string; email: string }[] = [], comments: { id: string; body: string; created_at: Date; email: string | null; redacted_at?: Date | null }[] = [],
  quick: { action: 'acknowledge' | 'assign-me' | null; userId?: string; canRedact?: boolean; requireSecond?: boolean; evidenceId?: string; now?: Date; pageUrl?: string; events?: { action: string; detail: Record<string, unknown>; at: Date; actor_type: string; email: string | null }[] } = { action: null }): Raw {
  const now = quick.now ?? new Date();
  const confirm = !canEdit || !quick.action ? ''
    : quick.action === 'acknowledge'
      ? html`<form method="post" action="${base}/discrepancies/${d.id}/status" class="flash banner">${csrfField(csrf)}<input type="hidden" name="status" value="acknowledged"><input type="hidden" name="note" value="${d.status_note ?? ''}"><span>Mark this issue as acknowledged?</span> <button>Acknowledge</button></form>`
      : html`<form method="post" action="${base}/discrepancies/${d.id}/assign" class="flash banner">${csrfField(csrf)}<input type="hidden" name="assignee" value="${quick.userId ?? ''}"><span>Assign this issue to yourself?</span> <button>Assign to me</button></form>`;
  const u = urgency(d, now);
  const amount = d.amount_minor === null ? null : BigInt(d.amount_minor);
  const deadlineOpen = d.recovery_deadline && new Date(d.recovery_deadline) > now;
  const matters = tiny(d) ? `On its own it is worth less than ${money(1, digits, d.currency)}. This customer's issues with this cause add up to the amount together, so do not close it as harmless.`
    : amount === null ? 'It is not priced: check it before deciding whether money is involved.'
    : amount > 0n ? 'Revenue you earned is not being collected.'
    : amount < 0n ? 'Your customer was charged too much: a refund and dispute risk.'
    : 'No money changes hands here (the units fall within an allowance or minimum), but the cause can cost money on a paid tier.';
  const advice = d.cause ? causeInfo(d.cause).advice : '';
  const confWords = d.confidence === 'confirmed' ? 'Confirmed. Your data proves this difference.'
    : d.confidence === 'potential' && d.evidence.some((e) => e.kind === 'not_known') ? 'Potential: your records and the provider disagree, but not everything a confirmed amount needs is known. The evidence says what is not; it is never added to confirmed totals.'
    : d.confidence === 'potential' ? 'Potential: it rests on Kirbege\'s model of the provider\'s rules or a heuristic match. Confirm it with the provider before acting; it is never added to confirmed totals.'
    : 'To investigate: nothing explains the difference, so no amount is counted.';

  // History: when each reconciliation saw it, and what people did, in time order.
  const items: HistoryItem[] = [];
  const seen = [...history].reverse();
  seen.forEach((h, i) => {
    const prev = seen[i - 1];
    const changed = prev && (String(prev.impact_minor) !== String(h.impact_minor) || prev.confidence !== h.confidence);
    if (i === 0 || changed || i === seen.length - 1) {
      items.push({ at: new Date(h.uploaded_at), what: html`${i === 0 ? 'Found' : 'Found again'} by a <a href="${base}/runs/${h.run_id}">reconciliation</a>: ${(CONFIDENCE_LABEL[h.confidence] ?? h.confidence).toLowerCase()}, ${exposure(h.impact_minor, digits, d.currency, h.below_minor_unit)}${changed ? ' (changed)' : ''}` });
    }
  });
  if (seen.length > 3) items.push({ at: new Date(seen.at(-1)!.uploaded_at), what: `Seen in ${seen.length} reconciliations in all` });
  const EV: Record<string, (e: { detail: Record<string, unknown> }) => string> = {
    'discrepancy.status_changed': (e) => `Status set to ${WORKFLOW_LABELS[(e.detail.workflow as keyof typeof WORKFLOW_LABELS)] ?? e.detail.status}${e.detail.resolution ? ` (${RESOLUTION_LABELS[e.detail.resolution as keyof typeof RESOLUTION_LABELS] ?? e.detail.resolution})` : ''}`,
    'discrepancy.bulk_status_changed': (e) => `Status set to ${WORKFLOW_LABELS[(e.detail.workflow as keyof typeof WORKFLOW_LABELS)] ?? e.detail.status} with others`,
    'discrepancy.assigned': () => 'Assigned',
    'discrepancy.commented': () => 'Commented',
    'discrepancy.decision_proposed': () => 'Proposed a decision, waiting for approval',
    'discrepancy.bulk_decision_proposed': () => 'Proposed a decision with others, waiting for approval',
    'discrepancy.decision_approved': () => 'Approved the proposed decision',
    'discrepancy.reopened': (e) => reopenedText(e.detail),
    'discrepancy.rule_accepted': () => 'Accepted as small by the materiality rule',
    'discrepancy.rule_proposed': () => 'Proposed as small by the materiality rule',
  };
  for (const e of quick.events ?? []) {
    items.push({ at: new Date(e.at), what: EV[e.action]?.(e) ?? e.action.replace(/[._]/g, ' '), who: e.actor_type === 'user' ? e.email ?? 'A former member' : e.actor_type === 'token' ? 'An uploaded report' : 'Kirbege' });
  }
  items.sort((a, b) => a.at.getTime() - b.at.getTime());

  const measuredDiff = d.units ? `${d.units} units` : '—';
  // Where the person goes next: the customer in the Stripe Dashboard, in the mode the run read (from its invoice links).
  // Only a link: Kirbege changes nothing there.
  const stripeLink = d.evidence.find((e) => isStripeDashboardUrl(e.url))?.url;
  const customerUrl = stripeLink ? stripeDashboardUrl(d.customer, stripeLink.includes('/test/') ? 'test' : 'live') : null;
  const customerLink = customerUrl?.includes('/customers/') ? html`<p><a href="${customerUrl}" rel="noopener noreferrer" target="_blank">Open ${d.customer_name ?? d.customer} in the Stripe Dashboard</a> to ${BigInt(d.impact_minor ?? 0) < 0n ? 'issue the credit' : 'add the invoice item'}.</p>` : '';
  // The same invoice lines, found by a Stripe scan and a reconciliation: one of the two carries the amount.
  const link = (x: SameLines) => html`<a href="${base}/discrepancies/${x.id}">${x.title}</a> (${x.from_scan ? 'found by a Stripe scan' : 'found by a reconciliation'})`;
  const carrier = sameLines.find((x) => x.id === d.counted_in);
  const restIn = sameLines.find((x) => x.id === d.part_counted_in);
  const against = sameLines.find((x) => x.id === d.conflicts_with);
  const alsoFound = sameLines.filter((x) => x.counted_in === d.id || x.part_counted_in === d.id);
  const conflict = against ? html`<p class="flash warn" data-conflict><b>Another issue says the opposite.</b> ${link(against)} is about the same invoice line and finds ${exposure(against.amount_minor, digits, d.currency)}; this one finds ${exposure(d.amount_minor, digits, d.currency)}. The records, the provider's count and the invoice do not agree, so neither is proposed for billing or crediting. Find out which count is right, then mark the other not an issue.</p>` : '';
  const shared = carrier ? html`<p class="flash" data-counted-in><b>Counted in another issue.</b> This is about the same invoice lines as ${link(carrier)}. The amount is counted there, once, and that is the one to decide. This page keeps the evidence.</p>`
    : html`${restIn ? isActiveStatus(restIn.status)
      ? html`<p class="flash" data-part-counted><b>Part of this is counted in another issue.</b> ${link(restIn)} is about the same invoice lines, for ${exposure(restIn.amount_minor, digits, d.currency)}. This issue found ${exposure(d.impact_minor, digits, d.currency)} in all, and counts only what that one does not: ${exposure(d.amount_minor, digits, d.currency)}.</p>`
      : html`<p class="flash" data-part-counted><b>Part of this was already decided.</b> ${link(restIn)} is about the same invoice lines, for ${exposure(restIn.amount_minor, digits, d.currency)}, and was set to ${WORKFLOW_LABELS[workflowOf(restIn.status, restIn.resolution)]}${restIn.recovered_minor !== null && exactMinor(restIn.recovered_minor) !== 0 ? html` with ${money(restIn.recovered_minor, digits, d.currency)}` : ''}. This issue found ${exposure(d.impact_minor, digits, d.currency)} in all; what is left, ${exposure(d.amount_minor, digits, d.currency)}, is what counts here.</p>` : ''}${conflict}
${alsoFound.length ? html`<p class="muted" data-also-found>Also found as ${alsoFound.map((x, i) => html`${i ? ', ' : ''}${link(x)}`)}: the same invoice lines, counted once, here.</p>` : ''}`;
  return html`${confirm}
<header class="issue-head">
  <div class="issue-tags">${urgencyTag(u)}${confidenceChip(d.confidence)}${statusChip(d.status, d.resolution)}${d.still_detected ? '' : chip('No longer detected', 'ok')}<span class="tag neutral">${d.severity.slice(0, 1).toUpperCase()}${d.severity.slice(1)} severity</span></div>
  <h1>${d.title}</h1>
  <dl class="head-facts">
    <div><dt>Exposure</dt><dd>${exposure(d.amount_minor, digits, d.currency, d.below_minor_unit)}</dd></div>
    <div><dt>Customer</dt><dd><a href="${base}/customers/${encodeURIComponent(d.customer)}">${d.customer_name ?? html`<span class="mono">${d.customer}</span>`}</a>${d.customer_name ? html` <span class="muted mono">${d.customer}</span>` : ''}</dd></div>
    <div><dt>Billing period</dt><dd>${period(d.period_start, d.period_end)}</dd></div>
    ${d.count_start && d.count_end && (day(d.count_start) !== day(d.period_start) || day(d.count_end) !== day(d.period_end)) ? html`<div><dt>Counted in the close of</dt><dd>${period(d.count_start, d.count_end)}</dd></div>` : ''}
    <div><dt>Type</dt><dd>${categoryLabel(d.category)}</dd></div>
    <div><dt>Last seen</dt><dd>${when(d.last_seen_at)}</dd></div>
  </dl>
</header>
${shared}
<div class="issue-layout">
<div class="issue-main">
  <section class="what" aria-labelledby="what-h"><h2 id="what-h">What happened</h2>
    <p class="lead">${EXPLAIN[d.category] ?? d.title}</p>
    <p><b>Why it matters.</b> ${matters}</p>
    ${advice ? html`<p><b>Likely cause.</b> ${advice}</p>` : ''}
  </section>
  ${d.recovery_text && !d.counted_in ? html`<section class="next" aria-labelledby="next-h"><h2 id="next-h">Recommended action</h2>
    <div class="recover"><p>${d.recovery_text}</p>
    ${d.confidence === 'confirmed' && (d.recovery_action === 'invoice_item' || d.recovery_action === 'credit') ? customerLink : ''}
    ${deadlineOpen ? html`<p class="deadline-line">${urgencyTag(u)} Deadline <b>${when(d.recovery_deadline!)}</b>, ${until(new Date(d.recovery_deadline!).toISOString(), now)}. After it, this can only be billed or credited by hand.</p>` : u?.label === 'After invoice close' ? html`<p class="deadline-line">The invoice for this period is past the point where usage can be corrected the normal way.</p>` : ''}
    <p class="muted small">Kirbege never changes anything at your billing provider: each step is yours to take there. Record what you did with the decision on this page.</p>
    <p class="muted small" data-verify-note><b>Before billing or crediting anyone:</b> check the evidence below and the customer's contract. ${CONFIDENCE_MEANING[d.confidence as keyof typeof CONFIDENCE_MEANING] ?? ''} Kirbege does not decide what a customer owes.</p></div>
  </section>` : ''}
  <section aria-labelledby="calc-h"><h2 id="calc-h">How the amount was worked out</h2>
    <table class="calc"><tbody>
      <tr><th scope="row">Should have been</th><td class="num">${measured(d.expected, d, digits)}</td></tr>
      <tr><th scope="row">Was</th><td class="num">${measured(d.actual, d, digits)}</td></tr>
      ${d.measure === 'units' ? html`<tr><th scope="row">Difference</th><td class="num">${measuredDiff}</td></tr>` : ''}
      <tr class="total"><th scope="row">${d.confidence === 'confirmed' ? 'Confirmed impact' : d.confidence === 'potential' ? 'Estimated impact (potential)' : 'Size (not counted)'}</th><td class="num">${exposure(d.impact_minor, digits, d.currency, d.below_minor_unit)}</td></tr>
    </tbody></table>
    <p>${plainMethod(d, digits)}</p>
    <p class="muted small">${confWords}</p>
    <details class="tech"><summary>The calculation as Kirbege ran it</summary><p class="mono">${d.method}</p></details>
  </section>
  <section aria-labelledby="ev-h"><h2 id="ev-h">Evidence</h2>
    <ul class="evidence">${d.evidence.map((e) => html`<li><b>${evidenceLabel(e.kind)}</b> <span class="mono muted">${e.ref}</span>${isStripeDashboardUrl(e.url) ? html` · <a href="${e.url}" rel="noopener noreferrer" target="_blank">Open in Stripe</a>` : ''}<br>${e.detail}</li>`)}</ul>
    ${quick.evidenceId ? html`<p><a href="${base}/evidence/${quick.evidenceId}">Open the evidence pack</a> for ${d.customer_name ?? d.customer} in this period: usage by day, every event, what was sent, counted and invoiced.</p>` : ''}
  </section>
  <section aria-labelledby="hist-h"><h2 id="hist-h">History</h2>
    <ol class="history">${items.map((i) => html`<li><time datetime="${i.at.toISOString()}">${when(i.at)}</time><span>${i.what}${i.who ? html` <span class="muted">· ${i.who}</span>` : ''}</span></li>`)}</ol>
    ${history.length ? html`<details class="tech"><summary>Every reconciliation that found it (${history.length})</summary><div class="scroll"><table><thead><tr><th>Reconciliation</th><th>Confidence</th><th class="num">Exposure</th><th></th></tr></thead>
    <tbody>${history.map((h) => html`<tr><td><a href="${base}/runs/${h.run_id}">${when(h.uploaded_at)}</a></td><td>${CONFIDENCE_LABEL[h.confidence] ?? h.confidence}</td><td class="num">${exposure(h.impact_minor, digits, d.currency, h.below_minor_unit)}</td><td>${h.is_new ? 'first found' : ''}</td></tr>`)}</tbody></table></div></details>` : ''}
  </section>
  <details class="tech-block"><summary>Technical details</summary>
    <dl class="facts">
      <dt>ID</dt><dd class="mono">${d.id}</dd>
      <dt>Category</dt><dd class="mono">${d.category}</dd>
      ${d.cause ? html`<dt>Cause</dt><dd class="mono">${d.cause}</dd>` : ''}
      ${d.group_id ? html`<dt>Cause group</dt><dd><a href="${base}/discrepancies?active=1&amp;group=${d.group_id}" class="mono">${d.group_id}</a></dd>` : ''}
      ${d.dimension ? html`<dt>Priced by</dt><dd class="mono">${d.dimension}</dd>` : ''}
      <dt>Severity</dt><dd>${d.severity}</dd>
      <dt>Measured in</dt><dd>${d.measure === 'units' ? 'units' : 'minor units of the currency'}</dd>
      <dt>Period</dt><dd class="mono">${new Date(d.period_start).toISOString()} / ${new Date(d.period_end).toISOString()}</dd>
      <dt>First detected</dt><dd>${when(d.first_detected_at)}</dd>
      ${d.recovery_action ? html`<dt>Recovery action</dt><dd class="mono">${d.recovery_action}${d.recovery_deadline ? ` until ${new Date(d.recovery_deadline).toISOString()}` : ''}</dd>` : ''}
    </dl>
  </details>
  ${printHint}
</div>
<aside class="issue-side" aria-label="Decide and discuss">
  <section class="panel decide" aria-labelledby="decide-h"><h2 id="decide-h">Decision</h2>
    <p>${statusChip(d.status, d.resolution)}</p>
    ${d.status_at ? html`<p class="muted small">Set to ${WORKFLOW_LABELS[workflowOf(d.status, d.resolution)]} ${when(d.status_at)}${d.status_by_email ? html` by ${email(d.status_by_email)}` : d.accepted_by_rule ? " by the project's materiality rule" : ''}${d.approved_at ? html`, approved ${when(d.approved_at)}${d.approved_by_email ? html` by ${email(d.approved_by_email)}` : ''}` : ''}.</p>` : ''}
    ${d.status_note ? html`<blockquote>${d.status_note}</blockquote>` : ''}
    ${d.status === 'resolved' && d.resolution && workflowOf(d.status, d.resolution) === 'recovered' ? html`<p>How: <b>${RESOLUTION_LABELS[d.resolution as keyof typeof RESOLUTION_LABELS] ?? d.resolution}</b>${d.recovered_minor !== null ? html` · ${d.resolution === 'credited' ? 'credited back' : Number(d.impact_minor ?? 0) < 0 ? 'over-billing stopped, not revenue recovered:' : 'recovered'} ${money(d.recovered_minor, digits, d.currency)}` : ''}${d.recovered_ref ? html` · document <span class="mono">${d.recovered_ref}</span>` : (d.resolution === 'invoiced' || d.resolution === 'credited') ? html` · <span class="under">no document recorded: not counted as recovered</span>` : ''}</p>${beyondNow(d) ? html`<p data-beyond>That is ${money(beyondNow(d), digits, d.currency)} more than this issue comes to now: a later reconciliation found less than was settled. Check whether that part has to be undone.</p>` : ''}` : ''}
    ${d.pending ? pendingDecision(base, d, digits, csrf, canEdit, quick.userId) : ''}
    ${d.counted_in ? html`<p class="muted">Decided on the issue that carries the amount, above.</p>` : canEdit ? html`<form method="post" action="${base}/discrepancies/${d.id}/status" class="stack">${csrfField(csrf)}
      <label for="status">Status</label>
      <select id="status" name="status">${workflowOptions(workflowOf(d.status, d.resolution))}</select>
      <details class="workflow-defs"><summary>What each status means</summary><ul class="muted workflow-help">${WORKFLOW.map((w) => html`<li><b>${WORKFLOW_LABELS[w]}</b>: ${WORKFLOW_HELP[w]}</li>`)}</ul></details>
      <details class="recovered-fields"${d.resolution ? raw` open` : ''}><summary>Recording money recovered</summary>
      ${resolutionFields('d', d.resolution, d.recovered_ref, BigInt(d.amount_minor ?? 0), d.from_scan)}
      <label for="recovered">The amount recovered (${d.currency.toUpperCase()})</label>
      <input id="recovered" name="recovered" inputmode="decimal" placeholder="${d.amount_minor === null ? '' : money(BigInt(d.amount_minor) < 0n ? -BigInt(d.amount_minor) : BigInt(d.amount_minor), digits, null)}">
      <p class="muted">Empty: the issue's own amount when it was billed, credited or corrected; nothing otherwise. At most the issue's amount.</p></details>
      <label for="note">Note</label><textarea id="note" name="note" maxlength="2000" rows="3">${d.status_note ?? ''}</textarea>
      ${quick.requireSecond && d.amount_minor !== null && BigInt(d.amount_minor) !== 0n ? html`<p class="muted">Your organization requires a second approval: recovered, accepted risk and false positive are proposed here and apply once a different member approves.</p>` : ''}
      <button>Save decision</button>
      <p class="muted small">The next <code>kirbege assure --upload</code> reads these statuses, so recovered, accepted and false-positive issues stop failing your job.</p>
    </form>` : html`<p class="muted">Viewers cannot change statuses.</p>`}
  </section>
  ${quick.pageUrl && !d.counted_in ? html`<section class="panel" aria-labelledby="ticket-h"><h2 id="ticket-h">Copy as a ticket</h2>
    <details><summary>Markdown for Jira, Linear or GitHub</summary>
      <label for="ticket" class="sr">Ticket text</label><textarea id="ticket" class="ticket mono" readonly rows="12">${ticketMarkdown(d, digits, quick.pageUrl)}</textarea>
      <p class="muted small">Select all and copy. It holds the customer, the amount and the evidence lines, so paste it only where those may go.</p>
    </details>
  </section>` : ''}
  <section class="panel" aria-labelledby="owner-h"><h2 id="owner-h">Assigned to</h2>
    ${canEdit ? html`<form method="post" action="${base}/discrepancies/${d.id}/assign" class="inline">${csrfField(csrf)}
      <select name="assignee" aria-label="Assignee"><option value="">Nobody</option>${assignees.map((m) => html`<option value="${m.id}"${m.id === d.assignee_id ? raw` selected` : ''}>${email(m.email)}</option>`)}</select><button class="btn ghost">Assign</button>
    </form>` : html`<p>${d.assignee_email ? email(d.assignee_email) : 'Nobody'}</p>`}
  </section>
  <section class="panel" aria-labelledby="comments"><h2 id="comments">Comments</h2>
    ${comments.length ? html`<ol class="comments">${comments.map((k) => html`<li><p class="muted">${k.email ? email(k.email) : 'A former member'}, ${when(k.created_at)}</p>${k.redacted_at ? html`<p class="muted"><i>${k.body}</i></p>` : html`<blockquote>${k.body}</blockquote>${quick.canRedact ? html`<form method="post" action="${base}/discrepancies/${d.id}/comments/${k.id}/redact" class="inline">${csrfField(csrf)}<button class="link danger" title="For personal information included by mistake: the comment stays, its text goes">Remove text</button></form>` : ''}`}</li>`)}</ol>` : html`<p class="muted">No comments yet.</p>`}
    ${canEdit ? html`<form method="post" action="${base}/discrepancies/${d.id}/comments" class="stack">${csrfField(csrf)}
      <label for="comment">Add a comment</label><textarea id="comment" name="body" maxlength="4000" rows="3" required></textarea>
      <button class="btn ghost">Comment</button>
      <p class="muted small">The assignee and earlier commenters get an email with a link, not the comment.</p>
    </form>` : ''}
  </section>
</aside>
</div>`;
}

export function customersPage(base: string, run: RunRow | null, rows: CustomerRow[], view: { sort?: CustomerSort; dir?: 'asc' | 'desc'; q?: string; others?: OtherCurrency[] } = {}): Raw {
  if (!run) return html`<header class="page-head"><h1>Customers</h1><p class="sub">Each customer's usage, charges and open issues.</p></header><p class="empty-note">Customers appear after the first reconciliation.</p>`;
  const d = run.minor_unit_digits;
  const sort = view.sort ?? 'exposure';
  const dir = view.dir ?? (sort === 'customer' ? 'asc' : 'desc');
  const th = (key: CustomerSort, label: string, cls: string, defaultDir: 'asc' | 'desc') => {
    const current = sort === key;
    const next = current ? (dir === 'asc' ? 'desc' : 'asc') : defaultDir;
    const qs = new URLSearchParams({ sort: key, dir: next, ...(view.q ? { q: view.q } : {}) });
    return html`<th class="${cls}"${current ? html` aria-sort="${dir === 'asc' ? 'ascending' : 'descending'}"` : ''}><a class="sort${current ? ' current' : ''}" href="${base}/customers?${qs.toString()}">${label}<span class="sort-mark" aria-hidden="true">${current ? (dir === 'asc' ? '▲' : '▼') : '↕'}</span><span class="sr">, sort ${next === 'asc' ? 'ascending' : 'descending'}</span></a></th>`;
  };
  const plain = (minor: number) => money(minor, d, null);
  const potential = (c: CustomerRow) => html`${c.potentialUnderMinor ? html`${plain(c.potentialUnderMinor)} not billed` : ''}${c.potentialUnderMinor && c.potentialOverMinor ? html`<br>` : ''}${c.potentialOverMinor ? html`${plain(c.potentialOverMinor)} over-billed` : ''}`;
  return html`<header class="page-head"><h1>Customers</h1><p class="sub">Open issues, charges and usage per customer, as of the latest reconciliation: ${period(run.period_start, run.period_end)}, uploaded ${when(run.uploaded_at)}. Amounts in ${run.currency.toUpperCase()}.</p></header>
${otherCurrenciesNote(view.others ?? [])}
<form class="search" method="get" role="search" aria-label="Search customers">
  <input type="hidden" name="sort" value="${sort}"><input type="hidden" name="dir" value="${dir}">
  <label for="q" class="sr">Search customers</label>
  <input id="q" name="q" type="search" value="${view.q ?? ''}" placeholder="Search by customer name or ID" maxlength="100">
  <button class="btn ghost">Search</button>
</form>
${rows.length === 0 ? html`<p class="empty-note">No customer matches “${view.q ?? ''}”. <a href="${base}/customers">Show all</a></p>` : html`<div class="scroll wide"><table class="grouped">
<thead>
<tr class="groups"><td></td><th colspan="4" scope="colgroup">Open issues</th><th colspan="3" scope="colgroup">Charges</th><th colspan="3" scope="colgroup">Usage, in units</th></tr>
<tr>${th('customer', 'Customer', '', 'asc')}${th('exposure', 'Confirmed, not billed', 'num wrap g', 'desc')}<th class="num wrap">Confirmed, over-billed</th><th class="num">Potential</th><th class="num">Issues</th><th class="num g">Expected</th><th class="num">Invoiced</th>${th('difference', 'Invoiced vs expected', 'num wrap', 'asc')}<th class="num g">Recorded</th><th class="num">Counted</th><th class="num">Invoiced</th></tr>
</thead>
<tbody>${rows.map((c) => { const name = (c as { customerName?: string }).customerName; const plan = c.plan ?? run.plan; return html`<tr>
  <td class="nowrap"><a href="${base}/customers/${encodeURIComponent(c.customer)}">${name ?? html`<span class="mono">${c.customer}</span>`}</a><br><span class="muted">${name ? html`<span class="mono">${c.customer}</span> · ` : ''}${plan}</span></td>
  <td class="num g">${amountIn(c.confirmedUnderMinor, 'under', d, null)}</td><td class="num">${amountIn(c.confirmedOverMinor, 'over', d, null)}</td>
  <td class="num muted">${potential(c)}</td>
  <td class="num">${c.open ? html`<a href="${base}/discrepancies?active=1&customer=${encodeURIComponent(c.customer)}">${c.open}</a>` : ''}</td>
  <td class="num g">${c.priceUnknown ? planUnknown : plain(c.expectedChargeMinor)}</td><td class="num">${invoiced(c.invoicedTotalMinor, c.otherInvoiceCurrencies, d)}</td>
  <td class="num">${c.invoicedTotalMinor === null || c.priceUnknown || c.otherInvoiceCurrencies ? '' : versusExpected(c.invoicedTotalMinor - c.expectedChargeMinor, d, null)}</td>
  <td class="num g">${c.ledgerUsage}</td><td class="num">${c.billedUsage ?? '—'}</td><td class="num">${c.invoicedUsage ?? '—'}</td>
</tr>`; })}</tbody></table></div>
<p class="muted small">Open issues are those for this period; confirmed and potential amounts, and amounts not billed and over-billed, are kept apart and never added together. Expected is your plan's price for the usage in your records; “less” means the customer was invoiced less than that. Usage is what your records hold, what the provider counted, and what is on the invoice. The second line under a customer is its ID and plan. Sorting by confirmed amount orders by the larger confirmed amount in either direction.</p>`}`;
}

export function customerPage(base: string, customer: string, x: CustomerDetail,
  opts: { materiality?: Materiality; showSmall?: boolean; evidence?: EvidenceRow[] } = {}): Raw {
  const d = x.digits;
  const c = x.currency;
  const open = x.findings.filter(isOpen);
  const potential = open.filter((f) => f.confidence === 'potential');
  const { confirmedUnderMinor: under, confirmedOverMinor: over, potentialUnderMinor: potUnder, potentialOverMinor: potOver } = x;
  const mat = opts.showSmall ? NO_THRESHOLD : (opts.materiality ?? NO_THRESHOLD);
  const small = x.findings.filter((f) => isSmall(f, mat));
  const shown = mat.minor ? x.findings.filter((f) => !isSmall(f, mat)) : x.findings;
  const noInvoices = x.periods.some((p) => p.invoicedTotalMinor === null && !p.otherInvoiceCurrencies);
  const self = `${base}/customers/${encodeURIComponent(customer)}`;
  return html`<header class="page-head"><h1>${x.name ?? customer}</h1>${x.name ? html`<p class="sub">Customer <span class="mono">${customer}</span></p>` : ''}</header>
<div class="tiles">
  <div class="tile"><span class="label">Confirmed, not billed</span><strong class="${under ? 'under' : ''}">${money(under, d, c)}</strong><small>open, proven by the data</small></div>
  <div class="tile"><span class="label">Confirmed, over-billed</span><strong class="${over ? 'over' : ''}">${money(over, d, c)}</strong><small>open: refund and dispute exposure</small></div>
  <div class="tile"><span class="label">Potential</span><strong>${potUnder || potOver ? html`${potUnder ? money(potUnder, d, c) : ''}${potUnder && potOver ? ' / ' : ''}${potOver ? html`<span class="over">${money(potOver, d, c)}</span>` : ''}` : money(0, d, c)}</strong><small>${potential.length} open, not yet confirmed${potUnder && potOver ? ': not billed / over-billed' : potOver ? ', over-billed' : potUnder ? ', not billed' : ''}; never added to confirmed</small></div>
  <div class="tile"><span class="label">Recovered</span><strong class="ok-text">${money(x.recoveredMinor, d, c)}</strong><small>billed after all, with the provider's invoice, or corrected before one</small></div>
</div>
${otherCurrenciesNote(x.others)}
<p class="muted">${open.length} open issue${open.length === 1 ? '' : 's'}, ${x.findings.length} in all.</p>
<h2>Usage and charges by period</h2>
${x.periods.length ? html`<div class="scroll"><table><thead><tr><th>Period</th><th class="num">Your records</th><th class="num">Billed by the provider</th><th class="num">On the invoice</th><th class="num">Expected charge</th><th class="num">Invoiced</th><th class="num">Invoiced vs expected</th></tr></thead>
<tbody>${x.periods.map((p) => html`<tr><td>${period(p.period_start, p.period_end)}</td><td class="num">${p.ledgerUsage}</td><td class="num">${p.billedUsage ?? '—'}</td><td class="num">${p.invoicedUsage ?? '—'}</td>
<td class="num">${p.priceUnknown ? planUnknown : money(p.expectedChargeMinor, p.digits, p.currency)}</td><td class="num">${invoiced(p.invoicedTotalMinor, p.otherInvoiceCurrencies, p.digits, p.currency)}</td>
<td class="num">${p.invoicedTotalMinor === null || p.priceUnknown || p.otherInvoiceCurrencies ? '' : versusExpected(p.invoicedTotalMinor - p.expectedChargeMinor, p.digits, p.currency)}</td></tr>`)}</tbody></table></div>
<p class="muted">Charges in ${(c ?? '').toUpperCase()}. Expected is your plan's price for the usage in your records; “less” means the customer was invoiced less than that.${noInvoices ? ' A dash means the reconciliation did not read invoices for that period, so only usage was compared; add invoices to the config to compare charges.' : ''}</p>` : html`<p class="muted">No reconciliation includes this customer.</p>`}
<h2>Issues</h2>
${x.findings.length ? html`<div class="scroll"><table><thead><tr><th>Issue</th><th class="num">Exposure</th><th>Confidence</th><th>Billing period</th><th>Status</th></tr></thead>
<tbody>${shown.map((f) => html`<tr class="${f.still_detected ? '' : 'gone'}">
<td class="issue"><a href="${base}/discrepancies/${f.id}">${f.title}</a>${f.recovery_text && isActiveStatus(f.status) ? html`<span class="issue-meta">${f.recovery_text}</span>` : ''}</td>
<td class="num">${counted(f)}</td><td>${confidenceChip(f.confidence)}</td>
<td class="nowrap">${period(f.period_start, f.period_end)}</td><td>${f.counted_in ? html`<a href="${base}/discrepancies/${f.counted_in}">counted in another issue</a>` : statusChip(f.status, f.resolution)}</td></tr>`)}${small.length ? html`<tr class="folded"><td colspan="5">${smallLine(small.length, mat, `${self}?small=1`)}</td></tr>` : ''}</tbody></table></div>` : html`<p class="muted">No issues for this customer.</p>`}
<h2>Evidence packs</h2>
${opts.evidence?.length ? html`<div class="scroll"><table><thead><tr><th>Period</th><th>Stored</th><th>Events CSV SHA-256</th><th></th></tr></thead>
<tbody>${opts.evidence.map((e) => html`<tr><td>${period(e.period_start, e.period_end)}</td><td>${when(e.uploaded_at)}</td><td class="mono hash">${e.events_sha256}</td><td><a href="${base}/evidence/${e.id}">Open</a></td></tr>`)}</tbody></table></div>
<p class="muted">What this customer used and was billed, from the reconciliation's own inputs: for a dispute or an audit. Each pack holds this customer's data only.</p>`
  : html`<p class="muted">None stored. Packs are kept here when the CLI runs with <code>--upload --evidence &lt;dir&gt; --upload-evidence</code>; without that flag no usage data is sent to the hub.</p>`}`;
}

/** One evidence pack: its Markdown as text, its hashes, and the two files to download. */
export function evidencePage(base: string, e: EvidenceRow & { markdown: string; intact: boolean }): Raw {
  return html`<h1>Evidence pack, ${period(e.period_start, e.period_end)}</h1>
${printHint}
${e.intact ? html`<p class="flash banner ok"><span>Both files match the SHA-256 hashes stored with them when they were uploaded.</span></p>` : html`<p class="flash warn">These files no longer match the hashes stored when they were uploaded. Do not rely on them; tell your administrator.</p>`}
<dl class="facts">
  <dt>Customer</dt><dd class="mono">${e.customer}</dd>
  <dt>Reconciliation</dt><dd><a href="${base}/runs/${e.run_id}">${e.run_id}</a></dd>
  <dt>Stored</dt><dd>${when(e.uploaded_at)}</dd>
  <dt>Events CSV</dt><dd class="mono hash">${e.events_sha256}</dd>
  <dt>Summary</dt><dd class="mono hash">${e.markdown_sha256}</dd>
</dl>
<p class="inline"><a class="btn" href="${base}/evidence/${e.id}/pack.md">Download the summary (.md)</a> <a class="btn ghost" href="${base}/evidence/${e.id}/events.csv">Download the events (.csv)</a></p>
<p class="muted">Opening and downloading packs is recorded in the audit log. Stored packs cannot be changed; they are deleted with their reconciliation when it passes the organization's retention.</p>
<pre class="evidence-md">${e.markdown}</pre>`;
}
