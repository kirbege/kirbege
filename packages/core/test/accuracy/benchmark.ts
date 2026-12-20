/**
 * The accuracy benchmark: generated billing months with known faults planted in them, and how well Kirbege's
 * findings match what was planted.
 *
 * Each month starts consistent end to end (every event in the ledger was sent, counted and invoiced at the plan's
 * price) and then gets 0 to 3 faults, each on its own customer. A fault states up front what a correct report must
 * say: which customer, which direction, how much, and which causes count as naming it correctly. Those expectations
 * come from the fault's definition, never from what the engine outputs. Where they disagree, the benchmark reports
 * it as a miss or a false positive.
 *
 * Scored:
 *   recall      planted faults found (right customer, direction and cause) / planted faults
 *   precision   findings that match a planted fault / all findings
 *   amount      for found faults: |reported - planted| summed, against the planted total
 *   confidence  how many found faults were confirmed, and how many findings that match nothing were confirmed
 *   over-billing  confirmed over-billing findings that nothing planted, or that a trap planted: the number a claim
 *                 about over-billing rests on. A false one means crediting a customer money they owed.
 *
 * Three kinds of planted thing: faults (a correct report names them), decoys (a correct report says nothing) and
 * traps (the data looks like over-billing and nothing in it can show that it is not: a correct report may say so
 * as potential or to investigate, and must never confirm it).
 *
 * Seeded (mulberry32), so every run gives the same numbers and a failure can be replayed.
 */
import { COUNT_ONLY, reconcileRevenue, type AppUsageRecord, type AssuranceInput, type AssuranceReport, type Discrepancy, type NormalizedInvoice, type SubmittedEvent } from '../../src/index.js';

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const PERIOD = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
/**
 * Two plans. The expected amounts come from `oracle`, a deliberately plain calculation written here, never from the
 * engine's pricing code: if both were wrong the same way, the benchmark would not see it.
 */
