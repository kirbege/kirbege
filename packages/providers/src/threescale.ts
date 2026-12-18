/**
 * Red Hat 3scale API Management, read-only. Built from 3scale's own server code (3scale/porta @ 0fb2ef9,
 * 2026-12-02): its API docs (doc/active_docs), JSON representers and billing code. Not run against a live 3scale.
 *
 *   - Customers are 3scale developer (buyer) account IDs. Usage is counted per application, so each account's
 *     applications are summed (`GET /admin/api/accounts/{id}/applications.json`, then
 *     `GET /stats/applications/{id}/usage.json` per application, for the plan's metric).
 *   - Invoices: `GET /api/accounts/{id}/invoices.json?month=YYYY-MM`, then each invoice's line items. 3scale bills
 *     usage as one `LineItem::VariableCost` line per application and metric (app/lib/finance/variable_cost.rb),
 *     with the metric's total as quantity and the cost of its pricing rules as cost. Lines that cost nothing are
 *     never written, so usage inside a free allowance has no line.
 *   - Costs come as JSON numbers in major units (the representer calls to_f). They are read through their decimal
 *     text, never added as floats.
 *   - The token goes in HTTP Basic auth (porta accepts it there, app/lib/api_authentication), never in the URL,
 *     so it cannot end up in a server or proxy log. 3scale has no test mode, so every read needs consent.
 *   - A trial: 3scale bills no usage of an application in one (variable_cost.rb), and from the start of the day it ends.
 *     The API does not give that time. It is worked out as 3scale does when the application is made
 *     (app/models/contract/trial.rb): its creation and the trial days of its plan. An application moved to another plan
 *     keeps the first plan's trial, which nobody can read: the plan it is on now is the one asked.
 *   - Invoices that are still `open` or `finalized` are not yet issued; `cancelled` ones are ignored.
 *   - Periods are calendar months: 3scale bills by month. Usage is read in UTC; a 3scale account set to another
 *     time zone bills months in that zone, so its totals can differ at the month's edges.
 */
import { Decimal } from '@kirbege/core';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { besideBilled, currencyDigits, billsUnits, heldInvoices, ms, ReadOnlyClient, type ClientOptions, type InvoiceRead, type NotBilled, type Span, type UsageRead, uncovered, usageTally, meterKind } from './http.js';
import { addMinor, exactMinor, plansBilled } from '@kirbege/core';

export const threescaleClient = (token: string | undefined, adminUrl: string | undefined, opts: ClientOptions = {}) => {
  const base = opts.baseUrl ?? adminUrl;
  if (!base) throw new Error('Which 3scale admin portal? Set THREESCALE_ADMIN_URL (for example https://acme-admin.3scale.net).');
  return new ReadOnlyClient('3scale', token, 'THREESCALE_ACCESS_TOKEN', base, { ...opts, baseUrl: base, basicAuth: true });
};

export interface ThreescalePlanLink { plan: string; metric: string }

export function threescalePlanLinks(file: TestFile): ThreescalePlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.threescale?.metric ? [{ plan, metric: p.threescale.metric }] : []));
}

type Period = { start: string; end: string };

/** The period as one calendar month in UTC ("2026-01"), or an error: 3scale bills by month. */
function monthOf(period: Period): string {
  const s = new Date(period.start);
  const e = new Date(period.end);
  const next = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1));
  if (s.getUTCDate() !== 1 || s.getUTCHours() + s.getUTCMinutes() + s.getUTCSeconds() !== 0 || e.getTime() !== next.getTime()) {
    throw new Error(`3scale bills by calendar month; ${period.start} to ${period.end} is not one. Use a period such as 2026-01.`);
  }
  return s.toISOString().slice(0, 7);
}

const unwrap = <T>(list: Record<string, T>[] | undefined, key: string): T[] => (list ?? []).map((e) => e[key]!).filter(Boolean);

interface Application { id: number; state: string; created_at?: string; plan_id?: number; plan_name?: string; service_id?: number }

