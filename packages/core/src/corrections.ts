/**
 * The corrections pack: what to do about a report's findings, as files a person reviews and then sends or bills
 * themselves. Kirbege never sends them (no usage is submitted and no invoice changed without the customer's
 * explicit action).
 *
 * - resend.jsonl: the usage events to send again, one request per line in the recording format
 *   ({ provider, body }), so the body is exactly what the provider's ingest API takes and the file can itself be
 *   checked against the provider's rules. Each keeps its ledger ID as the identifier: sending the file twice
 *   bills once.
 * - cancel.jsonl: duplicates to cancel while the provider still allows it (Stripe meter event adjustments; Orb
 *   event deprecations).
 * - charges.csv: amounts to bill or credit by hand (too late to send, wrong price, unbilled overage).
 * - backfill.jsonl (Orb): events older than Orb's grace period for reporting usage, which Orb refuses the normal
 *   way: per customer, the body that creates a backfill and the ingest bodies to send into it.
 *   replace_existing_events is always false: a backfill from this file only adds events.
 * - amend.jsonl (Orb): an event counted with the wrong quantity, as the body that replaces it.
 * - preview.jsonl (Metronome): the resend events as preview bodies, which return the draft invoice the customer
 *   would have with them, without ingesting anything.
 *
 * Like resend.jsonl, these files hold request bodies, not requests: CORRECTIONS.md says where each one goes, and
 * nothing in this module calls a provider.
 *
 * The provider-specific files follow each provider's documentation (native-fixes.ts), which Kirbege has read
 * and not run.
 *
 * Only confirmed, open findings become corrections. Potential findings are listed to confirm first: acting on a
 * prediction can bill twice (a resend of an event the provider did count under another identifier).
 */
import { DIAGNOSTIC_NOTICE } from './notice.js';
import { parseTimestamp } from './meter.js';
import { METRONOME_PREVIEW_MAX_EVENTS, nativeFixesMarkdown, ORB_BACKFILL_MAX_DAYS, ORB_DEFAULT_GRACE_HOURS, ORB_INGEST_BATCH } from './native-fixes.js';
import type { AssuranceReport, Discrepancy } from './assurance.js';
import type { LedgerRow } from './reconcile.js';

export interface CorrectionsOptions {
  /** stripe, metronome, lago, orb, openmeter, polar; anything else writes Kirbege events. */
  provider: string;
  eventName: string;
  /** The ledger the report was made from (the rows are what gets resent). */
  usage: LedgerRow[];
  /** Your customer ID → the provider's, when a customer map was used. */
  toProvider?: (customer: string) => string | undefined;
  /** Stripe payload keys. */
  customerKey?: string;
  valueKey?: string;
  /** Where other providers take the quantity (properties, metadata or data). Unset: events are counted. */
  quantityProperty?: string;
  /**
   * When the pack is written (ms). With it, an Orb event older than the grace period goes to the backfill file
   * instead of the resend file; without it every event is written to be sent the normal way.
   */
  now?: number;
  /** Orb's grace period for reporting usage, set account-wide (default: the documented 12 hours). */
  orbGraceHours?: number;
}

export interface CorrectionLine { finding: string; customer: string; deadline?: string; line: string }
/** A line that covers several findings of one customer: an Orb backfill, a Metronome preview request. */
export interface GroupedLine { findings: string[]; customer: string; deadline?: string; events: number; line: string }
export interface Charge { finding: string; customer: string; providerCustomer: string; customerName: string; kind: 'charge' | 'credit'; amount: string; currency: string; reason: string; confidence: string; /** start..end, the period the finding is about. */ period: string }
export interface ManualItem { finding: string; customer: string; amount: string | null; action: string; text: string; why: string }

export interface CorrectionsPack {
  resend: CorrectionLine[];
  cancel: CorrectionLine[];
  charges: Charge[];
  /** Confirmed findings whose correction can't be written as a file: done by hand, following the advice. */
  manual: ManualItem[];
  /** Potential findings: confirm in the provider before acting. */
  toConfirm: ManualItem[];
  /** Orb: one backfill per customer and timeframe, for events older than the grace period. */
  backfill: GroupedLine[];
  /** Orb: events to replace with the ledger's quantity. */
  amend: CorrectionLine[];
  /** Metronome: the resend events as preview requests, to price the correction before sending it. */
  preview: GroupedLine[];
  currency: string;
}

