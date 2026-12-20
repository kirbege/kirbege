/**
 * The recording server: a local HTTP server that stands in for a billing provider (Stripe, Metronome, Lago, Orb, OpenMeter, Polar) while an application's
 * tests run, in any language. Point the provider SDK's base URL at it:
 *
 *   Python  stripe.api_base = "http://127.0.0.1:12111"           Metronome(base_url="http://127.0.0.1:12111")
 *   Ruby    Stripe.api_base = "http://127.0.0.1:12111"
 *   Go      stripe.SetBackend(stripe.APIBackend, stripe.GetBackendWithConfig(stripe.APIBackend,
 *               &stripe.BackendConfig{URL: stripe.String("http://127.0.0.1:12111")}))
 *   Java    Stripe.overrideApiBase("http://127.0.0.1:12111")
 *   PHP     new \Stripe\StripeClient(['api_key' => ..., 'api_base' => 'http://127.0.0.1:12111'])
 *
 * Usage requests are recorded exactly like @kirbege/recorder records them, and answered as the provider
 * answers them: a request it would refuse gets its refusal (see log.ts for what is measured and what is not). A lost
 * response is simulated by closing the connection after recording, which SDKs see as a network error. Any other
 * request gets a 404 naming the request, so nothing is silently faked, unless `forward` names a local server (a
 * provider mock your suite already runs) that answers the rest.
 *
 * Sessions. A session is one test against a fresh account: its own identifiers, fault numbering and lines. Requests
 * that name no session belong to the current one, which reset replaces. Tests that run in parallel each name their
 * own, so they do not share fault numbers or identifiers:
 *   - a base URL with the session in it: http://127.0.0.1:12111/session/<name>   (every SDK that takes a base URL)
 *   - or the header X-Kirbege-Session: <name>                                (SDKs with default headers)
 * Control requests name a session the same way, or with ?session= or "session" in the body.
 *
 * Control endpoints (for test fixtures):
 *   GET  /__kirbege/health  -> {"ok":true,"requests":n,"recorded":n,"session":"<label of the session>"}
 *   PUT  /__kirbege/clock   body {"now":"<ISO>"}: sentAt continues from this instant (for tests that freeze
 *                             or fake time, so arrival times line up with the timestamps the app sends). With a
 *                             session, only that session's clock.
 *   POST /__kirbege/reset   body {"loseResponses":[2],"failRequests":[],"delayRequests":{"3":3600},"session":"name"} (optional):
 *                             starts a new session, as if against a fresh account. Fault numbers count from the
 *                             session's first usage request. The file keeps every session, each line labelled
 *                             with its session; the answer gives the label.
 *
 * What was sent (for debugging a test, and for assertions the bill does not cover):
 *   GET  /__kirbege/requests?customer=&outcome=&limit=   -> {"session":"..","requests":[{request, outcome,
 *                             status, sentAt, customers, events, body, reply}, ...]}: every usage request of the
 *                             session and what happened to it (recorded, refused, lost, replayed, failed, outage,
 *                             rate_limited, timeout)
 *   GET  /__kirbege/requests/unmatched   -> {"unmatched":[{method, path, session, hint?}]}: requests that were
 *                             not usage requests, this session's (?all=1: every session's). `kirbege record`
 *                             fails the run when there are any, unless they were forwarded or allowed.
 *
 * Billing assertions, when started with a scenario file (`billing`): the session's requests are evaluated with
 * its meter and plans, exactly like a scenario with eventsFile.
 *   GET  /__kirbege/bill?plan=&start=&end=&eventName=   -> what the provider would bill each customer, and
 *                             why any event was not counted (with several meters, each under "meters")
 *   POST /__kirbege/expect  body {"expect":{...scenario expect...},"plan"?,"period"?,"name"?,"credits"?,
 *                             "meter"?,"eventName"?}
 *                             -> {"passed":bool,"mismatches":[...],"hints":[...],"report":"..."} (HTTP 200
 *                             either way; assert on passed and print report)
 *
 * Who may use the control endpoints. The server binds to 127.0.0.1 by default: only this machine reaches it, and
 * the control endpoints are open (the test fixture next to it calls them). They change what a test run sees (reset
 * drops the session and injects faults, clock moves time, bill and expect read what was recorded), so listening on
 * any other interface (0.0.0.0 in a container, a LAN address) is refused unless the caller chooses one of:
 *   - controlToken: every /__kirbege/* request must carry `Authorization: Bearer <token>`; without it, 401.
 *     (`kirbege record --control-token`, or KIRBEGE_RECORDER_TOKEN.)
 *   - allowRemoteControl: true: the control endpoints stay open to whoever can reach the port. An explicit
 *     acknowledgment, for a network that is itself private (a compose network of one test run).
 * On any interface, a control request sent by a web page of another origin (it carries an Origin header that is not
 * this server's address) is refused, so a page open in a browser on the same machine cannot reset a test run.
 * Listening on this machine only with no control token, a control request must also be addressed to this machine by
 * name (Host: 127.0.0.1, localhost or ::1). A web page whose own name is made to resolve to 127.0.0.1 (DNS rebinding)
 * is then the same origin to the browser, sends no Origin header, and could read what the tests sent; its requests
 * still carry its own name as Host.
 * Usage requests are not affected: recording what an SDK sends needs no token, as with the provider's own test API.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { classify, closestUsageRoute, createUsageLog, stripeV2Kind, type CheckRequest, type FaultPreset, type JournalEntry, type JournalFilter, type JournalOutcome, type Outage, type UsageLogOptions, type Window } from './log.js';

export interface RecordingServerOptions extends Omit<UsageLogOptions, 'now'> {
  /** Default 0 (any free port); the CLI uses 12111. */
  port?: number;
  /** Default 127.0.0.1. Any interface that is not loopback needs `controlToken` or `allowRemoteControl`. */
  host?: string;
  /** When set, every control request (/__kirbege/*) must send it as `Authorization: Bearer <token>`. At least 16 characters. */
  controlToken?: string;
  /** Listen beyond loopback with the control endpoints open to anyone who can reach the port. Say so on purpose. */
  allowRemoteControl?: boolean;
  /** Base clock (default the real time). PUT /__kirbege/clock shifts it. */
  now?: () => Date;
  /**
   * Where requests that are not usage requests go: the base URL of a server on this machine that stands in for the
   * rest of the provider's API (a mock your suite already runs). Only a loopback address is accepted: the recorder
   * never sends anything to a billing provider. Without it, such requests get a 404.
   */
  forward?: string;
  /** Called for each request that is not a usage request (it is answered 404, or forwarded). */
  onUnexpected?: (method: string, path: string) => void;
}

