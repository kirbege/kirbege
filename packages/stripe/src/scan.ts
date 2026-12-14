/**
 * `kirbege scan`: one command, no config, no ledger. Reads a Stripe account (GET only) and compares, for every
 * metered line on recently finalized invoices, what the meter counted over the line's period with the quantity the
 * invoice billed.
 *
 * What it catches: usage Stripe counted but did not bill. Stripe documents that events arriving after an invoice is
 * finalized are accepted into the meter's summaries but are not billed on that invoice or the next one. Also meter
 * events cancelled after finalization, and usage lines that do not match the meter.
 *
 * What it cannot see: usage your app never sent, or that Stripe rejected. Only your own records show that, which is
 * what `kirbege assure` with a ledger adds. The report says so, every time.
 *
 * Confidence: Stripe's own counts on both sides, so a shortfall over a period aligned to whole minutes is confirmed.
 * Meter summaries are queried by whole minutes; when a line's period is not minute-aligned, the boundary minutes
 * may hold events of the neighbouring period, so the difference is potential. Money is priced with the line's own
 * Stripe price, exactly (decimal arithmetic, integer minor units). Lines whose price transforms the quantity, and
 * meters whose aggregation is `last`, are not compared and are listed.
 */
import { Decimal } from 'decimal.js';
import { calculateInvoice } from '@kirbege/pricing-engine';
import { addMinor, exactMinor, HttpAbortError, stripeDashboardUrl } from '@kirbege/core';
import { StripeSafetyError, type StripeClient } from './client.js';
import { stripeMinorDigits, stripeUsagePrice, type StripeMeter, type StripePrice } from './drift.js';
import { isoFromUnix } from '@kirbege/core';

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

interface ScanLine {
  id: string;
  quantity?: number | null;
  quantity_decimal?: string | null;
  period?: { start: number; end: number } | null;
  pricing?: { price_details?: { price?: string | { id: string } } | null } | null;
  price?: string | { id: string } | null;
  proration?: boolean;
  parent?: { subscription_item_details?: { proration?: boolean } | null } | null;
}
interface ScanInvoice {
  id: string;
  customer: string | { id: string };
  currency: string;
  status: string | null;
  created: number;
  status_transitions?: { finalized_at?: number | null } | null;
  lines: { data: ScanLine[]; has_more: boolean };
}

export interface ScanFinding {
  /** confirmed and potential: a gap between the meter and the invoice. investigate: a meter that went silent. */
  confidence: 'confirmed' | 'potential' | 'investigate';
  /** gap (the default): counted and billed differ. silent: the meter stopped counting while the price is still invoiced. */
  kind?: 'gap' | 'silent';
  customer: string;
  invoice: string;
  /** The invoice in the Stripe Dashboard. */
  invoiceUrl: string;
  meter: string;
  period: { start: string; end: string };
  counted: string;
  invoiced: string;
  /** Positive: counted, not billed. Negative: billed more than counted. Null when it could not be priced. */
  amountMinor: number | null;
  currency: string;
  why: string;
}

export interface ScanResult {
  scannedFrom: string;
  scannedTo: string;
  invoices: number;
  /** Metered lines read (a line whose price could not be read is not known to be metered, and is not counted). */
  lines: number;
  /** Lines compared with their meter's count. */
  compared: number;
  /** Lines read but not compared, a price that could not be read included: each has its reason in `skipped`. */
  notCompared: number;
  findings: ScanFinding[];
  /** Per currency: confirmed and potential, never added together. */
  totals: Record<string, { confirmedUnderMinor: number; potentialUnderMinor: number; overMinor: number }>;
  skipped: string[];
  requests: number;
  mode: 'test' | 'live-read';
}

const ref = (v: string | { id: string } | null | undefined) => (v == null ? undefined : typeof v === 'string' ? v : v.id);
const iso = isoFromUnix;

/**
 * A read that failed for its own reasons (a missing permission, a deleted price) skips the line. A safety refusal or
 * a cancelled scan stops the whole scan: neither may be reported as a line that was merely not compared.
 */
const fatal = (err: unknown) => err instanceof StripeSafetyError || err instanceof HttpAbortError;