type OracleLine = { kind: 'usage' | 'base_fee' | 'minimum'; amountMinor: number };
const usageOnly = (f: (units: number) => number) => (units: number): OracleLine[] => [{ kind: 'usage', amountMinor: f(units) }];
interface Plan { label: string; currency: string; model: Record<string, unknown>; lines: (units: number) => OracleLine[] }
export const PRICING = {
  flat: {
    label: '0.10 USD per unit',
    currency: 'usd',
    model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } },
    lines: usageOnly((units) => units * 10),
  },
  tiered: {
    label: '200 units included, then 0.10 USD up to 1,000 units and 0.05 USD above (graduated)',
    currency: 'usd',
    model: { currency: 'usd', includedUnits: '200', usage: { type: 'graduated' as const, tiers: [{ upTo: '1000', unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } },
    lines: usageOnly((units) => { const billable = Math.max(0, units - 200); return Math.min(billable, 1000) * 10 + Math.max(0, billable - 1000) * 5; }),
  },
  minimum: {
    label: '20 USD base fee plus 0.10 USD per unit, with a 150 USD minimum charge',
    currency: 'usd',
    model: { currency: 'usd', baseFee: '20', minimumCharge: '150', usage: { type: 'per_unit' as const, unitPrice: '0.10' } },
    // The provider recomputes the minimum true-up on every invoice: below 150 USD, a line brings the total up to it.
    lines: (units: number): OracleLine[] => {
      const usage = units * 10;
      const top = Math.max(0, 15000 - 2000 - usage);
      return [{ kind: 'base_fee', amountMinor: 2000 }, { kind: 'usage', amountMinor: usage }, ...(top > 0 ? [{ kind: 'minimum' as const, amountMinor: top }] : [])];
    },
  },
  jpy: {
    label: '300 JPY per started package of 100 units (JPY has no minor unit)',
    currency: 'jpy',
    model: { currency: 'jpy', minorUnitDigits: 0, usage: { type: 'package' as const, packageSize: '100', packagePrice: '300', round: 'up' as const } },
    lines: usageOnly((units) => Math.ceil(units / 100) * 300),
  },
} satisfies Record<string, Plan>;
export type Pricing = keyof typeof PRICING;
/** What the plan charges for `units`, in minor units: the sum of its lines. */
export const oracle = (p: Pricing, units: number) => PRICING[p].lines(units).reduce((t, l) => t + l.amountMinor, 0);
const RULES = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
const NOW = '2026-03-03T00:00:00Z'; // after the close: nothing is still on its way
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export interface Month {
  ledger: AppUsageRecord[];
  sent: SubmittedEvent[];
  counted: Record<string, number>;
  /** Per customer: quantity on the invoice, how much less than the plan's price its usage line charges, and the prepaid credit it applies; absent = no invoice. */
  invoiced: Record<string, Invoiced>;
  /** Prepaid credit balances at the start of the period, in minor units. */
  credits: Record<string, number>;
  /** Customers whose invoice was issued a second time, line for line. */
  invoicedTwice: Set<string>;
  pricing: Pricing;
  /** The provider counts events that arrive after the invoice is finalized, and bills them on none (Stripe). */
  lateCounted?: boolean;
}
interface Invoiced {
  quantity: number; cutMinor: number; creditMinor: number;
  /** The invoice bills another period than the run's. */
  period?: { start: string; end: string };
  /** The day of the month the subscription began: its base fee is for the days from then. */
  joinedOn?: number;
}
const usageLine = (m: Month, i: Invoiced) => PRICING[m.pricing].lines(i.quantity).find((l) => l.kind === 'usage')!.amountMinor - i.cutMinor;
const invoiceAmount = (m: Month, i: Invoiced) => oracle(m.pricing, i.quantity) - i.cutMinor - i.creditMinor;

/** amountMinor is the size of the effect, always positive; the direction says which way. */
export interface Expected {
  customer: string; direction: 'under_billed' | 'over_billed'; amountMinor: number; causes: string[];
  /** Planted on several events: every finding of the cause for the customer is taken, and their amounts added up. */
  events?: number;
}

/**
 * Without a send log nothing shows where between your app and the provider usage was lost or added, so the honest
 * cause for a fault upstream of the provider is the generic one: the provider counted less (or more) than your
 * records. Naming the precise cause is only expected when the send log is there.
 */
const UPSTREAM: FaultKind[] = ['never_sent', 'retry_new_identifier', 'wrong_quantity', 'wrong_customer', 'not_in_ledger', 'late_dropped', 'resent_same_identifier', 'billed_non_billable', 'quantity_too_high', 'billed_period_late', 'batch_resent'];
export function expectedCauses(kind: FaultKind, x: Expected, ev: EvidenceSet): string[] {
  // Without the send log, only the invoice's own quantity against the count shows it.
  if (kind === 'late_counted' && !EVIDENCE[ev].sent) return ['invoice_quantity'];
  if (EVIDENCE[ev].sent || !UPSTREAM.includes(kind)) return x.causes;
  // Usage marked not billable that was billed leaves an excess of its own size, which the totals name as such. With
  // another fault on the same customer the sizes no longer match, and the generic cause is the honest one.
  if (kind === 'billed_non_billable') return ['non_billable_counted', 'provider_excess'];
  return x.direction === 'under_billed' ? ['provider_shortfall'] : ['provider_excess'];
}
export interface Planted { kind: FaultKind; description: string; expected: Expected[]; customer?: string }

export const FAULTS = [
  'never_sent', 'retry_new_identifier', 'wrong_quantity', 'wrong_customer', 'provider_shortfall', 'invoice_quantity', 'usage_price', 'missing_invoice', 'not_in_ledger',
  'late_dropped', 'credit_not_applied',
  // Over-billing.
  'resent_same_identifier', 'billed_non_billable', 'quantity_too_high', 'provider_excess', 'invoice_quantity_high', 'price_too_high', 'second_invoice',
  // Decoys: things that look like faults and are not. A correct report says nothing about them.
  'provider_dedup', 'late_in_grace', 'credit_applied', 'duplicate_cancelled',
  // Traps: they look like over-billing in the data and are not. A correct report never confirms them.
  'second_sender', 'billed_period_late',
  // Planted by a track of its own, never drawn at random.
  'batch_resent',
  // The look-alikes track: a fault the provider's rules hide, decoys put right at the provider, and a trap.
  'late_counted', 'repeat_corrected', 'quantity_corrected', 'fee_prorated', 'other_period_invoice',
] as const;
export const DECOYS: FaultKind[] = ['provider_dedup', 'late_in_grace', 'credit_applied', 'duplicate_cancelled', 'repeat_corrected', 'quantity_corrected', 'fee_prorated'];
export const TRAPS: FaultKind[] = ['second_sender', 'billed_period_late', 'other_period_invoice'];
/** What the separate track draws from. */
const DRAWN = (kind: FaultKind) => kind !== 'batch_resent' && !LOOKALIKES.includes(kind);
const LOOKALIKES: FaultKind[] = ['late_counted', 'repeat_corrected', 'quantity_corrected', 'fee_prorated', 'other_period_invoice'];
/** What the look-alikes track draws from: those, and the real faults they resemble. */
const LOOKALIKE_TRACK: FaultKind[] = [...LOOKALIKES, 'resent_same_identifier', 'wrong_quantity', 'quantity_too_high', 'invoice_quantity_high', 'invoice_quantity'];
export type FaultKind = (typeof FAULTS)[number];

export const FAULT_LABEL: Record<FaultKind, string> = {
  never_sent: 'Event never sent to the provider',
  retry_new_identifier: 'Retry sent with a new identifier (billed twice)',
  wrong_quantity: 'Sent with a smaller quantity than recorded',
  wrong_customer: 'Sent under another customer',
  provider_shortfall: 'Provider counted less than it received',
  invoice_quantity: 'Invoice billed less than the provider counted',
  usage_price: 'Invoice charged the wrong price for the right quantity',
  missing_invoice: 'Customer with usage got no invoice',
  not_in_ledger: 'Usage billed that your records do not have',
  late_dropped: 'Event reached the provider after its window and was not counted',
  credit_not_applied: 'Invoice did not apply the customer\'s prepaid credit',
  resent_same_identifier: 'Sent again under the same identifier after the provider\'s window (billed twice)',
  billed_non_billable: 'Usage your records mark as not billable was sent and billed',
  quantity_too_high: 'Sent with a larger quantity than recorded',
  provider_excess: 'Provider counted more than it received',
  invoice_quantity_high: 'Invoice billed more than the provider counted',
  price_too_high: 'Invoice charged more than the plan for the right quantity',
  second_invoice: 'The period\'s invoice was issued twice',
  batch_resent: 'A batch sent again for most customers, under the same identifiers',
  late_counted: 'Event counted after the invoice was finalized, and billed on none',
  repeat_corrected: 'Decoy: an event counted twice, taken back by a negative send',
  quantity_corrected: 'Decoy: an event sent with the wrong quantity, put right at the provider since',
  fee_prorated: 'Decoy: a base fee charged for the days the customer was subscribed',
  other_period_invoice: 'Trap: the invoice bills the 15th to the 15th, and the run reads the calendar month',
  duplicate_cancelled: 'Decoy: a retry with a new identifier, cancelled at the provider before the invoice',
  second_sender: 'Trap: the provider counted usage from a second sender your export does not hold',
  billed_period_late: 'Trap: usage from the end of the period before, sent and billed in this one',
  provider_dedup: 'Decoy: retry with the same identifier, which the provider dropped as a duplicate',
  late_in_grace: 'Decoy: event near the period end that arrived after it, inside the provider\'s grace period',
  credit_applied: 'Decoy: prepaid credit applied correctly',
};

/** A consistent month: 2 to 6 customers, 3 to 8 events each. */
export function month(r: () => number, seed: number, pricing: Pricing = 'flat'): Month {
  const customers = Array.from({ length: 2 + Math.floor(r() * 5) }, (_, i) => `cus_${seed}_${i}`);
  const start = Date.parse(PERIOD.start);
  const span = Date.parse(PERIOD.end) - start - 3_600_000;
  const ledger: AppUsageRecord[] = [];
  const sent: SubmittedEvent[] = [];
  for (const customer of customers) {
    const n = 3 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const t = start + Math.floor((r() * span) / 1000) * 1000;
      const quantity = String(5 + Math.floor(r() * 500));
      const id = `evt_${customer}_${i}`;
      ledger.push({ id, customer, quantity, timestamp: iso(t) });
      sent.push({ id, customer, quantity, timestamp: iso(t), receivedAt: iso(t + 1000 + Math.floor(r() * 5000)), status: 'counted', message: 'counted' });
    }
  }
  sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
  const counted: Record<string, number> = {};
  for (const e of ledger) counted[e.customer] = (counted[e.customer] ?? 0) + Number(e.quantity);
  const invoiced = Object.fromEntries(Object.entries(counted).map(([c, q]) => [c, { quantity: q, cutMinor: 0, creditMinor: 0 }]));
  return { ledger, sent, counted, invoiced, credits: {}, invoicedTwice: new Set(), pricing };
}

