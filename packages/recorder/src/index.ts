/**
 * @kirbege/recorder: records the usage requests your application sends to Stripe or Metronome, from inside
 * your own tests, so Kirbege scenarios can assert on what your code really sends (scenario `eventsFile`).
 *
 * Give the returned `fetch` to the provider SDK (or your own HTTP code) in tests:
 *   Stripe:    new Stripe(key, { httpClient: Stripe.createFetchHttpClient(recorder.fetch) })
 *   Metronome: new Metronome({ bearerToken, fetch: recorder.fetch })
 *
 * Usage requests (POST /v1/billing/meter_events, POST /v1/ingest) are written to `file` and answered with a
 * success response; nothing reaches the network. Any other request goes to `fallback`, or fails by default,
 * so a test can never call a real provider by accident.
 *
 * For apps in other languages, startRecordingServer() (CLI: `kirbege record`) does the same over HTTP.
 *
 * Fault injection, by usage-request number (1 = the first usage request):
 *   loseResponses: the provider ACCEPTED the request (it is recorded) but the response never arrives;
 *                  fetch rejects like a dropped connection. This is the case that double-bills.
 *   failRequests:  the request never reaches the provider (not recorded); answered with HTTP 503.
 *   timeoutRequests: the request never reaches the provider and hangs: fetch rejects when the caller's
 *                  AbortSignal fires (AbortSignal.timeout), or at once with a TimeoutError when it has none.
 *   rateLimitRequests: answered with HTTP 429 and Retry-After: 1; not recorded.
 *   delayRequests: accepted, but it arrives that many seconds later (out of order, late for the close).
 *   outages:       by the clock: every request in [from, to) gets 503 (or `status`); not recorded.
 *   unanswered:    by the clock: every request in [from, to) is accepted and recorded, and its answer never arrives,
 *                  retries included: the application's NEXT run, believing nothing was sent, is what is tested.
 *   unknownCustomers: customer IDs the provider does not know: Stripe refuses a meter event for one with 404, not
 *                  recorded; other providers accept the event and never bill it.
 *   preset:       a named set from FAULT_PRESETS ('lost-response', 'timeout', 'rate-limited', 'flaky-network', ...).
 *
 * A request the provider would refuse is answered with its refusal (Stripe: HTTP 400 for an identifier it already
 * holds; Metronome: 400 for a request with an out-of-range event), so your error handling runs too. See log.ts.
 *
 * Billing assertions in the same test, with the scenario file's meter and plans (`billing: { file }`):
 *   recorder.reset({ loseResponses: [2] })   a fresh session, as if against a new account
 *   recorder.bill()                          what the provider would bill each customer, and why not
 *   recorder.expect({ customers: { cus_a: { usage: 3 } } })   -> { passed, mismatches, hints, report }
 */
import { classify, closestUsageRoute, createUsageLog, stripeV2Kind, type CheckRequest, type Faults, type JournalEntry, type JournalFilter, type SessionCheck, type UsageLogOptions } from './log.js';

export { classify, closestUsageRoute, decodeStripeForm, filterJournal, isStripeV2, stripeV2Kind, providerOf, USAGE_ROUTES, type JournalEntry, type JournalFilter, type JournalOutcome, FAULT_PRESETS, FAULT_PRESET_NAMES, resolveFaults, type CheckRequest, type FaultPreset, type Faults, type Outage, type Window, type Provider, type RequestContext, type SessionCheck } from './log.js';
export { startRecordingServer, type RecordingServer, type RecordingServerOptions, type UnmatchedRequest } from './server.js';
export { createSendLog, minimalBody, minimalStripeV2, outcomeOf, type Outcome, type SendLogOptions } from './sendlog.js';

export interface RecorderOptions extends UsageLogOptions {
  /** Handles requests that are not usage requests. Default: reject them. */
  fallback?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface Recorder {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Usage requests seen so far, including failed and lost ones. */
  readonly requests: number;
  /** Usage requests written to the file (those that reached the provider, refused ones included). */
  readonly recorded: number;
  /** Starts a new session, as if against a fresh account, with these faults. Returns the label on its lines. */
  reset(faults?: Faults, session?: string): string;
  /** What the provider would bill for the session so far (needs `billing`). */
  bill(request?: Omit<CheckRequest, 'expect'>, session?: string): SessionCheck;
  /** Checks a scenario's `expect` against the session so far (needs `billing`): assert on `passed`, print `report`. */
  expect(expect: unknown, request?: Omit<CheckRequest, 'expect'>, session?: string): SessionCheck;
  /** The session's usage requests and what happened to each: recorded, refused, lost, a fault. */
  journal(filter?: JournalFilter, session?: string): JournalEntry[];
}

async function bodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  return await new Response(body as BodyInit).text();
}

export function createRecorder(opts: RecorderOptions): Recorder {
  const log = createUsageLog(opts);

  const recorderFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const v2 = stripeV2Kind(method, url.pathname);
    if (v2 === 'session') {
      const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      return new Response(JSON.stringify(log.v2Session({ ...(h.get('x-kirbege-session') ? { session: h.get('x-kirbege-session')! } : {}) })), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const provider = v2 ? 'stripe' : classify(method, url.pathname);
    if (!provider) {
      if (opts.fallback) return opts.fallback(input, init);
      const hint = closestUsageRoute(method, url.pathname);
      throw new Error(`@kirbege/recorder: unexpected ${method} ${url.origin}${url.pathname}${hint ? ` (did you mean ${hint}?)` : ''}; pass a fallback to allow it`);
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const session = headers.get('x-kirbege-session') ?? undefined;
    const idempotencyKey = headers.get('idempotency-key') ?? undefined;
    const outcome = log.handle(provider, await bodyText(input, init), { ...(session ? { session } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), ...(v2 ? { v2 } : {}) });
    if (outcome.kind === 'lose') {
      throw new TypeError(`fetch failed (Kirbege: simulated lost response for usage request ${outcome.request}; the provider accepted it)`);
    }
    if (outcome.kind === 'timeout') {
      const message = `Kirbege: simulated timeout of usage request ${outcome.request} (it never reached the provider)`;
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (!signal) throw new DOMException(message, 'TimeoutError');
      // Hang like a real request until the caller gives up.
      return new Promise<never>((_, reject) => {
        const fail = () => reject(signal.reason ?? new DOMException(message, 'TimeoutError'));
        if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
      });
    }
    // 204 (OpenMeter) carries no body.
    if (outcome.body === undefined) return new Response(null, { status: outcome.status, headers: outcome.headers ?? {} });
    return new Response(JSON.stringify(outcome.body), { status: outcome.status, headers: { 'content-type': 'application/json', ...(outcome.headers ?? {}) } });
  };

  return {
    fetch: recorderFetch,
    get requests() { return log.requests; },
    get recorded() { return log.recorded; },
    reset: (faults = {}, session) => log.reset(faults, session),
    bill: (request = {}, session) => log.check(request, session),
    expect: (expect, request = {}, session) => log.check({ ...request, expect }, session),
    journal: (filter = {}, session) => log.journal(session, filter),
  };
}
export { isLoopbackHost, RecorderExposureError } from './server.js';
export { createUsageLedger, UsageLedgerWriteError, type LedgerFs, type UsageLedgerOptions, type UsageRecord } from './usage-ledger.js';
export { assertBilled, assertSent, BillingAssertionError, useRecorder, type RecorderForTests, type UseRecorderOptions } from './testing.js';
