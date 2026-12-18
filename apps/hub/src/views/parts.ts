/** Small pieces the hub pages share: dates, chips, amounts, form fields, labels. */
import { evidenceLabel, PROVIDER_NAMES as PROVIDER } from '@kirbege/core';
export { evidenceLabel, PROVIDER };
import { html, raw, type Raw } from './html.js';
import { money } from '../money.js';
import { otherCurrenciesText, type Materiality, type OtherCurrency } from '../totals.js';
import type { DiscrepancyRow } from '../queries.js';
import { RESOLUTION_LABELS, WORKFLOW, WORKFLOW_HELP, WORKFLOW_LABELS, isOpen, workflowOf, type CauseAmounts, type CauseRow, type Workflow } from '../queries.js';
import { causeInfo, isEventLevelCause, type RecoveryPath } from '@kirbege/core';
import { exactMinor, addMinor } from '@kirbege/core';

export const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
export const when = (d: Date | string | null) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const midnightUtc = (d: Date) => d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
/**
 * A billing period as people say it (UTC): "January 2026" for a calendar month, "January – March 2026" for whole
 * months, otherwise its two boundary days as the provider's invoice shows them ("15 Jan → 15 Feb 2026": the second is
 * where the next period starts). Display only: links and exports carry the exact timestamps.
 */
