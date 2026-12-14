/**
 * Source adapters: how a Kirbege user exports each application's usage as a ledger. Each reads the application
 * over its own API (never the usage bus the billing pipeline reads), applies the documented billing contract, and
 * writes the CSV that `kirbege assure --ledger` reads.
 *
 *   PostHog     HogQL through the query API (POST /api/projects/:id/query), one page at a time
 *   Trigger.dev GET /api/v1/runs, cursor pagination; one row per run for task runs, one for its compute seconds
 *   QuestDB     SQL through /exp (CSV); the ingest log, cross-checked against the rows actually stored
 *
 * Duplicate suppression: an application can hold the same usage twice (PostHog keeps a retried capture under the same
 * uuid). The ledger is keyed on the idempotency key, so the adapter keeps the first and counts the rest.
 */
import type { MeterId } from './model.js';

export interface LedgerRow {
  id: string;
  customer: string;
  quantity: string;
  timestamp: string;
  billable: boolean;
  event_type: MeterId;
  source: string;
}

export interface SourceExport {
  rows: LedgerRow[];
  /** Records found more than once under one idempotency key. */
  duplicatesSuppressed: number;
  notes: string[];
}

export interface Endpoint {
  url: string;
  key?: string;
}

/** The range every adapter exports: the period, and a week after it for late usage. */
export const EXPORT_RANGE = { from: '2026-11-01T00:00:00Z', to: '2026-12-08T00:00:00Z' } as const;

async function call(ep: Endpoint, path: string, init: { method?: string; body?: string } = {}): Promise<Response> {
  const res = await fetch(`${ep.url}${path}`, {
    method: init.method ?? 'GET',
    headers: { ...(ep.key ? { authorization: `Bearer ${ep.key}` } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) },
    ...(init.body ? { body: init.body } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}

// ------------------------------------------------------------------ PostHog

export const POSTHOG_PAGE = 5000;
export const posthogQuery = (offset: number) =>
  `SELECT uuid, event, timestamp, properties.account, properties.internal FROM events WHERE timestamp >= toDateTime('${EXPORT_RANGE.from.slice(0, 19).replace('T', ' ')}') AND timestamp < toDateTime('${EXPORT_RANGE.to.slice(0, 19).replace('T', ' ')}') ORDER BY uuid LIMIT ${POSTHOG_PAGE} OFFSET ${offset}`;

export async function exportPostHog(ep: Endpoint, projectId: string): Promise<SourceExport> {
  const rows: LedgerRow[] = [];
  const seen = new Set<string>();
  let dups = 0;
  for (let offset = 0; ; offset += POSTHOG_PAGE) {
    const res = await call(ep, `/api/projects/${projectId}/query`, { method: 'POST', body: JSON.stringify({ query: { kind: 'HogQLQuery', query: posthogQuery(offset) } }) });
    const page = (await res.json()) as { results: [string, string, string, string, boolean | null][] };
    for (const [uuid, event, timestamp, account, internal] of page.results) {
      if (seen.has(uuid)) { dups++; continue; }
      seen.add(uuid);
      rows.push({ id: uuid, customer: account, quantity: '1', timestamp, billable: internal !== true, event_type: event === 'api_request' ? 'posthog_api_requests' : 'posthog_events', source: 'posthog' });
    }
    if (page.results.length < POSTHOG_PAGE) break;
  }
  return { rows, duplicatesSuppressed: dups, notes: [] };
}

// ------------------------------------------------------------------ Trigger.dev

interface RunsPage {
  data: { id: string; status: string; finishedAt: string; durationMs: number; tags: string[]; isTest: boolean }[];
  pagination: { next?: string };
}

const thousandths = (n: number) => `${Math.floor(n / 1000)}${n % 1000 ? `.${String(n % 1000).padStart(3, '0').replace(/0+$/, '')}` : ''}`;

export async function exportTrigger(ep: Endpoint): Promise<SourceExport> {
  const rows: LedgerRow[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let dups = 0;
  // Runs created up to a day before the period can finish inside it.
  const from = new Date(Date.parse(EXPORT_RANGE.from) - 86_400_000).toISOString();
  let after: string | undefined;
  for (;;) {
    const q = new URLSearchParams({ 'page[size]': '100', 'filter[createdAt][from]': from, 'filter[createdAt][to]': EXPORT_RANGE.to, ...(after ? { 'page[after]': after } : {}) });
    const page = (await (await call(ep, `/api/v1/runs?${q}`)).json()) as RunsPage;
    for (const run of page.data) {
      if (run.isTest) continue;
      if (seen.has(run.id)) { dups++; continue; }
      seen.add(run.id);
      const account = run.tags.find((t) => t.startsWith('acct:'))?.slice(5);
      if (!account) { notes.push(`run ${run.id} has no acct: tag`); continue; }
      // Contract: completed runs are billed per run; compute is billed for every run.
      rows.push({ id: `${run.id}:run`, customer: account, quantity: '1', timestamp: run.finishedAt, billable: run.status === 'COMPLETED', event_type: 'trigger_task_runs', source: 'triggerdev' });
      rows.push({ id: `${run.id}:compute`, customer: account, quantity: thousandths(run.durationMs), timestamp: run.finishedAt, billable: true, event_type: 'trigger_compute_seconds', source: 'triggerdev' });
    }
    if (!page.pagination.next) break;
    after = page.pagination.next;
  }
  return { rows, duplicatesSuppressed: dups, notes };
}

// ------------------------------------------------------------------ QuestDB

const range = `timestamp >= '${EXPORT_RANGE.from}' AND timestamp < '${EXPORT_RANGE.to}'`;
export const QUESTDB_QUERIES = {
  batches: `SELECT batch_id, tenant, row_count, timestamp FROM ingest_log WHERE ${range} ORDER BY batch_id`,
  stored: 'SELECT tenant, count() n FROM tenant_metrics ORDER BY tenant',
  storage: `SELECT snapshot_id, tenant, gb_hundredths, hours, timestamp FROM storage_snapshots WHERE ${range} ORDER BY snapshot_id`,
};

/** RFC 4180 enough for QuestDB's /exp: quoted strings, no embedded quotes in this data. */
const parseCsv = (text: string): Record<string, string>[] => {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const cols = head!.split(',').map((c) => c.replace(/^"|"$/g, ''));
  return lines.filter(Boolean).map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i]!, v.replace(/^"|"$/g, '')])));
};