async function applications(client: ReadOnlyClient, account: string): Promise<Application[]> {
  const res = await client.get<{ applications?: Record<string, Application>[] }>(`/admin/api/accounts/${encodeURIComponent(account)}/applications.json`);
  return unwrap(res.applications, 'application');
}

const DAY = 86_400_000;

/** When an application's usage began to be billed: the start of the day its trial ended. Null where that cannot be read. */
function trialReader(client: ReadOnlyClient) {
  const daysOf = new Map<string, Promise<number | null>>();
  return async (app: Application): Promise<number | null> => {
    if (!app.created_at || app.plan_id === undefined || app.service_id === undefined) return null;
    const path = `/admin/api/services/${app.service_id}/application_plans/${app.plan_id}.json`;
    if (!daysOf.has(path)) {
      daysOf.set(path, client.get<{ application_plan?: { trial_period_days?: number | null } }>(path).then((r) => (r.application_plan ? r.application_plan.trial_period_days ?? 0 : null), (err: unknown) => {
        if ([403, 404].includes((err as { status?: number }).status ?? 0)) return null;
        throw err;
      }));
    }
    const days = await daysOf.get(path)!;
    return days === null ? null : days === 0 ? 0 : Math.floor((ms(app.created_at) + days * DAY) / DAY) * DAY;
  };
}

/** The total of a metric 3scale counted for an application from `since` (the start of a day, in UTC) to the period's end; null when it gives none. */
async function usageOf(client: ReadOnlyClient, app: Application, metric: string, since: number, period: Period): Promise<string | null> {
  const res = await client.get<{ total?: number | string }>(`/stats/applications/${app.id}/usage.json`, {
    metric_name: metric, since: new Date(since).toISOString().slice(0, 10), until: new Date(ms(period.end) - 1000).toISOString().replace('T', ' ').slice(0, 19), granularity: 'day', timezone: 'UTC', skip_change: 'true',
  });
  return res.total === undefined || res.total === null ? null : String(res.total);
}

export async function fetchThreescaleUsage(
  client: ReadOnlyClient,
  metric: string,
  customers: string[],
  period: Period,
): Promise<UsageRead> {
  monthOf(period);
  const tally = usageTally('3scale', customers);
  // A 3scale metric adds up the hits reported to it, each with its own number (porta, app/lib/stats).
  tally.counts(meterKind('sum'));
  const trialEnd = trialReader(client);
  const [start, end] = [ms(period.start), ms(period.end)];
  for (const customer of customers) {
    const apps = await applications(client, customer);
    if (apps.length === 0) {
      tally.unknown(customer, 'no 3scale application', `3scale account ${customer} has no applications: its usage is not compared (check the account ID; if it is right, nothing bills its usage).`);
      continue;
    }
    const spans: Span[] = [];
    for (const app of apps) {
      const noTotal = () => tally.unknown(customer, `3scale gave no total for application ${app.id}`, `3scale gave no total for application ${app.id} of account ${customer}: its usage is not compared.`);
      const all = await usageOf(client, app, metric, start, period);
      if (all === null) { noTotal(); continue; }
      const used = new Decimal(all);
      if (app.state !== 'live' && !used.isZero()) tally.warn(`3scale application ${app.id} of account ${customer} is ${app.state} but has usage this month.`);
      const trial = await trialEnd(app);
      if (trial === null && !used.isZero()) {
        tally.unknown(customer, `whether application ${app.id} was in a free trial could not be read`, `3scale does not bill usage of an application in a trial, and whether application ${app.id} of account ${customer} was in one could not be read (its creation, or the trial days of its plan): its usage is not compared.`);
        continue;
      }
      const from = Math.max(start, trial ?? start);
      const paid = from === start ? all : from >= end ? '0' : await usageOf(client, app, metric, from, period);
      if (paid === null) { noTotal(); continue; }
      const free = used.minus(paid);
      if (!free.isZero()) {
        tally.notBilled(customer, { units: free, at: { from: start, to: Math.min(from, end) }, on: `application ${app.id}` });
        tally.warn(`3scale application ${app.id} of account ${customer} was in a free trial until ${new Date(from).toISOString().slice(0, 10)}, by its creation and its plan's trial days: 3scale does not bill the ${free.toString()} units it used in it, so they are not counted.`);
      }
      if (from >= end) continue;
      spans.push({ from, to: end });
      tally.add(customer, paid, undefined, app.id);
    }
    if (spans.length === 0) {
      tally.unknown(customer, 'their applications were in a free trial all of this period', `Every 3scale application of account ${customer} was in a free trial all of this period: its usage is not compared (3scale bills none of it).`);
      tally.ran(customer, [], period);
      continue;
    }
    tally.ran(customer, spans, period);
    tally.read(customer);
  }
  return tally.done();
}

