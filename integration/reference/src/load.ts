/**
 * Loads the QuestDB workload into QuestDB over ILP/HTTP (POST /write), the way a tenant's client would: the tenants'
 * rows themselves (tenant_metrics), the ingest log they are billed from (ingest_log), and the storage snapshots
 * (storage_snapshots). The same code writes to the real container and to the in-memory stand-in.
 */
import type { Endpoint } from './adapters.js';
import { child } from './prng.js';
import type { Workload } from './workloads.js';

const ns = (isoTime: string) => BigInt(Date.parse(isoTime)) * 1_000_000n;
const CHUNK = 20_000;

async function write(ep: Endpoint, lines: string[]): Promise<void> {
  for (let i = 0; i < lines.length; i += CHUNK) {
    const res = await fetch(`${ep.url}/write?precision=n`, { method: 'POST', body: lines.slice(i, i + CHUNK).join('\n') + '\n', signal: AbortSignal.timeout(60_000) });
    if (res.status !== 204) throw new Error(`QuestDB /write: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

async function count(ep: Endpoint, table: string): Promise<number> {
  const res = await fetch(`${ep.url}/exec?${new URLSearchParams({ query: `select count() from ${table}` })}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return -1; // the table may not exist until its first write is applied
  return Number(((await res.json()) as { dataset: number[][] }).dataset[0]![0]);
}

export async function loadQuestDb(ep: Endpoint, w: Workload): Promise<{ rows: number; batches: number; snapshots: number }> {
  const r = child(w.seed, 'questdb-values');
  const metrics: string[] = [];
  const log: string[] = [];
  for (const b of w.questdb.batches) {
    const t = ns(b.timestamp);
    for (let i = 0; i < b.rows; i++) metrics.push(`tenant_metrics,tenant=${b.tenant},batch_id=${b.batchId} value=${(r.next() * 100).toFixed(3)},seq=${i}i ${t + BigInt(i) * 1000n}`);
    log.push(`ingest_log,tenant=${b.tenant} batch_id="${b.batchId}",row_count=${b.rows}i,received_at=${ns(b.receivedAt) / 1000n}t ${t}`);
  }
  const snaps = w.questdb.snapshots.map((s) => `storage_snapshots,tenant=${s.tenant} snapshot_id="${s.snapshotId}",gb_hundredths=${s.gbHundredths}i,hours=${s.hours}i ${ns(s.timestamp)}`);
  await write(ep, metrics);
  await write(ep, log);
  await write(ep, snaps);
  // QuestDB applies writes asynchronously (WAL): wait until every row is readable.
  const want: [string, number][] = [['tenant_metrics', metrics.length], ['ingest_log', log.length], ['storage_snapshots', snaps.length]];
  const deadline = Date.now() + 60_000;
  for (const [table, n] of want) {
    for (;;) {
      const got = await count(ep, table);
      if (got === n) break;
      if (got > n) throw new Error(`QuestDB ${table} holds ${got} rows, ${n} were written: is the database fresh?`);
      if (Date.now() > deadline) throw new Error(`QuestDB ${table}: ${got} of ${n} rows visible after 60 s`);
      await new Promise((res) => setTimeout(res, 250));
    }
  }
  return { rows: metrics.length, batches: log.length, snapshots: snaps.length };
}
