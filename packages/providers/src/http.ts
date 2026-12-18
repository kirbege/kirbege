/**
 * A read-only HTTP client shared by the provider adapters. The rules every adapter follows:
 *   - a provider key is used only with explicit consent (allowLiveRead), because most providers cannot tell a
 *     test key from a production one;
 *   - only reads are sent: GET, and for a provider that exposes some reads as POST (Metronome's usage and
 *     contract queries), those routes and no other. The adapter names them at construction (readOnlyPosts) from a
 *     list a safety test pins; any other POST is refused before it leaves the machine, and no other method exists;
 *   - the key is never logged: every error message passes through redact();
 *   - only HTTPS, except for localhost (a self-hosted instance on the same machine);
 *   - a redirect is never followed: the key, and a POST query's body, go to the address and route that were checked
 *     and nowhere else. A billing API does not redirect its calls; an answer that does is refused, and says so.
 */
import { Decimal } from '@kirbege/core';
import { addMinor, apiBase, apiPath, DEFAULT_DEADLINE_MS, DEFAULT_TIMEOUT_MS, exactMinor, fetchText, globalFetch, HttpAbortError, HttpTimeoutError, KIRBEGE_VERSION, timeLimit, withRetries, type NormalizedInvoice, type NormalizedInvoiceLine, type Period, type RetryOptions } from '@kirbege/core';

export class ProviderSafetyError extends Error {
  override name = 'ProviderSafetyError';
}

export class ProviderApiError extends Error {
  override name = 'ProviderApiError';
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' }) => Promise<{ status: number; headers?: { get(name: string): string | null }; text: () => Promise<string> }>;

export interface ClientOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  allowLiveRead?: boolean;
  /** Basic auth with the key as the user name (Chargebee), instead of a Bearer token. */
  basicAuth?: boolean;
  /**
   * The address itself proves the data is not live (Polar's sandbox, a Chargebee "-test" site): then no consent
   * is needed. Set only by the adapters, from the address.
   */
  testData?: boolean;
  /** Retries on rate limits and brief outages (tests make the waits instant). */
  retry?: RetryOptions;
  /** How long one request may take to answer completely, body included. Default 60 s. */
  timeoutMs?: number;
  /** How long a read may take with all its retries and the waits between them. Default 180 s. */
  deadlineMs?: number;
  /** Cancels this client's requests. */
  signal?: AbortSignal;
  /**
   * Routes the provider exposes as POST although they only read (a query with a JSON body). Nothing else is ever
   * POSTed. Set only by the Metronome client, from its reviewed list (a safety test keeps it to that one file).
   */
  readOnlyPosts?: ReadonlySet<string>;
}

export type Query = Record<string, string | number | boolean | undefined | (string | number)[]>;

export class ReadOnlyClient {
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #retry: RetryOptions;
  readonly #auth: string;
  readonly #timeoutMs: number;
  readonly #deadlineMs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #readOnlyPosts: ReadonlySet<string>;
  /** "test" when the address proves test data, else "live". */
  readonly mode: 'test' | 'live';
  readonly base: string;
  requests = 0;

  constructor(readonly provider: string, token: string | undefined, envName: string, defaultBase: string, opts: ClientOptions = {}) {
    const t = token?.trim();
    if (!t) throw new ProviderSafetyError(`No ${provider} key. Set ${envName}, ideally to a key with read-only access.`);
    if (!opts.allowLiveRead && !opts.testData) {
      throw new ProviderSafetyError(`${provider} keys do not show whether they are for test or production data, so Kirbege treats every one as live. Reading it needs explicit consent: pass --allow-live-read (or assure.allowLiveRead). Kirbege only sends ${opts.readOnlyPosts?.size ? 'read' : 'GET'} requests to ${provider}.`);
    }
    const base = apiBase(provider, opts.baseUrl ?? defaultBase, (m) => new ProviderSafetyError(m));
    this.#token = t;
    this.#fetch = opts.fetch ?? globalFetch;
    this.#retry = opts.retry ?? {};
    this.#auth = opts.basicAuth ? `Basic ${Buffer.from(`${t}:`).toString('base64')}` : `Bearer ${t}`;
    this.mode = opts.testData ? 'test' : 'live';
    this.base = base;
    this.#timeoutMs = timeLimit(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.#deadlineMs = timeLimit(opts.deadlineMs, DEFAULT_DEADLINE_MS, 'deadlineMs');
    this.#signal = opts.signal;
    // A copy: the routes this client may POST to cannot change after it is built.
    this.#readOnlyPosts = new Set(opts.readOnlyPosts ?? []);
  }