interface Metric { id: number; system_name: string }

/** Every metric ID with this system name, and its service, across the provider's services (each service has its own "hits"). */
async function metricIds(client: ReadOnlyClient, systemName: string): Promise<Map<number, number>> {
  const ids = new Map<number, number>();
  for (let page = 1; ; page++) {
    const res = await client.get<{ services?: Record<string, { id: number }>[] }>('/admin/api/services.json', { page, per_page: 500 });
    const services = unwrap(res.services, 'service');
    for (const s of services) {
      const m = await client.get<{ metrics?: Record<string, Metric>[] }>(`/admin/api/services/${s.id}/metrics.json`);
      for (const x of unwrap(m.metrics, 'metric')) if (x.system_name === systemName) ids.set(x.id, s.id);
    }
    if (services.length < 500) break;
  }
  return ids;
}

interface Invoice { id: number; friendly_id?: string; state: string; currency: string; period?: string }
interface LineItem { id: number; name?: string; description?: string; quantity?: number | string | null; cost: number | string; metric_id?: number | null; type?: string; contract_id?: number | null }

const INVOICE_PAGE = 20; // the Billing API's default and maximum

export async function fetchThreescaleInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: Period,
  links: ThreescalePlanLink[],
): Promise<InvoiceRead> {
  const month = monthOf(period);
  const invoices: NormalizedInvoice[] = [];
  const parts: Record<string, string[]> = {};
  const warnings: string[] = [];
  const { heldBack, hold } = heldInvoices();
  const trialEnd = trialReader(client);
  const subscribed: Record<string, Period[]> = {};
  const [start, end] = [ms(period.start), ms(period.end)];
  const plans = plansBilled('3scale', links.map((l) => ({ plan: l.plan, usage: l.metric })));
  const linkOfMetric = new Map<number, string>();
  const services = new Set<number>();
  for (const metric of new Set(links.map((l) => l.metric))) for (const [id, service] of await metricIds(client, metric)) { linkOfMetric.set(id, metric); services.add(service); }
  if (links.length && linkOfMetric.size === 0) warnings.push(`No 3scale metric is named ${links.map((l) => l.metric).join(' or ')}; no invoice line can be read as usage.`);

  for (const customer of customers) {
    const list: Invoice[] = [];
    // Each application is priced on its own, and one whose usage costs nothing has no line: they are read as well.
    const apps = (await applications(client, customer)).filter((a) => a.service_id === undefined || services.has(a.service_id));
    if (apps.length > 1) parts[customer] = apps.map((a) => String(a.id));
    // An application in a trial has no usage line, and its usage is in the records like any other.
    const spans: Span[] = [];
    const free: NotBilled[] = [];
    for (const app of apps) {
      const trial = await trialEnd(app);
      const from = Math.max(start, trial ?? start);
      if (from < end) spans.push({ from, to: end });
      if (trial !== null && from === start) continue;
      for (const metric of new Set(links.map((l) => l.metric))) {
        const all = await usageOf(client, app, metric, start, period);
        const used = new Decimal(all ?? 0);
        if (trial === null) {
          if (!used.isZero()) hold(customer, `whether application ${app.id} was in a free trial, whose usage 3scale does not bill, could not be read`);
          continue;
        }
        free.push({ units: used.minus(from >= end ? 0 : await usageOf(client, app, metric, from, period) ?? 0), at: { from: start, to: Math.min(from, end) }, on: `application ${app.id}` });
      }
    }
    const beside = besideBilled(free, spans);
    if (beside) { hold(customer, beside); warnings.push(`3scale: ${beside} (a free trial). Your records do not say which of their usage that is, so ${customer}'s invoices are not compared.`); }
    else if (apps.length && uncovered([{ from: start, to: end }], spans).length) subscribed[customer] = spans.map((s) => ({ start: new Date(s.from).toISOString(), end: new Date(s.to).toISOString() }));
    for (let page = 1; ; page++) {
      const res = await client.get<{ invoices?: Record<string, Invoice>[] }>(`/api/accounts/${encodeURIComponent(customer)}/invoices.json`, { month, page, per_page: INVOICE_PAGE });
      const got = unwrap(res.invoices, 'invoice');
      list.push(...got);
      if (got.length < INVOICE_PAGE) break;
    }
    for (const inv of list) {
      if (inv.state === 'cancelled') continue;
      const name = inv.friendly_id ?? String(inv.id);
      if (inv.state === 'open' || inv.state === 'finalized') { warnings.push(`3scale invoice ${name} for ${customer} is ${inv.state}, not yet issued; it is not compared until it is.`); hold(customer, `invoice ${name} is ${inv.state}`); continue; }
      const digits = currencyDigits(inv.currency);
      const res = await client.get<{ line_items?: Record<string, LineItem>[] }>(`/api/invoices/${inv.id}/line_items.json`);
      const lines: NormalizedInvoiceLine[] = [];
      for (const l of unwrap(res.line_items, 'line_item')) {
        const exact = new Decimal(String(l.cost)).times(new Decimal(10).pow(digits));
        const amountMinor = exactMinor(exact.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(), `3scale invoice ${name} line ${l.id}`);
        if (!exact.isInteger()) warnings.push(`3scale invoice ${name} line ${l.id} costs ${String(l.cost)} ${inv.currency}, finer than the currency's smallest unit; read as rounded half up.`);
        const description = l.name ?? l.description ?? `line ${l.id}`;
        const metric = l.type === 'LineItem::VariableCost' && l.metric_id != null ? linkOfMetric.get(l.metric_id) : undefined;
        if (metric) {
          plans.bills(customer, metric, { quantity: l.quantity ?? 0 });
          lines.push({ id: String(l.id), kind: 'usage', description, quantity: new Decimal(String(l.quantity ?? 0)).toString(), amountMinor, priceRef: metric, period, ...(l.contract_id != null ? { subscription: String(l.contract_id) } : {}) });
        } else {
          // Usage of a metric no plan names; where 3scale names none, which one it is cannot be told.
          const unmatched = l.type === 'LineItem::VariableCost' && billsUnits(l.quantity) ? { unmatchedUsage: l.metric_id != null ? 'other_meter' as const : 'unknown' as const } : {};
          const fee = l.type === 'LineItem::PlanCost';
          lines.push({ id: String(l.id), kind: fee ? 'base_fee' : 'other', description, ...(fee && l.quantity != null && l.quantity !== '' ? { quantity: new Decimal(String(l.quantity)).toString() } : {}), amountMinor, period, ...unmatched });
        }
      }
      invoices.push({ id: name, customer, period, currency: inv.currency.toLowerCase(), status: inv.state, creditUnknown: '3scale does not show prepaid credit on its invoices', minorUnitDigits: digits, lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), creditNotesUnread: true, source: 'threescale' });
    }
  }
  return { invoices, ...plans.settle(invoices.map((i) => i.customer)), ...(Object.keys(parts).length ? { parts } : {}), ...(Object.keys(subscribed).length ? { subscribed } : {}), warnings, heldBack };
}
