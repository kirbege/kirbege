/**
 * Repeatable workloads for the three reference applications. One seed gives the same records on every run.
 *
 * Each generator writes two things from the same usage:
 *   native  the records in the application's own shape (a PostHog captured event, a Trigger.dev run, a QuestDB ILP
 *           batch and a storage snapshot); these are loaded into the application (or its API emulator), and
 *           Kirbege's source adapters read them back from there.
 *   bus     the canonical usage events the application emits for billing (model.ts), delivered at least once; the
 *           billing pipeline reads its own copy of these, and the oracle reads another.
 *
 * All data is synthetic: account IDs, names, quantities and times are invented.
 */
import { CUSTOMERS, PERIOD, iso, ms, type MeterId, type SourceApp, type UsageEvent } from './model.js';
import { child, type Prng } from './prng.js';

// ------------------------------------------------------------------ native shapes

/** A PostHog captured event as the events table and the HogQL query API return it. */
export interface PostHogEvent {
  uuid: string;
  event: string;
  distinct_id: string;
  timestamp: string;
  /** When PostHog ingested it. */
  _inserted_at: string;
  properties: { account: string; $groups: { account: string }; $lib: string; internal?: boolean; endpoint?: string };
}

/** A Trigger.dev run, as `GET /api/v1/runs` lists it (the fields a usage export needs). */
export interface TriggerRun {
  id: string;
  taskIdentifier: string;
  status: 'COMPLETED' | 'FAILED' | 'CRASHED';
  idempotencyKey: string;
  createdAt: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  tags: string[];
  isTest: boolean;
}

/** One ILP write of a tenant's rows into QuestDB, and its ingest-log entry. */
export interface IngestBatch {
  batchId: string;
  tenant: string;
  rows: number;
  timestamp: string;
  receivedAt: string;
}

/** A 6-hourly storage measurement of a tenant's tables. */
export interface StorageSnapshot {
  snapshotId: string;
  tenant: string;
  /** Hundredths of a GB, so the quantity stays exact. */
  gbHundredths: number;
  hours: number;
  timestamp: string;
}

export interface Workload {
  seed: number;
  posthog: PostHogEvent[];
  trigger: TriggerRun[];
  questdb: { batches: IngestBatch[]; snapshots: StorageSnapshot[] };
  /** Canonical emissions, retries included, in arrival order. */
  bus: UsageEvent[];
}

// ------------------------------------------------------------------ helpers

const START = ms(PERIOD.start);
const END = ms(PERIOD.end);
const SPAN = END - START;
/** A time in the period, on a whole second. */
const inPeriod = (r: Prng) => START + Math.floor((r.next() * SPAN) / 1000) * 1000;
const hundredths = (n: number) => `${Math.floor(n / 100)}${n % 100 ? `.${String(n % 100).padStart(2, '0').replace(/0$/, '')}` : ''}`;
const thousandths = (n: number) => `${Math.floor(n / 1000)}${n % 1000 ? `.${String(n % 1000).padStart(3, '0').replace(/0+$/, '')}` : ''}`;

/** The share of emissions the bus delivers twice (a retried publish: new event ID, same idempotency key). */
const BUS_RETRY_RATE = 0.02;

interface Emit {
  customerId: string; eventType: MeterId; quantity: string; timestamp: number; receivedAt: number;
  sourceApp: SourceApp; idempotencyKey: string; billable: boolean;
}

// ------------------------------------------------------------------ generators

function posthog(seed: number, emit: (e: Emit, prefix: string) => void): PostHogEvent[] {
  const r = child(seed, 'posthog');
  const out: PostHogEvent[] = [];
  const names = ['$pageview', '$autocapture', 'feature_used', 'report_exported'];
  for (const c of CUSTOMERS) {
    const add = (event: string, t: number, recv: number, props: Partial<PostHogEvent['properties']>) => {
      const e: PostHogEvent = {
        uuid: r.uuid(), event, distinct_id: `user_${r.hex(8)}`, timestamp: iso(t), _inserted_at: iso(recv),
        properties: { account: c.account, $groups: { account: c.account }, $lib: props.internal ? 'posthog-node-internal' : 'posthog-js', ...props },
      };
      out.push(e);
      emit({ customerId: c.account, eventType: event === 'api_request' ? 'posthog_api_requests' : 'posthog_events', quantity: '1', timestamp: t, receivedAt: recv, sourceApp: 'posthog', idempotencyKey: e.uuid, billable: !props.internal }, 'evt_ph');
      return e;
    };
    for (let i = r.int(200, 420); i > 0; i--) {
      const t = inPeriod(r);
      add(r.pick(names), t, t + r.int(1, 90) * 1000, r.chance(0.03) ? { internal: true } : {});
    }
    for (let i = r.int(150, 900); i > 0; i--) {
      const t = inPeriod(r);
      add('api_request', t, t + r.int(1, 30) * 1000, { endpoint: r.pick(['/api/query', '/api/insights', '/api/events']) });
    }
    // Usage in the last minutes of the period that arrives after it ends but within the provider's one-hour grace.
    for (let i = 0; i < 2; i++) {
      const t = END - r.int(60, 600) * 1000;
      add('$pageview', t, END + r.int(10, 50) * 60_000, {});
    }
    // Usage of the next period, which this period must not bill.
    for (let i = 0; i < 3; i++) {
      const t = END + r.int(60, 86_400) * 1000;
      add('feature_used', t, t + 5000, {});
    }
  }
  // PostHog itself may store a retried capture twice (same uuid).
  for (const e of [...out]) if (r.chance(0.01)) out.push({ ...e, _inserted_at: iso(ms(e._inserted_at) + 20_000) });
  return out;
}