export function period(s: Date | string, e: Date | string): string {
  const a = new Date(s);
  const b = new Date(e);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return `${String(s)} → ${String(e)}`;
  if (midnightUtc(a) && midnightUtc(b) && a.getUTCDate() === 1 && b.getUTCDate() === 1 && b > a) {
    const last = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() - 1, 1));
    const first = `${MONTHS[a.getUTCMonth()]}`;
    if (last.getTime() === a.getTime()) return `${first} ${a.getUTCFullYear()}`;
    return a.getUTCFullYear() === last.getUTCFullYear()
      ? `${first} – ${MONTHS[last.getUTCMonth()]} ${last.getUTCFullYear()}`
      : `${first} ${a.getUTCFullYear()} – ${MONTHS[last.getUTCMonth()]} ${last.getUTCFullYear()}`;
  }
  const short = (d: Date, year: boolean) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]!.slice(0, 3)}${year ? ` ${d.getUTCFullYear()}` : ''}`;
  return `${short(a, a.getUTCFullYear() !== b.getUTCFullYear())} → ${short(b, true)}`;
}
export const csrfField = (csrf: string) => html`<input type="hidden" name="csrf" value="${csrf}">`;

/** An amount in a column whose heading already says which way it goes: the figure in that colour, nothing for zero. */
export const amountIn = (minor: string | number | null | undefined, cls: 'under' | 'over', digits: number, currency: string | null): Raw | string => {
  const n = BigInt(minor ?? 0);
  return n === 0n ? '' : html`<span class="${cls}">${money(n < 0n ? -n : n, digits, currency)}</span>`;
};
/**
 * What was invoiced against what your records say it should have been, in words, never a sign: "200.00 less" is
 * invoiced less than expected (revenue missing), "300.00 more" is invoiced more.
 */
export function versusExpected(minor: number, digits: number, currency: string | null): Raw {
  if (minor === 0) return html`<span class="muted">none</span>`;
  return html`<span class="${minor < 0 ? 'under' : 'over'}">${money(Math.abs(minor), digits, currency)} ${minor < 0 ? 'less' : 'more'}</span>`;
}
export const chip = (text: string, kind: string) => html`<span class="chip ${kind}">${text}</span>`;
/** A customer in a table: the name people know with the ID under it, or the ID alone when there is no name. */
export const customerCell = (base: string, id: string, name?: string | null) => html`<a href="${base}/customers/${encodeURIComponent(id)}">${name ?? html`<span class="mono">${id}</span>`}</a>${name ? html`<br><span class="muted mono">${id}</span>` : ''}`;
/** How sure a finding is, as a label: one word, capitalized like every other chip. */
export const CONFIDENCE_LABEL: Record<string, string> = { confirmed: 'Confirmed', potential: 'Potential', investigate: 'To investigate' };
export const confidenceChip = (c: string) => chip(CONFIDENCE_LABEL[c] ?? c, c === 'confirmed' ? 'fail' : c === 'potential' ? 'warn' : 'neutral');
export const WORKFLOW_KIND: Record<Workflow, string> = { new: 'fail', acknowledged: 'warn', investigating: 'warn', correction_prepared: 'warn', recovered: 'ok', accepted_risk: 'neutral', false_positive: 'neutral' };
export const statusChip = (s: string, resolution?: string | null) => { const w = workflowOf(s, resolution); return chip(WORKFLOW_LABELS[w], WORKFLOW_KIND[w]); };
/** What is open in other currencies than the amounts on the page, said beside them: money in two currencies is never added up. */
export const otherCurrenciesNote = (others: OtherCurrency[]): Raw => (others.length
  ? html`<p>Also ${others.some((o) => o.open) ? 'open ' : ''}in ${others.map((o) => o.currency.toUpperCase()).join(', ')}, and not in the amounts here: ${otherCurrenciesText(others)}.</p>` : html``);
/** Open findings below the project's materiality threshold: folded into one line, never hidden from exports. */
export const isSmall = (d: Pick<DiscrepancyRow, 'amount_minor' | 'status' | 'still_detected' | 'counted_in' | 'currency'>, m: Materiality) =>
  m.minor > 0 && d.currency.toLowerCase() === m.currency && d.amount_minor !== null && exactMinor(d.amount_minor) !== 0 && Math.abs(exactMinor(d.amount_minor)) < m.minor && isOpen(d);
/** All the confirmed and potential money in a cause in one currency, both directions added: how large it is, never a balance. */
export const causeSize = (a: CauseAmounts) => [a.confirmed_under, a.confirmed_over, a.potential_under, a.potential_over].reduce<number>((t, v) => addMinor(t, v), 0);
/** A cause whose open money is all in the threshold's currency and below it (and nothing unexplained in it). */
export const isSmallCause = (g: CauseRow, m: Materiality) => {
  const [a, ...others] = g.amounts;
  if (m.minor <= 0 || !a || others.length > 0 || a.currency !== m.currency || a.investigate !== 0) return false;
  const total = causeSize(a);
  return total > 0 && total < m.minor;
};
/** How many are below the threshold, never their sum: it would add confirmed to potential, and both directions. */
export const smallLine = (count: number, m: Materiality, href: string | null, what = 'open issue') =>
  html`${count} ${what}${count === 1 ? '' : 's'} under ${money(m.minor, m.digits, m.currency)} each.${href ? html` <a href="${href}">Show ${count === 1 ? 'it' : 'them'}</a>` : ''}`;

/** What a reconciliation read, by the name each source has in a report (the raw key stays in the report itself). */
export const SOURCE_LABEL: Record<string, string> = { usage: 'Your usage records', submitted: 'Sent to the provider', billed: 'Counted by the provider', invoices: 'Invoices', provider: 'Provider' };

/** The workflow statuses a person can choose; New only where a finding can be reopened. */
export const workflowOptions = (current?: Workflow, withNew = true) => WORKFLOW.filter((w) => withNew || w !== 'new').map((w) => html`<option value="${w}" title="${WORKFLOW_HELP[w]}"${w === current ? raw` selected` : ''}>${WORKFLOW_LABELS[w]}</option>`);

/** "13 identifiers were each used by several events… (customer)" from a cause row. */
export function causeTitle(g: CauseRow): string {
  const info = causeInfo(g.cause);
  const eventLevel = isEventLevelCause(g.cause);
  const n = eventLevel ? g.findings : g.customers;
  // Counting customers already says how many: "3 customers have …", not "… across 3 customers" (as the report's own titles).
  const who = g.one_customer ? ` (${g.one_customer_name ?? g.one_customer})` : eventLevel ? ` across ${g.customers} customers` : '';
  return `${n} ${n === 1 && info.one ? info.one : info.label}${who}`;
}

/** A cause's open money, each kind apart and its direction in words: "200.00 USD not billed, confirmed". */
export function causeMoney(g: CauseRow): Raw {
  const parts: Raw[] = [];
  for (const a of g.amounts) {
    const abs = (minor: number) => money(minor, a.digits, a.currency);
    if (a.confirmed_under) parts.push(html`<span class="under">${abs(a.confirmed_under)}</span> not billed, confirmed`);
    if (a.confirmed_over) parts.push(html`<span class="over">${abs(a.confirmed_over)}</span> over-billed, confirmed`);
    if (a.potential_under) parts.push(html`<span>${abs(a.potential_under)} not billed, potential</span>`);
    if (a.potential_over) parts.push(html`<span>${abs(a.potential_over)} over-billed, potential</span>`);
    if (a.investigate) parts.push(html`<span class="muted">${abs(a.investigate)} to investigate</span>`);
  }
  return parts.length ? html`${parts.map((p, i) => html`${i ? ' · ' : ''}${p}`)}` : html`<span class="muted">no money impact</span>`;
}

/** Why a finding was reopened, as its audit entry says: the materiality rule's own, or a correction that did not work. */
export const reopenedText = (detail: Record<string, unknown>) => (detail.previous === 'below_materiality' ? "Reopened: now at or above the project's materiality threshold" : 'Reopened: the correction did not reach the bill');

export const RECOVERED_HOW = ['invoiced', 'usage_corrected', 'credited'] as const;

/** Alert rules: a minimum amount (major units of the alert's own currency: nothing is converted) and a minimum confidence. */
export const trimAmount = (a: string) => a.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
export const CONF_LABEL: Record<string, string> = { confirmed: 'confirmed only', potential: 'confirmed or potential', investigate: 'any confidence' };
export const ruleText = (amount: string, confidence: string) => `${Number(amount) === 0 ? 'any amount' : `from ${trimAmount(amount)} in the alert's currency`}, ${CONF_LABEL[confidence] ?? confidence}`;
export const ruleFields = (id: string, amount: string, confidence: string, button: Raw) => html`<label for="${id}amt">Money alerts from</label>
  <input id="${id}amt" name="min_amount" inputmode="decimal" size="7" value="${Number(amount) === 0 ? '' : trimAmount(amount)}" placeholder="any amount" title="Compared with the amount in the alert's own currency: 25 is 25.00 USD, 25.00 EUR or 25 JPY">
  <select name="min_confidence" aria-label="Confidence">${Object.entries(CONF_LABEL).map(([k, v]) => html`<option value="${k}"${k === confidence ? raw` selected` : ''}>${v}</option>`)}</select>${button}`;
/** `amount`, `scan`: of the one finding the form is for, so only what can settle it is offered. */
export const resolutionFields = (prefix: string, current?: string | null, reference?: string | null, amount = 0n, scan = false) => html`<span class="field"><label for="${prefix}res">If recovered, how</label>
  <select id="${prefix}res" name="resolution"><option value="">—</option>${RECOVERED_HOW.filter((r) => !(r === 'credited' && amount > 0n) && !(r === 'invoiced' && amount < 0n) && !(r === 'usage_corrected' && scan)).map((r) => html`<option value="${r}"${r === current ? raw` selected` : ''}>${RESOLUTION_LABELS[r]}</option>`)}</select></span>
  <span class="field"><label for="${prefix}ref">The provider document (billed after or credited)</label>
  <input id="${prefix}ref" name="reference" maxlength="200" value="${reference ?? ''}" placeholder="in_..., ii_..., cn_... or an invoice ID" autocomplete="off"></span>
  <p class="muted">Money billed after all, or credited back, counts as recovered only with the invoice, invoice item or credit note that shows it.</p>`;

export const PATHS: { key: RecoveryPath; title: string; how: string }[] = [
  { key: 'before_close', title: 'Recoverable before the invoice closes', how: 'Send the missing usage or cancel the duplicate: billed the normal way.' },
  { key: 'investigate', title: 'Confirm first', how: 'Potential or unexplained: check with the provider before acting, or you may bill twice.' },
  { key: 'manual', title: 'Bill by hand', how: 'Past the normal way: an invoice item or one-off charge on the next invoice.' },
  { key: 'credit', title: 'Credit back', how: 'Customers charged too much: a credit note or balance adjustment.' },
];
export const until = (iso: string, now: Date) => {
  const ms = Date.parse(iso) - now.getTime();
  if (ms <= 0) return 'passed';
  const m = Math.round(ms / 60_000);
  return m < 90 ? `in ${m}m` : m < 2880 ? `in ${Math.round(m / 6) / 10}h` : `in ${Math.round(m / 1440)} days`;
};

export const COVERAGE_MARK: Record<string, { mark: string; word: string }> = {
  checked: { mark: '✓', word: 'Checked' },
  partial: { mark: '◐', word: 'In part' },
  not_checked: { mark: '✗', word: 'Not checked' },
};

export const secs = (n: number) => (n < 60 ? `${n}s` : n < 3600 ? `${Math.round(n / 60)}m` : n < 172_800 ? `${Math.round(n / 360) / 10}h` : `${Math.round(n / 86_400)} days`);

/** For pages people file: how to keep a PDF copy (the page prints without navigation, forms or buttons). */
export const printHint = html`<p class="muted small no-print">To file a copy, print this page or save it as a PDF (Ctrl+P or ⌘P). Navigation, forms and buttons are left out, and Stripe links show their address.</p>`;

/** "5 minutes ago", "3 days ago": for freshness, next to the exact time. */
export const ago = (d: Date | string | null, now: Date) => {
  if (!d) return 'never';
  const m = Math.round((now.getTime() - new Date(d).getTime()) / 60_000);
  if (m < 1) return 'just now';
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
};

/** A date and time people read, with the exact UTC time in a tooltip. */
export const time = (d: Date | string | null, now: Date) => (d ? html`<time datetime="${new Date(d).toISOString()}" title="${when(d)}">${ago(d, now)}</time>` : html`<span class="muted">never</span>`);

export type UrgencyKind = 'fail' | 'warn' | 'info' | 'neutral';
export interface Urgency { label: string; kind: UrgencyKind; help: string }

/**
 * How urgent an open finding is, from what is stored with it: its deadline to fix it the normal way (the provider's
 * rules: invoice close, age and cancellation limits), its confidence and its period. No deadline is ever invented:
 * without one, a finding is either still in an open period or past its invoice, to bill or credit by hand.
 */
export function urgency(d: Pick<DiscrepancyRow, 'status' | 'still_detected' | 'counted_in' | 'confidence' | 'recovery_action' | 'recovery_deadline' | 'count_shown' | 'below_minor_unit' | 'period_end' | 'amount_minor'>, now: Date): Urgency | null {
  if (!isOpen(d)) return null;
  const deadline = d.recovery_deadline ? new Date(d.recovery_deadline).getTime() : null;
  const fixable = (d.recovery_action === 'resend' || d.recovery_action === 'cancel') && deadline !== null && deadline > now.getTime();
  if (fixable) {
    const hours = (deadline - now.getTime()) / 3_600_000;
    if (d.confidence !== 'confirmed' && !d.count_shown) return { label: 'Confirm, then fix', kind: 'warn', help: 'Can still be fixed before the invoice closes, once confirmed with the provider' };
    if (hours <= 24) return { label: 'Action required', kind: 'fail', help: 'Can be fixed the normal way for less than a day' };
    if (hours <= 72) return { label: 'Closing soon', kind: 'warn', help: 'Can be fixed the normal way for less than three days' };
    return { label: 'Still actionable', kind: 'info', help: 'Can be fixed the normal way before the invoice closes' };
  }
  if (d.confidence !== 'confirmed') return { label: 'Confirm first', kind: 'neutral', help: 'Rests on the provider\'s rules or a heuristic: check with the provider before acting' };
  if (tiny(d)) return { label: 'Counts together', kind: 'neutral', help: 'Worth less than the smallest unit of the currency on its own: settle it with the customer\'s others of this cause' };
  if (d.amount_minor === null || exactMinor(d.amount_minor) === 0) return { label: 'No money', kind: 'neutral', help: 'A setup problem with no amount' };
  if (new Date(d.period_end).getTime() > now.getTime()) return { label: 'Period open', kind: 'info', help: 'The billing period has not ended' };
  return { label: 'After invoice close', kind: 'neutral', help: exactMinor(d.amount_minor) > 0 ? 'Too late to fix the normal way: bill by hand on the next invoice' : 'Too late to fix the normal way: credit the customer' };
}
export const urgencyTag = (u: Urgency | null) => (u ? html`<span class="tag ${u.kind}" title="${u.help}">${u.label}</span>` : '');

/** The next step for a finding, in a few words, from its stored recovery action. */
export const NEXT_STEP: Record<string, string> = {
  resend: 'Send the usage', cancel: 'Cancel the duplicate', invoice_item: 'Bill by hand', credit: 'Credit the customer',
  fix_setup: 'Fix the setup', investigate: 'Investigate', none: 'Nothing to recover',
};

/**
 * The next step for one finding. A potential or unexplained finding is confirmed with the provider before anyone is
 * billed or credited, so its next step says that, whatever its stored recovery action would be once confirmed. Usage that
 * was certainly not counted, or counted twice, is right to send or cancel before the invoice, confirmed or not.
 */
export function nextStep(f: { recovery_action?: string | null; confidence: string; count_shown?: boolean }): string {
  const action = f.recovery_action ?? '';
  if (f.count_shown && (action === 'resend' || action === 'cancel')) return NEXT_STEP[action]!;
  if (f.confidence !== 'confirmed' && action !== 'fix_setup' && action !== 'none') return 'Confirm with the provider';
  return NEXT_STEP[action] ?? 'Investigate';
}

/** Owed, and worth less than the smallest unit of the currency on its own: never said to be no money. */
export const tiny = (d: Pick<DiscrepancyRow, 'amount_minor' | 'below_minor_unit'>): boolean => d.below_minor_unit && d.amount_minor !== null && exactMinor(d.amount_minor) === 0;
export const tinyWords = (digits: number, currency: string | null): string => `under ${money(1, digits, currency)} on its own`;

/** An amount with its direction in words, so colour is never the only signal. */
/** A finding's exposure in a list: what is counted of it, and what it found in all where part is counted elsewhere. */
export const counted = (d: Pick<DiscrepancyRow, 'amount_minor' | 'below_minor_unit' | 'impact_minor' | 'part_counted_in' | 'currency' | 'digits'>): Raw => html`${exposure(d.amount_minor, d.digits, d.currency, d.below_minor_unit)}${d.part_counted_in && d.impact_minor !== null
  ? html`<br><span class="muted small">of ${money(Math.abs(exactMinor(d.impact_minor)), d.digits, d.currency)}; the rest is in another issue</span>` : ''}`;

/** What a run's provider-side units are: read from the provider, predicted from what was sent, or taken from the invoices. */
export const countWords = (customers: { billedSource?: string | null }[] | undefined): string => {
  const source = customers?.find((c) => c.billedSource)?.billedSource;
  return source === 'model' ? 'the provider would count, predicted from what was sent' : source === 'invoice' ? 'on the invoices' : 'counted by the provider';
};

/** `below`: worth less than the smallest unit of the currency on its own (below_minor_unit), so a 0 is not nothing. */
export function exposure(minor: string | number | null, digits: number, currency: string | null, below = false): Raw {
  if (minor === null) return html`<span class="muted">not priced</span>`;
  const n = BigInt(minor);
  if (n === 0n) return html`<span class="muted">${below ? tinyWords(digits, currency) : 'no money'}</span>`;
  return html`<span class="amount ${n > 0n ? 'under' : 'over'}">${money(n > 0n ? n : -n, digits, currency)}</span> <span class="dir">${n > 0n ? 'not billed' : 'over-billed'}</span>`;
}

/** What a customer was invoiced in the run's currency, and any other currency they were invoiced in: never shown as 0.00, or as if nothing was read. */
export const invoiced = (minor: number | null, others: string[] | undefined, digits: number, currency: string | null = null): Raw | string => {
  const also = others?.length ? html`<span class="muted">${minor === null ? 'in' : 'and in'} ${others.map((x) => x.toUpperCase()).join(', ')}</span>` : null;
  if (minor === null) return also ?? html`<span class="muted" title="Invoices not read for this customer">—</span>`;
  return also ? html`${money(minor, digits, currency)}<br>${also}` : money(minor, digits, currency);
};

/** In place of an expected charge: the run could not tell which plan, or how it applies, so any amount would be a guess. */
export const planUnknown = html`<span class="muted" title="Which plan this customer is billed on could not be told, so no charge is expected at a guessed one. Name the plan with --customer-plans">not priced</span>`;
