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
 *   - Invoices that are still `open` or `finalized` are not yet issued; `cancelled` ones are ignored.
 *   - Periods are calendar months: 3scale bills by month. Usage is read in UTC; a 3scale account set to another
 *     time zone bills months in that zone, so its totals can differ at the month's edges.
 */
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { currencyDigits, ReadOnlyClient, type ClientOptions } from './http.js';
import { addMinor, exactMinor } from '@kirbege/core';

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
  return period.start.slice(0, 7);
}

const unwrap = <T>(list: Record<string, T>[] | undefined, key: string): T[] => (list ?? []).map((e) => e[key]!).filter(Boolean);

interface Application { id: number; state: string; plan_name?: string; service_id?: number }

async function applications(client: ReadOnlyClient, account: string): Promise<Application[]> {
  const res = await client.get<{ applications?: Record<string, Application>[] }>(`/admin/api/accounts/${encodeURIComponent(account)}/applications.json`);
  return unwrap(res.applications, 'application');
}

export async function fetchThreescaleUsage(
  client: ReadOnlyClient,
  metric: string,
  customers: string[],
  period: Period,
): Promise<{ totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; unread: Record<string, string> }> {
  monthOf(period);
  const totals: Record<string, string> = {};
  const warnings: string[] = [];
  const unread: Record<string, string> = {};
  const until = new Date(Date.parse(period.end) - 1000).toISOString().replace('T', ' ').slice(0, 19);
  for (const customer of customers) {
    const apps = await applications(client, customer);
    if (apps.length === 0) {
      warnings.push(`3scale account ${customer} has no applications: its usage is not compared (check the account ID; if it is right, nothing bills its usage).`);
      unread[customer] = 'no 3scale application';
      continue;
    }
    let sum = new Decimal(0);
    for (const app of apps) {
      const res = await client.get<{ total?: number | string }>(`/stats/applications/${app.id}/usage.json`, {
        metric_name: metric, since: period.start.slice(0, 10), until, granularity: 'day', timezone: 'UTC', skip_change: 'true',
      });
      sum = sum.plus(String(res.total ?? 0));
      if (app.state !== 'live' && Number(res.total ?? 0) > 0) warnings.push(`3scale application ${app.id} of account ${customer} is ${app.state} but has usage this month.`);
    }
    totals[customer] = sum.toString();
  }
  return { totals, byValue: {}, warnings, unread };
}

interface Metric { id: number; system_name: string }

/** Every metric ID with this system name, across the provider's services (each service has its own "hits"). */
async function metricIds(client: ReadOnlyClient, systemName: string): Promise<Set<number>> {
  const ids = new Set<number>();
  for (let page = 1; ; page++) {
    const res = await client.get<{ services?: Record<string, { id: number }>[] }>('/admin/api/services.json', { page, per_page: 500 });
    const services = unwrap(res.services, 'service');
    for (const s of services) {
      const m = await client.get<{ metrics?: Record<string, Metric>[] }>(`/admin/api/services/${s.id}/metrics.json`);
      for (const x of unwrap(m.metrics, 'metric')) if (x.system_name === systemName) ids.add(x.id);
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
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const month = monthOf(period);
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  const linkOfMetric = new Map<number, ThreescalePlanLink>();
  for (const l of links) for (const id of await metricIds(client, l.metric)) linkOfMetric.set(id, l);
  if (links.length && linkOfMetric.size === 0) warnings.push(`No 3scale metric is named ${links.map((l) => l.metric).join(' or ')}; no invoice line can be read as usage.`);

  for (const customer of customers) {
    const list: Invoice[] = [];
    for (let page = 1; ; page++) {
      const res = await client.get<{ invoices?: Record<string, Invoice>[] }>(`/api/accounts/${encodeURIComponent(customer)}/invoices.json`, { month, page, per_page: INVOICE_PAGE });
      const got = unwrap(res.invoices, 'invoice');
      list.push(...got);
      if (got.length < INVOICE_PAGE) break;
    }
    for (const inv of list) {
      if (inv.state === 'cancelled') continue;
      const name = inv.friendly_id ?? String(inv.id);
      if (inv.state === 'open' || inv.state === 'finalized') { warnings.push(`3scale invoice ${name} for ${customer} is ${inv.state}, not yet issued; it is not compared until it is.`); continue; }
      const digits = currencyDigits(inv.currency);
      const res = await client.get<{ line_items?: Record<string, LineItem>[] }>(`/api/invoices/${inv.id}/line_items.json`);
      const lines: NormalizedInvoiceLine[] = [];
      for (const l of unwrap(res.line_items, 'line_item')) {
        const exact = new Decimal(String(l.cost)).times(new Decimal(10).pow(digits));
        const amountMinor = exactMinor(exact.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(), `3scale invoice ${name} line ${l.id}`);
        if (!exact.isInteger()) warnings.push(`3scale invoice ${name} line ${l.id} costs ${String(l.cost)} ${inv.currency}, finer than the currency's smallest unit; read as rounded half up.`);
        const description = l.name ?? l.description ?? `line ${l.id}`;
        const link = l.type === 'LineItem::VariableCost' && l.metric_id != null ? linkOfMetric.get(l.metric_id) : undefined;
        if (link) {
          customerPlans[customer] ??= link.plan;
          lines.push({ id: String(l.id), kind: 'usage', description, quantity: new Decimal(String(l.quantity ?? 0)).toString(), amountMinor, priceRef: link.metric, period });
        } else {
          lines.push({ id: String(l.id), kind: l.type === 'LineItem::PlanCost' ? 'base_fee' : 'other', description, amountMinor, period });
        }
      }
      invoices.push({ id: name, customer, period, currency: inv.currency.toLowerCase(), status: inv.state, lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), source: 'threescale' });
    }
  }
  return { invoices, customerPlans, warnings };
}