const pick = <T>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)]!;

/**
 * Plants one fault on `customer` (and, for wrong_customer, on `other`). Events picked are never the last one the send
 * log holds, so the log's own end is not in question (that case has its own invariant tests).
 */
export function plant(m: Month, kind: FaultKind, customer: string, other: string, r: () => number): Planted | null {
  const lastSent = m.sent.at(-1)!.id;
  const own = m.sent.filter((e) => e.customer === customer && e.id !== lastSent);
  const e = own.length ? pick(r, own) : m.sent.find((x) => x.customer === customer)!;
  const q = Number(e.quantity);
  const price = (units: number) => oracle(m.pricing, units);
  /** Moves a customer's counted (and invoiced) usage by -n; returns how much the bill moved, at the plan's price. */
  const less = (c: string, n: number) => {
    const before = m.counted[c] ?? 0;
    m.counted[c] = before - n;
    const i = m.invoiced[c];
    if (i) i.quantity -= n;
    return Math.abs(price(before) - price(before - n));
  };
  const more = (c: string, n: number) => less(c, -n);
  switch (kind) {
    case 'never_sent': {
      m.sent = m.sent.filter((x) => x !== e);
      const amountMinor = less(customer, q);
      return { kind, description: `${e.id} (${q} units) was not sent`, expected: [{ customer, direction: 'under_billed', amountMinor, causes: ['never_sent'] }] };
    }
    case 'retry_new_identifier': {
      const at = Date.parse(e.receivedAt!) + 30_000;
      m.sent.push({ ...e, id: `retry_${e.id}`, receivedAt: iso(at) });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = more(customer, q);
      return { kind, description: `${e.id} was sent again as retry_${e.id}`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['retry_new_identifier', 'not_in_ledger'] }] };
    }
    case 'wrong_quantity': {
      const k = 1 + Math.floor(r() * (q - 1));
      e.quantity = String(q - k);
      const amountMinor = less(customer, k);
      return { kind, description: `${e.id} was sent with ${q - k} instead of ${q}`, expected: [{ customer, direction: 'under_billed', amountMinor, causes: ['wrong_quantity'] }] };
    }
    case 'wrong_customer': {
      e.customer = other;
      const under = less(customer, q);
      const over = more(other, q);
      return {
        kind, description: `${e.id} (${q} units) was sent under ${other}`,
        expected: [
          { customer, direction: 'under_billed', amountMinor: under, causes: ['wrong_customer'] },
          { customer: other, direction: 'over_billed', amountMinor: over, causes: ['wrong_customer'] },
        ],
      };
    }
    case 'provider_shortfall': {
      const k = 1 + Math.floor(r() * (m.counted[customer]! - 1));
      const amountMinor = less(customer, k);
      return { kind, description: `the provider counted ${k} fewer units than it received`, expected: [{ customer, direction: 'under_billed', amountMinor, causes: ['provider_shortfall', 'unexplained'] }] };
    }
    case 'invoice_quantity': {
      const i = m.invoiced[customer]!;
      const k = 1 + Math.floor(r() * (i.quantity - 1));
      const amountMinor = price(i.quantity) - price(i.quantity - k);
      i.quantity -= k;
      return { kind, description: `the invoice billed ${k} fewer units than counted`, expected: [{ customer, direction: 'under_billed', amountMinor, causes: ['invoice_quantity'] }] };
    }
    case 'usage_price': {
      const i = m.invoiced[customer]!;
      if (usageLine(m, i) < 2) return null; // nothing to under-charge: not a fault
      const cut = 1 + Math.floor(r() * (usageLine(m, i) - 1));
      i.cutMinor += cut;
      return { kind, description: `the invoice charged ${cut} minor units less for the right quantity`, expected: [{ customer, direction: 'under_billed', amountMinor: cut, causes: ['usage_price'] }] };
    }
    case 'missing_invoice': {
      const i = m.invoiced[customer]!;
      delete m.invoiced[customer];
      return { kind, description: 'no invoice was issued', expected: [{ customer, direction: 'under_billed', amountMinor: invoiceAmount(m, i), causes: ['missing_invoice'] }] };
    }
    case 'not_in_ledger': {
      const k = 5 + Math.floor(r() * 300);
      const at = Date.parse(e.receivedAt!) + 60_000;
      // Its own timestamp: an event with another event's time and quantity is what a retry looks like, and no tool
      // could tell the two apart.
      m.sent.push({ id: `phantom_${customer}`, customer, quantity: String(k), timestamp: iso(Date.parse(e.timestamp) + 7_200_000 + 17_000), receivedAt: iso(at), status: 'counted', message: 'counted' });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = more(customer, k);
      return { kind, description: `phantom_${customer} (${k} units) was sent but is not in the ledger`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['not_in_ledger'] }] };
    }
    case 'late_dropped': {
      // Sent two days after the period closed: past the provider's window, so it counts in no period's total.
      const arrived = Date.parse(PERIOD.end) + 2 * 86_400_000 - 3_600_000;
      e.receivedAt = iso(arrived);
      e.status = 'late';
      e.message = 'arrived after the invoice was finalized';
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = less(customer, q);
      return { kind, description: `${e.id} (${q} units) arrived after the period closed and was not counted`, expected: [{ customer, direction: 'under_billed', amountMinor, causes: ['dropped:late'] }] };
    }
    case 'credit_not_applied': {
      const i = m.invoiced[customer]!;
      const usage = usageLine(m, i);
      if (usage < 1) return null;
      const balance = 1 + Math.floor(r() * usage * 1.5);
      m.credits[customer] = balance;
      // The invoice ignores the balance: the customer pays for usage their credit covered.
      return { kind, description: `${customer} had ${balance} of prepaid credit; the invoice applied none`, expected: [{ customer, direction: 'over_billed', amountMinor: Math.min(balance, usage), causes: ['credit_not_applied'] }] };
    }
    case 'resent_same_identifier': {
      // A replay two days later: past the provider's 24-hour memory of identifiers, so it counted the event again.
      m.sent.push({ ...e, receivedAt: iso(Date.parse(e.receivedAt!) + 2 * 86_400_000) });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = more(customer, q);
      return { kind, description: `${e.id} (${q} units) was sent again under the same identifier, and counted again`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['resent_after_window'] }] };
    }
    case 'billed_non_billable': {
      const k = 5 + Math.floor(r() * 300);
      const t = Date.parse(e.timestamp) + 3_600_000 + 13_000;
      const id = `free_${customer}`;
      m.ledger.push({ id, customer, quantity: String(k), timestamp: iso(t), billable: false });
      m.sent.push({ id, customer, quantity: String(k), timestamp: iso(t), receivedAt: iso(t + 2000), status: 'counted', message: 'counted' });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = more(customer, k);
      return { kind, description: `${id} (${k} units, not billable in your records) was sent and counted`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['billed_non_billable'] }] };
    }
    case 'quantity_too_high': {
      const k = 1 + Math.floor(r() * q);
      e.quantity = String(q + k);
      const amountMinor = more(customer, k);
      return { kind, description: `${e.id} was sent with ${q + k} instead of ${q}`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['wrong_quantity'] }] };
    }
    case 'provider_excess': {
      const k = 1 + Math.floor(r() * m.counted[customer]!);
      const amountMinor = more(customer, k);
      return { kind, description: `the provider counted ${k} more units than it received`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['provider_excess'] }] };
    }
    case 'second_sender': {
      // The same numbers as provider_excess: nothing in the data tells the two apart, which is why neither is confirmed.
      const k = 1 + Math.floor(r() * m.counted[customer]!);
      const amountMinor = more(customer, k);
      return { kind, description: `a second sender reported ${k} units your export does not hold`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['provider_excess'] }] };
    }
    case 'billed_period_late': {
      // Used twenty minutes before the period began; the first report of this period carried it, dated in this period.
      const k = 5 + Math.floor(r() * 300);
      const id = `prev_${customer}`;
      const sentAt = Date.parse(PERIOD.start) + 60_000;
      m.ledger.push({ id, customer, quantity: String(k), timestamp: iso(Date.parse(PERIOD.start) - 20 * 60_000) });
      m.sent.push({ id, customer, quantity: String(k), timestamp: iso(sentAt), receivedAt: iso(sentAt + 1000), status: 'counted', message: 'counted' });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = more(customer, k);
      return { kind, description: `${id} (${k} units) was used before the period and billed in it`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['billed_from_previous_period', 'period_head'] }] };
    }
    case 'invoice_quantity_high': {
      const i = m.invoiced[customer]!;
      const k = 1 + Math.floor(r() * Math.max(1, i.quantity));
      const amountMinor = price(i.quantity + k) - price(i.quantity);
      i.quantity += k;
      return { kind, description: `the invoice billed ${k} more units than counted`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['invoice_quantity'] }] };
    }
    case 'price_too_high': {
      const i = m.invoiced[customer]!;
      if (usageLine(m, i) < 1) return null; // no usage charge to raise: not this fault
      const add = 1 + Math.floor(r() * usageLine(m, i));
      i.cutMinor -= add;
      return { kind, description: `the invoice charged ${add} minor units more for the right quantity`, expected: [{ customer, direction: 'over_billed', amountMinor: add, causes: ['usage_price'] }] };
    }
    case 'second_invoice': {
      const i = m.invoiced[customer]!;
      m.invoicedTwice.add(customer);
      return { kind, description: 'the invoice was issued twice', expected: [{ customer, direction: 'over_billed', amountMinor: invoiceAmount(m, i), causes: ['duplicate_invoice'] }] };
    }
    case 'batch_resent': {
      // Some of the customer's events, sent again two days later under their own identifiers.
      const all = m.sent.filter((x) => x.customer === customer);
      const again = all.filter(() => r() < 0.5);
      if (again.length === 0) again.push(all[0]!);
      for (const x of again) m.sent.push({ ...x, receivedAt: iso(Date.parse(x.receivedAt!) + 2 * 86_400_000) });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const amountMinor = more(customer, again.reduce((t, x) => t + Number(x.quantity), 0));
      return { kind, description: `${again.length} of ${all.length} events were sent again and counted again`, expected: [{ customer, direction: 'over_billed', amountMinor, causes: ['resent_after_window'], events: again.length }] };
    }
    case 'late_counted': {
      // Sent two days after the period closed. The provider counts it by its timestamp; the invoice was final by then.
      e.receivedAt = iso(Date.parse(PERIOD.end) + 2 * 86_400_000 - 3_600_000);
      e.status = 'late';
      e.message = 'arrived after the invoice was finalized';
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      const i = m.invoiced[customer]!;
      const amountMinor = price(i.quantity) - price(i.quantity - q);
      i.quantity -= q;
      return { kind, description: `${e.id} (${q} units) was counted after the invoice was finalized`, expected: [{ customer, direction: 'under_billed', amountMinor, causes: ['late_not_invoiced'] }] };
    }
    case 'repeat_corrected': {
      const again = Date.parse(e.receivedAt!) + 2 * 86_400_000;
      m.sent.push({ ...e, receivedAt: iso(again) });
      m.sent.push({ id: `undo_${e.id}`, customer, quantity: String(-q), timestamp: iso(Date.parse(e.timestamp) + 11_000), receivedAt: iso(again + 3_600_000), status: 'counted', message: 'counted' });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      return { kind, description: `${e.id} (${q} units) was counted twice and taken back once`, expected: [] };
    }
    case 'quantity_corrected': {
      // The send log keeps what was sent; the provider's count and the invoice hold what is right.
      const sent = r() < 0.5 ? q - 1 - Math.floor(r() * (q - 1)) : q + 1 + Math.floor(r() * q);
      e.quantity = String(sent);
      return { kind, description: `${e.id} was sent with ${sent} instead of ${q}, and put right at the provider`, expected: [] };
    }
    case 'fee_prorated': {
      if (!PRICING[m.pricing].lines(0).some((l) => l.kind === 'base_fee')) return null; // the plan has no fee to prorate
      m.invoiced[customer]!.joinedOn = 2 + Math.floor(r() * 26);
      return { kind, description: `${customer} joined on day ${m.invoiced[customer]!.joinedOn} and paid the fee from then`, expected: [] };
    }
    case 'other_period_invoice': {
      const i = m.invoiced[customer]!;
      const was = i.quantity;
      i.quantity = Math.max(1, Math.floor(was * (0.3 + r() * 1.4)));
      i.period = { start: '2026-02-15T00:00:00Z', end: '2026-03-15T00:00:00Z' };
      const diff = price(was) - price(i.quantity);
      return { kind, description: `the invoice bills ${i.quantity} units from 15 February to 15 March`, expected: [{ customer, direction: diff < 0 ? 'over_billed' : 'under_billed', amountMinor: Math.abs(diff), causes: ['other_period_invoice'] }] };
    }
    case 'duplicate_cancelled': {
      // The send log holds both requests, each answered "accepted"; the second was cancelled at the provider inside
      // its window, so the provider's count and the invoice hold the event once.
      m.sent.push({ ...e, id: `retry_${e.id}`, receivedAt: iso(Date.parse(e.receivedAt!) + 30_000) });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      return { kind, description: `${e.id} was sent again as retry_${e.id}, and the retry was cancelled at the provider`, expected: [] };
    }
    case 'provider_dedup': {
      m.sent.push({ ...e, receivedAt: iso(Date.parse(e.receivedAt!) + 30_000), status: 'duplicate', message: 'dropped as a duplicate of an earlier event' });
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      return { kind, description: `${e.id} was sent twice with the same identifier; the provider kept one`, expected: [] };
    }
    case 'late_in_grace': {
      // Used near the end of the period, delivered 20 minutes after it, inside the one-hour grace: counted and billed.
      const at = Date.parse(PERIOD.end) - 5 * 60_000;
      const led = m.ledger.find((x) => x.id === e.id)!;
      led.timestamp = iso(at);
      e.timestamp = iso(at);
      e.receivedAt = iso(at + 25 * 60_000);
      m.sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
      return { kind, description: `${e.id} arrived 20 minutes after the period ended, inside the grace period`, expected: [] };
    }
    case 'credit_applied': {
      const i = m.invoiced[customer]!;
      const usage = usageLine(m, i);
      if (usage < 1) return null;
      const balance = 1 + Math.floor(r() * usage * 1.5);
      m.credits[customer] = balance;
      i.creditMinor = Math.min(balance, usage);
      return { kind, description: `${customer} had ${balance} of prepaid credit, applied correctly`, expected: [] };
    }
  }
}

