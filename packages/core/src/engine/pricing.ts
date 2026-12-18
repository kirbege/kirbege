/**
 * Prices each finding and says how to recover it. Usage findings are priced as a waterfall: one after another
 * per customer, from what was billed, so tiers apply where the units fall and the parts add up to the total. The
 * confirmed ones go first, then the potential ones, then those to investigate: what is proven is priced from what was
 * billed, whether or not anything less certain is found beside it. The report keeps its own order.
 */
import { providerName } from '../labels.js';
import type { Discrepancy, FinancialImpact, Severity } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { addMinor } from '../minor.js';
import { countShown, type Proof } from '../proof.js';
import { recoveryFor } from '../recovery.js';
import { chargeEvidence, chargesByHand, comesTo, listed, type ByHand } from './by-hand.js';
import type { FactsOf } from './facts.js';
import { certify, type Certified } from './certify.js';
import { D, LEDGER_NAME_COLUMNS, ledgerTime, proven, unproven, type EngineContext } from './context.js';
import { CATEGORY_ORDER, discrepancyId, groupId } from './ids.js';
import type { BilledSource } from './invoices.js';
import type { Settlement } from './settle.js';
import type { WholeOf } from './whole.js';
import type { Decimal } from '../decimal.js';

/** Causes whose units are in the provider's count and on no invoice. */
const COUNTED_NOT_INVOICED = new Set(['late_not_invoiced', 'late_units_not_invoiced', 'usage_after_billing_ended']);