const unix = (t: string) => Math.floor((parseTimestamp(t) ?? (/^\d+$/.test(t) ? Number(t) * 1000 : NaN)) / 1000);
const isoOf = (t: string) => {
  const ms = parseTimestamp(t) ?? (/^\d+$/.test(t) ? Number(t) * 1000 : NaN);
  return Number.isNaN(ms) ? t : new Date(ms).toISOString().replace('.000Z', 'Z');
};

/** One request that sends this ledger row, in the provider's ingest shape. Null when the provider needs more. */
function requestFor(o: CorrectionsOptions, row: LedgerRow, customer: string): { provider: string; body: unknown } | string {
  const id = row.id!;
  const q = row.quantity;
  const props = o.quantityProperty ? { [o.quantityProperty.replace(/^\$\./, '')]: q } : {};
  const ts = row.timestamp ?? '';
  switch (o.provider) {
    case 'stripe':
      return { provider: 'stripe', body: { event_name: o.eventName, identifier: id, timestamp: String(unix(ts)), payload: { [o.customerKey ?? 'stripe_customer_id']: customer, [o.valueKey ?? 'value']: q } } };
    case 'metronome':
      return { provider: 'metronome', body: [{ transaction_id: id, customer_id: customer, event_type: o.eventName, timestamp: isoOf(ts), properties: props }] };
    case 'orb':
      return { provider: 'orb', body: { events: [{ idempotency_key: id, external_customer_id: customer, event_name: o.eventName, timestamp: isoOf(ts), properties: props }] } };
    case 'polar':
      return { provider: 'polar', body: { events: [{ name: o.eventName, external_customer_id: customer, external_id: id, timestamp: isoOf(ts), metadata: props }] } };
    case 'openmeter':
      // The same source every time, so sending the file twice is deduplicated (OpenMeter keys on source and id).
      return { provider: 'openmeter', body: { specversion: '1.0', id, source: 'kirbege-corrections', type: o.eventName, subject: customer, time: isoOf(ts), data: props } };
    case 'lago':
      // Lago bills an event only through a subscription, and an unknown one is accepted with 200 but never billed.
      return 'Lago needs the subscription (external_subscription_id), which the ledger does not have';
    case 'chargebee':
      // Chargebee records usage per subscription (POST /subscriptions/{id}/usages), not per customer.
      return 'Chargebee records usage on a subscription (POST /subscriptions/{id}/usages), which the ledger does not name';
    case 'threescale':
      // 3scale counts usage per application (its app_id or user_key), not per account.
      return '3scale counts usage per application (app_id or user_key), which the ledger does not name';
    default:
      return { provider: 'kirbege', body: { id, customer, eventName: o.eventName, quantity: q, timestamp: ts } };
  }
}

/** A resend line: the recording format, so the file can be checked against the provider's rules like a recording. */
function lineFor(req: { provider: string; body: unknown }, finding: string): string {
  // Kirbege events are written as themselves (a recording line without a provider).
  return JSON.stringify(req.provider === 'kirbege' ? { ...(req.body as object), finding } : { ...req, finding });
}

const ms = (t: string) => unix(t) * 1000;
const earliestOf = (xs: (string | undefined)[]) => xs.filter((x): x is string => Boolean(x)).sort()[0];

interface Staged { finding: string; customer: string; providerCustomer: string; deadline?: string; row: LedgerRow; event: unknown }

/**
 * Orb backfills, one per customer and timeframe of at most 31 days: the body that creates it, and the ingest bodies
 * to send into it (500 events each).
 */
function orbBackfills(staged: Staged[]): GroupedLine[] {
  const out: GroupedLine[] = [];
  const byCustomer = new Map<string, Staged[]>();
  for (const x of staged) (byCustomer.get(x.providerCustomer) ?? byCustomer.set(x.providerCustomer, []).get(x.providerCustomer)!).push(x);
  // A second is kept spare: the timeframe's end is exclusive and one second past the last event.
  const maxSpan = ORB_BACKFILL_MAX_DAYS * 86_400_000 - 1000;
  for (const [providerCustomer, all] of byCustomer) {
    const xs = [...all].sort((a, b) => ms(a.row.timestamp!) - ms(b.row.timestamp!));
    let chunk: Staged[] = [];
    const flush = () => {
      if (!chunk.length) return;
      const first = ms(chunk[0]!.row.timestamp!);
      const last = ms(chunk[chunk.length - 1]!.row.timestamp!);
      const create = { timeframe_start: isoOf(String(first / 1000)), timeframe_end: isoOf(String(last / 1000 + 1)), external_customer_id: providerCustomer, replace_existing_events: false };
      const ingest: unknown[] = [];
      for (let i = 0; i < chunk.length; i += ORB_INGEST_BATCH) ingest.push({ events: chunk.slice(i, i + ORB_INGEST_BATCH).map((x) => x.event) });
      const findings = [...new Set(chunk.map((x) => x.finding))];
      const deadline = earliestOf(chunk.map((x) => x.deadline));
      out.push({ findings, customer: chunk[0]!.customer, ...(deadline ? { deadline } : {}), events: chunk.length, line: JSON.stringify({ provider: 'orb', customer: chunk[0]!.customer, findings, create, ingest }) });
      chunk = [];
    };
    for (const x of xs) {
      if (chunk.length && ms(x.row.timestamp!) - ms(chunk[0]!.row.timestamp!) > maxSpan) flush();
      chunk.push(x);
    }
    flush();
  }
  return out;
}

