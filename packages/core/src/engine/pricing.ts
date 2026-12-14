/**
 * Prices each finding and says how to recover it. Usage findings are priced as a waterfall: one after another
 * per customer, from what was billed, so tiers apply where the units fall and the parts add up to the total.
 */
import { providerName } from '../labels.js';
import type { Discrepancy, FinancialImpact, Severity } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { recoveryFor } from '../recovery.js';
import { D, LEDGER_NAME_COLUMNS, ledgerTime, type EngineContext } from './context.js';
import { CATEGORY_ORDER, discrepancyId, groupId } from './ids.js';
import type { BilledSource } from './invoices.js';
import type { Decimal } from 'decimal.js';

export function priceFindings(ctx: EngineContext, customers: string[], ledger: Map<string, Decimal>, billedSource: BilledSource, billed: Map<string, Decimal>, invoiceClosed: Set<string>) {
  const { input, period, end, digits, currency, drafts, fmt, toMajor, planFor, price, finePrice } = ctx;
  const smallest = `${toMajor(1)} ${currency.toUpperCase()}`;
  // ---- Price usage discrepancies: waterfall from what was billed ----
  const sorted = drafts.sort((a, b) => a.customer.localeCompare(b.customer) || CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.key.localeCompare(b.key));
  const running = new Map<string, Decimal>();
  for (const c of customers) running.set(c, billedSource ? (billed.get(c) ?? new D(0)) : (ledger.get(c) ?? new D(0)));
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
  const idOf = (key: string) => key.replace(/:(shared|same-id|quantity|repeated)$/, '').replace(/:[^:]*:(from|to)$/, '');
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
  const plannedAmount = (d: (typeof sorted)[number]) => d.measure === 'units' || d.key === 'invoice-quantity' || d.category === 'missing_invoice';
  for (const d of sorted) {
    const why = priceUnknown[d.customer];
    if (why && (COMPARES_PRICE.has(d.key) || d.category === 'unbilled_overage')) {
      d.confidence = 'investigate';
      d.title += ` (to investigate: ${why})`;
    }
  }
  for (const d of sorted) {
    d.title = withUnit(d.title);
    for (const e of d.evidence) {
      e.detail = withUnit(e.detail);
      if (e.kind === 'model' && e.ref === 'meter model' && e.detail.startsWith('outcome predicted by')) e.detail = `outcome predicted by ${ruleBasis}`;
    }
  }

  const discrepancies: Discrepancy[] = sorted.map((d) => {
    let amountMinor: number | null;
    let method: string;
    // Priced, and worth less than the smallest unit of the currency on its own (a tenth of a cent an event): the
    // amount rounds to nothing here and the findings' amounts still add up to the customer's difference.
    let belowMinorUnit = false;
    if (d.measure === 'units' && d.units !== undefined && d.amountMinor === undefined) {
      const from = running.get(d.customer) ?? new D(0);
      const to = from.plus(d.units);
      amountMinor = price(d.customer, to) - price(d.customer, from);
      if (amountMinor === 0 && !d.units.isZero()) {
        try { belowMinorUnit = finePrice(d.customer, to) !== finePrice(d.customer, from); } catch { belowMinorUnit = false; }
      }
      method = `price(${fmt(D.max(to, 0))}) − price(${fmt(D.max(from, 0))}) with plan ${planFor(d.customer).name}: this customer's usage findings are priced one after another in report order, starting from the ${billedSource ?? 'ledger'} usage (${fmt(billedSource ? (billed.get(d.customer) ?? new D(0)) : (ledger.get(d.customer) ?? new D(0)))}), so tiers are applied where the units actually fall and the parts add up to the customer's total`;
      if (belowMinorUnit) method += ` On its own this is less than ${smallest}, so it shows as nothing; this customer's findings together carry the amount, and the total for the cause is right.`;
      running.set(d.customer, to);
    } else {
      amountMinor = d.amountMinor ?? null;
      method = d.method ?? '';
    }
    const unknownPrice = priceUnknown[d.customer];
    if (unknownPrice && plannedAmount(d) && !COMPARES_PRICE.has(d.key)) {
      amountMinor = null;
      method = `not priced: ${unknownPrice}, so plan ${planFor(d.customer).name} may not be this customer's price`;
    }
    const direction: FinancialImpact['direction'] = amountMinor === null ? 'unknown' : amountMinor > 0 ? 'under_billed' : amountMinor < 0 ? 'over_billed' : 'none';
    let severity: Severity;
    if (d.confidence === 'investigate' || amountMinor === 0) severity = 'low';
    else if (d.confidence === 'potential') severity = 'medium';
    else if (amountMinor !== null && new D(Math.abs(amountMinor)).greaterThanOrEqualTo(critical)) severity = 'critical';
    else severity = 'high';
    return {
      id: discrepancyId(d.category, d.customer, period, input.scope ? `${input.scope.key}=${input.scope.value}\u0000${d.key}` : d.key),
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
      evidence: d.evidence,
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
          ...(['key', 'total', 'repeated', 'invoice', 'unmapped', 'currency', 'invoice-quantity', 'usage-amount', 'base-fee', 'credit-notes'].includes(id) ? {} : { identifier: id }),
          customer: name ? `${name} (${d.customer})` : d.customer,
          ...(invoiceClosed.has(d.customer) ? { invoiceClosed: true } : {}),
          amount: amountMinor === null ? null : belowMinorUnit ? `less than ${smallest}` : `${amountMinor < 0 ? '−' : ''}${toMajor(Math.abs(amountMinor))} ${currency.toUpperCase()}`,
          amountMinor, ...(belowMinorUnit ? { belowMinorUnit: true } : {}),
          unitsText: d.units ? `${fmt(d.units.abs())} ${unitWord}` : null,
        });
        // Advice that moves money is never an instruction until the finding is proven.
        if (r && d.confidence !== 'confirmed' && ['resend', 'cancel', 'invoice_item', 'credit'].includes(r.action)) {
          return { ...r, text: `Not proven yet: confirm it with the provider first. Once confirmed: ${r.text}` };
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
