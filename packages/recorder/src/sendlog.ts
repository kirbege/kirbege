/**
 * The production send log: a fetch wrapper for the Stripe or Metronome SDK that passes every request through
 * unchanged and, for usage requests only, appends one line saying what was sent and whether the provider took it.
 * `kirbege assure --recording <log>` then matches your records with what really left, event by event, in
 * production too.
 *
 * Stripe's v2 API is logged too (POST /v2/billing/meter_event_stream, up to 100 events a request, and
 * /v2/billing/meter_events): one line per request, its events under "events". Stripe answers a v2 request before it
 * checks the events, so "accepted" there means received, not counted: refusals come later as meter error reports
 * (`assure --stripe-meter-errors`).
 *
 * What the log is, and is not. A line is written after the request finishes, without holding the request up, and a
 * write that fails is reported once and dropped. So a line proves a request was sent; a missing line proves nothing
 * by itself (the process may have died between the two). `assure` treats it that way: an event missing from the log
 * is a confirmed loss only when the provider's count or the invoice is short by it too. The usage ledger
 * (createUsageLedger) is the durable record.
 *
 * Kept to the minimum, by design:
 *   - Stripe: event_name, identifier, timestamp, and only the customer and value payload keys.
 *   - Metronome: transaction_id, customer_id, event_type, timestamp, and only the properties you name.
 *   - Never a header, a key or a token; never any other field. Logging never breaks or delays a request: a write
 *     error is reported once and dropped.
 * Outcome: accepted (2xx), rejected (4xx: the provider refused it; a duplicate is refused because an earlier copy
 * counted), failed (5xx: not taken), unknown (no response: it may have been taken).
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { classify, decodeStripeForm, isStripeV2, providerOf, type Provider } from './log.js';

type Fetch = typeof fetch;

export interface SendLogOptions {
  /** Where to append. `{month}` becomes the UTC month (2026-01: one file per billing month), `{date}` the day. */
  file: string;
  /** The fetch to wrap (default: global fetch). */
  fetch?: Fetch;
  /** Stripe payload keys to keep (default stripe_customer_id and value: the meter's customer and value keys). */
  stripePayloadKeys?: string[];
  /** Event properties to keep (Metronome, Orb and Lago properties, Polar metadata, OpenMeter data), e.g. the quantity property and a pricing dimension. Default none. */
  metronomeProperties?: string[];
  now?: () => Date;
  /** Told once when the log cannot be written (default: console.warn). */
  onError?: (err: Error) => void;
}

export type Outcome = 'accepted' | 'rejected' | 'failed' | 'unknown';

const pick = (o: Record<string, unknown> | undefined, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, String(o![k])]));

/** What a usage request's body becomes in the log: only the fields reconciliation needs. */
/** A Stripe v2 body in the log: { events: [...] }, each event cut down like a v1 event. */
export function minimalStripeV2(body: string, opts: Pick<SendLogOptions, 'stripePayloadKeys'>): unknown {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return { events: [] }; }
  const list = Array.isArray((parsed as { events?: unknown })?.events) ? (parsed as { events: Record<string, unknown>[] }).events : parsed && typeof parsed === 'object' ? [parsed as Record<string, unknown>] : [];
  return { events: list.map((e) => ({
    ...(e?.event_name !== undefined ? { event_name: String(e.event_name) } : {}),
    ...(e?.identifier !== undefined ? { identifier: String(e.identifier) } : {}),
    ...(e?.timestamp !== undefined ? { timestamp: String(e.timestamp) } : {}),
    ...(e?.payload && typeof e.payload === 'object' ? { payload: pick(e.payload as Record<string, unknown>, opts.stripePayloadKeys ?? ['stripe_customer_id', 'value']) } : {}),
  })) };
}

