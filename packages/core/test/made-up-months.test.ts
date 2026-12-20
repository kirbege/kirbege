/**
 * Made-up months where the right answer is known, because the month was made from it. Each customer has used something,
 * agreed to something (a plan, a discount, prepaid credit, a free trial), been billed something by a provider that may
 * have got any of it wrong, and perhaps been given some of it back. What they owe, or are owed, follows from that alone.
 *
 * The engine is shown what a reader of a provider would see of it. What that reader cannot see (credit notes it does not
 * read, a discount the invoice does not show) is in the month all the same, and only the reader's "I did not look" is
 * passed on. Two rules hold whatever the month:
 *   - what is confirmed for a customer is never more than what they owe, or are owed;
 *   - the same money is not in the report twice.
 *
 * The prices here are worked out apart from the product's own (`gross`), in whole cents. The reviews of 2026-12 found one
 * such case at a time, each in a shape nobody had planted; the shapes are drawn here (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { again, longer, seeds } from '../../../vitest.generated.js';
import type { PricingModel } from '@kirbege/pricing-engine';
import { COUNT_ONLY, parseTestFile, reconcileRevenue, reconcileRevenueByDimension, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type NormalizedInvoiceLine, type RecordedEvent, type SourceSays } from '../src/index.js';
import { rng } from './accuracy/benchmark.js';

const START = '2026-01-01T00:00:00Z', END = '2026-02-01T00:00:00Z';
const period = { start: START, end: END };
const day = (n: number) => `2026-01-${String(n).padStart(2, '0')}T00:00:00Z`;
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

/** A plan, and its price for so many units in whole cents, written by hand from what the plan says. */
interface Plan { name: string; model: PricingModel; fee: number; minimum: number; usage: (units: number) => number }
const plan = (name: string, usage: PricingModel['usage'], cents: (units: number) => number, more: { fee?: number; minimum?: number; included?: number } = {}): Plan => ({
  name, fee: more.fee ?? 0, minimum: more.minimum ?? 0, usage: (u) => cents(Math.max(0, u - (more.included ?? 0))),
  model: {
    currency: 'usd', usage, ...(more.fee ? { baseFee: String(more.fee / 100) } : {}), ...(more.minimum ? { minimumCharge: String(more.minimum / 100) } : {}),
    ...(more.included ? { includedUnits: String(more.included) } : {}),
  },
});
const PLANS: Plan[] = [
  plan('flat', { type: 'per_unit', unitPrice: '0.10' }, (u) => u * 10),
  plan('flat, a fee and a minimum', { type: 'per_unit', unitPrice: '0.10' }, (u) => u * 10, { fee: 500, minimum: 1200 }),
  plan('tiers after an allowance', { type: 'graduated', tiers: [{ upTo: '40', unitPrice: '0.30' }, { upTo: 'inf', unitPrice: '0.10' }] }, (u) => Math.min(u, 40) * 30 + Math.max(0, u - 40) * 10, { included: 50 }),
  plan('packages', { type: 'package', packageSize: '50', packagePrice: '3', round: 'up' }, (u) => Math.ceil(u / 50) * 300),
  plan('volume, cheaper past 100', { type: 'volume', tiers: [{ upTo: '100', unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] }, (u) => u * (u <= 100 ? 10 : 5)),
  plan('volume, dearer past 100, and a fee', { type: 'volume', tiers: [{ upTo: '100', unitPrice: '0.05' }, { upTo: 'inf', unitPrice: '0.10' }] }, (u) => u * (u <= 100 ? 5 : 10), { fee: 700 }),
];
const gross = (p: Plan, units: number, fee = p.fee) => Math.max(p.minimum, fee + p.usage(units));

const UNSEEN = 'this reader does not look';

interface Customer {
  id: string; plan: Plan; feeLeftOut: boolean; used: number; trialUntil: number | null; inTrial: number; counted: number | null; billed: number | null;
  invoice: NormalizedInvoice | null; heldBack: boolean;
  /** What they owe once their credit is used up, and what they are owed (prepaid credit that paid for too much is money back as well). */
  owed: number; owedBack: number;
  /** What the plan charges for their records less what they were charged, before any discount or credit; null where it is not all read. */
  listed: number | null; story: string;
  /** What was put right, or is not in dollars: what they lacked was billed by hand since, or their invoice is in euros. */
  since: 'billed by hand' | 'euros' | null;
}

function month(seed: number, allow: { priced: boolean }) {
  const r = rng(seed);
  const pick = <X>(xs: X[]): X => xs[Math.floor(r() * xs.length)]!;
  const chance = (p: number) => r() < p;
  // What the readers of this run look for.
  const sees = { subscriptions: chance(0.6), givenBack: chance(0.7), discounts: chance(0.7), credit: chance(0.7) };
  const tried = chance(0.95) ? true : UNSEEN;
  const says: { usage: SourceSays; invoices: SourceSays } = {
    usage: { tried, subscriptions: sees.subscriptions || UNSEEN, ...COUNT_ONLY },
    invoices: { tried, subscriptions: UNSEEN, givenBack: sees.givenBack || UNSEEN, discounts: sees.discounts || UNSEEN, credit: sees.credit || UNSEEN },
  };
  // The provider counts in another unit, priced to match: 1 for every 10 units of the records, or 10 for every 1.
  const tens = chance(0.08) ? pick([10, 0.1]) : 1;
  // Its count and its invoices may each be in a unit of its own (a Stripe price that divides the quantity).
  const countTens = chance(0.3) ? 1 : tens;
  const lineTens = countTens === tens && chance(0.3) ? 1 : tens;
  const input: AssuranceInput = {
    period, plan: { name: PLANS[0]!.name, model: PLANS[0]!.model }, customerPlans: {}, aggregation: 'sum', usage: [], detectedAt: '2026-02-10T00:00:00Z',
    says, invoices: [], providerTotals: {}, customerTerms: {}, creditBalances: {}, providerSubscribedFor: {}, invoicesHeldBack: {},
  };
  // Run while the month goes on: nothing is invoiced yet, and what is counted will be.
  const open = chance(0.1);
  if (open) input.detectedAt = '2026-01-25T00:00:00Z';
  const log: RecordedEvent[] = [];
  // (Drawn apart, so that what happened since changes nothing of the month itself.)
  const after = rng(seed * 97 + 13);
  const customers = Array.from({ length: pick([1, 2, 3]) }, (_, i): Customer => {
    const id = `c${i}`;
    const p = pick(PLANS);
    input.customerPlans![id] = { name: p.name, model: p.model };
    const each = pick([20, 50, 70]);
    const trialUntil = chance(0.12) ? 15 : null;
    const events = [5, 10, 20].map((d, n) => ({ id: `${id}_${n}`, customer: id, quantity: String(each), timestamp: day(d), d }));
    for (const { d: _d, ...e } of events) input.usage.push(e);
    const used = 3 * each;
    const inTrial = trialUntil === null ? 0 : sum(events.map((e) => (e.d < trialUntil ? each : 0)));
    // What the provider counted: all of it, or an event too few or too many, or something else.
    const counted = Math.max(0, used + (chance(0.45) ? 0 : pick([-each, each, -10, 10, -2 * each])));
    // Billed: what was counted since the trial ended; or the invoice went its own way.
    const billed = Math.max(0, counted - inTrial + (chance(0.75) ? 0 : pick([-each, each, 10, -10])));

    const discount = chance(0.15) ? 0.2 : 0;
    const balance = chance(0.15) ? pick([300, 5000]) : 0;
    const wrongPrice = allow.priced && chance(0.12) ? pick([1.2, 0.5, 0]) : 1;
    const feeLeftOut = allow.priced && p.fee > 0 && chance(0.1);
    const kind = open || chance(0.1) ? 'none' : chance(0.08) ? 'draft' : chance(0.06) ? 'held back' : 'paid';

    // The invoice as the provider made it. A discount that was agreed may have been left off it, and credit not used.
    const charge = Math.round(p.usage(billed) * wrongPrice);
    const fee = feeLeftOut ? 0 : p.fee;
    const topUp = Math.max(0, p.minimum - fee - charge);
    const gaveDiscount = discount > 0 && chance(0.8);
    const off = gaveDiscount ? Math.round((charge + fee + topUp) * discount) : 0;
    const usedCredit = balance > 0 && chance(0.8) ? Math.min(balance, charge + fee + topUp - off) : 0;
    const total = charge + fee + topUp - off - usedCredit;
    const back = kind === 'paid' && chance(0.15) ? Math.round(total * pick([1, 0.5, 0.1])) : 0;
    const how = pick(['note', 'refund'] as const);

    const lines: NormalizedInvoiceLine[] = [
      { id: 'u', kind: 'usage', amountMinor: charge, ...(chance(0.85) ? { quantity: String(billed / lineTens) } : {}) },
      ...(fee ? [{ id: 'f', kind: 'base_fee' as const, amountMinor: fee }] : []), ...(topUp ? [{ id: 'm', kind: 'minimum' as const, amountMinor: topUp }] : []),
      ...(off && sees.discounts ? [{ id: 'd', kind: 'discount' as const, amountMinor: -off }] : []), ...(usedCredit && sees.credit ? [{ id: 'c', kind: 'credit' as const, amountMinor: -usedCredit }] : []),
    ];
    if (trialUntil !== null) for (const l of lines) l.period = { start: day(trialUntil), end: END };
    const invoice: NormalizedInvoice | null = kind === 'none' ? null : {
      id: `in_${id}`, customer: id, period, currency: 'usd', status: kind === 'draft' ? 'draft' : 'paid', source: 'invoices', lines, totalMinor: sum(lines.map((l) => l.amountMinor)),
      ...(sees.givenBack && how === 'note' && back ? { creditNotesMinor: back } : {}), ...(sees.givenBack && how === 'refund' && back ? { refundedMinor: back } : {}),
    };
    // Charged twice: the same invoice again under another number. Or on two invoices, each for half of it.
    const twice = kind === 'paid' && chance(0.06);
    const halves = kind === 'paid' && !twice && charge % 2 === 0 && chance(0.08);
    if (invoice && halves) {
      const u = lines[0]!;
      const half = { ...u, amountMinor: charge / 2, ...(u.quantity === undefined ? {} : { quantity: String(Number(u.quantity) / 2) }) };
      invoice.lines = [half, ...lines.slice(1)];
      invoice.totalMinor -= charge / 2;
      input.invoices!.push(invoice, { ...invoice, id: `in_${id}_b`, lines: [{ ...half, id: 'u2' }], totalMinor: charge / 2, ...(invoice.creditNotesMinor === undefined ? {} : { creditNotesMinor: 0 }), ...(invoice.refundedMinor === undefined ? {} : { refundedMinor: 0 }) });
    } else if (invoice && kind !== 'held back') input.invoices!.push(invoice);
    if (twice) input.invoices!.push({ ...structuredClone(invoice!), id: `in_${id}_again`, ...(invoice!.creditNotesMinor === undefined ? {} : { creditNotesMinor: 0 }), ...(invoice!.refundedMinor === undefined ? {} : { refundedMinor: 0 }) });
    if (kind === 'held back') input.invoicesHeldBack![id] = 'in_x could not be read';
    if (discount && (!gaveDiscount || chance(0.5))) input.customerTerms![id] = { discountPercent: String(discount * 100) };
    if (balance && (!usedCredit || chance(0.5))) input.creditBalances![id] = { balance: String(balance / 100) };
    if (trialUntil !== null && sees.subscriptions) input.providerSubscribedFor![id] = [{ start: day(trialUntil), end: END }];
    const read = chance(0.85);
    if (read) input.providerTotals![id] = String(counted / countTens);

    for (const e of events) {
      if (chance(0.08)) continue; // the log misses a send
      const send = { id: e.id, customer: id, eventName: 'api', quantity: String((chance(0.08) ? each + 10 : each) / countTens), timestamp: e.timestamp };
      log.push({ ...send, receivedAt: e.timestamp });
      if (chance(0.08)) log.push({ ...send, receivedAt: day(e.d + 3) });
    }

    // A fee that is on no invoice is compared with nothing: it may be billed in advance, on one of its own. The report has
    // to say so, and what the rest of the bill owes is worked out without it.
    const right = Math.round(gross(p, used - inTrial, invoice ? fee : p.fee) * (1 - discount));
    const due = Math.max(0, right - balance);
    const times = twice ? 2 : 1;
    const willPay = Math.max(0, Math.round(gross(p, counted - inTrial) * (1 - discount)) - balance);
    const paid = open ? willPay : invoice ? total * times - back : 0;
    const byCredit = open ? Math.round(gross(p, counted - inTrial) * (1 - discount)) - willPay : invoice ? usedCredit * times : 0;
    const story = `${id} on "${p.name}": ${used} used${inTrial ? ` (${inTrial} in a trial)` : ''}, ${read ? counted : 'no count read'} counted, ${invoice ? `${billed} billed for ${charge}${fee ? ` + fee ${fee}` : ''}${topUp ? ` + minimum ${topUp}` : ''}${off ? ` - discount ${off}` : ''}${usedCredit ? ` - credit ${usedCredit}` : ''} (${kind}${twice ? ', twice' : halves ? ', in two halves' : ''})` : open ? `no invoice yet, ${counted - inTrial} to bill` : 'no invoice'}${back ? `, ${back} given back by ${how}` : ''}; due ${due}, paid ${paid}`;
    // Twice, and both stand as two charges (engine/repeats.ts, and `fits` in engine/invoices.ts): the invoice bills
    // usage and nothing that is due once, and the two together bill no more than was used: in units, or where the line
    // shows none, in what they charge against the plan's price. Found by the seeds of 20 December 2026 (20267987, with
    // no units on a line and half the price, twice; 20283511, a flat price and a discount on each): until then this
    // expected such a pair to be listed as a duplicate.
    const most = Math.max(used, counted);
    const twoCharges = twice && fee === 0 && topUp === 0 && (lines[0]!.quantity !== undefined ? billed > 0 && 2 * billed <= most : charge !== 0 && most > 0 && 2 * charge <= p.usage(most));
    const made: Customer = { id, plan: p, feeLeftOut: feeLeftOut && input.invoices!.includes(invoice!), used, trialUntil, inTrial, counted: read ? counted : null, billed: invoice ? billed : null, invoice, heldBack: kind === 'held back', owed: Math.max(0, due - paid), owedBack: Math.max(0, paid + byCredit - right), // (Under a minimum, a fee that is on no invoice may count towards it or not.)
      listed: invoice && kind === 'paid' && read && tens === 1 && trialUntil === null && !(feeLeftOut && p.minimum)
        // Units on two invoices may be priced together or each from the first tier: either will do.
        && !((halves || (twice && 2 * billed <= Math.max(used, counted)) || twoCharges) && !p.name.startsWith('flat'))
        // The second of two that both stand is a charge like the first, before its discount. One set aside as a
        // duplicate is listed at its total, which is after the discount where discounts are read.
        ? gross(p, used, fee) - (charge + fee + topUp) - (twice ? charge + fee + topUp - (sees.discounts && !twoCharges ? off : 0) : 0) : null, story, since: null };
    if (kind !== 'paid') return made;
    const ours = input.invoices!.filter((x) => x.customer === id);
    // Stripe: a credit note is read where there is one, and that there is none says nothing (a balance credit, a dispute).
    if (!sees.givenBack && how === 'note' && back && after() < 0.5) ours[0]!.creditNotesMinor = back;
    if (after() < 0.05) {
      // Sold in euros, at a price of its own: what their usage is worth in dollars is in no plan.
      for (const x of ours) Object.assign(x, { currency: 'eur', lines: x.lines.map((l) => ({ ...l, amountMinor: Math.round(l.amountMinor * 0.9) })) });
      for (const x of ours) x.totalMinor = sum(x.lines.map((l) => l.amountMinor));
      return { ...made, owed: 0, owedBack: 0, listed: null, feeLeftOut: false, since: 'euros', story: `${story}; in euros` };
    }
    if (made.owed > 0 && discount === 0 && (back === 0 || sees.givenBack) && after() < 0.3) {
      // Somebody saw it, and billed what they lacked: on February's invoice, on one of its own, or on the same one. (With a
      // discount, or with what was given back unseen, they billed another amount than what is found. Such a charge is named
      // beside the finding, and no more: gitlab-only/reviews/known-issues.md.)
      const x: NormalizedInvoiceLine = { id: 'by_hand', kind: 'other', ...(after() < 0.3 ? {} : { origin: 'one_off' as const }), amountMinor: made.owed, description: 'usage of January' };
      const feb = { start: END, end: '2026-03-01T00:00:00Z' };
      const on = Math.floor(after() * 3);
      const half = Math.floor(made.owed / 2);
      // Not on the same invoice where that one came twice: the added line stops the two being the same, line for line,
      // so both are read as charges and the hand charge is another amount than what is then found (the same known
      // issue; found by seed 20327072 on 20 December 2026, which no pipeline's cases held). Such a month stays as it
      // was made: charged twice, and owing.
      if (twice && on === 2) return made;
      if (on === 0) input.invoices!.push({ id: `in_${id}_feb`, customer: id, period: feb, currency: 'usd', status: 'paid', source: 'invoices', totalMinor: 500 + made.owed, lines: [{ id: 'u', kind: 'usage', quantity: '50', amountMinor: 500 }, x] });
      else if (on === 1) input.invoices!.push({ id: `in_${id}_hand`, customer: id, period: { start: day(31), end: day(31) }, currency: 'usd', status: 'paid', source: 'invoices', totalMinor: made.owed, lines: half ? [{ ...x, amountMinor: half }, { ...x, id: 'by_hand_2', amountMinor: made.owed - half }] : [x] });
      else { ours[0]!.lines = [...ours[0]!.lines, x]; ours[0]!.totalMinor += made.owed; }
      return { ...made, owed: 0, listed: null, since: 'billed by hand', story: `${story}; ${made.owed} billed by hand since (${['on February\'s', 'on its own', 'on the same one'][on]})` };
    }
    return made;
  });
  if (chance(0.5)) {
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { p: PLANS[0]!.model } });
    Object.assign(input, { submitted: submittedFromRecording(file, log, period, 'sent.jsonl'), rules: { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: chance(0.5) ? 'counted_not_billed' : undefined } });
  }
  for (const k of ['customerTerms', 'creditBalances', 'providerSubscribedFor', 'invoicesHeldBack', 'providerTotals'] as const) if (Object.keys(input[k]!).length === 0) delete input[k];
  return { input, customers, sees, unit: tens === 1 ? '' : `, ${lineTens} units of the records are one on the invoices and ${countTens} one in the count` };
}

