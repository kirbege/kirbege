/**
 * Where findings come from: a report file written by `kirbege assure -o report.json`, or the Kirbege hub's API.
 * Both are read only. The hub source sends GET requests and nothing else, so an assistant using this server can read
 * findings but never upload, change a status or approve anything.
 */
import { readFileSync } from 'node:fs';
import { formatMinor, type AssuranceReport, type Confidence, type ExplainInput, explainInputOf } from '@kirbege/core';
import { fetchText, HttpAbortError, HttpResponseTooLargeError, HttpTimeoutError, timeLimit } from '@kirbege/core';

export interface Finding extends ExplainInput {
  /** The amount as Kirbege formats it, e.g. "123.45 USD"; null when not priced. */
  amount: string | null;
}

export interface FindingFilter {
  confidence?: Confidence;
  /** Workflow status (new, acknowledged, investigating, correction_prepared, recovered, accepted_risk, false_positive) or stored status (open, resolved, ignored). */
  status?: string;
  customer?: string;
  category?: string;
  /** Open findings only (the default). */
  openOnly?: boolean;
  limit?: number;
}

export interface Summary {
  source: string;
  period?: { start: string; end: string };
  /** The currency of every finding, or null when there are none or they are in more than one. */
  currency: string | null;
  findings: { total: number; open: number; byConfidence: Record<Confidence, number>; /** True when the source returned its maximum: the counts are at least these. */ truncated?: boolean };
  /** Kirbege's own revenue-at-risk numbers, confirmed and potential kept apart. Null when the source has none. */
  revenueAtRisk: unknown;
}

export interface FindingSource {
  describe(): string;
  summary(): Promise<Summary>;
  findings(filter: FindingFilter): Promise<Finding[]>;
  /** The finding as the source holds it (the report's discrepancy or the hub's API record), and its explanation input. */
  finding(id: string): Promise<{ raw: unknown; finding: Finding } | null>;
}

const OPEN = new Set(['open', 'new', 'acknowledged', 'investigating', 'correction_prepared']);
const amountText = (minor: number | null, digits: number, currency: string) => (minor === null ? null : `${formatMinor(minor, digits)} ${currency.toUpperCase()}`);
const ID = /^disc_[0-9a-f]{16}$/;
/** The most findings the hub's list endpoint returns in one request. */
const HUB_MAX = 5000;

function applyFilter(rows: Finding[], f: FindingFilter): Finding[] {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  return rows.filter((r) => (!f.confidence || r.confidence === f.confidence)
    && (!f.status || r.status === f.status)
    && (!f.customer || r.customer === f.customer)
    && (!f.category || r.category === f.category)
    && (f.openOnly === false || OPEN.has(r.status ?? 'open'))).slice(0, limit);
}

function countBy(rows: Finding[]): Summary['findings'] {
  const byConfidence: Record<Confidence, number> = { confirmed: 0, potential: 0, investigate: 0 };
  let open = 0;
  for (const r of rows) {
    if (!OPEN.has(r.status ?? 'open')) continue;
    open++;
    byConfidence[r.confidence]++;
  }
  return { total: rows.length, open, byConfidence };
}

/** A report file from `kirbege assure -o report.json`. Read once, when the server starts. */
export function reportSource(path: string): FindingSource {
  let report: AssuranceReport;
  try {
    report = JSON.parse(readFileSync(path, 'utf8')) as AssuranceReport;
  } catch (err) {
    throw new Error(`Could not read the report ${path}: ${(err as Error).message}`);
  }
  if (!report || !Array.isArray(report.discrepancies) || !report.period || typeof report.currency !== 'string') throw new Error(`${path} is not a Kirbege report (kirbege assure -o report.json)`);
  const digits = report.minorUnitDigits ?? 2;
  const all: Finding[] = report.discrepancies.map((d) => ({ ...explainInputOf(d, digits), amount: amountText(d.impact.amountMinor, digits, d.impact.currency) }));
  return {
    describe: () => `report ${path.split(/[\\/]/).pop()}`,
    summary: async () => ({ source: `report for ${report.period.start} to ${report.period.end}`, period: report.period, currency: report.currency, findings: countBy(all), revenueAtRisk: report.exposure ?? null }),
    findings: async (f) => applyFilter(all, f),
    finding: async (id) => {
      const d = report.discrepancies.find((x) => x.id === id);
      return d ? { raw: d, finding: all.find((x) => x.id === id)! } : null;
    },
  };
}