export interface RecordingServer {
  /** Base URL to give the SDK, e.g. http://127.0.0.1:12111 */
  readonly url: string;
  readonly port: number;
  readonly requests: number;
  readonly recorded: number;
  /** Requests that were not usage requests, as "METHOD /path". */
  readonly unexpected: readonly string[];
  /** The same, with the session each named and the usage request it most likely meant. */
  readonly unmatched: readonly UnmatchedRequest[];
  /** A session's usage requests and what happened to each (the current session when none is named). */
  journal(session?: string, filter?: JournalFilter): JournalEntry[];
  close(): Promise<void>;
}

const MAX_BODY = 5 * 1024 * 1024;

/** An address only this machine can reach: 127.0.0.0/8, ::1, or the name localhost. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return v4 !== null && v4[1] === '127' && v4.slice(1).every((p) => Number(p) <= 255);
}

/** A request that was not a usage request. */
export interface UnmatchedRequest {
  method: string;
  path: string;
  session: string;
  /** The usage request it most likely meant, e.g. "POST /v1/billing/meter_events". */
  hint?: string;
  /** Passed to the `forward` server rather than answered 404. */
  forwarded: boolean;
}

export class RecorderExposureError extends Error {
  override name = 'RecorderExposureError';
}

/** The token's bytes compared in constant time (lengths differing is not a secret). */
function sameToken(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8')];
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) reject(new Error('request body too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export async function startRecordingServer(opts: RecordingServerOptions): Promise<RecordingServer> {
  const host = opts.host ?? '127.0.0.1';
  const controlToken = opts.controlToken;
  if (controlToken !== undefined && (typeof controlToken !== 'string' || controlToken.length < 16 || /\s/.test(controlToken))) {
    throw new RecorderExposureError('The recording server\'s control token must be at least 16 characters, with no spaces');
  }
  if (!isLoopbackHost(host) && controlToken === undefined && opts.allowRemoteControl !== true) {
    throw new RecorderExposureError(`The recording server will not listen on ${host} with its control endpoints (/__kirbege/reset, clock, bill, expect) open: anyone who can reach the port could change a test run. Set a control token (controlToken, --control-token) that callers send as "Authorization: Bearer <token>", or accept the exposure on purpose (allowRemoteControl, --allow-remote-control), or listen on 127.0.0.1.`);
  }
  let forward: URL | undefined;
  if (opts.forward !== undefined) {
    try { forward = new URL(opts.forward); } catch { throw new RecorderExposureError(`forward must be a URL such as http://127.0.0.1:12112 (got "${opts.forward}")`); }
    if (forward.protocol !== 'http:' || !isLoopbackHost(forward.hostname)) {
      throw new RecorderExposureError(`The recording server forwards other requests only to a server on this machine (http://127.0.0.1:<port> or http://localhost:<port>), such as a provider mock; ${opts.forward} is refused. It never sends requests to a billing provider.`);
    }
  }
  const log = createUsageLog(opts);
  const unexpected: string[] = [];
  const unmatched: UnmatchedRequest[] = [];
  const OUTCOMES = new Set<JournalOutcome>(['recorded', 'refused', 'lost', 'replayed', 'failed', 'outage', 'rate_limited', 'timeout']);
  const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate', 'x-kirbege-session']);
  /** Passes a request that is not a usage request to the local stand-in, and its answer back. */
  const pass = async (req: IncomingMessage, res: ServerResponse, method: string, pathAndQuery: string, text: string): Promise<void> => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !HOP.has(k)) headers[k] = v;
    // The target is the stand-in's origin plus the path, joined as text: resolved as a URL, a path that starts with
    // "//" would name another host. Redirects are passed back, never followed.
    const target = new URL(`${forward!.origin}${pathAndQuery}`);
    if (target.origin !== forward!.origin) return send(res, 400, { error: { type: 'invalid_request_error', message: `Kirbege recording server: ${method} ${pathAndQuery} is not forwarded (it does not stay on ${forward!.origin})` } });
    let answer: Response;
    try {
      answer = await fetch(target, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: text }), redirect: 'manual' });
    } catch (err) {
      return send(res, 502, { error: { type: 'api_error', message: `Kirbege recording server: could not forward ${method} ${pathAndQuery} to ${forward!.origin} (${(err as Error).message})` } });
    }
    const out: Record<string, string> = {};
    answer.headers.forEach((v, k) => { if (!HOP.has(k) && k !== 'content-encoding') out[k] = v; });
    const bytes = Buffer.from(await answer.arrayBuffer());
    res.writeHead(answer.status, { ...out, 'content-length': bytes.length });
    res.end(bytes);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://recorder');
      // A session named in the base URL (/session/<name>/...), else in the header, else in the query.
      const prefixed = /^\/session\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const path = prefixed ? prefixed[2] ?? '/' : url.pathname;
      const header = req.headers['x-kirbege-session'];
      const decoded = (raw: string) => { try { return decodeURIComponent(raw); } catch { return raw; } };
      let session: string | undefined = prefixed ? decoded(prefixed[1]!) : typeof header === 'string' && header.trim() ? header.trim() : url.searchParams.get('session') ?? undefined;
      const text = await readBody(req);

      if (path.startsWith('/__kirbege/')) {
        // A web page of another origin (a browser on this machine can reach 127.0.0.1) must not drive a test run.
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://${req.headers.host ?? ''}`) {
          return send(res, 403, { error: { message: 'Kirbege recording server: control requests from another origin are refused' } });
        }
        // A name that is not this machine's: a web page reaching 127.0.0.1 under its own name. With a control token
        // the page would need the token; on another interface the caller chose who may reach the port.
        const named = /^(\[[^\]]*\]|[^:]*)(?::\d+)?$/.exec(req.headers.host ?? '')?.[1];
        if (controlToken === undefined && isLoopbackHost(host) && (named === undefined || !isLoopbackHost(named))) {
          return send(res, 403, { error: { message: `Kirbege recording server: control requests must be addressed to this machine (127.0.0.1 or localhost), not ${JSON.stringify(req.headers.host ?? '')}; to reach it under another name, set a control token` } });
        }
        if (controlToken !== undefined) {
          const given = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
          if (given === undefined || !sameToken(given, controlToken)) {
            res.setHeader('www-authenticate', 'Bearer');
            return send(res, 401, { error: { message: 'Kirbege recording server: this control endpoint needs the control token (Authorization: Bearer <token>)' } });
          }
        }
      }
      if (path.startsWith('/__kirbege/') && session === undefined && text.trim().startsWith('{')) {
        // A control request may also name its session in the body.
        try {
          const named = (JSON.parse(text) as { session?: unknown }).session;
          if (typeof named === 'string' && named !== '') session = named;
        } catch { /* each endpoint reports its own malformed body */ }
      }
      if (path === '/__kirbege/health' && method === 'GET') {
        return send(res, 200, { ok: true, requests: log.requests, recorded: log.recorded, session: log.sessionLabel(session) });
      }
      if (path === '/__kirbege/requests' && method === 'GET') {
        const q = url.searchParams;
        const outcome = q.get('outcome') ?? undefined;
        if (outcome !== undefined && !OUTCOMES.has(outcome as JournalOutcome)) return send(res, 400, { error: { message: `outcome must be one of ${[...OUTCOMES].join(', ')}` } });
        const limit = q.get('limit');
        if (limit !== null && !/^\d+$/.test(limit)) return send(res, 400, { error: { message: 'limit must be a whole number' } });
        const filter: JournalFilter = { ...(q.get('customer') ? { customer: q.get('customer')! } : {}), ...(outcome ? { outcome: outcome as JournalOutcome } : {}), ...(limit !== null ? { limit: Number(limit) } : {}) };
        return send(res, 200, { session: log.sessionLabel(session), requests: log.journal(session, filter) });
      }
      if (path === '/__kirbege/requests/unmatched' && method === 'GET') {
        const all = ['1', 'true'].includes(url.searchParams.get('all') ?? '');
        const label = log.sessionLabel(session);
        return send(res, 200, { ...(all ? {} : { session: label }), unmatched: all ? unmatched : unmatched.filter((u) => u.session === label) });
      }
      if (path === '/__kirbege/clock' && method === 'PUT') {
        let instant: number;
        try {
          instant = Date.parse(String((JSON.parse(text) as { now?: unknown }).now));
        } catch {
          instant = NaN;
        }
        if (Number.isNaN(instant)) return send(res, 400, { error: { message: 'expected {"now":"<ISO-8601 time>"}' } });
        log.setClock(instant, session);
        return send(res, 200, { now: new Date(instant).toISOString() });
      }

      if (path === '/__kirbege/reset' && method === 'POST') {
        let faults: { loseResponses?: unknown; failRequests?: unknown; delayRequests?: unknown; timeoutRequests?: unknown; rateLimitRequests?: unknown; outages?: unknown; unanswered?: unknown; unknownCustomers?: unknown; preset?: unknown } = {};
        try {
          faults = text.trim() ? (JSON.parse(text) as typeof faults) : {};
        } catch {
          return send(res, 400, { error: { message: 'expected a JSON body such as {"loseResponses":[2]}, or no body' } });
        }
        const nums = (v: unknown) => (v === undefined ? [] : Array.isArray(v) && v.every((n) => Number.isInteger(n) && n > 0) ? (v as number[]) : null);
        const lose = nums(faults.loseResponses);
        const fail = nums(faults.failRequests);
        const hang = nums(faults.timeoutRequests);
        const limited = nums(faults.rateLimitRequests);
        if (!lose || !fail || !hang || !limited) return send(res, 400, { error: { message: 'loseResponses, failRequests, timeoutRequests and rateLimitRequests must be lists of request numbers (1 = first)' } });
        const outages = faults.outages ?? [];
        if (!Array.isArray(outages) || !outages.every((o) => o && typeof o === 'object' && typeof o.from === 'string' && typeof o.to === 'string' && (o.status === undefined || (Number.isInteger(o.status) && o.status >= 400 && o.status <= 599)))) {
          return send(res, 400, { error: { message: 'outages must be a list of {"from":"<ISO>","to":"<ISO>","status":503}' } });
        }
        const unanswered = faults.unanswered ?? [];
        if (!Array.isArray(unanswered) || !unanswered.every((o) => o && typeof o === 'object' && typeof o.from === 'string' && typeof o.to === 'string')) {
          return send(res, 400, { error: { message: 'unanswered must be a list of {"from":"<ISO>","to":"<ISO>"}' } });
        }
        const unknownCustomers = faults.unknownCustomers ?? [];
        if (!Array.isArray(unknownCustomers) || !unknownCustomers.every((c) => typeof c === 'string' && c.length > 0 && c.length <= 255) || unknownCustomers.length > 1000) {
          return send(res, 400, { error: { message: 'unknownCustomers must be a list of customer IDs, e.g. ["cus_gone"]' } });
        }
        const d = faults.delayRequests ?? {};
        const delayOk = typeof d === 'object' && d !== null && !Array.isArray(d) &&
          Object.entries(d).every(([k, v]) => /^[1-9]\d*$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0);
        if (!delayOk) return send(res, 400, { error: { message: 'delayRequests must map request numbers to seconds, e.g. {"2": 3600}' } });
        let label: string;
        try {
          label = log.reset({ loseResponses: lose, failRequests: fail, timeoutRequests: hang, rateLimitRequests: limited, delayRequests: d as Record<number, number>, outages: outages as Outage[], unanswered: unanswered as Window[], unknownCustomers: unknownCustomers as string[],
            ...(faults.preset !== undefined ? { preset: String(faults.preset) as FaultPreset } : {}) }, session);
        } catch (err) {
          return send(res, 400, { error: { message: (err as Error).message } });
        }
        return send(res, 200, { ok: true, session: label });
      }
      if ((path === '/__kirbege/bill' && method === 'GET') || (path === '/__kirbege/expect' && method === 'POST')) {
        if (!opts.billing) {
          return send(res, 400, { error: { message: 'Billing checks need the scenario file: start the recorder with --config billing-tests.yml' } });
        }
        try {
          const q = url.searchParams;
          const body = path.endsWith('/expect') ? (JSON.parse(text || '{}') as Record<string, unknown>) : {};
          const start = q.get('start');
          const end = q.get('end');
          const period = (body.period as { start: string; end: string } | undefined) ?? (start && end ? { start, end } : undefined);
          const plan = (body.plan as string | undefined) ?? q.get('plan') ?? undefined;
          const eventName = (typeof body.eventName === 'string' ? body.eventName : undefined) ?? q.get('eventName') ?? undefined;
          const request: CheckRequest = {
            ...(plan ? { plan } : {}),
            ...(period ? { period } : {}),
            ...(body.expect !== undefined ? { expect: body.expect } : {}),
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(body.credits !== undefined ? { credits: body.credits } : {}),
            ...(body.meter !== undefined ? { meter: body.meter } : {}),
            ...(eventName ? { eventName } : {}),
          };
          return send(res, 200, log.check(request, session));
        } catch (err) {
          return send(res, 400, { error: { message: (err as Error).message } });
        }
      }

      const v2 = stripeV2Kind(method, path);
      if (v2 === 'session') return send(res, 200, log.v2Session({ ...(session !== undefined ? { session } : {}) }));
      const provider = v2 ? 'stripe' : classify(method, path);
      if (!provider) {
        const hint = path.startsWith('/__kirbege/') ? null : closestUsageRoute(method, path);
        unexpected.push(`${method} ${path}`);
        unmatched.push({ method, path, session: log.sessionLabel(session), ...(hint ? { hint } : {}), forwarded: Boolean(forward) && !path.startsWith('/__kirbege/') });
        opts.onUnexpected?.(method, path);
        if (forward && !path.startsWith('/__kirbege/')) return pass(req, res, method, `${path}${url.search}`, text);
        return send(res, 404, {
          error: {
            type: 'invalid_request_error',
            message: `Kirbege recording server: ${method} ${path} is not a usage request.${hint ? ` Did you mean ${hint}?` : ''} Recorded: POST /v1/billing/meter_events and /v2/billing/meter_event_stream (Stripe), /v1/ingest (Metronome, Orb), /api/v1/events (Lago, OpenMeter), /api/v1/events/batch (Lago) and /v1/events/ingest (Polar). To have other requests answered by a mock of your own, start the recorder with --forward http://127.0.0.1:<port>.`,
          },
        });
      }
      const idempotencyKey = req.headers['idempotency-key'];
      const outcome = log.handle(provider, text, { ...(session !== undefined ? { session } : {}), ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}), ...(v2 ? { v2 } : {}) });
      if (outcome.kind === 'lose') {
        // Accepted and recorded; the client never gets an answer.
        // Only for a Stripe SDK, which names itself in the user agent ("Stripe/v1 PythonBindings/..."). Any other client
        // (fetch, curl, an HTTP library) retries nothing by itself, so its connection is dropped with no answer at all,
        // as a lost answer really arrives: a status line would let a job that looks only at the status take the
        // request for delivered, and pass the scenario without having been tested by it.
        const agent = String(req.headers['user-agent'] ?? '');
        if (outcome.cutOff && /Bindings\//.test(agent)) {
          // The answer begins and the connection breaks before its body is complete. The application still has no
          // answer; a Stripe SDK does not send the request again by itself, as it would after a refused connection.
          // stripe-node is the exception: before version 23 it waits for ever on a body that breaks off with the
          // connection (measured on 17.7, 18.5, 19.3 and 20.4). It gets a complete answer whose body is cut short
          // and cannot be read, which every version reports as an error at once.
          if (/\bNodeBindings\//.test(agent)) {
            res.writeHead(200, { 'content-type': 'application/json', 'stripe-should-retry': 'false' });
            res.end('{');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked', 'stripe-should-retry': 'false' });
          res.write('{', () => req.socket.destroy());
          return;
        }
        req.socket.destroy();
        return;
      }
      if (outcome.kind === 'timeout') {
        // Never reached the provider: hold the connection until the client gives up (at most a minute).
        const t = setTimeout(() => req.socket.destroy(), 60_000);
        req.socket.once('close', () => clearTimeout(t));
        return;
      }
      if (outcome.headers) for (const [k, v] of Object.entries(outcome.headers)) res.setHeader(k, v);
      send(res, outcome.status, outcome.body);
    })().catch((err: unknown) => {
      if (!res.headersSent) send(res, 400, { error: { message: `Kirbege recording server: ${(err as Error).message}` } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = host.includes(':') ? `[${host}]` : host;

  return {
    url: `http://${urlHost}:${port}`,
    port,
    get requests() { return log.requests; },
    get recorded() { return log.recorded; },
    unexpected,
    unmatched,
    journal: (session, filter) => log.journal(session, filter),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