/** Metronome preview bodies: a customer's resend events, 500 a body, merged with the usage Metronome has. */
function metronomePreviews(staged: Staged[]): GroupedLine[] {
  const out: GroupedLine[] = [];
  const byCustomer = new Map<string, Staged[]>();
  for (const x of staged) (byCustomer.get(x.providerCustomer) ?? byCustomer.set(x.providerCustomer, []).get(x.providerCustomer)!).push(x);
  for (const [providerCustomer, xs] of byCustomer) {
    for (let i = 0; i < xs.length; i += METRONOME_PREVIEW_MAX_EVENTS) {
      const part = xs.slice(i, i + METRONOME_PREVIEW_MAX_EVENTS);
      const findings = [...new Set(part.map((x) => x.finding))];
      const deadline = earliestOf(part.map((x) => x.deadline));
      out.push({
        findings, customer: part[0]!.customer, ...(deadline ? { deadline } : {}), events: part.length,
        // The preview is asked for Metronome's own customer ID (a UUID); the events were sent under customer_id_sent.
        line: JSON.stringify({ provider: 'metronome', customer: part[0]!.customer, customer_id_sent: providerCustomer, findings, body: { mode: 'merge', events: part.map((x) => x.event) } }),
      });
    }
  }
  return out;
}

const amountText = (d: Discrepancy) => (d.impact.amount === null ? null : `${d.impact.amount} ${d.impact.currency.toUpperCase()}`);