export type HubFetch = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal?: AbortSignal; redirect?: 'manual' }) => Promise<{ status: number; headers?: { get(name: string): string | null }; text: () => Promise<string>; body?: unknown }>;

/** Limits on one request to the hub. An assistant waits on every tool call: a hub that stalls must end in an error, not in silence. */
export interface HubSourceOptions {
  /** One request, to the end of its answer (default 30 s; KIRBEGE_HUB_TIMEOUT_MS). */
  timeoutMs?: number;
  /** The largest answer read (default 64 MiB; KIRBEGE_HUB_MAX_RESPONSE_BYTES). Larger ones are refused, not held in memory. */
  maxResponseBytes?: number;
  /** Cancels requests in flight (the server shutting down). */
  signal?: AbortSignal;
}
export const HUB_TIMEOUT_MS = 30_000;
export const HUB_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** The limits from the environment: whole positive numbers, or an error that names the variable. */
export function hubOptionsFromEnv(env: Record<string, string | undefined>): HubSourceOptions {
  const read = (name: string): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) throw new Error(`${name} must be a whole number greater than 0, got "${raw}"`);
    return Number(raw);
  };
  const timeoutMs = read('KIRBEGE_HUB_TIMEOUT_MS');
  const maxResponseBytes = read('KIRBEGE_HUB_MAX_RESPONSE_BYTES');
  return { ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}) };
}