  redact(text: string): string {
    return text.split(this.#token).join('[REDACTED]').split(this.#auth.replace(/^\S+ /, '')).join('[REDACTED]');
  }

  async get<T>(path: string, query: Query = {}): Promise<T> {
    return this.#send<T>('GET', path, query);
  }

  /**
   * A read the provider exposes as POST: a query with a JSON body. Sent only when the route is one the adapter named
   * as read-only at construction; anything else is refused before it is sent.
   */
  async postQuery<T>(path: string, body: unknown = {}, query: Query = {}): Promise<T> {
    apiPath(this.provider, path, (m) => new ProviderSafetyError(m));
    const route = path.split('?')[0]!;
    if (!this.#readOnlyPosts.has(route)) throw new ProviderSafetyError(`Refusing POST ${route}: Kirbege only reads from ${this.provider}.`);
    return this.#send<T>('POST', path, query, body);
  }

  /** The one place a request is sent. `method` is GET, or POST from postQuery after its route check: there is no other caller. */
  async #send<T>(method: 'GET' | 'POST', path: string, query: Query, body?: unknown): Promise<T> {
    apiPath(this.provider, path, (m) => new ProviderSafetyError(m));
    const parts: string[] = [];
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [v]) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(one))}`);
    }
    const url = `${this.base}${path}${parts.length ? `?${parts.join('&')}` : ''}`;
    const route = path.split('?')[0]!;
    const headers: Record<string, string> = { Authorization: this.#auth, Accept: 'application/json', 'User-Agent': `kirbege/${KIRBEGE_VERSION}` };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    this.requests++;
    let res;
    try {
      // Everything this client sends is a read, so all of it may be retried.
      const cancel = this.#signal ? { signal: this.#signal } : {};
      res = await withRetries(
        ({ remainingMs }) => fetchText(this.#fetch, url, method === 'POST' ? { method, headers, body: JSON.stringify(body ?? {}), redirect: 'manual' as const } : { method, headers, redirect: 'manual' as const },
          { timeoutMs: Math.max(1, Math.min(this.#timeoutMs, remainingMs ?? this.#timeoutMs)), ...cancel }),
        { ...this.#retry, deadlineMs: this.#deadlineMs, ...cancel });
    } catch (err) {
      if (err instanceof HttpTimeoutError) {
        throw new HttpTimeoutError(this.redact(`${this.provider} ${method} ${route} ${err.phase === 'body' ? 'started to answer but did not finish' : 'did not answer'} within ${Math.round(err.timeoutMs / 100) / 10} s.`), err.timeoutMs, err.phase);
      }
      if (err instanceof HttpAbortError || this.#signal?.aborted) throw new HttpAbortError(this.redact(`${this.provider} ${method} ${route} was cancelled.`));
      throw new Error(this.redact(`Network error calling ${this.provider} ${method} ${route}: ${(err as Error)?.message ?? String(err)}`));
    }
    // Not followed (redirect: 'manual'): the route check above was made on this path, and a 307 would carry the
    // method, the body and the key to whatever address the answer names.
    if (res.status >= 300 && res.status < 400) {
      throw new ProviderSafetyError(`${this.provider} answered ${method} ${route} with a redirect (HTTP ${res.status}). Kirbege does not follow redirects from a billing provider: the key is sent only to the address it was given. Check the ${this.provider} address.`);
    }
    const text = res.text;
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw new ProviderApiError(this.redact(`${this.provider} ${method} ${route} returned non-JSON (HTTP ${res.status})`), res.status); }
    if (res.status >= 400) {
      const o = json as { error?: string | { message?: string }; message?: string; title?: string; detail?: string };
      const message = typeof o.error === 'string' ? o.error : o.error?.message ?? o.message ?? o.detail ?? o.title ?? `HTTP ${res.status}`;
      throw new ProviderApiError(this.redact(`${this.provider} ${method} ${route}: ${message}`), res.status);
    }
    return json as T;
  }
}

/**
 * How every adapter turns a provider's amount into minor units (one policy, core's minor.ts):
 *   - an integer the provider sends as a JSON number (cents) goes through exactMinor, which refuses a fraction and
 *     anything past 2^53 - 1 (JSON parsing has rounded such a value before anyone can look at it);
 *   - a decimal string in major units goes through toMinor below;
 *   - lines and invoices are added up with addMinor, which refuses a total past the same limit.
 * Nothing is rounded or cut off on the way, except where a provider bills finer than the currency's minor unit and
 * the adapter says so in a warning (3scale).
 */

/** The subscription an invoice bills, as the `subscription` of a normalized invoice: none when the provider names none, the sorted list when several. */
export function subscriptionOf(ids: (string | null | undefined)[]): { subscription?: string } {
  const known = [...new Set(ids.filter((s): s is string => typeof s === 'string' && s !== ''))].sort();
  return known.length ? { subscription: known.join('+') } : {};
}

/**
 * A decimal string in major units ("12.50") to integer minor units, or null when it is finer than the minor unit.
 * An amount too large to hold exactly as a number (past 2^53 - 1 minor units) is an error, never a rounded value.
 */
export function toMinor(amount: string, digits: number): number | null {
  const v = new Decimal(amount).times(new Decimal(10).pow(digits));
  return v.isInteger() ? exactMinor(v.toFixed(), `amount ${amount}`) : null;
}

/**
 * ISO period helpers. Some providers end a period inclusively, on its last second ("…T23:59:59Z", or
 * "…T23:59:59+00:00" from Ruby's DateTime#iso8601 in Lago); Kirbege periods end exclusively. Any end on a
 * :59 second, in any time zone, is read as the next whole second.
 */
export const ms = (iso: string) => Date.parse(iso);
export const isoTime = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
export const inclusiveEnd = (iso: string) => {
  const t = ms(iso);
  return Math.floor(t / 1000) % 60 === 59 ? Math.floor(t / 1000) * 1000 + 1000 : t;
};

const ZERO = new Set(['bif', 'clp', 'djf', 'gnf', 'isk', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const THREE = new Set(['bhd', 'iqd', 'jod', 'kwd', 'lyd', 'omr', 'tnd']);
/**
 * ISO 4217 minor-unit digits, for providers that write amounts the ISO way. Not core's currencyDigits, which
 * follows Stripe (Stripe sends ISK and UGX as two-decimal amounts, and has its own zero-decimal list).
 */
export const currencyDigits = (currency: string) => (ZERO.has(currency.toLowerCase()) ? 0 : THREE.has(currency.toLowerCase()) ? 3 : 2);

/**
 * The decimals of Lago's `*_cents` amounts. Lago takes them from the `money` Ruby gem (7.0.2 in its Gemfile.lock, read
 * 2026-12-15): ISO 4217's, but for the forint, which the gem gives none.
 */
export const lagoDigits = (currency: string) => (currency.toLowerCase() === 'huf' ? 0 : currencyDigits(currency));

/**
 * Why a refund is not known on an invoice that was paid, where the provider takes the payment through another company: a
 * refund made there is not in its own records. Orb says to write a credit note for one by hand (docs.withorb.com/invoicing/
 * credit-notes), and Chargebee to record it (chargebee.com/docs/billing/2.0/invoices-credit-notes-and-quotes/refunds), both
 * read 2026-12-17. Such a refund may have given back what the invoice bills too much.
 */
export const refundedElsewhere = (provider: string): string => `an invoice of theirs was paid, and ${provider} does not show a refund made where the payment was taken`;

/**
 * How a meter makes one number of its events. `total`: a sum or a count of them, where the provider does not say which.
 * `other`: the largest, the unique values, an average and so on, which no total of the records is comparable with.
 */
export interface MeterKind { kind: 'sum' | 'count' | 'last' | 'total' | 'other'; words: string }

const KINDS: [RegExp, MeterKind['kind'], string][] = [
  [/^(sum|sum_agg|sum_of_usages)$/, 'sum', 'adds up a quantity'], [/^(count|count_agg)$/, 'count', 'counts events'], [/^(last|latest|latest_agg|last_usage)$/, 'last', 'takes the last value'],
  [/^(max|max_agg|max_usage)$/, 'other', 'takes the largest value'], [/^min$/, 'other', 'takes the smallest value'], [/^avg$/, 'other', 'takes the average'],
  [/^(unique|unique_count|unique_count_agg)$/, 'other', 'counts unique values'],
];
/** The provider's own word for it ("SUM", "max_agg"). Undefined where it gives none: then it is not known. */
export function meterKind(said: string | null | undefined): MeterKind | undefined {
  if (!said) return undefined;
  const known = KINDS.find(([word]) => word.test(said.toLowerCase()));
  return known ? { kind: known[1], words: known[2] } : { kind: 'other', words: `counts by "${said}"` };
}

/**
 * What a provider counted for the period, as a usage reader returns it. A customer asked about has either a count, in
 * `totals` (or under a value of the dimension), or the reason there is none, in `unread`: a reader that says neither
 * leaves them unknown.
 */
export interface UsageRead {
  /** How the meter that was read counts. Not given where the provider does not say: then that its count and some records agree shows little. */
  counts?: MeterKind;
  totals: Record<string, string>;
  byValue: Record<string, Record<string, string>>;
  warnings: string[];
  unread: Record<string, string>;
  /**
   * What each subscription (or application) counted, for a provider that counts and prices them one by one: `totals` is
   * their sum, and a tier or an allowance starts again on each (AssuranceInput.billedApart).
   */
  parts?: Record<string, Record<string, string>>;
  /**
   * When each customer had a subscription the provider bills usage of, where that is not all of the period: usage in the
   * records from outside it may be nobody's to pay (AssuranceInput.providerSubscribedFor).
   */
  subscribed?: Record<string, Period[]>;
  /** Said next to the usage source in the report, when it is not a plain count of events. */
  note?: string;
}

/** The invoices a reader returns. `heldBack` is always said: an empty one means that every invoice of the period was read. */
export interface InvoiceRead {
  invoices: NormalizedInvoice[];
  customerPlans: Record<string, string>;
  /** Customers whose plan the invoices do not settle, and why: never priced as if it were known (AssuranceInput.priceUnknown). */
  priceUnknown?: Record<string, string>;
  /** The subscriptions (or applications) each customer is billed on, where the provider prices them one by one. */
  parts?: Record<string, string[]>;
  warnings: string[];
  /** Customers with an invoice for the period that was left out, or whose invoices could not be read, and why (AssuranceInput.invoicesHeldBack). */
  heldBack: Record<string, string>;
  /** When each customer's subscription was billed, where the provider says that it was not for all of the period (a free trial; as UsageRead.subscribed). */
  subscribed?: Record<string, Period[]>;
}

/**
 * Adds up what a provider counted, for every usage reader. Nothing is 0 by default: a customer has a count only once the
 * reader says, with `read`, that the provider's answer covers them for the whole period. An empty or short answer is
 * otherwise "not known", which a run reports to investigate. Read as 0, it makes all of a customer's usage a confirmed
 * loss (the same mistake was found in one reader after another, the last on 2026-12-15).
 */
export function usageTally(provider: string, customers: string[]) {
  const sums = new Map(customers.map((c) => [c, new Decimal(0)]));
  const covered = new Set<string>();
  const reasons = new Map<string, string>();
  const byValue: Record<string, Record<string, string>> = {};
  const parts: Record<string, Record<string, string>> = {};
  const subscribed: Record<string, Period[]> = {};
  const free = new Map<string, NotBilled[]>();
  const warnings: string[] = [];
  let counts: MeterKind | undefined;
  return {
    /** How the meter counts, as far as the provider says. */
    counts(kind: MeterKind | undefined) { counts = kind; },
    /** A subscription (or application) of the customer's with a count and a price of its own: what is added to it is its part. */
    part(customer: string, id: string | number) { (parts[customer] ??= {})[String(id)] ??= '0'; },
    /** Units counted for a customer, under a value of the dimension when the usage is grouped by one. They count only once the customer is `read`. */
    add(customer: string, units: string | number | Decimal, value?: string | null, part?: string | number) {
      const sum = sums.get(customer);
      if (!sum) return;
      if (part !== undefined) (parts[customer] ??= {})[String(part)] = new Decimal(parts[customer]![String(part)] ?? 0).plus(typeof units === 'number' ? String(units) : units).toString();
      sums.set(customer, sum.plus(typeof units === 'number' ? String(units) : units));
      if (value !== undefined && value !== null) this.under(customer, units, value);
    },
    /** Units under a value of the dimension alone, where the values do not add up to the customer's total (a maximum, unique users). */
    under(customer: string, units: string | number | Decimal, value: string) {
      if (!sums.has(customer)) return;
      byValue[value] ??= {};
      byValue[value][customer] = new Decimal(byValue[value][customer] ?? 0).plus(typeof units === 'number' ? String(units) : units).toString();
    },
    /** Usage the provider holds and does not bill (recorded in a free trial, or after the subscription ended): never counted. */
    notBilled(customer: string, usage: NotBilled) { free.set(customer, [...(free.get(customer) ?? []), usage]); },
    /**
     * When their subscriptions ran, in all: kept where that is not the whole period. Usage that is not billed, from a time
     * another of their subscriptions was, is in the records like any other: what the two differ by is then not known to
     * be lost, and nothing of theirs is compared.
     */
    ran(customer: string, spans: Span[], period: Period) {
      const why = besideBilled(free.get(customer) ?? [], spans);
      if (why) this.unknown(customer, why, `${provider}: ${why}. Your records do not say which of their usage that is, so ${customer} is not compared.`);
      if (uncovered([{ from: ms(period.start), to: ms(period.end) }], spans).length) subscribed[customer] = spans.map((s) => ({ start: isoTime(s.from), end: isoTime(s.to) }));
    },
    /** The provider answered for this customer and the whole period: with nothing added, they used nothing. */
    read(customer: string) { covered.add(customer); },
    /** Their usage is not known, and why. It stands whatever else was added or read. */
    unknown(customer: string, why: string, warning?: string) {
      if (!reasons.has(customer)) reasons.set(customer, why);
      if (warning !== undefined) warnings.push(warning);
    },
    warn(warning: string) { warnings.push(warning); },
    done(note?: string): UsageRead {
      const silent = customers.filter((c) => !covered.has(c) && !reasons.has(c));
      for (const c of silent) reasons.set(c, `${provider} returned nothing that says what they used in this period`);
      if (silent.length) warnings.push(`${provider} returned nothing that says what ${silent.slice(0, 5).join(', ')}${silent.length > 5 ? ` and ${silent.length - 5} more` : ''} used in this period: not compared.`);
      for (const v of Object.values(byValue)) for (const c of reasons.keys()) delete v[c];
      return {
        totals: Object.fromEntries([...sums].filter(([c]) => !reasons.has(c)).map(([c, v]) => [c, v.toString()])),
        byValue, warnings, unread: Object.fromEntries(reasons), ...(note ? { note } : {}), ...(counts ? { counts } : {}),
        ...(Object.keys(parts).length ? { parts: Object.fromEntries(Object.entries(parts).filter(([c]) => !reasons.has(c))) } : {}),
        ...(Object.keys(subscribed).length ? { subscribed } : {}),
      };
    },
  };
}

/** Usage a provider holds and does not bill: how many units, recorded when, and on what. */
export interface NotBilled { units: Decimal; at: Span; on: string }

/** Why a customer's usage cannot be compared: some of it is not billed, though another subscription of theirs was billed at the time. Undefined where that is not so. */
export function besideBilled(free: NotBilled[], billed: Span[]): string | undefined {
  const beside = free.filter((f) => !f.units.isZero() && billed.some((s) => f.at.from < s.to && Math.max(f.at.to, f.at.from + 1) > s.from));
  if (beside.length === 0) return undefined;
  const on = [...new Set(beside.map((f) => f.on))];
  return `${beside.reduce((t, f) => t.plus(f.units), new Decimal(0)).toString()} units were recorded on ${on.slice(0, 3).join(', ')}${on.length > 3 ? ` and ${on.length - 3} more` : ''} while that was not billed, beside a subscription that was`;
}

/**
 * The part of an invoice-wide deduction (a coupon, a discount) that belongs to some of its charges, by their amounts:
 * an invoice often bills usage of one period beside the fee of the next, and taking all of it off each period counts it
 * twice.
 */
export function shareByAmount(deduction: number, here: (string | number)[], every: (string | number)[], what: string): number {
  if (deduction === 0 || here.length === every.length) return deduction;
  const sum = (xs: (string | number)[]) => xs.reduce<Decimal>((s, x) => s.plus(String(x)), new Decimal(0));
  const all = sum(every);
  return all.isZero() ? 0 : exactMinor(sum(here).times(deduction).div(all).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(), what);
}

/**
 * Usage of the period billed ahead of its own invoice, each time a total reaches a threshold (Lago's progressive billing,
 * Orb's threshold invoices). The period's own invoice then bills all of it and takes off what was billed ahead: that one
 * is compared, and the others would count the same usage again. Where what it takes off is not what they billed, it is
 * still to come, or they do not add up, and none of the customer's invoices is compared.
 */
export function billedAhead(provider: string, customer: string, what: string) {
  const numbers: string[] = [];
  let billed: number[] | undefined;
  let takenOff = 0;
  return {
    /** An invoice that billed ahead, and for how much: more than one amount where the provider's documents can be read in several ways. */
    invoice(name: string, ...amounts: number[]) {
      numbers.push(name);
      billed = amounts.map((a, i) => addMinor(billed?.[i] ?? 0, a));
    },
    takes(amount: number) { takenOff = addMinor(takenOff, amount); },
    /** Once every invoice of the customer's is read. `slack`: how far rounding can put the two apart. */
    settle(invoices: NormalizedInvoice[], hold: (customer: string, why: string) => void, warnings: string[], slack = 0) {
      if (!billed || billed.some((b) => Math.abs(addMinor(b, -takenOff)) <= slack)) return;
      const many = numbers.length > 1;
      const list = numbers.join(', ');
      hold(customer, `${many ? 'invoices' : 'invoice'} ${list} billed part of the period's usage ahead (${what})`);
      warnings.push(`${provider} ${many ? 'invoices' : 'invoice'} ${list} billed ${customer} for part of the period's usage ahead (${what}), and ${takenOff === 0 ? 'no invoice read takes that off yet' : 'the period\'s invoice takes off another amount than they billed'}: the period's own invoice bills all of its usage, so ${customer} is compared only once it is issued and the two agree.`);
      for (let i = invoices.length - 1; i >= 0; i--) if (invoices[i]!.customer === customer) invoices.splice(i, 1);
    },
  };
}