export function buildCorrections(report: AssuranceReport, o: CorrectionsOptions): CorrectionsPack {
  const pack: CorrectionsPack = { resend: [], cancel: [], charges: [], manual: [], toConfirm: [], backfill: [], amend: [], preview: [], currency: report.currency };
  const orbLate: Staged[] = [];
  const metronomeSent: Staged[] = [];
  // Orb refuses an event older than its grace period at normal ingest: those need a backfill.
  const orbCutoff = o.provider === 'orb' && o.now !== undefined ? o.now - (o.orbGraceHours ?? ORB_DEFAULT_GRACE_HOURS) * 3_600_000 : null;
  const rowsById = new Map<string, LedgerRow[]>();
  for (const r of o.usage) if (r.id) (rowsById.get(r.id) ?? rowsById.set(r.id, []).get(r.id)!).push(r);
  const manual = (d: Discrepancy, why: string) => pack.manual.push({ finding: d.id, customer: d.customer, amount: amountText(d), action: d.recovery.action, text: d.recovery.text, why });

  for (const d of report.discrepancies) {
    if (d.status !== 'open' && d.status !== 'investigating') continue;
    const action = d.recovery?.action;
    if (!action || action === 'none' || action === 'investigate') continue;
    if (d.confidence !== 'confirmed') {
      pack.toConfirm.push({ finding: d.id, customer: d.customer, amount: amountText(d), action, text: d.recovery.text, why: `${d.confidence}: ${d.title}` });
      continue;
    }
    const providerCustomer = o.toProvider ? o.toProvider(d.customer) : d.customer;
    if (action === 'resend') {
      const ids = d.evidence.filter((e) => e.kind === 'ledger').map((e) => e.ref);
      const rows = ids.flatMap((id) => (rowsById.get(id) ?? []).filter((r) => r.customer === d.customer && r.billable !== false));
      if (rows.length === 0) { manual(d, 'no single events to resend: the difference is in the totals, so the events that never arrived have to be found first'); continue; }
      if (!providerCustomer) { manual(d, `no provider customer is mapped to ${d.customer}`); continue; }
      const deadline = d.recovery.deadline ? { deadline: d.recovery.deadline } : {};
      const built: { row: LedgerRow; req: { provider: string; body: unknown } }[] = [];
      let problem: string | undefined;
      for (const row of rows) {
        if (!row.timestamp || Number.isNaN(unix(row.timestamp))) { problem = `ledger row ${row.id} has no readable timestamp`; break; }
        const req = requestFor(o, row, providerCustomer);
        if (typeof req === 'string') { problem = req; break; }
        built.push({ row, req });
      }
      if (problem) { manual(d, problem); continue; }
      if (d.cause === 'wrong_quantity') {
        // The provider already counted this identifier, with another quantity. Orb replaces the event; elsewhere the
        // same identifier sent again is dropped as a duplicate, or counted on top once the provider has forgotten it.
        if (o.provider !== 'orb') { manual(d, `the provider already counted this event under its identifier, with another quantity, so sending it again is dropped as a duplicate or counted on top: send the difference${d.units ? ` (${d.units.replace(/^[−-]/, '')} units)` : ''} under a new identifier`); continue; }
        for (const { row, req } of built) {
          const { idempotency_key: _key, ...event } = (req.body as { events: Record<string, unknown>[] }).events[0]!;
          pack.amend.push({ finding: d.id, customer: d.customer, ...deadline, line: JSON.stringify({ provider: 'orb', amend: row.id!, body: event, finding: d.id }) });
        }
        continue;
      }
      for (const { row, req } of built) {
        if (orbCutoff !== null && ms(row.timestamp!) < orbCutoff) {
          orbLate.push({ finding: d.id, customer: d.customer, providerCustomer, ...deadline, row, event: (req.body as { events: unknown[] }).events[0] });
          continue;
        }
        if (o.provider === 'metronome') metronomeSent.push({ finding: d.id, customer: d.customer, providerCustomer, ...deadline, row, event: (req.body as Record<string, unknown>[]).map(({ customer_id: _c, ...e }) => e)[0] });
        pack.resend.push({ finding: d.id, customer: d.customer, ...deadline, line: lineFor(req, d.id) });
      }
    } else if (action === 'cancel') {
      if ((o.provider !== 'stripe' && o.provider !== 'orb') || !d.recovery.identifier) { manual(d, 'only Stripe and Orb take cancellations by identifier'); continue; }
      const request = o.provider === 'stripe'
        ? { provider: 'stripe', body: { type: 'cancel', event_name: o.eventName, cancel: { identifier: d.recovery.identifier } }, finding: d.id }
        : { provider: 'orb', deprecate: d.recovery.identifier, finding: d.id };
      pack.cancel.push({ finding: d.id, customer: d.customer, ...(d.recovery.deadline ? { deadline: d.recovery.deadline } : {}), line: JSON.stringify(request) });
    } else if (action === 'invoice_item' || action === 'credit') {
      if (d.impact.amountMinor === null || d.impact.amount === null) { manual(d, 'the amount could not be priced'); continue; }
      const credit = d.impact.amountMinor < 0;
      pack.charges.push({
        finding: d.id, customer: d.customer, providerCustomer: providerCustomer ?? '', customerName: d.customerName ?? '',
        kind: credit ? 'credit' : 'charge', amount: d.impact.amount.replace(/^[−-]/, ''), currency: d.impact.currency.toUpperCase(),
        reason: d.title, confidence: d.confidence, period: `${d.period.start.slice(0, 10)}..${d.period.end.slice(0, 10)}`,
      });
    } else {
      manual(d, 'a setup change, not a billing correction');
    }
  }
  pack.backfill = orbBackfills(orbLate);
  pack.preview = metronomePreviews(metronomeSent);
  return pack;
}

/**
 * A CSV cell, safe to open in a spreadsheet. A leading = + - @ (or a tab or carriage return) would run as a formula
 * (customer names, event IDs and titles come from your export), so such a cell gets a leading apostrophe; plain
 * numbers, negative ones included, are left alone. Every CSV Kirbege writes, in the CLI and the hub, uses this.
 */