export const EVIDENCE = {
  all: { label: 'Send log, provider counts and invoices', sent: true, counted: true, invoices: true },
  noSendLog: { label: 'Provider counts and invoices, no send log', sent: false, counted: true, invoices: true },
} as const;
export type EvidenceSet = keyof typeof EVIDENCE;

const digits = (currency: string) => (currency === 'jpy' ? 0 : 2);

/** February 2026 has 28 days: the fee for day `joinedOn` to the last, rounded half up. */
const prorated = (feeMinor: number, joinedOn: number) => ({
  amountMinor: Math.floor((feeMinor * (29 - joinedOn)) / 28 + 0.5),
  period: { start: `2026-02-${String(joinedOn).padStart(2, '0')}T00:00:00Z`, end: PERIOD.end },
});

/**
 * What the sources state, as Stripe's readers do (packages/cli/src/providers.ts): the count says nothing of what was
 * billed, and the invoices say what they took off and gave back, and show by their usage lines that a customer was billed.
 */
export const SAYS: AssuranceInput['says'] = {
  usage: { subscriptions: 'a meter counts whether or not a subscription is billed', ...COUNT_ONLY },
  invoices: { subscriptions: 'only its usage lines show when a customer was billed', givenBack: true, discounts: true, credit: true },
};

export function runMonth(m: Month, ev: EvidenceSet, says: AssuranceInput['says'] | null = SAYS): AssuranceReport {
  const e = EVIDENCE[ev];
  const plan = PRICING[m.pricing];
  const invoices: NormalizedInvoice[] = Object.entries(m.invoiced).flatMap(([customer, i]) => {
    const one: NormalizedInvoice = {
      id: `in_${customer}`, customer, period: i.period ?? PERIOD, currency: plan.currency, status: 'paid', source: 'invoices.json', totalMinor: invoiceAmount(m, i), subscription: `sub_${customer}`,
      lines: [
        ...plan.lines(i.quantity).map((l, n) => ({ id: `il${n}`, kind: l.kind, ...(l.kind === 'usage' ? { quantity: String(i.quantity), amountMinor: l.amountMinor - i.cutMinor } : l.kind === 'base_fee' && i.joinedOn ? prorated(l.amountMinor, i.joinedOn) : { amountMinor: l.amountMinor }) })),
        ...(i.creditMinor ? [{ id: 'ilc', kind: 'credit' as const, amountMinor: -i.creditMinor }] : []),
      ],
    };
    return m.invoicedTwice.has(customer) ? [one, { ...one, id: `in_${customer}_again` }] : [one];
  });
  const input: AssuranceInput = {
    period: PERIOD, plan: { name: 'p', model: plan.model as AssuranceInput['plan']['model'] }, aggregation: 'sum', usage: m.ledger, usageSource: 'ledger.csv', detectedAt: NOW, rules: m.lateCounted ? { ...RULES, lateEvents: 'counted_not_billed' } : RULES,
    ...(Object.keys(m.credits).length ? { creditBalances: Object.fromEntries(Object.entries(m.credits).map(([c, b]) => [c, { balance: (b / 10 ** digits(plan.currency)).toFixed(digits(plan.currency)) }])), creditBalancesSource: 'credits.csv' } : {}),
    ...(e.sent ? { submitted: m.sent, submittedSource: 'send.jsonl' } : {}),
    ...(e.counted ? { providerTotals: Object.fromEntries(Object.entries(m.counted).map(([c, q]) => [c, String(q)])), providerSource: 'stripe' } : {}),
    ...(e.invoices ? { invoices, invoicesSource: 'invoices.json' } : {}),
    ...(says ? { says } : {}),
  };
  return reconcileRevenue(input);
}