/**
 * Lines for the prepaid credit an invoice says paid for one of its lines, and what that line was: credit spent on the fee
 * is not there for the usage (NormalizedInvoiceLine.discountOn).
 */
export const creditLine = (line: NormalizedInvoiceLine, amountMinor: number): NormalizedInvoiceLine[] => (amountMinor === 0 ? []
  : [{ id: `${line.id}#credit`, kind: 'credit', description: `${line.description ?? 'line'}: prepaid credit`, amountMinor: -amountMinor, discountOn: line.kind === 'usage' ? 'usage' : 'other' }]);

export type Span = { from: number; to: number };
/** The stretches of `need` that nothing in `have` covers, in order. (A second between two stretches is no gap: some providers end a period at :59.) */
export function uncovered(need: Span[], have: Span[]): Span[] {
  const gaps: Span[] = [];
  const sorted = [...have].sort((a, b) => a.from - b.from);
  for (const n of need) {
    let at = n.from;
    for (const h of sorted) {
      if (h.to <= at || h.from >= n.to) continue;
      if (h.from > at + 1000) gaps.push({ from: at, to: h.from });
      at = Math.max(at, h.to);
    }
    if (at < n.to - 1000) gaps.push({ from: at, to: n.to });
  }
  return gaps;
}

/**
 * The customers with an invoice for the period that a reader leaves out (a draft, a pending one, amounts it cannot
 * read), with why. The engine then knows the invoices it is given may not hold all of the customer's usage, and does
 * not read what is missing from them as unbilled (AssuranceInput.invoicesHeldBack).
 */
