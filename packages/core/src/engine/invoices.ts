/**
 * Layer 4: the invoices. First the lines that belong to the period, per customer; then the checks against the
 * plan: quantities, usage prices, minimum charges, base fees, missing invoices.
 */
import { calculateInvoice } from '@kirbege/pricing-engine';
import type { CustomerSummary, Evidence, NormalizedInvoice, Period } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { D, pushTo, type Draft, type EngineContext } from './context.js';
import type { Decimal } from 'decimal.js';
import { addMinor, exactMinor } from '../minor.js';

export type BilledSource = CustomerSummary['billedSource'];
/** What a duplicate-invoice match rests on: the invoices' own references (subscription, prices), or only their amounts. */
export type DuplicateBasis = 'identity' | 'amounts';

/** The invoice lines in the period, per customer, and what they invoiced. */
/** Invoice statuses whose amounts can still change (any provider, any case). */
const OPEN_STATUSES = new Set(['draft', 'pending']);

export function collectInvoices(ctx: EngineContext, billedSource: BilledSource) {
  const { input, start, end, warnings, notChecked } = ctx;
  const invoicesFor = new Map<string, NormalizedInvoice[]>();
  const overlaps = (p: Period) => {
    const s = parseTimestamp(p.start);
    const e = parseTimestamp(p.end);
    return s !== null && e !== null && s < end && e > start;
  };
  const contained = (p: Period) => parseTimestamp(p.start)! >= start && parseTimestamp(p.end)! <= end;
  for (const inv of input.invoices ?? []) {
    // One invoice can hold several periods (Stripe bills usage in arrears and fees in advance on the same
    // invoice), so lines with their own period are kept only when that period overlaps this one.
    const lines = inv.lines.filter((l) => (l.period ? overlaps(l.period) : overlaps(inv.period)));
    if (lines.length === 0 && !(inv.lines.length === 0 && overlaps(inv.period))) continue;
    for (const l of lines) {
      if (l.kind === 'usage' && l.period && !contained(l.period)) warnings.push(`Invoice ${inv.id} line ${l.id} covers ${l.period.start} – ${l.period.end}, which is not inside the reconciliation period; compare the same billing periods.`);
    }
    pushTo(invoicesFor, inv.customer, { ...inv, lines });
  }
  // The same finalized invoice twice: one bills the usage, the other is a duplicate. It is reported on its own and left
  // out of every other comparison, so it is not counted twice. "The same" means the same currency, the same
  // subscription and, line for line, the same kind, price, quantity, amount, period and dimension. Two invoices that
  // look alike but bill different prices or products (priceRef), or different subscriptions, are separate charges and
  // both stay. When neither invoice names a subscription and no usage line names its price, the match rests on
  // amounts and periods alone: it is still set aside (counting both would report the same money twice), but the
  // finding and a warning say what it rests on, so nothing is dropped without a word.
  const duplicateInvoices = new Map<string, { inv: NormalizedInvoice; of: NormalizedInvoice; basis: DuplicateBasis }[]>();
  for (const [c, invs] of invoicesFor) {
    const seen = new Map<string, NormalizedInvoice>();
    const keep: NormalizedInvoice[] = [];
    for (const i of invs) {
      const final = !OPEN_STATUSES.has((i.status ?? '').toLowerCase());
      const sig = final && i.lines.some((l) => l.kind === 'usage')
        ? JSON.stringify([i.currency, i.subscription ?? null, ...i.lines.map((l) => JSON.stringify([l.kind, l.priceRef ?? null, l.quantity === undefined ? null : new D(l.quantity).toString(), exactMinor(l.amountMinor, `Invoice ${i.id} line ${l.id}`), l.period?.start ?? null, l.period?.end ?? null, l.dimension ?? null])).sort()])
        : null;
      const original = sig === null ? undefined : seen.get(sig);
      if (original) {
        const identified = i.subscription !== undefined || i.lines.filter((l) => l.kind === 'usage').every((l) => l.priceRef !== undefined);
        if (!identified) warnings.push(`Invoice ${i.id} is set aside as a possible duplicate of ${original.id} for ${c} on its amounts, quantities and periods alone: neither invoice names a subscription or the price of its usage lines. If they are separate charges, give the invoices a subscription or the lines a priceRef.`);
        pushTo(duplicateInvoices, c, { inv: i, of: original, basis: identified ? 'identity' : 'amounts' });
        continue;
      }
      if (sig !== null) seen.set(sig, i);
      keep.push(i);
    }
    invoicesFor.set(c, keep);
  }
  // Customers whose usage for the period is already on a finalized invoice: usage sent now is not billed on it.
  // Statuses compared without case: Metronome writes DRAFT, the others draft.
  const invoiceClosed = new Set([...invoicesFor].filter(([, invs]) => invs.some((i) => !OPEN_STATUSES.has((i.status ?? '').toLowerCase()) && i.lines.some((l) => l.kind === 'usage'))).map(([c]) => c));
  const invoicedUsage = new Map<string, Decimal>();
  // Some providers (Polar) show usage charges without their quantity: those invoices are priced at what the
  // provider counted, and their quantity is not compared.
  const quantityUnknown = new Set<string>();
  for (const [c, invs] of invoicesFor) {
    const usageLines = invs.flatMap((i) => i.lines).filter((l) => l.kind === 'usage');
    if (usageLines.some((l) => l.quantity === undefined)) quantityUnknown.add(c);
    invoicedUsage.set(c, usageLines.reduce((s, l) => s.plus(l.quantity ?? '0'), new D(0)));
  }
  // Customers whose invoices state the period's usage as a quantity: at least one usage line, every one with a
  // quantity, none reaching outside the period. Only then can the invoiced quantity stand in for the provider's count
  // as evidence about single events: a month-to-date draft read for one day, or a line without a quantity (summed as
  // 0), says nothing about whether this period's events arrived.
  const invoicedUsageExact = new Set<string>();
  for (const [c, invs] of invoicesFor) {
    const usageLines = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage').map((l) => ({ ...l, span: l.period ?? i.period })));
    if (usageLines.length > 0 && usageLines.every((l) => l.quantity !== undefined && parseTimestamp(l.span.start) !== null && parseTimestamp(l.span.end) !== null && contained(l.span))) invoicedUsageExact.add(c);
  }
  if (quantityUnknown.size > 0) {
    notChecked.push(`Invoice quantities for ${quantityUnknown.size} customer${quantityUnknown.size === 1 ? '' : 's'}: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.`);
  }
  if (!billedSource && input.invoices && quantityUnknown.size > 0 && !input.submitted) {
    notChecked.push('Usage charges on invoices without quantities need what the provider counted (its usage totals) to be checked.');
  }
  return { invoicesFor, invoiceClosed, invoicedUsage, invoicedUsageExact, quantityUnknown, duplicateInvoices };
}