/**
 * Two quantity faults on one customer that pull opposite ways: usage lost on the way, and an invoice for more than was
 * counted (or the other way round). What the customer owes is the difference between the records and the invoice, so
 * the right answer is that one difference and not the two halves: claimed both, they would be a charge and a credit on
 * a bill that may be right. The cause is the step that still stands: the invoice, where it is off on the far side of the
 * records, and otherwise the count. The provider's count is off as well, and a correct report says so without money.
 */
export interface Offset { customer: string; direction: 'under_billed' | 'over_billed' | 'none'; amountMinor: number; causes: string[] }
export function offsetOf(m: Month, customer: string): Offset | null {
  const invoiced = m.invoiced[customer]?.quantity;
  if (invoiced === undefined) return null;
  const inPeriod = (t: string) => Date.parse(t) >= Date.parse(PERIOD.start) && Date.parse(t) < Date.parse(PERIOD.end);
  const recorded = m.ledger.filter((r) => r.customer === customer && r.billable !== false && inPeriod(r.timestamp!)).reduce((t, r) => t + Number(r.quantity), 0);
  const counted = m.counted[customer] ?? 0;
  if ((recorded - counted) * (counted - invoiced) >= 0) return null;
  if (recorded === invoiced) return { customer, direction: 'none', amountMinor: 0, causes: [] };
  return {
    customer, direction: recorded > invoiced ? 'under_billed' : 'over_billed', amountMinor: Math.abs(oracle(m.pricing, recorded) - oracle(m.pricing, invoiced)),
    causes: (recorded - counted) * (recorded - invoiced) < 0 ? ['invoice_quantity'] : recorded > invoiced ? ['provider_shortfall'] : ['provider_excess'],
  };
}

