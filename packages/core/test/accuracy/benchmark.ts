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
 *
 * Seeded (mulberry32), so every run gives the same numbers and a failure can be replayed.
 */
import type { AppUsageRecord, AssuranceInput, AssuranceReport, Discrepancy, NormalizedInvoice, SubmittedEvent } from '../../src/index.js';
import { reconcileRevenue } from '../../src/index.js';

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
  pricing: Pricing;
}
interface Invoiced { quantity: number; cutMinor: number; creditMinor: number }
const usageLine = (m: Month, i: Invoiced) => PRICING[m.pricing].lines(i.quantity).find((l) => l.kind === 'usage')!.amountMinor - i.cutMinor;
const invoiceAmount = (m: Month, i: Invoiced) => oracle(m.pricing, i.quantity) - i.cutMinor - i.creditMinor;

/** amountMinor is the size of the effect, always positive; the direction says which way. */
export interface Expected { customer: string; direction: 'under_billed' | 'over_billed'; amountMinor: number; causes: string[] }

/**
 * Without a send log nothing shows where between your app and the provider usage was lost or added, so the honest
 * cause for a fault upstream of the provider is the generic one: the provider counted less (or more) than your
 * records. Naming the precise cause is only expected when the send log is there.
 */
const UPSTREAM: FaultKind[] = ['never_sent', 'retry_new_identifier', 'wrong_quantity', 'wrong_customer', 'not_in_ledger', 'late_dropped'];
export function expectedCauses(kind: FaultKind, x: Expected, ev: EvidenceSet): string[] {
  if (EVIDENCE[ev].sent || !UPSTREAM.includes(kind)) return x.causes;
  return x.direction === 'under_billed' ? ['provider_shortfall'] : ['unexplained'];
}
export interface Planted { kind: FaultKind; description: string; expected: Expected[]; customer?: string }

export const FAULTS = [
  'never_sent', 'retry_new_identifier', 'wrong_quantity', 'wrong_customer', 'provider_shortfall', 'invoice_quantity', 'usage_price', 'missing_invoice', 'not_in_ledger',
  'late_dropped', 'credit_not_applied',
  // Decoys: things that look like faults and are not. A correct report says nothing about them.
  'provider_dedup', 'late_in_grace', 'credit_applied',
] as const;
export const DECOYS: FaultKind[] = ['provider_dedup', 'late_in_grace', 'credit_applied'];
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
  return { ledger, sent, counted, invoiced, credits: {}, pricing };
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

export function runMonth(m: Month, ev: EvidenceSet): AssuranceReport {
  const e = EVIDENCE[ev];
  const plan = PRICING[m.pricing];
  const invoices: NormalizedInvoice[] = Object.entries(m.invoiced).map(([customer, i]) => ({
    id: `in_${customer}`, customer, period: PERIOD, currency: plan.currency, status: 'paid', source: 'invoices.json', totalMinor: invoiceAmount(m, i),
    lines: [
      ...plan.lines(i.quantity).map((l, n) => ({ id: `il${n}`, kind: l.kind, ...(l.kind === 'usage' ? { quantity: String(i.quantity), amountMinor: l.amountMinor - i.cutMinor } : { amountMinor: l.amountMinor }) })),
      ...(i.creditMinor ? [{ id: 'ilc', kind: 'credit' as const, amountMinor: -i.creditMinor }] : []),
    ],
  }));
  const input: AssuranceInput = {
    period: PERIOD, plan: { name: 'p', model: plan.model as AssuranceInput['plan']['model'] }, aggregation: 'sum', usage: m.ledger, usageSource: 'ledger.csv', detectedAt: NOW, rules: RULES,
    ...(Object.keys(m.credits).length ? { creditBalances: Object.fromEntries(Object.entries(m.credits).map(([c, b]) => [c, { balance: (b / 10 ** digits(plan.currency)).toFixed(digits(plan.currency)) }])), creditBalancesSource: 'credits.csv' } : {}),
    ...(e.sent ? { submitted: m.sent, submittedSource: 'send.jsonl' } : {}),
    ...(e.counted ? { providerTotals: Object.fromEntries(Object.entries(m.counted).map(([c, q]) => [c, String(q)])), providerSource: 'stripe' } : {}),
    ...(e.invoices ? { invoices, invoicesSource: 'invoices.json' } : {}),
  };
  return reconcileRevenue(input);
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
  /** Up to 10 unmatched findings, for a human to look at. */
  unmatchedExamples: { seed: number; customer: string; cause: string; confidence: string; amountMinor: number | null; planted: string }[];
}

const emptyFault = (): FaultScore => ({ planted: 0, found: 0, confirmed: 0, amountPlantedMinor: 0, amountErrorMinor: 0, wrongCause: 0 });

export type Track = 'separate' | 'stacked';
export const TRACKS: Record<Track, string> = {
  separate: 'One fault per customer, up to three per month; one month in five clean',
  stacked: 'Two faults on the same customer: usage lost or added on the way, and an invoice error on top',
};
const UPSTREAM_STACK: FaultKind[] = ['never_sent', 'retry_new_identifier', 'wrong_quantity', 'provider_shortfall', 'not_in_ledger'];
const INVOICE_STACK: FaultKind[] = ['invoice_quantity', 'usage_price'];