export function minimalBody(provider: Provider, body: string, opts: Pick<SendLogOptions, 'stripePayloadKeys' | 'metronomeProperties'>): unknown {
  if (provider === 'stripe') {
    const f = decodeStripeForm(body) as Record<string, unknown>;
    const payload = f.payload as Record<string, unknown> | undefined;
    const cancel = f.cancel as Record<string, unknown> | undefined;
    return {
      ...(f.event_name !== undefined ? { event_name: String(f.event_name) } : {}),
      ...(f.identifier !== undefined ? { identifier: String(f.identifier) } : {}),
      ...(f.timestamp !== undefined ? { timestamp: String(f.timestamp) } : {}),
      ...(f.type !== undefined ? { type: String(f.type) } : {}),
      ...(cancel?.identifier !== undefined ? { cancel: { identifier: String(cancel.identifier) } } : {}),
      ...(payload ? { payload: pick(payload, opts.stripePayloadKeys ?? ['stripe_customer_id', 'value']) } : {}),
    };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return []; }
  const props = (e: Record<string, unknown>) => (opts.metronomeProperties?.length ? { properties: pick(e?.properties as Record<string, unknown>, opts.metronomeProperties) } : {});
  if (provider === 'orb' || (provider === 'metronome' && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { events?: unknown }).events))) {
    return { events: ((parsed as { events: Record<string, unknown>[] }).events).map((e) => ({
      idempotency_key: e?.idempotency_key, external_customer_id: e?.external_customer_id, customer_id: e?.customer_id, event_name: e?.event_name, timestamp: e?.timestamp, ...props(e),
    })) };
  }
  if (provider === 'polar') {
    const events = (parsed as { events?: Record<string, unknown>[] })?.events ?? [];
    return { events: events.map((e) => ({ external_id: e?.external_id, external_customer_id: e?.external_customer_id, customer_id: e?.customer_id, name: e?.name, timestamp: e?.timestamp, ...(opts.metronomeProperties?.length ? { metadata: pick(e?.metadata as Record<string, unknown>, opts.metronomeProperties) } : {}) })) };
  }
  if (provider === 'openmeter') {
    const one = (e: Record<string, unknown>) => ({ specversion: e?.specversion, id: e?.id, source: e?.source, type: e?.type, subject: e?.subject, time: e?.time, ...(opts.metronomeProperties?.length ? { data: pick(e?.data as Record<string, unknown>, opts.metronomeProperties) } : {}) });
    return Array.isArray(parsed) ? parsed.map(one) : one(parsed as Record<string, unknown>);
  }
  if (provider === 'lago') {
    const p = parsed as { event?: Record<string, unknown>; events?: Record<string, unknown>[] };
    const one = (e: Record<string, unknown>) => ({ transaction_id: e?.transaction_id, external_customer_id: e?.external_customer_id, external_subscription_id: e?.external_subscription_id, code: e?.code, timestamp: e?.timestamp, ...props(e) });
    return p.event ? { event: one(p.event) } : { events: (p.events ?? []).map(one) };
  }
  const events = parsed;
  if (!Array.isArray(events)) return [];
  return events.map((e: Record<string, unknown>) => ({
    transaction_id: e?.transaction_id, customer_id: e?.customer_id, event_type: e?.event_type, timestamp: e?.timestamp,
    ...(opts.metronomeProperties?.length ? { properties: pick(e?.properties as Record<string, unknown>, opts.metronomeProperties) } : {}),
  }));
}

export function outcomeOf(status: number | null): Outcome {
  if (status === null) return 'unknown';
  if (status >= 200 && status < 300) return 'accepted';
  if (status >= 400 && status < 500) return 'rejected';
  return status >= 500 ? 'failed' : 'unknown';
}

/** Returns a fetch for the provider SDK that logs usage requests to `opts.file`. */
export function createSendLog(opts: SendLogOptions): Fetch {
  const upstream = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  let warned = false;
  let queue: Promise<unknown> = Promise.resolve();
  const write = (line: string, at: Date) => {
    const file = opts.file.replace('{date}', at.toISOString().slice(0, 10)).replace('{month}', at.toISOString().slice(0, 7));
    queue = queue.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await appendFile(file, line);
    }).catch((err: Error) => {
      if (!warned) { warned = true; (opts.onError ?? ((e) => console.warn(`kirbege send log: ${e.message}`)))(err); }
    });
  };
  const wrapped = (async (input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const v2 = isStripeV2(method, url.pathname);
    let provider = v2 ? 'stripe' : classify(method, url.pathname);
    if (!provider) return upstream(input, init);
    const sentAt = now();
    let body = '';
    try {
      body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString()
        : input instanceof Request ? await input.clone().text() : init?.body ? String(init.body) : '';
    } catch { body = ''; }
    // Orb shares /v1/ingest with Metronome, OpenMeter /api/v1/events with Lago: the body tells them apart.
    if (!v2) try { provider = providerOf(provider, JSON.parse(body)); } catch { /* not JSON: logged as the path says */ }
    let status: number | null = null;
    try {
      const res = await upstream(input, init);
      status = res.status;
      return res;
    } finally {
      write(`${JSON.stringify({ provider, sentAt: sentAt.toISOString(), outcome: outcomeOf(status), ...(status !== null ? { status } : {}), ...(v2 ? { api: 'v2' } : {}), body: v2 ? minimalStripeV2(body, opts) : minimalBody(provider, body, opts) })}\n`, sentAt);
    }
  }) as Fetch;
  /** Resolves once everything logged so far is on disk (for shutdown and tests). */
  (wrapped as Fetch & { flush: () => Promise<unknown> }).flush = () => queue;
  return wrapped;
}