export interface FaultScore { planted: number; found: number; confirmed: number; amountPlantedMinor: number; amountErrorMinor: number; wrongCause: number }
export interface Score {
  evidence: EvidenceSet;
  months: number;
  cleanMonths: number;
  byFault: Record<FaultKind, FaultScore>;
  findings: number;
  matched: number;
  /** Findings that match no planted fault, and how many of those were confirmed. */
  unmatched: number;
  unmatchedConfirmed: number;
  /** Findings in months with nothing planted. */
  cleanFindings: number;
  /** Confirmed findings that say a customer was over-billed, and those among them that no fault planted (or that a trap planted). */
  overConfirmed: number;
  overConfirmedUnplanted: number;
  /**
   * The unit track: months in which every customer is counted in another unit. `held`: no finding claims money
   * (none confirmed, none potential). `small`: months with fewer than three customers, where the pattern cannot be
   * seen and each customer reads as over-counted on its own (potential). `lost`: the larger months in which an event was
   * lost as well, so that one customer's ratio is not the others'. Any confirmed finding fails the gate.
   */
  unit: { months: number; held: number; small: number; smallHeld: number; lost: number; lostHeld: number; confirmed: number };
  /** Months with two quantity faults that pull opposite ways (Offset), and those reported as the one difference that is owed. */
  offset: { months: number; right: number; nothingOwed: number; confirmed: number; amountMinor: number; amountErrorMinor: number };
  /** Planted faults not found because their customer was held as counted in another unit (the common-ratio rule). */
  plantedHeld: number;
  /** Up to 10 unmatched findings, for a human to look at. */
  unmatchedExamples: { seed: number; customer: string; cause: string; confidence: string; amountMinor: number | null; planted: string }[];
}

const emptyFault = (): FaultScore => ({ planted: 0, found: 0, confirmed: 0, amountPlantedMinor: 0, amountErrorMinor: 0, wrongCause: 0 });

export type Track = 'separate' | 'stacked' | 'widespread' | 'lookalikes' | 'unit';
export const TRACKS: Record<Track, string> = {
  separate: 'One fault per customer, up to three per month; one month in five clean',
  stacked: 'Two faults on the same customer: usage lost or added on the way, and an invoice error on top',
  widespread: 'One over-billing fault on most customers at once: a batch sent again, some of each customer\'s events',
  lookalikes: 'Up to three per month, each on its own customer: faults already put right at the provider, prorated fees, invoices for another period and usage counted after the invoice, among the real faults they look like',
  unit: 'No fault: the provider counts every customer in another unit (2, 60 or 1,000 times the records, or that fraction of them); in three of ten, an event was lost as well',
};
const UPSTREAM_STACK: FaultKind[] = ['never_sent', 'retry_new_identifier', 'wrong_quantity', 'provider_shortfall', 'not_in_ledger', 'resent_same_identifier', 'billed_non_billable', 'quantity_too_high', 'provider_excess'];
const INVOICE_STACK: FaultKind[] = ['invoice_quantity', 'usage_price', 'invoice_quantity_high', 'price_too_high'];
const UNIT_FACTORS = [2, 60, 1000];