export function priceFindings(ctx: EngineContext, factsOf: FactsOf, customers: string[], ledger: Map<string, Decimal>, billedSource: BilledSource, billed: Map<string, Decimal>, invoiceClosed: Set<string>, settled?: Settlement['counts'], uncharged?: Settlement['uncharged'], wholeFor: WholeOf = () => null) {
  const { input, period, end, digits, currency, drafts, fmt, toMajor, planFor, price, finePrice } = ctx;
  const smallest = `${toMajor(1)} ${currency.toUpperCase()}`;
  // ---- Price usage discrepancies: waterfall from what was billed ----
  const uncertified = drafts.sort((a, b) => a.customer.localeCompare(b.customer) || CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.key.localeCompare(b.key));
  let running = new Map<string, Decimal>();
  // (Units counted after the customer's billing ended are on no invoice: what was billed starts below them.)
  for (const c of customers) running.set(c, billedSource ? (billed.get(c) ?? new D(0)).minus(uncharged?.get(c) ?? 0) : (ledger.get(c) ?? new D(0)));
  const startsAt = new Map(running);
  // Units the provider counted and billed on no invoice are already inside its count: they are the last units of it, so
  // they are priced downwards from it, and the units it did not count still start where the count ends. (Priced on top
  // of it, 100 late units inside an allowance would cost what the next 100 above the allowance do.)
  const insideCount = new Map<string, Decimal>();
  const topOfCount = (c: string) => insideCount.get(c) ?? billed.get(c) ?? ledger.get(c) ?? new D(0);
  const critical = new D(input.criticalAmount ?? '100').times(new D(10).pow(digits));

  // Lookups for recovery deadlines: when each ledger event happened, when each request was received.
  const eventTimeById = new Map<string, number>();
  for (const r of input.usage) {
    if (!r.id || !r.timestamp) continue;
    const t = ledgerTime(r.timestamp);
    if (t !== null && (!eventTimeById.has(r.id) || t < eventTimeById.get(r.id)!)) eventTimeById.set(r.id, t);
  }
  const receivedById = new Map<string, number>();
  for (const e of input.submitted ?? []) {
    const t = e.receivedAt ? parseTimestamp(e.receivedAt) : null;
    if (t !== null) receivedById.set(e.id, t);
  }
  const idOf = (key: string) => key.replace(/:(shared|same-id|quantity|repeated|again|value)(#\d+)?$/, '').replace(/:[^:]*:(from|to)$/, '');
  const names = new Map<string, string>(Object.entries(input.customerNames ?? {}));
  for (const r of input.usage) {
    const n = LEDGER_NAME_COLUMNS.map((k) => r.fields?.[k]).find(Boolean);
    if (n && !names.has(r.customer)) names.set(r.customer, n);
  }
  const unitWord = input.unit?.trim() || 'units';
  const withUnit = (t: string) => (unitWord === 'units' ? t : t.replace(/\bunits\b/g, unitWord));
  const providerWord = providerName(input.rules?.provider);
  const ruleBasis = input.rules ? (input.rules.verified ? `${providerWord}'s rules, as confirmed in test mode` : `${providerWord}'s documented rules (not verified against a live account)`) : 'Kirbege\'s model of the provider\'s rules';
  const nowMs = parseTimestamp(input.detectedAt) ?? Date.now();
  // A customer whose price the plan may not describe (a contract override Kirbege cannot model): comparing
  // prices is only to investigate, and amounts priced with the plan are left out, never shown as proven.
  const priceUnknown = input.priceUnknown ?? {};
  const COMPARES_PRICE = new Set(['usage-amount', 'minimum', 'base-fee']);
  const plannedAmount = (d: Certified) => d.measure === 'units' || d.key === 'invoice-quantity' || d.category === 'missing_invoice';
  const idFor = (d: { category: Discrepancy['category']; customer: string; key: string }) => discrepancyId(d.category, d.customer, period, input.scope ? `${input.scope.key}=${input.scope.value}\u0000${d.key}` : d.key);
  const inTotal = (d: Parameters<typeof idFor>[0]) => input.amountsInTotal?.[idFor(d)];
  for (const d of uncertified) {
    const why = inTotal(d)?.unsure;
    if (why === undefined || !proven(d)) continue;
    unproven(d);
    d.evidence.push({ kind: 'model', ref: 'the amount', detail: `potential, not confirmed: ${why}` });
  }
  for (const d of uncertified) {
    // On several subscriptions, how many minimums are due is not known here.
    if (d.key === 'minimum' && d.confidence !== 'investigate' && ctx.apart.has(d.customer)) {
      d.confidence = 'investigate';
      d.title += ' (to investigate: they are billed on several subscriptions, and each may have a minimum of its own)';
    }
    const why = priceUnknown[d.customer];
    if (why && (COMPARES_PRICE.has(d.key) || d.category === 'unbilled_overage')) {
      d.confidence = 'investigate';
      d.title += ` (to investigate: ${why})`;
    }
  }
  // Why what is confirmed for a customer on one side is more than they owe, or are owed, in all.
  const beyond = new Map<string, string>();
  const side = (proof: Proof) => (proof.endsWith('_under') ? 'under' : 'over');
  // What is missing and may have been billed by hand since, by finding: the charges that come to exactly as much.
  const byHand = chargesByHand(ctx);
  const maybeBilled = new Map<string, { charges: ByHand[]; why: string; /** What the charges come to, in words. */ exactly: string }>();
  const givenBack = new Map<string, number>();
  for (const i of byHand.size ? input.invoices ?? [] : []) if (i.currency === currency) givenBack.set(i.customer, addMinor(givenBack.get(i.customer) ?? 0, Math.max(i.creditNotesMinor ?? 0, i.refundedMinor ?? 0)));
  const certified = () => certify(uncertified, (d) => {
    const facts = factsOf(d);
    const billed = maybeBilled.get(idFor(d))?.why;
    return { ...facts, ...(billed ? { elsewhere: facts.elsewhere ?? billed, invoiced: facts.invoiced ?? billed } : {}), whole: beyond.get(`${side(d.proof)} ${d.customer}`) ?? null };
  });
  let sorted = certified();

  const priceOne = (d: (typeof sorted)[number]) => {
    let amountMinor: number | null;
    let method: string;
    // Priced, and worth less than the smallest unit of the currency on its own (a tenth of a cent an event): the
    // amount rounds to nothing here and the findings' amounts still add up to the customer's difference.
    let belowMinorUnit = false;
    if (d.measure === 'units' && d.units !== undefined && d.amountMinor === undefined) {
      const counted = COUNTED_NOT_INVOICED.has(d.cause);
      const from = counted ? topOfCount(d.customer).minus(d.units) : running.get(d.customer) ?? new D(0);
      const to = from.plus(d.units);
      amountMinor = price(d.customer, to) - price(d.customer, from);
      if (amountMinor === 0 && !d.units.isZero()) {
        try { belowMinorUnit = finePrice(d.customer, to) !== finePrice(d.customer, from); } catch { belowMinorUnit = false; }
      }
      method = counted
        ? `price(${fmt(D.max(to, 0))}) − price(${fmt(D.max(from, 0))}) with plan ${planFor(d.customer).name}: the provider's count includes these units, so they are priced as the last units of it`
        : `price(${fmt(D.max(to, 0))}) − price(${fmt(D.max(from, 0))}) with plan ${planFor(d.customer).name}: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the ${{ invoice: 'invoice', records: 'recorded', none: billedSource ?? 'ledger' }[settled?.get(d.customer)?.by ?? 'none']} usage (${fmt(startsAt.get(d.customer) ?? new D(0))}), so tiers are applied where the units actually fall and the parts add up to the customer's total`;
      if (belowMinorUnit) method += ` On its own this is less than ${smallest}, so it shows as nothing; this customer's findings together carry the amount, and the total for the cause is right.`;
      if (counted) insideCount.set(d.customer, from);
      else running.set(d.customer, to);
    } else {
      amountMinor = d.amountMinor ?? null;
      method = d.method ?? '';
    }
    // Left unpriced, a finding still says why it is only potential (invoices.ts writes that last, after "; potential: ").
    const why = (m: string) => (m.includes('; potential: ') ? m.slice(m.indexOf('; potential: ')) : '');
    const unknownPrice = priceUnknown[d.customer];
    if (unknownPrice && plannedAmount(d) && !COMPARES_PRICE.has(d.key)) {
      amountMinor = null;
      method = `Not priced: ${unknownPrice}, so plan ${planFor(d.customer).name} may not be this customer's price${why(method)}`;
    }
    const apart = ctx.apart.get(d.customer);
    if (apart && !unknownPrice && plannedAmount(d) && !(d.category === 'missing_invoice' && apart.counted)) {
      amountMinor = null;
      method = `Not priced: ${d.customer} is billed on ${apart.parts.length} subscriptions, the tiers, allowance or minimum of plan ${planFor(d.customer).name} start again on each, and which of them these units are on is not known${why(method)}`;
    }
    const whole = inTotal(d);
    if (whole && amountMinor !== null) {
      amountMinor = whole.amountMinor;
      method += ` ${whole.note}`;
    }
    return { amountMinor, method, belowMinorUnit };
  };
  const CERTAINTY = { confirmed: 0, potential: 1, investigate: 2 };
  const priced = new Map<(typeof sorted)[number], ReturnType<typeof priceOne>>();
  const priceAll = () => {
    priced.clear();
    insideCount.clear();
    running = new Map(startsAt);
    for (const d of [...sorted].sort((a, b) => CERTAINTY[a.confidence] - CERTAINTY[b.confidence])) priced.set(d, priceOne(d));
  };
  /** Compares what is confirmed for each customer with what they owe in all; whether it found one with more than before. */
  const tooMuch = (): boolean => {
    const confirmed = new Map<string, { under: number; over: number }>();
    for (const d of sorted) {
      if (d.confidence !== 'confirmed') continue;
      const minor = priced.get(d)!.amountMinor ?? 0;
      const sums = confirmed.get(d.customer) ?? { under: 0, over: 0 };
      if (minor > 0) sums.under = addMinor(sums.under, minor); else sums.over = addMinor(sums.over, -minor);
      confirmed.set(d.customer, sums);
    }
    const before = beyond.size;
    for (const [c, { under, over }] of confirmed) {
      const whole = under || over ? wholeFor(c) : null;
      if (!whole) continue;
      const net = addMinor(under, -over);
      const on = net > Math.max(0, whole.least) + whole.give ? 'under' : net < Math.min(0, whole.most) - whole.give ? 'over' : null;
      if (on === null) continue;
      beyond.set(`${on} ${c}`, `the plan charges ${toMajor(addMinor(whole.charged, on === 'under' ? whole.least : whole.most))} for their records and they were invoiced ${toMajor(whole.charged)}, and what is found ${on === 'under' ? 'missing from' : 'too much on'} their bill comes to ${toMajor(Math.abs(net))}`);
    }
    return beyond.size > before;
  };
  /** Looks for charges made by hand that come to a finding's amount, to its cause's, or to all the customer lacks; whether it found one more. */
  const billedByHand = (): boolean => {
    const before = maybeBilled.size;
    for (const [c, charges] of byHand) {
      const missing = sorted.flatMap((d) => (d.customer === c && d.confidence !== 'investigate' && (priced.get(d)!.amountMinor ?? 0) > 0 ? [{ d, minor: priced.get(d)!.amountMinor! }] : []));
      const all = missing.reduce((s, m) => addMinor(s, m.minor), 0);
      // Or the whole bill made good: less what is too much on another part of it, and with what is listed to investigate.
      const whole = missing.some((m) => m.d.confidence === 'confirmed') ? wholeFor(c) : null;
      const inAll = [all, ...(whole ? [whole.least, whole.most] : [])];
      // And with what was given back, where a wrong invoice was credited and its usage billed again, with what it lacked.
      const back = givenBack.get(c) ?? 0;
      for (const { d, minor } of missing) {
        if (maybeBilled.has(idFor(d))) continue;
        const ofCause = missing.reduce((s, m) => (m.d.cause === d.cause ? addMinor(s, m.minor) : s), 0);
        const same = comesTo(charges, [minor]);
        const found = same ?? comesTo(charges, [ofCause, ...inAll]) ?? (back ? comesTo(charges, [minor, ofCause, ...inAll].map((x) => addMinor(x, back))) : null);
        if (!found) continue;
        const exactly = same ? 'this amount' : comesTo(found, [ofCause, ...inAll]) ? 'what their shortfalls come to' : `what is missing and the ${toMajor(back)} that was given back`;
        maybeBilled.set(idFor(d), { charges: found, exactly, why: `they were charged ${listed(ctx, found)} apart from the plan, exactly ${exactly}` });
      }
    }
    return maybeBilled.size > before;
  };
  // What is confirmed is priced first: with less of it, everything is priced again. Each time one side of a customer less,
  // or one finding.
  priceAll();
  for (let again = true; again;) {
    const less = [tooMuch(), billedByHand()];
    again = less.includes(true);
    if (again) { sorted = certified(); priceAll(); }
  }
  for (const d of sorted) {
    d.title = withUnit(d.title);
    // New pieces of evidence: one may be shared by every finding of its kind (events.ts), and rewritten in place it
    // changed the reports of other runs held in the same process (2026-12-17).
    d.evidence = d.evidence.map((e) => {
      const detail = withUnit(e.detail);
      return { ...e, detail: e.kind === 'model' && e.ref === 'meter model' && detail.startsWith('outcome predicted by') ? `outcome predicted by ${ruleBasis}` : detail };
    });
  }

  const discrepancies: Discrepancy[] = sorted.map((d) => {
    const { amountMinor, method, belowMinorUnit } = priced.get(d)!;
    const lacking = d.confidence !== 'investigate' && (amountMinor ?? 0) > 0;
    const maybe = lacking ? maybeBilled.get(idFor(d)) : undefined;
    const since = lacking ? maybe?.charges ?? (byHand.get(d.customer) ?? []).filter((c) => c.since && c.oneOff) : [];
    const direction: FinancialImpact['direction'] = amountMinor === null ? 'unknown' : amountMinor > 0 ? 'under_billed' : amountMinor < 0 ? 'over_billed' : 'none';
    let severity: Severity;
    if (d.confidence === 'investigate' || amountMinor === 0) severity = 'low';
    else if (d.confidence === 'potential') severity = 'medium';
    else if (amountMinor !== null && new D(Math.abs(amountMinor)).greaterThanOrEqualTo(critical)) severity = 'critical';
    else severity = 'high';
    return {
      id: idFor(d),
      category: d.category,
      confidence: d.confidence,
      severity,
      customer: d.customer,
      period: { ...period },
      title: d.title,
      expected: d.expected,
      actual: d.actual,
      measure: d.measure,
      ...(d.units !== undefined ? { units: fmt(d.units) } : {}),
      impact: { amountMinor, amount: amountMinor === null ? null : toMajor(amountMinor), currency, direction, method, ...(belowMinorUnit ? { belowMinorUnit: true } : {}) },
      evidence: [...d.evidence, ...chargeEvidence(ctx, since)],
      ...(d.notKnown ? { notKnown: d.notKnown } : {}),
      detectedAt: input.detectedAt,
      status: 'open',
      ...(input.scope ? { dimension: { ...input.scope } } : {}),
      cause: d.cause,
      group: groupId(d.cause, period),
      ...(names.get(d.customer) ? { customerName: names.get(d.customer)! } : {}),
      recovery: (() => {
        const id = idOf(d.key);
        const eventTime = eventTimeById.get(id);
        const receivedAt = receivedById.get(id) ?? receivedById.get(d.key);
        const name = names.get(d.customer);
        const r = recoveryFor(d.cause, {
          now: nowMs, periodEnd: end, ...(input.rules ? { rules: input.rules } : {}),
          ...(eventTime !== undefined ? { eventTime } : {}), ...(receivedAt !== undefined ? { receivedAt } : {}),
          ...(['key', 'total', 'repeated', 'sent-ratio', 'invoice', 'unmapped', 'other-id', 'currency', 'invoice-quantity', 'provider-count', 'usage-amount', 'base-fee', 'credit-notes'].includes(id) ? {} : { identifier: id }),
          customer: name ? `${name} (${d.customer})` : d.customer,
          ...(invoiceClosed.has(d.customer) ? { invoiceClosed: true } : {}), ...(d.stillDraft ? { draftInvoice: d.stillDraft } : {}),
          amount: amountMinor === null ? null : belowMinorUnit ? `less than ${smallest}` : `${amountMinor < 0 ? '−' : ''}${toMajor(Math.abs(amountMinor))} ${currency.toUpperCase()}`,
          amountMinor, ...(belowMinorUnit ? { belowMinorUnit: true } : {}),
          unitsText: d.units ? `${fmt(d.units.abs())} ${unitWord}` : null,
        });
        // Advice that moves money is never an instruction until the finding is proven. What is left to prove differs
        // by direction: usage not billed is checked at the provider; an over-charge mostly rests on your own records
        // (that they are complete, that two sends were one event), and the provider's count may already agree.
        // Correcting the count needs the count to be wrong, and no more: what the invoice makes of it follows from that.
        if (r && d.confidence !== 'confirmed' && countShown(d) && (r.action === 'resend' || r.action === 'cancel')) {
          return { ...r, text: `${r.text} That the count is wrong is certain; what it changes on the invoice is not (the evidence says what is not known).` };
        }
        if (r && maybe) return { ...r, text: `Check first what ${listed(ctx, maybe.charges)} was for: it is exactly ${maybe.exactly}. If it bills this, nothing more is due. If not: ${r.text}` };
        if (r && since.length && r.action === 'invoice_item' && d.confidence === 'confirmed') return { ...r, text: `Check first that it is not in a charge made since: ${listed(ctx, since)}. Then: ${r.text}` };
        if (r && d.confidence !== 'confirmed' && ['resend', 'cancel', 'invoice_item', 'credit'].includes(r.action)) {
          if (r.action === 'credit' && d.notKnown?.includes('given_back')) return { ...r, text: `Not proven yet. Check first that it was not given back since: by a credit note, a refund, a balance credit, a credit on a later invoice or a dispute. Once nothing was, and the rest of the evidence holds: ${r.text}` };
          return amountMinor !== null && amountMinor < 0
            ? { ...r, text: `Not proven yet: check it before crediting anyone (the evidence says what it rests on). Once it holds: ${r.text}` }
            : { ...r, text: `Not proven yet: confirm it with the provider first. Once confirmed: ${r.text}` };
        }
        return r;
      })(),
    };
  });

  // A credit note on a customer this report finds over-billed may be the correction: say so on those findings.
  const creditNotes = new Map(discrepancies.filter((d) => d.cause === 'credit_note').map((d) => [d.customer, d]));
  for (const d of discrepancies) {
    const cn = creditNotes.get(d.customer);
    if (!cn || d === cn || d.impact.direction !== 'over_billed') continue;
    d.evidence.push({ kind: 'invoice', ref: cn.evidence.map((e) => e.ref).join(', '), detail: `credit notes of ${cn.impact.amount} ${currency.toUpperCase()} were issued on this customer's invoices after they were issued: if they were for this, it is already credited` });
  }
  return { discrepancies, names, providerWord };
}