/** Generates `months` months from `seed0`, plants faults as the track says, runs and scores. */
export function score(months: number, ev: EvidenceSet, seed0 = 1, track: Track = 'separate', pricing: Pricing = 'flat'): Score {
  const s: Score = {
    evidence: ev, months, cleanMonths: 0, byFault: Object.fromEntries(FAULTS.map((f) => [f, emptyFault()])) as Record<FaultKind, FaultScore>,
    findings: 0, matched: 0, unmatched: 0, unmatchedConfirmed: 0, cleanFindings: 0, unmatchedExamples: [],
  };
  for (let i = 0; i < months; i++) {
    const seed = seed0 + i;
    const r = rng(seed);
    const m = month(r, seed, pricing);
    const customers = Object.keys(m.counted);
    const nFaults = track === 'stacked' ? 0 : r() < 0.2 ? 0 : 1 + Math.floor(r() * Math.min(3, Math.floor(customers.length / 2)));
    const free = [...customers];
    const planted: Planted[] = [];
    if (track === 'stacked') {
      const c = pick(r, customers);
      for (const p of [plant(m, pick(r, UPSTREAM_STACK), c, c, r), plant(m, pick(r, INVOICE_STACK), c, c, r)]) if (p) planted.push(p);
    }
    for (let k = 0; k < nFaults && free.length >= 2; k++) {
      const kind = pick(r, [...FAULTS]);
      const c = free.splice(Math.floor(r() * free.length), 1)[0]!;
      const other = kind === 'wrong_customer' ? free.splice(Math.floor(r() * free.length), 1)[0]! : c;
      const p = plant(m, kind, c, other, r);
      if (p) planted.push({ ...p, customer: c });
    }
    // A month with only decoys has nothing to find: it counts as clean.
    const clean = planted.every((p) => DECOYS.includes(p.kind));
    if (clean) s.cleanMonths++;
    const report = runMonth(m, ev);
    const findings: (Discrepancy | null)[] = [...report.discrepancies];
    s.findings += findings.length;
    if (clean) s.cleanFindings += findings.length;
    for (const p of planted) {
      const f = s.byFault[p.kind];
      f.planted++;
      if (DECOYS.includes(p.kind)) {
        // Found = left alone: no finding at all on the decoy's customer (it carries no other fault).
        if (!report.discrepancies.some((d) => d.customer === p.customer)) f.found++;
        continue;
      }
      let all = true, allConfirmed = true;
      for (const x of p.expected) {
        f.amountPlantedMinor += x.amountMinor;
        const causes = expectedCauses(p.kind, x, ev);
        // A fault inside the included units moves the quantity but not the bill: a correct finding says so, at 0.
        const directions = x.amountMinor === 0 ? [x.direction, 'none'] : [x.direction];
        const i = findings.findIndex((d) => d && d.customer === x.customer && directions.includes(d.impact.direction) && causes.includes(d.cause));
        if (i < 0) {
          all = false;
          if (findings.some((d) => d && d.customer === x.customer && directions.includes(d.impact.direction))) f.wrongCause++;
          continue;
        }
        const d = findings[i]!;
        findings[i] = null;
        s.matched++;
        // Over-billing is reported as a negative amount: compare sizes. An unpriced finding counts as the full amount missed.
        f.amountErrorMinor += Math.abs(Math.abs(d.impact.amountMinor ?? 0) - x.amountMinor);
        if (d.confidence !== 'confirmed') allConfirmed = false;
      }
      if (all) { f.found++; if (allConfirmed) f.confirmed++; }
    }
    for (const d of findings) {
      if (!d) continue;
      s.unmatched++;
      if (d.confidence === 'confirmed') s.unmatchedConfirmed++;
      if (s.unmatchedExamples.length < 10) {
        s.unmatchedExamples.push({ seed, customer: d.customer, cause: d.cause, confidence: d.confidence, amountMinor: d.impact.amountMinor, planted: planted.map((p) => p.kind).join(', ') || 'none' });
      }
    }
  }
  return s;
}

export function totals(s: Score) {
  const f = FAULTS.filter((k) => !DECOYS.includes(k)).map((k) => s.byFault[k]);
  const d = DECOYS.map((k) => s.byFault[k]);
  const planted = f.reduce((a, x) => a + x.planted, 0);
  const found = f.reduce((a, x) => a + x.found, 0);
  const confirmed = f.reduce((a, x) => a + x.confirmed, 0);
  const amountPlanted = f.reduce((a, x) => a + x.amountPlantedMinor, 0);
  const amountError = f.reduce((a, x) => a + x.amountErrorMinor, 0);
  return {
    planted, found, confirmed, amountPlanted, amountError,
    decoys: d.reduce((a, x) => a + x.planted, 0), decoysLeftAlone: d.reduce((a, x) => a + x.found, 0),
    recall: planted ? found / planted : 1,
    precision: s.findings ? s.matched / s.findings : 1,
    amountErrorRate: amountPlanted ? amountError / amountPlanted : 0,
  };
}