const hundredths = (n: bigint) => `${n / 100n}${n % 100n ? `.${String(n % 100n).padStart(2, '0').replace(/0$/, '')}` : ''}`;

export async function exportQuestDb(ep: Endpoint): Promise<SourceExport> {
  const q = async (sql: string) => parseCsv(await (await call(ep, `/exp?${new URLSearchParams({ query: sql })}`)).text());
  const rows: LedgerRow[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let dups = 0;
  const logged = new Map<string, number>();
  for (const b of await q(QUESTDB_QUERIES.batches)) {
    if (seen.has(b.batch_id!)) { dups++; continue; }
    seen.add(b.batch_id!);
    rows.push({ id: b.batch_id!, customer: b.tenant!, quantity: b.row_count!, timestamp: b.timestamp!, billable: true, event_type: 'questdb_rows_ingested', source: 'questdb' });
    logged.set(b.tenant!, (logged.get(b.tenant!) ?? 0) + Number(b.row_count));
  }
  // The ingest log is what the tenants are billed from; the table itself says how many rows really arrived.
  for (const s of await q(QUESTDB_QUERIES.stored)) {
    if (logged.get(s.tenant!) !== Number(s.n)) notes.push(`QuestDB holds ${s.n} rows for ${s.tenant}; its ingest log says ${logged.get(s.tenant!) ?? 0}`);
  }
  for (const s of await q(QUESTDB_QUERIES.storage)) {
    if (seen.has(s.snapshot_id!)) { dups++; continue; }
    seen.add(s.snapshot_id!);
    rows.push({ id: s.snapshot_id!, customer: s.tenant!, quantity: hundredths(BigInt(s.gb_hundredths!) * BigInt(s.hours!)), timestamp: s.timestamp!, billable: true, event_type: 'questdb_storage_gb_hours', source: 'questdb' });
  }
  return { rows, duplicatesSuppressed: dups, notes };
}

export function ledgerCsv(rows: readonly LedgerRow[]): string {
  return ['id,customer,quantity,timestamp,billable,event_type,source', ...rows.map((r) => [r.id, r.customer, r.quantity, r.timestamp, r.billable, r.event_type, r.source].join(','))].join('\n') + '\n';
}