export function csvCell(value: unknown): string {
  const v = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function chargesCsv(pack: Pick<CorrectionsPack, 'charges'>): string {
  const head = ['finding', 'customer', 'provider_customer', 'customer_name', 'kind', 'amount', 'currency', 'reason', 'period'];
  return `${[head, ...pack.charges.map((c) => [c.finding, c.customer, c.providerCustomer, c.customerName, c.kind, c.amount, c.currency, c.reason, c.period])].map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
}

/** Sums of major-unit decimal strings, without floating point. */
function sumAmounts(amounts: string[], digits: number): string {
  const minor = amounts.reduce((t, a) => {
    const [i = '0', f = ''] = a.split('.');
    return t + BigInt(i) * 10n ** BigInt(digits) + BigInt((f + '0'.repeat(digits)).slice(0, digits) || '0');
  }, 0n);
  const s = minor.toString().padStart(digits + 1, '0');
  return digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s;
}

/** CORRECTIONS.md: what is in the pack, the deadlines, and how to send it. */
export function correctionsSummary(pack: CorrectionsPack, report: AssuranceReport, o: { provider: string; files: { resend: string; cancel: string; charges: string; backfill?: string; amend?: string; preview?: string } }): string {
  const cur = report.currency.toUpperCase();
  const digits = report.minorUnitDigits;
  const out: string[] = [`# Corrections for ${report.period.start.slice(0, 10)} to ${report.period.end.slice(0, 10)}`, ''];
  out.push('Kirbege wrote these files and sent nothing. Review them, then send or bill them yourself.', '');
  out.push(`> ${DIAGNOSTIC_NOTICE}`, '');
  const byFinding = <T extends { finding: string; deadline?: string }>(xs: T[]) => [...new Map(xs.map((x) => [x.finding, x])).values()];
  const earliest = (xs: { deadline?: string }[]) => xs.map((x) => x.deadline).filter(Boolean).sort()[0];
  const when = (t: string) => t.replace('T', ' ').replace(/:\d\dZ$/, ' UTC');
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const files = { backfill: 'backfill.jsonl', amend: 'amend.jsonl', preview: 'preview.jsonl', ...o.files };
  const resendFindings = byFinding(pack.resend);
  const amountOf = (id: string) => report.discrepancies.find((d) => d.id === id)?.impact.amount ?? null;
  if (pack.resend.length) {
    const total = sumAmounts(resendFindings.map((r) => amountOf(r.finding)).filter((a): a is string => a !== null), digits);
    out.push(`## Send again: ${pack.resend.length} event${pack.resend.length === 1 ? '' : 's'} (${resendFindings.length} finding${resendFindings.length === 1 ? '' : 's'}, ${total} ${cur})`, '');
    out.push(`\`${o.files.resend}\`: one ingest request per line; \`body\` is what ${o.provider === 'kirbege' ? 'your provider' : o.provider}'s API takes.${earliest(pack.resend) ? ` **Send before ${earliest(pack.resend)!.replace('T', ' ').replace(/:\d\dZ$/, ' UTC')}**: after that, the provider won't bill them on this period's invoice.` : ''}`);
    out.push('Each event keeps its ledger ID as its identifier, so sending the file twice bills once.', '');
  }
  if (pack.backfill.length) {
    const events = pack.backfill.reduce((n, b) => n + b.events, 0);
    const findings = new Set(pack.backfill.flatMap((b) => b.findings));
    const total = sumAmounts([...findings].map(amountOf).filter((a): a is string => a !== null), digits);
    out.push(`## Backfill in Orb: ${plural(events, 'event')} in ${plural(pack.backfill.length, 'backfill')} (${plural(findings.size, 'finding')}, ${total} ${cur})`, '');
    out.push(`\`${files.backfill}\`: these events are older than Orb's grace period for reporting usage, so Orb refuses them the normal way. Each line is one backfill for one customer:`);
    out.push('1. Create the backfill: `POST /v1/events/backfills` with the line\'s `create` as the body. Orb answers with the backfill\'s `id`.');
    out.push('2. Send each entry of `ingest` as the body of `POST /v1/ingest?backfill_id=<id>`.');
    out.push('3. Close it: `POST /v1/events/backfills/<id>/close`. Orb reflects the usage in the invoice once the backfill is closed.');
    out.push('');
    if (earliest(pack.backfill)) out.push(`**Close each before ${when(earliest(pack.backfill)!)}**: after that Orb has issued this period's invoice, and an issued invoice does not change.`);
    out.push('Every backfill here sets `replace_existing_events` to false, so it only adds events. Do not change that: true replaces every event the customer has in the timeframe.');
    out.push('Run each backfill once. Orb does not compare a backfill\'s idempotency keys with events sent the normal way, so an event that did arrive is counted twice; a backfill that was wrong can be reverted (`POST /v1/events/backfills/<id>/revert`).', '');
  }
  if (pack.amend.length) {
    out.push(`## Amend in Orb: ${plural(pack.amend.length, 'event')}`, '');
    out.push(`\`${files.amend}\`: events Orb counted with another quantity than your records. Send each line's \`body\` to \`PUT /v1/events/<amend>\`, where \`<amend>\` is the line's \`amend\` value (the event's idempotency key, URL-encoded).${earliest(pack.amend) ? ` **Before ${when(earliest(pack.amend)!)}**: Orb amends only events of the current billing period, or of the one before while its grace period lasts.` : ''}`);
    out.push('**Complete each body first.** An amendment replaces the whole event, and `properties` here holds only the quantity: add every other property the event was sent with (a model, a region), or Orb loses them.', '');
  }
  if (pack.cancel.length) {
    out.push(`## Cancel: ${pack.cancel.length} duplicate${pack.cancel.length === 1 ? '' : 's'}`, '');
    out.push(o.provider === 'orb'
      ? `\`${o.files.cancel}\`: Orb event deprecations, one per line: \`PUT /v1/events/<deprecate>/deprecate\`, with no body, where \`<deprecate>\` is the line's \`deprecate\` value (the event's idempotency key, URL-encoded). **Before ${when(earliest(pack.cancel)!)}**: Orb does not deprecate events of a period it has invoiced. A deprecated event's idempotency key cannot be used again.`
      : `\`${o.files.cancel}\`: Stripe meter event adjustments. **Before ${when(earliest(pack.cancel)!)}**: Stripe accepts a cancellation only within 24 hours of the event.`, '');
  }
  if (pack.preview.length) {
    out.push(`## Price it first in Metronome: ${plural(pack.preview.length, 'preview request')}`, '');
    out.push(`\`${files.preview}\`: the events of \`${o.files.resend}\` as preview bodies, one or more per customer. Send each line's \`body\` to \`POST /v1/customers/<customer_id>/previewEvents\`, where \`<customer_id>\` is Metronome's own ID of the customer (\`customer_id_sent\` is the ID the events carry). It returns the draft invoice the customer would have with those events, and ingests nothing.`);
    out.push('An event Metronome already has is not counted again in the preview (it matches by transaction_id), so a preview equal to the current draft means those events did arrive.', '');
  }
  if (pack.charges.length) {
    const charges = pack.charges.filter((c) => c.kind === 'charge');
    const credits = pack.charges.filter((c) => c.kind === 'credit');
    out.push(`## Bill or credit by hand: ${pack.charges.length}`, '');
    out.push(`\`${o.files.charges}\`:${charges.length ? ` ${charges.length} charge${charges.length === 1 ? '' : 's'} (${sumAmounts(charges.map((c) => c.amount), digits)} ${cur})` : ''}${charges.length && credits.length ? ',' : ''}${credits.length ? ` ${credits.length} credit${credits.length === 1 ? '' : 's'} (${sumAmounts(credits.map((c) => c.amount), digits)} ${cur})` : ''}. Add them to each customer's next invoice, or issue credit notes.`, '');
  }
  if (pack.manual.length) {
    out.push(`## By hand: ${pack.manual.length}`, '');
    for (const m of pack.manual) out.push(`- **${m.customer}**${m.amount ? ` · ${m.amount}` : ''} (${m.finding}): ${m.text} _Not in a file: ${m.why}._`);
    out.push('');
  }
  if (pack.toConfirm.length) {
    out.push(`## Confirm first: ${pack.toConfirm.length}`, '');
    out.push('Predicted, not proven. Check each in the provider before acting: acting on a wrong prediction can bill twice.', '');
    for (const m of pack.toConfirm) out.push(`- **${m.customer}**${m.amount ? ` · ${m.amount}` : ''} (${m.finding}): ${m.why}. If confirmed: ${m.text}`);
    out.push('');
  }
  const nothing = !pack.resend.length && !pack.cancel.length && !pack.charges.length && !pack.manual.length && !pack.toConfirm.length && !pack.backfill.length && !pack.amend.length;
  if (nothing) out.push('Nothing to correct: no open finding needs action.', '');
  else out.push(...nativeFixesMarkdown(o.provider));
  out.push('Mark each finding resolved once it is done (on the hub, or in the report passed as --previous), so the next run stops reporting it.');
  return `${out.join('\n')}\n`;
}