/** The charge for a quantity under a Stripe price, in integer minor units. */
export function chargeMinor(price: StripePrice, quantity: string): number | null {
  const usage = stripeUsagePrice(price);
  if (typeof usage === 'string') return null;
  const digits = stripeMinorDigits(price.currency);
  const inv = calculateInvoice({ currency: price.currency, minorUnitDigits: digits, usage }, { usage: quantity });
  return exactMinor(new D(inv.subtotal).times(new D(10).pow(digits)).toDecimalPlaces(0).toFixed(), 'charge');
}

/**
 * `testClock`: scan the customers on one Stripe test clock, at the clock's time. Stripe leaves test-clock invoices out
 * of the account-wide invoice list (verified 2026-12-03 in a sandbox: GET /v1/invoices returned none of them; with
 * customer= it did), so a test-mode scan without it never sees them.
 */
/** Meter reads in flight at once: well under Stripe's read limits (25/s in test mode, 100/s live). */
export const SCAN_CONCURRENCY = 8;

export async function scanStripe(client: StripeClient, opts: { now: Date; days?: number; maxInvoices?: number; testClock?: string; concurrency?: number }): Promise<ScanResult> {
  // A first look covers the past year by default; scheduled runs (the hub's hosted scan) pass a shorter window.
  const days = opts.days ?? 365;
  let customers: (string | undefined)[] = [undefined];
  let nowUnix = Math.floor(opts.now.getTime() / 1000);
  if (opts.testClock) {
    const clock = await client.request<{ id: string; frozen_time: number }>('GET', `/v1/test_helpers/test_clocks/${encodeURIComponent(opts.testClock)}`);
    nowUnix = clock.frozen_time + 1;
    customers = [];
    for (let after: string | undefined; ;) {
      const page = await client.request<{ data: { id: string }[]; has_more?: boolean }>('GET', '/v1/customers', { limit: 100, test_clock: clock.id, ...(after ? { starting_after: after } : {}) });
      customers.push(...page.data.map((c) => c.id));
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
  }
  const toUnix = nowUnix;
  const fromUnix = toUnix - days * 86_400;
  // No limit unless one is asked for: a year of a large account is read in full (rate limits are retried).
  const maxInvoices = opts.maxInvoices;
  const skipped: string[] = [];
  const prices = new Map<string, StripePrice | null>();
  const meters = new Map<string, StripeMeter | null>();
  const getPrice = async (id: string) => {
    if (!prices.has(id)) {
      try { prices.set(id, await client.request<StripePrice>('GET', `/v1/prices/${encodeURIComponent(id)}`)); }
      catch (err) { if (fatal(err)) throw err; prices.set(id, null); }
    }
    return prices.get(id)!;
  };
  const getMeter = async (id: string) => {
    if (!meters.has(id)) {
      try { meters.set(id, await client.request<StripeMeter>('GET', `/v1/billing/meters/${encodeURIComponent(id)}`)); }
      catch (err) { if (fatal(err)) throw err; meters.set(id, null); }
    }
    return meters.get(id)!;
  };

  // Metered lines grouped by customer, meter and period: several prices on one meter bill one count. Each invoice is
  // grouped as soon as it is read and then dropped, so memory follows the number of metered lines, not invoices.
  interface Group { customer: string; invoice: string; meter: string; currency: string; start: number; end: number; invoiced: Decimal; price: StripePrice; samePrice: boolean; proration: boolean; lines: number }
  const groups = new Map<string, Group>();
  let lineCount = 0;
  let notCompared = 0;
  let compared = 0;
  const addInvoice = async (inv: ScanInvoice) => {
    const lines = [...inv.lines.data];
    if (inv.lines.has_more) {
      let a = lines.at(-1)?.id;
      for (;;) {
        const more = await client.request<{ data: ScanLine[]; has_more?: boolean }>('GET', `/v1/invoices/${encodeURIComponent(inv.id)}/lines`, { limit: 100, ...(a ? { starting_after: a } : {}) });
        lines.push(...more.data);
        if (!more.has_more || more.data.length === 0) break;
        a = more.data.at(-1)!.id;
      }
    }
    for (const l of lines) {
      const priceId = ref(l.pricing?.price_details?.price) ?? ref(l.price);
      if (!priceId || !l.period) continue;
      // A metered price's proration line is the usage before a price change, billed when the change was made
      // (verified in test mode, 2026-12-05; docs/stripe-verification.md): it is compared over its own dates.
      // Prorations of other prices are fees, which are not metered, and are skipped below.
      const proration = Boolean(l.parent?.subscription_item_details?.proration ?? l.proration);
      const price = await getPrice(priceId);
      if (!price) { notCompared++; skipped.push(`Invoice ${inv.id} line ${l.id}: price ${priceId} could not be read.`); continue; }
      const meterId = price.recurring?.usage_type === 'metered' ? price.recurring.meter : null;
      if (!meterId) continue;
      lineCount++;
      if (price.transform_quantity) { notCompared++; skipped.push(`Invoice ${inv.id} line ${l.id}: price ${price.id} transforms the quantity (packages), so its quantity is not the meter's count; not compared.`); continue; }
      const meter = await getMeter(meterId);
      if (!meter) { notCompared++; skipped.push(`Meter ${meterId} could not be read.`); continue; }
      if (meter.default_aggregation?.formula === 'last') { notCompared++; skipped.push(`Meter ${meterId} bills the last value in the period, which summaries cannot add up; not compared.`); continue; }
      const customer = ref(inv.customer)!;
      const key = `${customer}|${meterId}|${l.period.start}|${l.period.end}|${inv.id}`;
      const q = new D(l.quantity_decimal ?? String(l.quantity ?? 0));
      const g = groups.get(key);
      if (g) { g.invoiced = g.invoiced.plus(q); g.lines++; if (g.price.id !== price.id) g.samePrice = false; }
      else groups.set(key, { customer, invoice: inv.id, meter: meterId, currency: inv.currency, start: l.period.start, end: l.period.end, invoiced: q, price, samePrice: true, proration, lines: 1 });
    }
  };

  // Finalized invoices of the last `days` days (created in a slightly wider window, filtered by finalization). Every
  // page is read unless --max-invoices sets a limit.
  let invoiceCount = 0;
  let drafts = 0;
  let capped = false;
  outer: for (const customer of customers) {
    for (let after: string | undefined; ;) {
      const page = await client.request<{ data: ScanInvoice[]; has_more?: boolean }>('GET', '/v1/invoices', {
        limit: 100,
        // On a test clock, Stripe's created filter compares real creation time, not the clock's (seen 2026-12-03): filter
        // by finalization below instead, over the clock's few customers.
        ...(opts.testClock ? {} : { created: { gte: fromUnix - 3 * 86_400, lt: toUnix } }), ...(customer ? { customer } : {}), ...(after ? { starting_after: after } : {}),
      });
      for (const inv of page.data) {
        if (inv.status === 'draft') { drafts++; continue; }
        if (!inv.status || !['open', 'paid', 'uncollectible'].includes(inv.status)) continue;
        const finalized = inv.status_transitions?.finalized_at ?? inv.created;
        if (finalized < fromUnix || finalized >= toUnix) continue;
        if (maxInvoices !== undefined && invoiceCount >= maxInvoices) { capped = true; break outer; }
        invoiceCount++;
        await addInvoice(inv);
      }
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
  }
  if (opts.testClock) skipped.push(`Test clock ${opts.testClock}: ${customers.length} ${customers.length === 1 ? 'customer' : 'customers'}, scanned at the clock's time (${iso(nowUnix - 1)}).`);
  else if (client.mode === 'test') skipped.push('Invoices of customers on test clocks are not in Stripe\'s invoice list: scan them with --test-clock <id>.');
  if (capped) skipped.push(`Stopped at ${maxInvoices} invoices (--max-invoices); older ones in the window were not scanned.`);
  if (drafts) skipped.push(`${drafts} draft ${drafts === 1 ? 'invoice was' : 'invoices were'} left out: a draft's usage can still change until Stripe finalizes it.`);

  const findings: ScanFinding[] = [];
  // Every compared line, for the silent-meter check below.
  const observed: { g: Group; counted: Decimal }[] = [];
  const compare = async (g: Group) => {
    const startMin = Math.floor(g.start / 60) * 60;
    const endMin = Math.floor(g.end / 60) * 60;
    if (endMin <= startMin) {
      notCompared += g.lines;
      skipped.push(`Invoice ${g.invoice}: meter ${g.meter}'s line covers less than a whole minute, and meter summaries count whole minutes; not compared.`);
      return;
    }
    const aligned = startMin === g.start && endMin === g.end;
    let counted = new D(0);
    let a: string | undefined;
    for (;;) {
      const page = await client.request<{ data: { id: string; aggregated_value: number | string }[]; has_more?: boolean }>(
        'GET', `/v1/billing/meters/${encodeURIComponent(g.meter)}/event_summaries`,
        { customer: g.customer, start_time: startMin, end_time: endMin, limit: 100, ...(a ? { starting_after: a } : {}) },
      );
      for (const s of page.data) counted = counted.plus(new D(String(s.aggregated_value)));
      if (!page.has_more || page.data.length === 0) break;
      a = page.data.at(-1)!.id;
    }
    observed.push({ g, counted });
    compared += g.lines;
    const diff = counted.minus(g.invoiced);
    if (diff.isZero()) return;
    const priced = g.samePrice ? [chargeMinor(g.price, counted.toString()), chargeMinor(g.price, g.invoiced.toString())] : [null, null];
    const amountMinor = priced[0] === null || priced[1] === null ? null : addMinor(priced[0]!, -priced[1]!);
    const under = diff.isPositive();
    findings.push({
      confidence: under && aligned ? 'confirmed' : 'potential',
      customer: g.customer, invoice: g.invoice, invoiceUrl: stripeDashboardUrl(g.invoice, client.mode === 'live-read' ? 'live' : 'test') ?? '', meter: g.meter,
      period: { start: iso(g.start), end: iso(g.end) },
      counted: counted.toString(), invoiced: g.invoiced.toString(),
      amountMinor, currency: g.currency,
      why: under
        ? `The meter counted ${counted} for this period; invoice ${g.invoice} billed ${g.invoiced}. ${g.proration ? 'This line bills the usage before a price change, priced when the change was made: usage for it that reached Stripe after the change is counted but not billed.' : 'Usage that reached Stripe after the invoice was finalized is counted but not billed.'}${aligned ? '' : ' The period does not start or end on a whole minute, so boundary events may belong to the neighbouring period.'}`
        : `Invoice ${g.invoice} billed ${g.invoiced}; the meter now counts ${counted} for the period. Events cancelled after the invoice was finalized, or a boundary effect; check before crediting.`,
    });
  };
  // A few meter reads at a time: a year of a large account is thousands of reads. Stripe's rate limits are retried
  // with backoff by the client; the order of the results does not depend on which read finishes first.
  const queue = [...groups.values()];
  const workers = Array.from({ length: Math.min(opts.concurrency ?? SCAN_CONCURRENCY, queue.length) }, async () => {
    for (let g = queue.shift(); g; g = queue.shift()) await compare(g);
  });
  await Promise.all(workers);
  findings.push(...silentMeters(observed, client.mode === 'live-read' ? 'live' : 'test'));
  findings.sort((x, y) => (y.amountMinor ?? 0) - (x.amountMinor ?? 0) || x.customer.localeCompare(y.customer) || x.period.start.localeCompare(y.period.start) || x.invoice.localeCompare(y.invoice) || x.meter.localeCompare(y.meter));
  const totals: ScanResult['totals'] = {};
  for (const f of findings) {
    const t = (totals[f.currency] ??= { confirmedUnderMinor: 0, potentialUnderMinor: 0, overMinor: 0 });
    const m = f.amountMinor ?? 0;
    if (m > 0 && f.confidence === 'confirmed') t.confirmedUnderMinor = addMinor(t.confirmedUnderMinor, m);
    else if (m > 0) t.potentialUnderMinor = addMinor(t.potentialUnderMinor, m);
    else t.overMinor = addMinor(t.overMinor, -m);
  }
  return { scannedFrom: iso(fromUnix), scannedTo: iso(toUnix), invoices: invoiceCount, lines: lineCount, compared, notCompared, findings, totals, skipped, requests: client.requests, mode: client.mode };
}

/**
 * What the scan can say when it found no difference, or undefined when it found one. "Every line billed what its
 * meter counted" only when every metered line was compared: a scan that could not read a price or a meter has not
 * checked those lines, and must not read as a clean result.
 */
export function scanCoverage(r: ScanResult): string | undefined {
  if (r.findings.some((f) => f.kind !== 'silent')) return undefined;
  if (r.compared === 0) {
    return r.notCompared === 0 ? 'No metered lines were found on these invoices, so nothing was compared.' : 'No metered line could be compared with its meter: see the lines not compared, and why.';
  }
  if (r.notCompared === 0) return 'Every metered line billed what its meter counted.';
  const lines = (n: number) => `${n} metered ${n === 1 ? 'line' : 'lines'}`;
  return `The ${lines(r.compared)} compared billed what the meter counted; ${lines(r.notCompared)} could not be compared (see the lines not compared, and why).`;
}

/** Whether any difference is usage counted but not billed, with an amount: the case where billing it by hand applies. */
export function scanHasShortfall(r: ScanResult): boolean {
  return Object.values(r.totals).some((t) => t.confirmedUnderMinor > 0 || t.potentialUnderMinor > 0);
}

/** The advice under the differences: a shortfall can be billed by hand; billing more than counted is checked first. */
export function scanAdvice(r: ScanResult): string {
  return scanHasShortfall(r)
    ? 'The invoices are final: bill the shortfall by hand (an invoice item on the next invoice) if your terms allow. Kirbege changes nothing.'
    : 'No priced amount was counted but not billed: check each difference before acting (billing more than the meter now counts can be events cancelled after the invoice was finalized). Kirbege changes nothing.';
}

export function formatScan(r: ScanResult): string {
  const money = (minor: number, cur: string) => `${new D(minor).div(new D(10).pow(stripeMinorDigits(cur))).toFixed(stripeMinorDigits(cur))} ${cur.toUpperCase()}`;
  const out: string[] = [];
  out.push(`Stripe scan · invoices finalized ${r.scannedFrom.slice(0, 10)} to ${r.scannedTo.slice(0, 10)} · ${r.mode === 'live-read' ? 'LIVE, read-only' : 'test mode'}`);
  out.push(`${r.invoices} ${r.invoices === 1 ? 'invoice' : 'invoices'}, ${r.lines} metered ${r.lines === 1 ? 'line' : 'lines'} compared with what the meter counted (${r.requests} read requests).`);
  out.push('');
  const gaps = r.findings.filter((f) => f.kind !== 'silent');
  const silent = r.findings.filter((f) => f.kind === 'silent');
  const coverage = scanCoverage(r);
  if (coverage) out.push(coverage);
  else {
    for (const [cur, t] of Object.entries(r.totals)) {
      if (t.confirmedUnderMinor) out.push(`Counted by Stripe but not billed, confirmed: ${money(t.confirmedUnderMinor, cur)}`);
      if (t.potentialUnderMinor) out.push(`Counted but not billed, potential: ${money(t.potentialUnderMinor, cur)} (not added to the confirmed amount)`);
      if (t.overMinor) out.push(`Billed more than the meter now counts: ${money(t.overMinor, cur)} (check before crediting)`);
    }
    out.push('');
    for (const f of gaps.slice(0, 20)) {
      out.push(`  [${f.confidence}] ${f.customer} · ${f.period.start.slice(0, 10)} to ${f.period.end.slice(0, 10)} · counted ${f.counted}, billed ${f.invoiced}${f.amountMinor !== null ? ` · ${f.amountMinor >= 0 ? '' : '−'}${money(Math.abs(f.amountMinor), f.currency)}` : ''} · ${f.invoice}${f.invoiceUrl ? `\n      ${f.invoiceUrl}` : ''}`);
    }
    if (gaps.length > 20) out.push(`  …and ${gaps.length - 20} more (--json for all)`);
    out.push('', scanAdvice(r));
  }
  if (silent.length) {
    out.push('', `Meters that went silent, to investigate (not money: nothing was counted to price): ${silent.length}`);
    for (const f of silent.slice(0, 20)) out.push(`  ${f.customer} · meter ${f.meter} · nothing counted ${f.period.start.slice(0, 10)} to ${f.period.end.slice(0, 10)}, though still invoiced · ${f.invoice}${f.invoiceUrl ? `\n      ${f.invoiceUrl}` : ''}`);
    if (silent.length > 20) out.push(`  …and ${silent.length - 20} more (--json for all)`);
  }
  if (r.skipped.length) out.push('', 'Not compared:', ...r.skipped.slice(0, 10).map((s) => `  - ${s}`), ...(r.skipped.length > 10 ? [`  …and ${r.skipped.length - 10} more`] : []));
  out.push('', 'This scan checks one link of the chain: what Stripe counted against what it invoiced. Usage your app never sent, or that Stripe rejected, is invisible to it; only your own records show that. To check the whole chain, run `kirbege assure` with your usage export (see /guides/).');
  return `${out.join('\n')}\n`;
}

/**
 * A meter that went silent: for a customer and meter, the latest finalized period counted and billed nothing while the
 * price is still on the invoice (the subscription still bills it), after at least two earlier periods that counted
 * usage. Usually a pipeline that stopped sending; sometimes a customer who stopped using the product. Not priced:
 * there is nothing counted to price, and a quiet month is possible, so it is a finding to investigate, never money.
 */
export function silentMeters(observed: { g: { customer: string; meter: string; invoice: string; currency: string; start: number; end: number; invoiced: Decimal }; counted: Decimal }[], mode: 'test' | 'live'): ScanFinding[] {
  const byKey = new Map<string, typeof observed>();
  for (const o of observed) {
    const k = `${o.g.customer}|${o.g.meter}`;
    const list = byKey.get(k);
    if (list) list.push(o); else byKey.set(k, [o]);
  }
  const out: ScanFinding[] = [];
  for (const list of byKey.values()) {
    // One entry per period: several lines of one period are added up.
    const periods = new Map<number, { start: number; end: number; counted: Decimal; invoiced: Decimal; invoice: string; currency: string }>();
    for (const o of list) {
      const p = periods.get(o.g.end);
      if (p) { p.counted = p.counted.plus(o.counted); p.invoiced = p.invoiced.plus(o.g.invoiced); p.start = Math.min(p.start, o.g.start); }
      else periods.set(o.g.end, { start: o.g.start, end: o.g.end, counted: o.counted, invoiced: o.g.invoiced, invoice: o.g.invoice, currency: o.g.currency });
    }
    const sorted = [...periods.values()].sort((a, b) => a.end - b.end);
    const last = sorted.at(-1)!;
    const before = sorted.slice(0, -1).filter((p) => p.counted.isPositive());
    if (!last.counted.isZero() || !last.invoiced.isZero() || before.length < 2) continue;
    const average = before.reduce((s, p) => s.plus(p.counted), new Decimal(0)).div(before.length);
    const customer = list[0]!.g.customer;
    const meter = list[0]!.g.meter;
    out.push({
      confidence: 'investigate', kind: 'silent', customer, invoice: last.invoice, invoiceUrl: stripeDashboardUrl(last.invoice, mode) ?? '', meter,
      period: { start: iso(last.start), end: iso(last.end) }, counted: '0', invoiced: '0', amountMinor: null, currency: last.currency,
      why: `Meter ${meter} counted nothing for ${customer} from ${iso(last.start).slice(0, 10)} to ${iso(last.end).slice(0, 10)}, though the price is still on invoice ${last.invoice}; it counted ${average.toDecimalPlaces(2).toString()} on average in the ${before.length} earlier periods scanned. Check that your app still sends this customer's usage: if it stopped, the usage is unbilled. The customer may also have stopped using the product.`,
    });
  }
  return out;
}