/** The hub address: https only, except a local development hub (the CLI's rule). */
export function hubAddress(raw: string | undefined): string {
  if (!raw) throw new Error('Set KIRBEGE_HUB_URL to the hub address, or pass --report <file>');
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('The hub address (KIRBEGE_HUB_URL) is not a URL'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new Error('The hub address must use https (plain http is allowed only for localhost)');
  return u.origin + u.pathname.replace(/\/$/, '');
}

interface ApiFinding {
  id: string; periodStart: string; periodEnd: string; customer: string; customerName?: string | null; category: string; confidence: Confidence; title: string;
  impactMinor: number | null; currency: string; /** The finding's own, where the hub sends it. */ minorUnitDigits?: number; evidence: { kind: string; ref: string; detail: string }[]; workflow: string;
  recovery?: { text: string; deadline: string | null } | null;
}

/** The hub's read API for one project (the token's). Only GET requests are ever sent. */
export function hubSource(url: string, token: string, fetchImpl?: HubFetch, opts: HubSourceOptions = {}): FindingSource {
  if (!/^kbk_[0-9A-Za-z]{43}$/.test(token)) throw new Error('KIRBEGE_HUB_TOKEN must be a hub API token (kbk_...)');
  const base = hubAddress(url);
  const f: HubFetch = fetchImpl ?? ((u, init) => globalThis.fetch(u, init));
  const timeoutMs = timeLimit(opts.timeoutMs, HUB_TIMEOUT_MS, 'timeoutMs');
  const maxBytes = timeLimit(opts.maxResponseBytes, HUB_MAX_RESPONSE_BYTES, 'maxResponseBytes');
  const get = async (path: string): Promise<unknown> => {
    let res;
    try {
      // One limit for the whole request, connecting and reading the answer alike; the answer's size is bounded too.
      res = await fetchText(f, `${base}${path}`, { method: 'GET' as const, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'manual' as const }, { timeoutMs, maxBytes, ...(opts.signal ? { signal: opts.signal } : {}) });
    } catch (err) {
      // These three carry no URL, header or body. Anything else is the transport's own message: the token is taken out.
      if (err instanceof HttpTimeoutError) throw new Error(err.phase === 'body' ? `The hub started to answer but did not finish within ${timeoutMs} ms` : `The hub did not answer within ${timeoutMs} ms`);
      if (err instanceof HttpAbortError) throw new Error('The request to the hub was cancelled');
      if (err instanceof HttpResponseTooLargeError) throw new Error(`The hub's answer is larger than ${maxBytes} bytes: narrow the request (a customer, a category), or raise KIRBEGE_HUB_MAX_RESPONSE_BYTES`);
      throw new Error(`Could not reach the hub: ${String((err as Error)?.message ?? err).split(token).join('[REDACTED]')}`);
    }
    // Not followed, as in the CLI: the request names customers, and its answer is read as the hub's.
    if (res.status >= 300 && res.status < 400) throw new Error(`The hub's address answered with a redirect (HTTP ${res.status}), which is not followed: set KIRBEGE_HUB_URL to the address the hub itself answers on`);
    const text = res.text;
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw new Error(`The hub answered HTTP ${res.status} without JSON`); }
    if (res.status === 404) return null;
    if (res.status >= 300) throw new Error(`The hub refused the request (HTTP ${res.status}): ${String((json as { error?: string } | null)?.error ?? '').split(token).join('[REDACTED]').slice(0, 300)}`);
    return json;
  };
  // Each finding carries its own currency's digits: the ones beside the list are the project's currency's.
  const toFinding = (a: ApiFinding, listed: number | undefined): Finding => {
    const digits = a.minorUnitDigits ?? listed ?? 2;
    return {
    id: a.id, title: a.title, category: a.category, confidence: a.confidence, customer: a.customer, customerName: a.customerName ?? null,
    period: { start: a.periodStart, end: a.periodEnd }, amountMinor: a.impactMinor, currency: a.currency, minorUnitDigits: digits, evidence: a.evidence,
    recovery: a.recovery ? { text: a.recovery.text, deadline: a.recovery.deadline } : null, status: a.workflow, amount: amountText(a.impactMinor, digits, a.currency),
    };
  };
  const list = async (query: string) => {
    const r = await get(`/api/v1/discrepancies?${query}`) as { data: ApiFinding[]; minorUnitDigits?: number };
    return r.data.map((a) => toFinding(a, r.minorUnitDigits));
  };
  return {
    describe: () => `hub ${new URL(base).host}`,
    summary: async () => {
      const rows = await list(`limit=${HUB_MAX}`);
      const exposure = await get('/api/v1/exposure');
      const currencies = [...new Set(rows.map((r) => r.currency.toLowerCase()))];
      // The hub returns at most HUB_MAX findings: past that, the counts are lower bounds and say so. Revenue at risk
      // comes from the hub's own exposure endpoint, which counts every finding.
      return { source: `hub ${new URL(base).host}`, currency: currencies.length === 1 ? currencies[0]! : null, findings: { ...countBy(rows), ...(rows.length >= HUB_MAX ? { truncated: true } : {}) }, revenueAtRisk: exposure };
    },
    findings: async (filter) => {
      const q = new URLSearchParams({ limit: String(HUB_MAX) });
      if (filter.confidence) q.set('confidence', filter.confidence);
      if (filter.customer) q.set('customer', filter.customer);
      if (filter.category) q.set('category', filter.category);
      return applyFilter(await list(q.toString()), filter);
    },
    finding: async (id) => {
      if (!ID.test(id)) return null;
      const r = await get(`/api/v1/discrepancies/${id}`) as { data: ApiFinding; minorUnitDigits?: number } | null;
      return r ? { raw: r.data, finding: toFinding(r.data, r.minorUnitDigits) } : null;
    },
  };
}