function trigger(seed: number, emit: (e: Emit, prefix: string) => void): TriggerRun[] {
  const r = child(seed, 'triggerdev');
  const runs: TriggerRun[] = [];
  const tasks = ['send-digest', 'resize-image', 'sync-crm', 'train-embeddings'];
  for (const c of CUSTOMERS) {
    for (let i = r.int(60, 320); i > 0; i--) {
      const created = inPeriod(r);
      const started = created + r.int(1, 20) * 1000;
      const durationMs = r.int(500, 600_000);
      const finished = Math.min(started + durationMs, END - 1000);
      const roll = r.next();
      const status: TriggerRun['status'] = roll < 0.07 ? 'FAILED' : roll < 0.09 ? 'CRASHED' : 'COMPLETED';
      const run: TriggerRun = {
        id: `run_${r.hex(20)}`, taskIdentifier: r.pick(tasks), status, idempotencyKey: `idem_${r.hex(16)}`,
        createdAt: iso(created), startedAt: iso(started), finishedAt: iso(finished), durationMs: finished - started,
        tags: [`acct:${c.account}`], isTest: false,
      };
      runs.push(run);
      const recv = finished + r.int(1, 60) * 1000;
      // Contract: a task run is billed when it completes; compute is billed for every run, failed ones included.
      emit({ customerId: c.account, eventType: 'trigger_task_runs', quantity: '1', timestamp: finished, receivedAt: recv, sourceApp: 'triggerdev', idempotencyKey: `${run.id}:run`, billable: status === 'COMPLETED' }, 'evt_tr');
      emit({ customerId: c.account, eventType: 'trigger_compute_seconds', quantity: thousandths(run.durationMs), timestamp: finished, receivedAt: recv, sourceApp: 'triggerdev', idempotencyKey: `${run.id}:compute`, billable: true }, 'evt_tr');
    }
  }
  return runs;
}

function questdb(seed: number, emit: (e: Emit, prefix: string) => void): Workload['questdb'] {
  const r = child(seed, 'questdb');
  const batches: IngestBatch[] = [];
  const snapshots: StorageSnapshot[] = [];
  for (const c of CUSTOMERS) {
    for (let i = r.int(40, 120); i > 0; i--) {
      const t = inPeriod(r);
      const b: IngestBatch = { batchId: `batch_${r.hex(16)}`, tenant: c.account, rows: r.int(1, 40) * 10, timestamp: iso(t), receivedAt: iso(t + r.int(1, 10) * 1000) };
      batches.push(b);
      emit({ customerId: c.account, eventType: 'questdb_rows_ingested', quantity: String(b.rows), timestamp: t, receivedAt: ms(b.receivedAt), sourceApp: 'questdb', idempotencyKey: b.batchId, billable: true }, 'evt_qd');
    }
    let gb = r.int(50, 4000); // hundredths of a GB
    for (let t = START; t < END; t += 6 * 3_600_000) {
      gb += r.int(0, 40);
      const s: StorageSnapshot = { snapshotId: `snap_${c.account}_${(t - START) / 3_600_000}`, tenant: c.account, gbHundredths: gb, hours: 6, timestamp: iso(t) };
      snapshots.push(s);
      emit({ customerId: c.account, eventType: 'questdb_storage_gb_hours', quantity: hundredths(gb * 6), timestamp: t, receivedAt: t + 2000, sourceApp: 'questdb', idempotencyKey: s.snapshotId, billable: true }, 'evt_qd');
    }
  }
  return { batches, snapshots };
}

/** The whole workload for one seed. */
export function generateWorkload(seed: number): Workload {
  const bus: UsageEvent[] = [];
  const ids = child(seed, 'event-ids');
  const retries = child(seed, 'bus-retries');
  const emit = (e: Emit, prefix: string) => {
    const ev: UsageEvent = { ...e, eventId: `${prefix}_${ids.hex(16)}`, timestamp: iso(e.timestamp), receivedAt: iso(e.receivedAt) };
    bus.push(ev);
    if (retries.chance(BUS_RETRY_RATE)) bus.push({ ...ev, eventId: `${prefix}_${ids.hex(16)}`, receivedAt: iso(e.receivedAt + retries.int(1, 30) * 1000) });
  };
  const ph = posthog(seed, emit);
  const tr = trigger(seed, emit);
  const qd = questdb(seed, emit);
  bus.sort((a, b) => ms(a.receivedAt) - ms(b.receivedAt) || a.eventId.localeCompare(b.eventId));
  return { seed, posthog: ph, trigger: tr, questdb: qd, bus };
}

/** An independent copy (each consumer gets its own, so no consumer can change what another reads). */
export const copyOf = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