export type InvoiceLayer = ReturnType<typeof collectInvoices>;

/** Checks each customer's invoices against the plan. Returns what each customer was invoiced in total. */
export function checkInvoices(ctx: EngineContext, customers: string[], ledger: Map<string, Decimal>, billedSource: BilledSource, billed: Map<string, Decimal>, inv: InvoiceLayer, lateNotInvoiced: Map<string, Draft[]> = new Map(), unread: Map<string, string> = new Map()) {
  const { input, end, drafts, notChecked, currency, tol, fmt, toMajor, planFor, price } = ctx;
  const { invoicesFor, invoicedUsage, quantityUnknown } = inv;
  const invoiceTotals = new Map<string, number>();
  {
    // Before the period ends, its usage is not invoiced yet: a missing invoice is expected, not a finding.
    const periodOpen = (parseTimestamp(input.detectedAt) ?? Date.now()) < end;
    let notYetInvoiced = 0;
    for (const c of customers) {
      for (const { inv: dup, of, basis } of inv.duplicateInvoices.get(c) ?? []) {
        const total = dup.lines.reduce((t, l) => addMinor(t, l.amountMinor), 0);
        drafts.push({
          category: 'duplicate_invoice', confidence: 'potential', customer: c, key: `duplicate:${dup.id}`,
          cause: 'duplicate_invoice',
          title: `Invoice ${dup.id} repeats invoice ${of.id} for ${c}: the same lines for the same period, ${toMajor(total)} ${dup.currency.toUpperCase()}`,
          expected: '0', actual: String(total), measure: 'amount_minor', amountMinor: -total,
          method: `the duplicate invoice's lines in the period (${toMajor(total)}); ${basis === 'identity' ? 'matched on subscription, prices, quantities, amounts and periods' : 'matched on quantities, amounts and periods only (the invoices name no subscription or price)'}; potential until the provider shows both invoices stand (not voided, not two subscriptions billed on purpose)`,
          evidence: [of, dup].map((i) => ({ kind: 'invoice', ref: i.id, detail: `${i.status ?? 'finalized'}: ${i.lines.filter((l) => l.kind === 'usage').map((l) => `quantity ${l.quantity ?? '?'}, ${toMajor(l.amountMinor)}`).join('; ')}` })),
        });
      }
      const invs = invoicesFor.get(c) ?? [];
      const expectedUsage = ledger.get(c) ?? new D(0);
      if (invs.length === 0) {
        // What the provider counted is what its invoice would bill; units it did not count are their own finding
        // (provider_shortfall), so they are not priced here again.
        const basis = billedSource === 'provider' && billed.has(c) ? D.min(expectedUsage, billed.get(c)!) : expectedUsage;
        const expectedMinor = price(c, basis);
        if (expectedMinor > 0 && periodOpen) notYetInvoiced++;
        else if (expectedMinor > 0) {
          drafts.push({
            // Potential, priced at the plan: the money is known, the cause is not (the invoice may be issued later,
            // or sit in another period's file). Unpriced, it never showed in revenue at risk.
            category: 'missing_invoice', confidence: 'potential', customer: c, key: 'invoice',
            cause: 'missing_invoice',
            title: `No invoice for ${c} covers the period, but the plan charges ${toMajor(expectedMinor)} ${currency.toUpperCase()} for its usage`,
            expected: String(expectedMinor), actual: '0', measure: 'amount_minor', amountMinor: expectedMinor,
            method: `The plan's charge for ${fmt(basis)} units${basis.equals(expectedUsage) ? '' : ` (what the provider counted; the rest of the ${fmt(expectedUsage)} in the ledger is its own finding)`}, which no invoice for the period bills. Potential: the invoice may not be issued yet.`,
            evidence: [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(expectedUsage)} units` }],
          });
        }
        continue;
      }
      // In the run's currency only: amounts in another currency are a different unit, never added in.
      invoiceTotals.set(c, invs.filter((i) => i.currency === currency).reduce((s, i) => addMinor(s, i.lines.reduce((t, l) => addMinor(t, l.amountMinor), 0)), 0));
      const lines = invs.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i })));
      const usageLines = lines.filter((l) => l.kind === 'usage');
      // A one-off charge (a Stripe invoice item, an OpenMeter manual line) on an invoice that bills this plan's usage:
      // no plan prices it, so nothing else compares it. It may have been agreed (a setup fee, services), so it is shown
      // to investigate, with its size, and never counted as exposure. In the run's currency only: an invoice in another
      // currency is its own finding below ("not priced"), and its amounts are a different unit, never read as this one.
      for (const l of lines) {
        if (l.invoice.currency !== currency) continue;
        if (l.origin !== 'one_off' || l.kind !== 'other' || l.amountMinor <= 0 || !l.invoice.lines.some((x) => x.kind === 'usage')) continue;
        drafts.push({
          category: 'unexpected_charge', confidence: 'investigate', customer: c, key: `one-off:${l.invoice.id}:${l.id}`,
          cause: 'one_off_charge',
          title: `Invoice ${l.invoice.id} carries a one-off charge of ${toMajor(l.amountMinor)} ${l.invoice.currency.toUpperCase()}${l.description ? ` ("${l.description}")` : ''} that no plan describes`,
          expected: '0', actual: String(l.amountMinor), measure: 'amount_minor', amountMinor: -l.amountMinor,
          method: 'the line\'s own amount: a charge added outside the subscription, which no plan prices',
          evidence: [{ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'one-off charge'}: ${toMajor(l.amountMinor)} ${l.invoice.currency.toUpperCase()}, not from the subscription` }],
        });
      }
      const noQty = quantityUnknown.has(c);
      if (noQty && (billedSource === 'invoice' || !billedSource || unread.has(c))) continue;
      const invQty = noQty ? (billed.get(c) ?? new D(0)) : (invoicedUsage.get(c) ?? new D(0));
      const invEvidence: Evidence[] = usageLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}, ${toMajor(l.amountMinor)} ${l.invoice.currency.toUpperCase()}` }));
      const wrongCurrency = invs.filter((i) => i.currency !== currency);
      if (wrongCurrency.length > 0) {
        drafts.push({
          category: 'pricing', confidence: 'investigate', customer: c, key: 'currency',
          cause: 'currency',
          title: `Invoice ${wrongCurrency.map((i) => i.id).join(', ')} is in ${wrongCurrency[0]!.currency.toUpperCase()}, the plan is in ${currency.toUpperCase()}`,
          expected: currency, actual: wrongCurrency[0]!.currency, measure: 'amount_minor', amountMinor: null, method: 'Not priced: different currencies.',
          evidence: invEvidence,
        });
        continue;
      }
      // Invoice quantity vs what the provider counted (when layer 3 is not the invoice itself).
      // An invoice cannot be checked against a provider count that was not read.
      if (!noQty && (billedSource === 'provider' || billedSource === 'model') && !unread.has(c)) {
        let b = billed.get(c) ?? new D(0);
        // Late events the provider counted but bills on no invoice explain the invoice being short by their units.
        // When they cover the shortfall, the invoice and the provider's count together confirm them (one finding each,
        // instead of a separate invoice-quantity finding for the same units).
        const late = lateNotInvoiced.get(c) ?? [];
        const lateUnits = late.reduce((s, d) => s.plus(d.units!), new D(0));
        if (late.length > 0 && b.minus(invQty).greaterThanOrEqualTo(lateUnits.minus(tol))) {
          for (const d of late) {
            if (billedSource === 'provider') d.confidence = 'confirmed';
            d.evidence.push({ kind: 'invoice', ref: usageLines.map((l) => `${l.invoice.id}/${l.id}`).join(', ') || 'invoice', detail: `the invoice bills ${fmt(invQty)} units; the ${billedSource === 'provider' ? 'provider' : 'model'} counted ${fmt(b)}, which includes this event` });
          }
          b = b.minus(lateUnits);
        }
        if (!invQty.minus(b).abs().lessThanOrEqualTo(tol)) {
          const amount = addMinor(price(c, b), -price(c, invQty));
          drafts.push({
            category: 'invoice_quantity', confidence: billedSource === 'provider' ? 'confirmed' : 'potential', customer: c, key: 'invoice-quantity',
            cause: 'invoice_quantity',
            title: `The invoice bills ${fmt(invQty)} units; the ${billedSource === 'provider' ? 'provider' : 'model'} counted ${fmt(b)}`,
            expected: fmt(b), actual: fmt(invQty), measure: 'units', amountMinor: amount,
            method: `price(${fmt(b)}) − price(${fmt(invQty)}) with plan ${planFor(c).name}`,
            evidence: invEvidence,
          });
        }
      }
      // Pricing: re-price the invoice's own quantity with the plan. Tiers, allowances and minimums apply per invoice, or
      // across invoices (threshold invoices): whichever matches better is compared.
      const expected = calculateInvoice(planFor(c).model, { usage: D.max(invQty, 0).toString() });
      const usagePart = (e: ReturnType<typeof calculateInvoice>) => e.lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee');
      const expectedAggMinor = usagePart(expected).reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const usageInvoices = invs.filter((i) => i.lines.some((l) => l.kind === 'usage'));
      const expectedPerMinor = !noQty && usageInvoices.length > 1
        ? usageInvoices.reduce((s, i) => addMinor(s, usagePart(calculateInvoice(planFor(c).model, { usage: D.max(i.lines.filter((l) => l.kind === 'usage').reduce((q, l) => q.plus(l.quantity ?? '0'), new D(0)), 0).toString() })).reduce((t, l) => addMinor(t, l.amountMinor), 0)), 0)
        : expectedAggMinor;
      const actualUsageMinor = usageLines.reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const perFits = Math.abs(addMinor(expectedPerMinor, -actualUsageMinor)) < Math.abs(addMinor(expectedAggMinor, -actualUsageMinor));
      const expectedUsageMinor = perFits ? expectedPerMinor : expectedAggMinor;
      if (expectedUsageMinor !== actualUsageMinor) {
        const diff = addMinor(expectedUsageMinor, -actualUsageMinor);
        const overage = actualUsageMinor === 0 && expectedUsageMinor > 0;
        // A minor unit per price line is a rounding convention (per line, per tier, on the total), not a wrong price.
        const rounding = !overage && Math.abs(diff) <= Math.max(1, usagePart(expected).length, usageLines.length);
        // Several invoices, or lines for several parts of the period: a price change or a second subscription can
        // explain a different amount, which one plan for the whole period cannot see.
        const parts = new Set(usageLines.map((l) => (l.period ? `${l.period.start}|${l.period.end}` : '')));
        const ambiguous = usageInvoices.length > 1 || parts.size > 1;
        drafts.push({
          category: overage ? 'unbilled_overage' : 'pricing', confidence: rounding || ambiguous ? 'potential' : 'confirmed', customer: c, key: 'usage-amount',
          cause: overage ? 'unbilled_overage' : rounding ? 'rounding' : 'usage_price',
          title: (overage
            ? `${c} used ${fmt(invQty)} units (${expected.billableUnits} above the allowance) but the invoice has no usage charge`
            : `The invoice charges ${toMajor(actualUsageMinor)} for ${fmt(invQty)} units; plan ${planFor(c).name} prices them at ${toMajor(expectedUsageMinor)}`)
            + (rounding ? ' (a rounding difference)' : ambiguous ? ` (billed on ${usageInvoices.length > 1 ? `${usageInvoices.length} invoices` : `${parts.size} lines for different parts of the period`}: a price change or a second subscription may explain it)` : ''),
          expected: String(expectedUsageMinor), actual: String(actualUsageMinor), measure: 'amount_minor', amountMinor: diff,
          method: `plan ${planFor(c).name} applied to ${noQty ? `what the provider counted (${fmt(invQty)}; the invoice shows no quantity)` : perFits ? `each invoice's own quantity (${usageInvoices.length} invoices)` : `the invoice's own quantity (${fmt(invQty)})`}: ${usagePart(expected).map((l) => `${l.description} ${l.amount}`).join(' + ') || '0'}; minus the invoiced usage amount`,
          evidence: invEvidence,
        });
      }
      if (planFor(c).model.minimumCharge !== undefined) {
        // The minimum true-up the plan calls for at the invoice's own usage, against the invoice's minimum lines.
        const expectedMin = expected.lines.filter((l) => l.kind === 'minimum_adjustment').reduce((s, l) => addMinor(s, l.amountMinor), 0);
        const minLines = lines.filter((l) => l.kind === 'minimum');
        const actualMin = minLines.reduce((s, l) => addMinor(s, l.amountMinor), 0);
        if (expectedMin !== actualMin) {
          // No minimum line at all may be a provider that charges minimums another way: potential, not confirmed.
          const shown = minLines.length > 0;
          drafts.push({
            category: 'pricing', confidence: shown && usageInvoices.length <= 1 ? 'confirmed' : 'potential', customer: c, key: 'minimum',
            cause: 'minimum',
            title: shown
              ? `The invoice tops up to the minimum by ${toMajor(actualMin)}; plan ${planFor(c).name} calls for ${toMajor(expectedMin)}`
              : `Plan ${planFor(c).name} calls for a minimum top-up of ${toMajor(expectedMin)} and the invoice has no minimum line`,
            expected: String(expectedMin), actual: String(actualMin), measure: 'amount_minor', amountMinor: addMinor(expectedMin, -actualMin),
            method: `plan minimum charge ${planFor(c).model.minimumCharge} minus the charges before it, at the invoice's own quantity; minus the invoice's minimum lines`,
            evidence: minLines.length ? minLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'minimum'}: ${toMajor(l.amountMinor)}` })) : invEvidence,
          });
        }
      }
      if (planFor(c).model.baseFee !== undefined) {
        const baseLines = lines.filter((l) => l.kind === 'base_fee');
        // One base fee per invoice that charges one (two subscriptions bill two).
        // A product of two exact numbers is exact when it is in range, and out of range when the true product is.
        const expectedBase = exactMinor(expected.lines.filter((l) => l.kind === 'base_fee').reduce((s, l) => addMinor(s, l.amountMinor), 0) * Math.max(1, new Set(baseLines.map((l) => l.invoice.id)).size), 'expected base fees');
        const actualBase = baseLines.reduce((s, l) => addMinor(s, l.amountMinor), 0);
        if (baseLines.length > 0 && expectedBase !== actualBase) {
          drafts.push({
            category: 'pricing', confidence: 'confirmed', customer: c, key: 'base-fee',
            cause: 'base_fee',
            title: `The invoice charges a base fee of ${toMajor(actualBase)}; plan ${planFor(c).name} says ${toMajor(expectedBase)}`,
            expected: String(expectedBase), actual: String(actualBase), measure: 'amount_minor', amountMinor: addMinor(expectedBase, -actualBase),
            method: 'plan base fee minus invoiced base fee lines',
            evidence: baseLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'base fee'}: ${toMajor(l.amountMinor)}` })),
          });
        }
      }
    }
    if (notYetInvoiced) notChecked.push(`Invoices for ${notYetInvoiced} customer${notYetInvoiced === 1 ? '' : 's'}: the period has not ended, so their usage is not invoiced yet.`);
    // The checks on an invoice as a whole (discounts, credits, credit notes, commitments). One value of a split
    // (pricing by dimension, a price change in the period) holds only that value's usage lines, so a split runs
    // them once, over the whole invoices (reconcileInvoiceTerms).
    if (!input.scope) checkInvoiceTerms(ctx, customers, invoicesFor);
  }
  return invoiceTotals;
}

/**
 * The checks that read an invoice as a whole, not one plan's usage on it: agreed discounts, prepaid credit, credit
 * notes and postpaid commitments. They need every line of the customer's invoices, so they run once per run, never
 * once per value of a split.
 */
export function checkInvoiceTerms(ctx: EngineContext, customers: string[], invoicesFor: Map<string, NormalizedInvoice[]>): void {
  const { input, end, drafts, notChecked, currency, toMajor, digits } = ctx;
  // Discounts and credits have no model in the plan: say how much they took off, so nobody has to guess.
  const allLines = [...invoicesFor.values()].flat().flatMap((i) => (i.currency === currency ? i.lines : []));
  const off = (k: string) => allLines.filter((l) => l.kind === k).reduce((s, l) => addMinor(s, l.amountMinor), 0);
  const discounts = off('discount');
  const credits = off('credit');
  // Agreed discounts (customer terms): the discount each invoice should carry, from its own charges. Potential,
  // not confirmed: a coupon may apply to some lines only, or round differently.
  const terms = input.customerTerms ?? {};
  let discountsChecked = 0;
  for (const c of customers) {
    const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
    if (invs.length === 0) continue;
    const lines = invs.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i })));
    const charged = lines.filter((l) => l.kind === 'usage' || l.kind === 'base_fee' || l.kind === 'minimum').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const actual = -lines.filter((l) => l.kind === 'discount').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const pct = terms[c]?.discountPercent;
    if (pct === undefined) continue;
    discountsChecked++;
    const expected = exactMinor(new D(charged).times(pct).div(100).toDecimalPlaces(0, D.ROUND_HALF_UP).toFixed(), 'expected discount');
    if (Math.abs(addMinor(expected, -actual)) <= 1) continue; // a provider may round a discount per line
    drafts.push({
      category: 'pricing', confidence: 'potential', customer: c, key: 'discount',
      cause: 'wrong_discount',
      title: actual > expected
        ? `The invoices discount ${toMajor(actual)}; ${c}'s agreed ${pct}% of ${toMajor(charged)} is ${toMajor(expected)}`
        : `The invoices discount ${toMajor(actual)}; ${c}'s agreed ${pct}% of ${toMajor(charged)} is ${toMajor(expected)}: more was billed than agreed`,
      expected: String(expected), actual: String(actual), measure: 'amount_minor', amountMinor: addMinor(actual, -expected),
      method: `agreed discount (${pct}% of the usage, base fee and minimum lines, rounded half up) minus the invoices' discount lines; potential: the coupon may cover some lines only`,
      evidence: [
        { kind: 'model', ref: input.customerTermsSource ?? 'customer terms', detail: `${c}: ${pct}% discount` },
        ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `charges ${toMajor(i.lines.filter((l) => l.kind === 'usage' || l.kind === 'base_fee' || l.kind === 'minimum').reduce((s, l) => addMinor(s, l.amountMinor), 0))}, discount ${toMajor(-i.lines.filter((l) => l.kind === 'discount').reduce((s, l) => addMinor(s, l.amountMinor), 0))}` })),
      ],
    });
  }
  // Prepaid credits (--credits): an invoice should use the customer's balance on its usage, up to the balance.
  // More than that is revenue given away; less, and the customer paid cash for usage their credit covered. Potential:
  // credits granted during the period, or credits limited to some prices, can explain either.
  const balances = input.creditBalances ?? {};
  let creditsChecked = 0;
  const startMs = parseTimestamp(input.period.start) ?? 0;
  for (const c of customers) {
    const b = balances[c];
    if (!b) continue;
    const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
    if (invs.length === 0) continue;
    const exp = b.expiresAt ? parseTimestamp(b.expiresAt) : null;
    if (exp !== null && exp < end) {
      if (exp > startMs) notChecked.push(`Prepaid credit for ${c}: it expires inside the period, so how much the invoice could use is not checked.`);
      else creditsChecked++; // expired before the period: nothing is available
      if (exp > startMs) continue;
    } else creditsChecked++;
    const available = exp !== null && exp <= startMs ? 0 : exactMinor(new D(b.balance).times(new D(10).pow(digits)).toDecimalPlaces(0, D.ROUND_HALF_UP).toFixed(), 'credit balance');
    const lines = invs.flatMap((i) => i.lines);
    const usageCharges = lines.filter((l) => l.kind === 'usage').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const discountsOff = lines.filter((l) => l.kind === 'discount').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const applicable = Math.max(0, usageCharges + discountsOff);
    const applied = -lines.filter((l) => l.kind === 'credit').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const expected = Math.min(available, applicable);
    if (Math.abs(addMinor(applied, -expected)) <= 1) continue;
    const over = applied > expected;
    drafts.push({
      category: 'pricing', confidence: 'potential', customer: c, key: 'credit',
      cause: over ? 'credit_overapplied' : 'credit_not_applied',
      title: over
        ? `The invoices use ${toMajor(applied)} of prepaid credit; ${c} had ${toMajor(available)} for ${toMajor(applicable)} of usage, so at most ${toMajor(expected)} applies`
        : `The invoices use ${toMajor(applied)} of prepaid credit; ${c} had ${toMajor(available)} for ${toMajor(applicable)} of usage, so ${toMajor(expected)} should apply: the customer paid for usage their credit covered`,
      expected: String(expected), actual: String(applied), measure: 'amount_minor', amountMinor: addMinor(applied, -expected),
      method: `the smaller of the credit balance at the start of the period and the usage charges after discounts, minus the invoices' credit lines; potential: credits granted during the period, or limited to some prices, can explain it`,
      evidence: [
        { kind: 'model', ref: input.creditBalancesSource ?? 'credit balances', detail: `${c}: ${toMajor(available)} ${currency.toUpperCase()} of prepaid credit at the start of the period${b.expiresAt ? `, expiring ${b.expiresAt}` : ''}` },
        ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `usage ${toMajor(i.lines.filter((l) => l.kind === 'usage').reduce((s, l) => addMinor(s, l.amountMinor), 0))}, credit applied ${toMajor(-i.lines.filter((l) => l.kind === 'credit').reduce((s, l) => addMinor(s, l.amountMinor), 0))}` })),
      ],
    });
  }
  // Credit notes (Stripe): money given back after an invoice was issued. To investigate, with its size: it may
  // correct an over-billing this report also finds (those findings say so), be goodwill, or give revenue away.
  for (const c of customers) {
    const credited = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency && (i.creditNotesMinor ?? 0) > 0);
    if (credited.length === 0) continue;
    const total = credited.reduce((s, i) => addMinor(s, i.creditNotesMinor!), 0);
    drafts.push({
      category: 'pricing', confidence: 'investigate', customer: c, key: 'credit-notes',
      cause: 'credit_note',
      title: `${credited.length === 1 ? `Invoice ${credited[0]!.id} was` : `${credited.length} invoices were`} credited ${toMajor(total)} ${currency.toUpperCase()} on credit notes after being issued`,
      expected: '0', actual: String(total), measure: 'amount_minor', amountMinor: total,
      method: 'the credit notes on the invoices: money given back after they were issued, which no plan prices',
      evidence: credited.map((i) => ({ kind: 'invoice', ref: i.id, detail: `credit notes ${toMajor(i.creditNotesMinor!)} on an invoice of ${toMajor(i.totalMinor)}` })),
    });
  }
  // Postpaid commitments ending in the period: the true-up should be the commitment less everything used in its
  // term (earlier periods, from the provider's ledger; this period, the usage charges on these invoices). Potential:
  // the earlier periods' use is the provider's own figure, and a commitment may count spend this check does not see.
  // Only usage inside the term counts, and only on the commitment's own product when it names one: a line for
  // another product, or for usage after the term ended, is not spend against it. A line that runs across the term's
  // end is partly both, and how much is not known, so that commitment is not checked.
  let commitmentsChecked = 0;
  const nowMs = parseTimestamp(input.detectedAt) ?? Date.now();
  for (const c of customers) {
    for (const k of input.commitments?.[c] ?? []) {
      const termEnd = parseTimestamp(k.termEnd) ?? 0;
      if (termEnd > nowMs) { notChecked.push(`Commitment "${k.name}" for ${c}: its term ends ${k.termEnd.slice(0, 10)}, after this run, so its true-up is not due yet.`); continue; }
      const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
      const counted = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage' && (k.priceRef === undefined || l.priceRef === undefined || l.priceRef === k.priceRef)).map((l) => ({ ...l, invoice: i, span: l.period ?? i.period })));
      const startOf = (l: (typeof counted)[number]) => parseTimestamp(l.span.start) ?? 0;
      const endOf = (l: (typeof counted)[number]) => parseTimestamp(l.span.end) ?? 0;
      const across = counted.filter((l) => startOf(l) < termEnd && endOf(l) > termEnd);
      if (across.length) {
        notChecked.push(`Commitment "${k.name}" for ${c}: its term ends ${k.termEnd}, inside the time invoice ${across[0]!.invoice.id} bills usage for (${across[0]!.span.start} – ${across[0]!.span.end}), so how much of that usage falls in the term is not known and its true-up is not checked.`);
        continue;
      }
      const inTerm = counted.filter((l) => endOf(l) <= termEnd);
      const usedNow = inTerm.reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const used = addMinor(k.usedBeforeMinor, usedNow);
      const expected = Math.max(0, addMinor(k.amountMinor, -used));
      const actual = k.trueUpMinor ?? 0;
      commitmentsChecked++;
      if (Math.abs(addMinor(expected, -actual)) <= 1) continue;
      const usageOn = (i: NormalizedInvoice) => inTerm.filter((l) => l.invoice === i).reduce((s, l) => addMinor(s, l.amountMinor), 0);
      drafts.push({
        category: 'pricing', confidence: 'potential', customer: c, key: `commitment:${k.id}`,
        cause: 'commitment_shortfall',
        title: k.trueUpMinor === null
          ? `Commitment "${k.name}" of ${toMajor(k.amountMinor)} ended with ${toMajor(expected)} unused, and no true-up was billed`
          : `The true-up for commitment "${k.name}" is ${toMajor(actual)}; ${toMajor(k.amountMinor)} committed less ${toMajor(used)} used is ${toMajor(expected)}`,
        expected: String(expected), actual: String(actual), measure: 'amount_minor', amountMinor: addMinor(expected, -actual),
        method: `the commitment less what its term used (${toMajor(k.usedBeforeMinor)} on earlier invoices, from ${k.source}, and ${toMajor(usedNow)} of usage in the term on this period's), minus the true-up billed; potential: the earlier use is the provider's own figure`,
        evidence: [
          { kind: 'model', ref: k.source, detail: `commitment "${k.name}" (${k.id}): ${toMajor(k.amountMinor)} ${currency.toUpperCase()}, term ending ${k.termEnd}` },
          ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `usage in the term ${toMajor(usageOn(i))}` })),
          { kind: 'invoice', ref: k.trueUpInvoice ?? 'no true-up invoice', detail: k.trueUpMinor === null ? 'no true-up recorded' : `true-up ${toMajor(k.trueUpMinor)}` },
        ],
      });
    }
  }
  if (commitmentsChecked) notChecked.push(`Commitments ending in the period: ${commitmentsChecked} ${commitmentsChecked === 1 ? 'is' : 'are'} checked, the true-up against the commitment less the usage charges in its term.`);
  if (creditsChecked) notChecked.push(`Prepaid credit is checked against the balance at the start of the period for ${creditsChecked} customer${creditsChecked === 1 ? '' : 's'}, on usage charges only: credit granted during the period is not known.`);
  const extras = [discounts ? `discounts ${toMajor(Math.abs(discounts))}` : '', credits ? `credits ${toMajor(Math.abs(credits))}` : ''].filter(Boolean);
  notChecked.push(`${discountsChecked ? `Discounts are checked against the agreed terms for ${discountsChecked} customer${discountsChecked === 1 ? '' : 's'}; other discounts, credits` : 'Discounts, credits'}, proration and tax on invoices are not compared with the plan${extras.length ? ` (these invoices carry ${extras.join(' and ')} ${currency.toUpperCase()})` : ''}.`);
}