export function heldInvoices() {
  const heldBack: Record<string, string> = {};
  const hold = (customer: string, why: string) => { heldBack[customer] = heldBack[customer] ? `${heldBack[customer]}, ${why}` : why; };
  return { heldBack, hold };
}

/** Whether a stretch of time reaches into the period and out of it: what it bills cannot be split at the edge. */
export const crossesEdge = (start: number, end: number, period: { start: string; end: string }) =>
  start < ms(period.end) && end > ms(period.start) && (start < ms(period.start) || end > ms(period.end));

/** Whether a line's quantity bills anything: a usage line of 0 units holds no usage a run could be missing. */
export const billsUnits = (quantity: string | number | null | undefined) => quantity === null || quantity === undefined || Number(quantity) !== 0;

/**
 * One customer's usage lines that a reader leaves out because they cross the period's edge, or say no time (a customer
 * billed from the 10th to the 10th, in a run for the calendar month). Left out without a word, such a customer reads as
 * invoiced for nothing. A line of the plan's own usage always holds the customer back; one that no plan is linked to
 * only when no line of theirs in the period bills the plan's usage, as it may then be theirs under another name.
 */
export function leftOutUsage(provider: string, customer: string, period: { start: string; end: string }) {
  const out: { invoice: string; why: string; linked: boolean }[] = [];
  const day = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
  return {
    /** Notes the line when it is usage this run cannot place in time. `start` and `end` are null where the provider gives none. */
    note(invoice: string, start: number | null, end: number | null, linked: boolean) {
      if (start === null || end === null) out.push({ invoice, why: 'bills usage without saying for when', linked });
      else if (crossesEdge(start, end, period)) out.push({ invoice, why: `bills usage from ${day(start)} to ${day(end)}, across the period's edge`, linked });
    },
    settle(matchedInPeriod: boolean, hold: (customer: string, why: string) => void, warnings: string[]) {
      const seen = new Set<string>();
      for (const l of out) {
        if (!l.linked && matchedInPeriod) continue;
        const why = `invoice ${l.invoice} ${l.why}`;
        if (seen.has(why)) continue;
        seen.add(why);
        hold(customer, why);
        warnings.push(`${provider} ${why}, for ${customer}: that usage is not compared. Reconcile ${customer} on their own billing period (--customer-periods with a file of customer, start and end).`);
      }
    },
  };
}