const money = (r: AssuranceReport, c: string, confidence: string[], sign: 1 | -1) => sum(r.discrepancies.filter((d) => d.customer === c && confidence.includes(d.confidence)).map((d) => Math.max(0, sign * (d.impact.amountMinor ?? 0))));
const told = (r: AssuranceReport, c: string) => r.discrepancies.filter((d) => d.customer === c).map((d) => `${d.confidence}/${d.cause}/${d.impact.amountMinor}`).join(' ');

describe('made-up months', () => {
  it('confirm no more than a customer owes, or is owed: 20,000 of them', () => {
    const wrong: string[] = [];
    const confirmed: Record<string, number> = {};
    let named = 0, euros = 0;
    for (const seed of seeds(20_000)) {
      const m = month(seed, { priced: true });
      const r = reconcileRevenue(m.input);
      for (const c of m.customers) {
        const [under, over] = [money(r, c.id, ['confirmed'], 1), money(r, c.id, ['confirmed'], -1)];
        // Too much on one part of a bill and too little on another are two amounts, and both may be confirmed: together
        // they are at most what is owed. (One minor unit a line is rounding.)
        const right = under - over <= c.owed + 1 && over - under <= c.owedBack + 1;
        if (!right) wrong.push(`seed ${seed}, sees ${JSON.stringify(m.sees)}${m.unit}: ${c.story} → ${told(r, c.id)}`);
        if (c.feeLeftOut && !r.notChecked.some((x) => x.startsWith('The base fee of') && x.includes(c.id))) wrong.push(`seed ${seed}: ${c.story}: nothing says that no fee was found`);
        const found = r.discrepancies.filter((d) => d.customer === c.id);
        if (c.since === 'billed by hand' && found.some((d) => d.evidence.some((e) => e.kind === 'charge_since'))) named++;
        if (c.since === 'euros') {
          euros++;
          if (found.some((d) => d.impact.amountMinor !== null && d.impact.amountMinor !== 0)) wrong.push(`seed ${seed}: ${c.story}: an amount in dollars → ${told(r, c.id)}`);
        }
        for (const d of found) if (d.confidence === 'confirmed') confirmed[d.cause] = (confirmed[d.cause] ?? 0) + 1;
      }
    }
    expect(wrong.slice(0, 8), `${wrong.length} wrong (${again})`).toEqual([]);
    // It is right by confirming what is proven, not by confirming nothing.
    for (const [cause, n] of Object.entries({ invoice_quantity: 300, provider_shortfall: 300, usage_price: 150, wrong_quantity: 40, never_sent: 30, resent_after_window: 15 })) expect(confirmed[cause], cause).toBeGreaterThan(n);
    expect([named > 1000, euros > 500], `${named} named, ${euros} in euros`).toEqual([true, true]);
  }, longer(900_000));

  it('list no money twice: what is found for a customer adds up to what their records cost less what they were charged', () => {
    const wrong: string[] = [];
    let compared = 0;
    for (const seed of seeds(20_000)) {
      const m = month(seed, { priced: true });
      const r = reconcileRevenue(m.input);
      for (const c of m.customers) {
        // Where the report says that three totals disagree, or could not tell, it lists what it can and says the rest.
        const of = r.discrepancies.filter((d) => d.customer === c.id && !['credit_note', 'wrong_discount', 'credit_not_applied', 'credit_held_back', 'credit_overapplied'].includes(d.cause));
        if (c.listed === null || m.input.submitted || of.some((d) => d.confidence === 'investigate')) continue;
        compared++;
        const net = sum(of.map((d) => d.impact.amountMinor ?? 0));
        // To the minor unit: these plans price whole units in whole minor units, so no line is rounded and nothing
        // is owed to rounding. (Two minor units were allowed until 2026-12-19; none of the 7,073 compared used one.)
        if (net !== c.listed) wrong.push(`seed ${seed}: ${c.story}; listed ${net}, not ${c.listed} → ${told(r, c.id)}`);
      }
    }
    expect(wrong.slice(0, 12), `${wrong.length} wrong of ${compared} (${again})`).toEqual([]);
    expect(compared).toBeGreaterThan(5_000);
  }, longer(900_000));

  it('read twice are one report, and reading one writes nothing into what was given: 2,000 of them', () => {
    const frozen = <X>(x: X): X => { if (x !== null && typeof x === 'object' && !Object.isFrozen(x)) { Object.freeze(x); for (const v of Object.values(x)) frozen(v); } return x; };
    // What a report holds that is a time of the run, and nothing else: left out when two runs at different times are compared.
    const timeless = (r: AssuranceReport) => JSON.stringify(r, (k, v: unknown) => (k === 'detectedAt' || k === 'generatedAt' ? undefined : v));
    const wrong: string[] = [];
    for (const seed of seeds(2_000)) {
      const m = month(seed, { priced: true });
      const given = JSON.stringify(m.input);
      try {
        // A run that writes into its input fails here: the input cannot be written to.
        const first = reconcileRevenue(frozen(m.input));
        const second = reconcileRevenue(m.input);
        if (JSON.stringify(m.input) !== given) wrong.push(`seed ${seed}: the input is not what was given`);
        if (JSON.stringify(second) !== JSON.stringify(first)) wrong.push(`seed ${seed}: the second run's report is another`);
        const later = reconcileRevenue({ ...m.input, detectedAt: new Date(Date.parse(m.input.detectedAt!) + 1000).toISOString() });
        if (timeless(later) !== timeless(first)) wrong.push(`seed ${seed}: a run a second later differs in more than its times`);
      } catch (e) {
        wrong.push(`seed ${seed}: ${(e as Error).message}`);
      }
    }
    expect(wrong.slice(0, 8), `${wrong.length} wrong (${again})`).toEqual([]);
  }, longer(900_000));

  it('priced by model confirm nothing, and list no money twice: 10,000 of them', () => {
    const wrong: string[] = [];
    let compared = 0;
    const [x, y] = [PLANS[0]!, PLANS[2]!];
    for (const seed of seeds(10_000)) {
      const r = rng(seed * 31);
      const pick = <X>(xs: X[]): X => xs[Math.floor(r() * xs.length)]!;
      const models = [{ id: 'x', plan: x }, { id: 'y', plan: y }].map((m) => {
        const used = pick([0, 60, 150, 210]);
        const counted = Math.max(0, used + pick([0, 0, 0, -20, 30]));
        const billed = Math.max(0, counted + pick([0, 0, 0, -30, 20]));
        return { ...m, used, counted, billed, charge: Math.round(m.plan.usage(billed) * pick([1, 1, 1, 1, 1.2])) };
      });
      const fee = pick([0, 500]);
      const off = r() < 0.2 ? Math.round((fee + sum(models.map((m) => m.charge))) * 0.2) : 0;
      const twice = r() < 0.15 && models.every((m) => 2 * m.billed > m.used && m.billed > 0);
      const lines: NormalizedInvoiceLine[] = [
        ...models.filter((m) => m.billed > 0).map((m) => ({ id: m.id, kind: 'usage' as const, quantity: String(m.billed), amountMinor: m.charge, dimension: m.id })),
        ...(fee ? [{ id: 'f', kind: 'base_fee' as const, amountMinor: fee }] : []), ...(off ? [{ id: 'd', kind: 'discount' as const, amountMinor: -off }] : []),
      ];
      const totalMinor = sum(lines.map((l) => l.amountMinor));
      const invoice = (id: string): NormalizedInvoice => ({ id, customer: 'a', period, currency: 'usd', status: 'paid', source: 'invoices', totalMinor, creditNotesMinor: 0, lines });
      const all: SourceSays = { tried: true, subscriptions: true, givenBack: true, discounts: true, credit: true };
      const report = reconcileRevenueByDimension({
        period, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', says: { usage: all, invoices: all }, oneMeter: true,
        dimension: { key: 'model', plans: Object.fromEntries(models.map((m) => [m.id, { name: 'p', model: { ...m.plan.model, ...(fee ? { baseFee: '5' } : {}) } }])) },
        usage: models.filter((m) => m.used > 0).map((m) => ({ id: `e_${m.id}`, customer: 'a', quantity: String(m.used), timestamp: day(10), fields: { model: m.id } })),
        providerTotals: Object.fromEntries(models.map((m) => [m.id, { a: String(m.counted) }])),
        invoices: [invoice('in_1'), ...(twice ? [invoice('in_2')] : [])],
      });
      const story = `seed ${seed}: ${models.map((m) => `${m.id} ${m.used} used, ${m.counted} counted, ${m.billed} billed for ${m.charge}`).join('; ')}${fee ? ' + fee 500' : ''}${off ? ` - discount ${off}` : ''}${twice ? ', twice' : ''} → ${told(report, 'a')}`;
      if (report.discrepancies.some((d) => d.confidence === 'confirmed')) wrong.push(`confirmed: ${story}`);
      const of = report.discrepancies.filter((d) => d.cause !== 'wrong_discount');
      if (of.some((d) => d.confidence === 'investigate')) continue;
      compared++;
      const right = sum(models.map((m) => m.plan.usage(m.used) - m.charge)) - (twice ? totalMinor : 0);
      const net = sum(of.map((d) => d.impact.amountMinor ?? 0));
      if (Math.abs(net - right) > 2) wrong.push(`listed ${net}, not ${right}: ${story}`);
    }
    expect(wrong.slice(0, 12), `${wrong.length} wrong of ${compared} (${again})`).toEqual([]);
    expect(compared).toBeGreaterThan(5_000);
  }, longer(900_000));
});