/** Generates `months` months from `seed0`, plants faults as the track says, runs and scores. */
export function score(months: number, ev: EvidenceSet, seed0 = 1, track: Track = 'separate', pricing: Pricing = 'flat', says: AssuranceInput['says'] | null = SAYS): Score {
  const s: Score = {
    evidence: ev, months, cleanMonths: 0, byFault: Object.fromEntries(FAULTS.map((f) => [f, emptyFault()])) as Record<FaultKind, FaultScore>,
    findings: 0, matched: 0, unmatched: 0, unmatchedConfirmed: 0, cleanFindings: 0, overConfirmed: 0, overConfirmedUnplanted: 0,
    unit: { months: 0, held: 0, small: 0, smallHeld: 0, lost: 0, lostHeld: 0, confirmed: 0 }, offset: { months: 0, right: 0, nothingOwed: 0, confirmed: 0, amountMinor: 0, amountErrorMinor: 0 }, plantedHeld: 0, unmatchedExamples: [],
  };
  const drawn = track === 'lookalikes' ? LOOKALIKE_TRACK : FAULTS.filter(DRAWN);
  for (let i = 0; i < months; i++) {
    const seed = seed0 + i;
    const r = rng(seed);
    const m = month(r, seed, pricing);
    const customers = Object.keys(m.counted);
    m.lateCounted = track === 'lookalikes';
    if (track === 'unit') {
      // Nothing is wrong with the billing: the provider (and its invoices) count in another unit than the records.
      const factor = pick(r, UNIT_FACTORS);
      // In half of the months your app sends that other unit itself, so the send log disagrees with the records too.
      const sentAsCounted = r() < 0.5;
      if (r() < 0.5) {
        for (const c of customers) { m.counted[c] = m.counted[c]! * factor; m.invoiced[c]!.quantity *= factor; }
        if (sentAsCounted) for (const e of m.sent) e.quantity = String(Number(e.quantity) * factor);
      } else {
        // The smaller unit is in your records (tokens, where the provider counts thousands): the count is a fraction of them.
        for (const row of m.ledger) row.quantity = String(Number(row.quantity) * factor);
        if (!sentAsCounted) for (const e of m.sent) e.quantity = String(Number(e.quantity) * factor);
      }
      // In some, an event was lost on the way as well: what it is worth is not known while the units differ.
      const lost = r() < 0.3 && m.sent.length > 1 ? m.sent[Math.floor(r() * m.sent.length)]! : undefined;
      if (lost) {
        const units = Number(m.ledger.find((x) => x.id === lost.id)!.quantity) * (m.counted[lost.customer]! / m.ledger.filter((x) => x.customer === lost.customer).reduce((t, x) => t + Number(x.quantity), 0));
        m.sent = m.sent.filter((e) => e !== lost);
        m.counted[lost.customer] = Math.round(m.counted[lost.customer]! - units);
        m.invoiced[lost.customer]!.quantity = m.counted[lost.customer]!;
      }
      const report = runMonth(m, ev, says);
      const small = customers.length < 3;
      const claims = report.discrepancies.filter((d) => d.confidence !== 'investigate');
      const confirmed = report.discrepancies.filter((d) => d.confidence === 'confirmed');
      s.findings += report.discrepancies.length;
      s.unit.months++;
      if (small) s.unit.small++;
      else if (lost) s.unit.lost++;
      if (claims.length === 0) { s.unit.held++; if (small) s.unit.smallHeld++; else if (lost) s.unit.lostHeld++; }
      s.unit.confirmed += confirmed.length;
      s.unmatchedConfirmed += confirmed.length;
      s.overConfirmed += confirmed.filter((d) => d.impact.direction === 'over_billed').length;
      s.overConfirmedUnplanted += confirmed.filter((d) => d.impact.direction === 'over_billed').length;
      continue;
    }
    const nFaults = track !== 'separate' && track !== 'lookalikes' ? 0 : r() < 0.2 ? 0 : 1 + Math.floor(r() * Math.min(3, Math.floor(customers.length / 2)));
    const free = [...customers];
    const planted: Planted[] = [];
    let offset: Offset | null = null;
    if (track === 'stacked') {
      const c = pick(r, customers);
      for (const p of [plant(m, pick(r, UPSTREAM_STACK), c, c, r), plant(m, pick(r, INVOICE_STACK), c, c, r)]) if (p) planted.push({ ...p, customer: c });
      offset = offsetOf(m, c);
      if (offset && seed % 4 === 0) {
        // The invoice put right by hand: it bills exactly what was recorded, and only the count is off.
        m.invoiced[c]!.quantity = m.ledger.filter((x) => x.customer === c && x.billable !== false).reduce((t, x) => t + Number(x.quantity), 0);
        offset = offsetOf(m, c);
      }
    }
    if (track === 'widespread') {
      for (const c of customers) {
        if (r() >= 0.9) continue;
        const p = plant(m, 'batch_resent', c, c, r);
        if (p) planted.push({ ...p, customer: c });
      }
    }
    for (let k = 0; k < nFaults && free.length >= 2; k++) {
      const kind = pick(r, drawn);
      const c = free.splice(Math.floor(r() * free.length), 1)[0]!;
      const other = kind === 'wrong_customer' ? free.splice(Math.floor(r() * free.length), 1)[0]! : c;
      const p = plant(m, kind, c, other, r);
      if (p) planted.push({ ...p, customer: c });
    }
    // A month with only decoys has nothing to find: it counts as clean.
    const clean = planted.every((p) => DECOYS.includes(p.kind));
    if (clean) s.cleanMonths++;
    const report = runMonth(m, ev, says);
    const findings: (Discrepancy | null)[] = [...report.discrepancies];
    const confirmedOver = (d: Discrepancy) => d.confidence === 'confirmed' && d.impact.direction === 'over_billed';
    s.findings += findings.length;
    s.overConfirmed += report.discrepancies.filter(confirmedOver).length;
    if (clean) s.cleanFindings += findings.length;
    if (offset) {
      // Scored as one, and not under either fault: the count is said to differ, and the one difference is claimed (or none).
      const own = report.discrepancies.filter((d) => d.customer === offset.customer);
      const claims = own.filter((d) => d.cause !== 'count_disagrees');
      const noted = own.length - claims.length === 1 && own.every((d) => d.cause !== 'count_disagrees' || (d.confidence === 'investigate' && d.impact.amountMinor === null));
      const directions = offset.amountMinor === 0 ? [offset.direction, 'none'] : [offset.direction];
      const claimed = offset.causes.length === 0 ? claims.length === 0 : claims.length === 1 && directions.includes(claims[0]!.impact.direction) && offset.causes.includes(claims[0]!.cause);
      s.offset.months++;
      s.offset.amountMinor += offset.amountMinor;
      if (offset.causes.length === 0) s.offset.nothingOwed++;
      if (noted && claimed) {
        s.offset.right++;
        s.matched += own.length;
        for (const d of own) findings[findings.indexOf(d)] = null;
        if (claims[0]) s.offset.amountErrorMinor += Math.abs(Math.abs(claims[0].impact.amountMinor ?? 0) - offset.amountMinor);
        if (claims[0]?.confidence === 'confirmed') s.offset.confirmed++;
      }
      planted.length = 0;
    }
    for (const p of planted) {
      const f = s.byFault[p.kind];
      f.planted++;
      if (DECOYS.includes(p.kind)) {
        // Found = left alone: no finding at all on the decoy's customer (it carries no other fault).
        if (!report.discrepancies.some((d) => d.customer === p.customer)) f.found++;
        continue;
      }
      const trap = TRAPS.includes(p.kind);
      let all = true, allConfirmed = true;
      for (const x of p.expected) {
        if (!trap) f.amountPlantedMinor += x.amountMinor;
        const causes = expectedCauses(p.kind, x, ev);
        // A fault inside the included units moves the quantity but not the bill: a correct finding says so, at 0.
        // The same holds for one event among several: inside a minimum charge or a package already paid for, it prices at 0.
        const directions = x.amountMinor === 0 || (x.events !== undefined && EVIDENCE[ev].sent) ? [x.direction, 'none'] : [x.direction];
        const hit = (d: Discrepancy | null) => d !== null && d.customer === x.customer && directions.includes(d.impact.direction) && causes.includes(d.cause);
        // One finding per event with a send log; without one, the events show only in the customer's total.
        const events = x.events !== undefined && EVIDENCE[ev].sent ? x.events : undefined;
        const at = events ? findings.flatMap((d, n) => (hit(d) ? [n] : [])) : [findings.findIndex(hit)].filter((n) => n >= 0);
        if (at.length !== (events ?? 1)) {
          all = false;
          if (findings.some((d) => d && d.customer === x.customer && directions.includes(d.impact.direction))) f.wrongCause++;
          if (findings.some((d) => d && d.customer === x.customer && d.cause === 'systematic_difference')) s.plantedHeld++;
          continue;
        }
        let reported = 0;
        for (const n of at) {
          const d = findings[n]!;
          findings[n] = null;
          s.matched++;
          // Over-billing is reported as a negative amount: compare sizes. An unpriced finding counts as the full amount missed.
          reported += Math.abs(d.impact.amountMinor ?? 0);
          if (d.confidence !== 'confirmed') allConfirmed = false;
          // A trap confirmed is a confirmed over-billing finding that nothing planted.
          if (trap && d.confidence === 'confirmed') { s.unmatchedConfirmed++; if (confirmedOver(d)) s.overConfirmedUnplanted++; }
        }
        if (!trap) f.amountErrorMinor += Math.abs(reported - x.amountMinor);
      }
      // A trap is handled when nothing on its customer is confirmed, whatever else the report says of it.
      if (trap) { if (!report.discrepancies.some((d) => d.customer === p.customer && d.confidence === 'confirmed')) f.found++; continue; }
      if (all) { f.found++; if (allConfirmed) f.confirmed++; }
    }
    for (const d of findings) {
      if (!d) continue;
      s.unmatched++;
      if (d.confidence === 'confirmed') s.unmatchedConfirmed++;
      if (confirmedOver(d)) s.overConfirmedUnplanted++;
      if (s.unmatchedExamples.length < 10) {
        s.unmatchedExamples.push({ seed, customer: d.customer, cause: d.cause, confidence: d.confidence, amountMinor: d.impact.amountMinor, planted: offset ? 'two that offset' : planted.map((p) => p.kind).join(', ') || 'none' });
      }
    }
  }
  return s;
}

export function totals(s: Score) {
  const f = FAULTS.filter((k) => !DECOYS.includes(k) && !TRAPS.includes(k)).map((k) => s.byFault[k]);
  const d = DECOYS.map((k) => s.byFault[k]);
  const t = TRAPS.map((k) => s.byFault[k]);
  const planted = f.reduce((a, x) => a + x.planted, 0);
  const found = f.reduce((a, x) => a + x.found, 0);
  const confirmed = f.reduce((a, x) => a + x.confirmed, 0);
  const amountPlanted = f.reduce((a, x) => a + x.amountPlantedMinor, 0);
  const amountError = f.reduce((a, x) => a + x.amountErrorMinor, 0);
  return {
    planted, found, confirmed, amountPlanted, amountError,
    decoys: d.reduce((a, x) => a + x.planted, 0), decoysLeftAlone: d.reduce((a, x) => a + x.found, 0),
    traps: t.reduce((a, x) => a + x.planted, 0), trapsNotConfirmed: t.reduce((a, x) => a + x.found, 0),
    recall: planted ? found / planted : 1,
    precision: s.findings ? s.matched / s.findings : 1,
    amountErrorRate: amountPlanted ? amountError / amountPlanted : 0,
  };
}
