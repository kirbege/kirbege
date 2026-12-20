/**
 * Recorded provider traffic: turns the requests an application actually sent (captured in its own tests by
 * @kirbege/recorder, or by any tool that writes the same JSON Lines format) into scenario events.
 *
 * One JSON object per line. These shapes are accepted:
 *
 *   {"provider":"stripe","sentAt":"<ISO>","body":{"event_name":..,"identifier":..,"timestamp":"<unix s>","payload":{"stripe_customer_id":..,"value":..}}}
 *       One POST /v1/billing/meter_events. Without an identifier Stripe generates a unique one.
 *       A body with type "cancel" is a POST /v1/billing/meter_event_adjustments: a correction that
 *       cancels the event whose identifier is cancel.identifier.
 *       Without a timestamp Stripe uses the time it received the event.
 *   {"provider":"stripe","sentAt":"<ISO>","body":{"events":[{"event_name":..,"identifier":..,"timestamp":"<ISO>","payload":{..}}, ...]}}
 *       A v2 request (POST /v2/billing/meter_event_stream, or one /v2/billing/meter_events event), as the production
 *       send log writes it. Timestamps are ISO-8601 there. Stripe checks these events after it answers.
 *   {"provider":"metronome","sentAt":"<ISO>","body":[{"transaction_id":..,"customer_id":..,"event_type":..,"timestamp":..,"properties":{..}}, ...]}
 *       One POST /v1/ingest. Its events form one batch (Metronome refuses a request as a whole).
 *   {"provider":"orb" | "lago" | "polar" | "openmeter","sentAt":"<ISO>","body":<the request body as sent>}
 *       Orb POST /v1/ingest, Lago POST /api/v1/events(/batch), Polar POST /v1/events/ingest, OpenMeter POST
 *       /api/v1/events (CloudEvents). Each provider's deduplication key and batch rules are applied (see meter.ts).
 *   {"id":..,"customer":..,"eventName":..,"quantity":..,"timestamp":..,"receivedAt":..,"idempotencyKey":..,"batch":..}
 *       A Kirbege event, for anything else.
 *
 * A line may carry "session": the recorder's name for the test session it belongs to (each session is a fresh
 * account). A file holding several sessions is read one session at a time (`session`), never merged.
 * A line may carry "by": "kirbege record": written by Kirbege's recorder, which answered the request as the provider. In
 * a test the recorder's count is the provider's count, so an excess it predicts is potential, not only to investigate.
 * A production send log never carries it.
 * A line may carry "unreadable": the recorder's reason why the request's body could not be read as events (a wrapped
 * Metronome body, text that is not JSON). The request holds nothing to bill and is reported as one event that was not
 * counted, with that reason. Without the mark, such a body is a configuration error that names the line.
 *
 * `sentAt` becomes the event's receivedAt, so retries keep their real arrival order and delay.
 * Malformed values are passed through so the meter rejects them like the provider would; only an
 * unreadable line or an unreadable sentAt (which the harness controls) is a configuration error. A timestamp the
 * provider would not take is replaced by text that is no timestamp and says why (meter.ts reads it back): for a
 * Stripe v1 event anything but whole unix seconds, for Lago anything but unix seconds, and a timestamp that is missing
 * where the provider requires one.
 */
import { parseTimestamp } from './meter.js';

/** The "by" of a line Kirbege's recorder wrote, as the provider in a test. */
export const RECORDER_MARK = 'kirbege record';

/**
 * Every line of a recording was written by Kirbege's recorder, which answered each request as the provider: in a
 * test, what it counted is the provider's count. One line without the mark (a production send log, a line written
 * by hand, a file joined with another) and the whole file is read as a send log. An empty file is not a recording.
 */
export function writtenByRecorder(text: string): boolean {
  let lines = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    lines++;
    try {
      const rec = JSON.parse(line) as { by?: unknown } | null;
      if (rec === null || typeof rec !== 'object' || rec.by !== RECORDER_MARK) return false;
    } catch {
      return false;
    }
  }
  return lines > 0;
}

export interface RecordingOptions {
  /** Stripe: payload key holding the customer ID (the meter's customer_mapping). Default stripe_customer_id. */
  customerKey?: string;
  /** Stripe: payload key holding the value (the meter's value_settings). Default value. */
  valueKey?: string;
  /** Metronome: property holding the quantity (the billable metric's aggregation_key). Unset = count events (quantity 1). */
  quantityProperty?: string;
  /** Per event name (several meters, each summing its own property): wins over quantityProperty for that name. */
  quantityProperties?: Record<string, string>;
  /** Keep the Stripe payload / Metronome properties as `metadata` (as strings), e.g. to price by a dimension. */
  keepProperties?: boolean;
  /**
   * Keep requests the send log marks as refused, failed or unanswered (outcome "rejected", "failed" or "unknown") as
   * events carrying `refused`, instead of dropping them, so a report can say "sent, refused" rather than "never sent".
   */
  keepRefused?: boolean;
  /**
   * Read only this session's lines. The recorder starts a new session at each reset, as if against a fresh account,
   * so the sessions of one file must not be merged: without this, a file holding several is refused.
   */
  session?: string;
  /** Read only this provider's requests (an app that reports to two providers records both in one file). */
  provider?: string;
}

/** The scenario-file event shape (see config.ts). */
export interface RecordedEvent {
  id: string;
  customer: string;
  eventName: string;
  quantity: string;
  timestamp: string;
  /** The request carried no time, so the provider dates the event when it arrives: `timestamp` is the arrival. */
  timeAssumed?: true;
  receivedAt?: string;
  idempotencyKey?: string;
  /**
   * What the provider deduplicates the identifier within (Lago: the subscription; OpenMeter: the source), when the
   * key is the two together. Your records hold the identifier alone, so that is what a send is matched under.
   */
  scope?: string;
  batch?: string;
  cancels?: string;
  /** The provider whose request this event came from (absent for Kirbege-format lines). Its rules judge it. */
  provider?: string;
  /**
   * With keepRefused: the send log says the provider refused this request (4xx), failed it (5xx) or gave no answer
   * (`failed` with no status). A refusal was never counted. A failure or no answer may have come after the event was
   * taken: the provider's count says, not the log.
   */
  refused?: { outcome: 'rejected' | 'failed'; status?: number; ref: string };
  /** With keepProperties: the event's payload (Stripe) or properties (Metronome), as strings. */
  metadata?: Record<string, string>;
}

const stringProps = (o: Record<string, unknown>): Record<string, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, str(v)]));

export class RecordingError extends Error {
  override name = 'RecordingError';
}

const str = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Beyond year 9999 cannot be a real event: the likely cause, for the rejection message. Null for a plausible value. */
const secondsHint = (digits: string): string | null =>
  Number(digits) > 253_402_300_799 ? `(Stripe expects unix SECONDS; this looks like ${digits.length >= 13 ? 'milliseconds' : 'a value beyond year 9999'})` : null;
const secondsToIso = (digits: string): string => new Date(Number(digits) * 1000).toISOString().replace('.000Z', 'Z');

function unixToIso(v: unknown): string {
  const s = str(v).trim();
  if (!/^\d+$/.test(s)) return s; // left as is: the meter rejects it as an invalid timestamp
  // Kept unparseable (so it is rejected, as the provider rejects it as being in the future), with the likely cause
  // in the value the rejection message shows.
  const hint = secondsHint(s);
  return hint ? `${s} ${hint}` : secondsToIso(s);
}

/**
 * The timestamp of a Stripe v1 meter event: whole unix seconds (Stripe's API reference; the format was not measured).
 * Anything else, an ISO-8601 string included, is kept as text that is no timestamp and starts with this mark, so the
 * meter rejects the event and says what Stripe takes (arrivalError in meter.ts reads the mark).
 */
const STRIPE_NOT_UNIX_SECONDS = 'Stripe: not unix seconds: ';
function stripeSeconds(v: unknown): string {
  const s = str(v).trim();
  if (!/^\d+$/.test(s)) return `${STRIPE_NOT_UNIX_SECONDS}"${s}"`;
  const hint = secondsHint(s);
  return hint ? `${STRIPE_NOT_UNIX_SECONDS}"${s}" ${hint}` : secondsToIso(s);
}

export function parseRecording(text: string, source: string, opts: RecordingOptions = {}): RecordedEvent[] {
  const quantityOf = (props: Record<string, unknown>, eventName: string) => {
    const p = opts.quantityProperties?.[eventName] ?? opts.quantityProperty;
    return p ? str(props[p]) : '1';
  };
  const customerKey = opts.customerKey ?? 'stripe_customer_id';
  const valueKey = opts.valueKey ?? 'value';
  const out: RecordedEvent[] = [];
  let request = 0;
  // Session names in the file, in order of appearance ('' = lines that name none).
  const sessions: string[] = [];

  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const where = `${source}:${idx + 1}`;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      throw new RecordingError(`${where}: not valid JSON (${(err as Error).message})`);
    }
    if (typeof rec !== 'object' || rec === null || Array.isArray(rec)) throw new RecordingError(`${where}: expected a JSON object`);
    const session = rec.session === undefined || rec.session === null ? '' : str(rec.session);
    if (!sessions.includes(session)) sessions.push(session);
    if (opts.session !== undefined && session !== opts.session) return;
    if (opts.provider !== undefined && rec.provider !== undefined && rec.provider !== opts.provider) return;

    let sentAt: string | undefined;
    if (rec.sentAt !== undefined) {
      sentAt = str(rec.sentAt);
      if (parseTimestamp(sentAt) === null) throw new RecordingError(`${where}: sentAt "${sentAt}" is not an ISO-8601 time with a timezone`);
    }
    const arrival = sentAt === undefined ? {} : { receivedAt: sentAt };

    // A production send log says what the provider did: it refused the request (4xx), failed it (5xx), or gave no
    // answer ("unknown": a timeout, a dropped connection), which is a failed send with no status. None is read as sent.
    const refusedOutcome = rec.outcome === 'rejected' ? 'rejected' as const : rec.outcome === 'failed' || rec.outcome === 'unknown' ? 'failed' as const : undefined;
    if (refusedOutcome && !opts.keepRefused) return;
    const before = out.length;
    if (typeof rec.unreadable === 'string') {
      // The recorder could not read this request's body as events and said so on the line. One event that is never
      // counted stands for the request: its "timestamp" is the reason, which the meter rejects it with.
      request++;
      out.push({ id: `unreadable:${where}`, customer: '(unreadable request)', eventName: '(unreadable request)', quantity: '0', timestamp: `unreadable request: ${rec.unreadable}`, ...arrival });
    } else {
      parseLine(rec, where, arrival, sentAt);
    }
    for (let k = before; k < out.length; k++) {
      // A provider that requires a timestamp got none: rejected as an invalid timestamp, not refused as a bad file.
      if (out[k]!.timestamp === '') out[k]!.timestamp = '(missing timestamp)';
    }
    if (typeof rec.provider === 'string') for (let k = before; k < out.length; k++) out[k]!.provider = rec.provider;
    if (refusedOutcome) {
      const status = typeof rec.status === 'number' ? rec.status : Number.isInteger(Number(rec.status)) && rec.status !== undefined ? Number(rec.status) : undefined;
      for (let k = before; k < out.length; k++) out[k] = { ...out[k]!, refused: { outcome: refusedOutcome, ...(status !== undefined ? { status } : {}), ref: where } };
    }
  });
  const named = sessions.filter((n) => n !== '');
  if (opts.session !== undefined && !sessions.includes(opts.session)) {
    throw new RecordingError(`${source}: no session "${opts.session}"${named.length ? ` (it holds: ${named.join(', ')})` : ' (its lines name no session)'}`);
  }
  if (opts.session === undefined && sessions.length > 1) {
    throw new RecordingError(`${source} holds ${sessions.length} sessions (${sessions.map((n) => n || '(unnamed)').join(', ')}). Each session is a separate test against a fresh account, so they are not read as one: say which with \`session\` (a scenario's eventsFile: { path, session }; for assure, --recording-session <name>)`);
  }
  return out;

  function parseLine(rec: Record<string, unknown>, where: string, arrival: { receivedAt?: string }, sentAt: string | undefined): void {
    if (rec.provider === 'stripe') {
      request++;
      const body = (rec.body ?? {}) as Record<string, unknown>;
      if (body.type === 'cancel') {
        if (sentAt === undefined) throw new RecordingError(`${where}: a Stripe cancellation needs sentAt (it has no timestamp of its own)`);
        const target = str((body.cancel as Record<string, unknown> | undefined)?.identifier);
        out.push({
          id: `cancel:${target || '(missing identifier)'}@${where}`,
          customer: '(correction)',
          eventName: str(body.event_name) || '(missing event name)',
          quantity: '0',
          timestamp: sentAt,
          receivedAt: sentAt,
          cancels: target || '(missing identifier)',
        });
        return;
      }
      if (Array.isArray(body.events)) {
        // The v2 API (meter event stream, up to 100 events a request): JSON, with ISO-8601 timestamps.
        for (const [i, raw] of (body.events as Record<string, unknown>[]).entries()) {
          const e = (raw ?? {}) as Record<string, unknown>;
          const payload = (e.payload ?? {}) as Record<string, unknown>;
          const timestamp = e.timestamp === undefined || e.timestamp === null ? sentAt : str(e.timestamp);
          if (timestamp === undefined) throw new RecordingError(`${where}: Stripe event ${i + 1} has no timestamp and the line has no sentAt`);
          out.push({
            id: e.identifier === undefined || e.identifier === null ? `auto:${where}#${i}` : str(e.identifier),
            customer: str(payload[customerKey]) || '(missing customer)',
            eventName: str(e.event_name) || '(missing event name)',
            quantity: str(payload[valueKey]),
            timestamp,
            ...(e.timestamp === undefined || e.timestamp === null ? { timeAssumed: true as const } : {}),
            ...arrival,
            ...(opts.keepProperties ? { metadata: stringProps(payload) } : {}),
          });
        }
        return;
      }
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      const identifier = body.identifier === undefined ? undefined : str(body.identifier);
      const timestamp = body.timestamp === undefined ? sentAt : stripeSeconds(body.timestamp);
      if (timestamp === undefined) throw new RecordingError(`${where}: Stripe event has no timestamp and the line has no sentAt`);
      out.push({
        // Stripe generates a unique identifier when none is sent, so such events never collide.
        id: identifier ?? `auto:${where}`,
        customer: str(payload[customerKey]) || '(missing customer)',
        eventName: str(body.event_name) || '(missing event name)',
        quantity: str(payload[valueKey]),
        timestamp,
        ...(body.timestamp === undefined ? { timeAssumed: true as const } : {}),
        ...arrival,
        ...(opts.keepProperties ? { metadata: stringProps(payload) } : {}),
      });
    } else if (rec.provider === 'metronome') {
      request++;
      if (!Array.isArray(rec.body)) {
        throw new RecordingError(`${where}: Metronome ingest body must be a bare JSON array of events (a wrapped body such as {"usage": [...]} is a 400 at Metronome)`);
      }
      const batch = `request-${request}`;
      for (const [i, e] of (rec.body as Record<string, unknown>[]).entries()) {
        const props = (e?.properties ?? {}) as Record<string, unknown>;
        out.push({
          id: str(e?.transaction_id) || `missing-transaction-id:${where}#${i}`,
          customer: str(e?.customer_id) || '(missing customer)',
          eventName: str(e?.event_type) || '(missing event type)',
          quantity: quantityOf(props, str(e?.event_type)),
          timestamp: str(e?.timestamp),
          ...arrival,
          batch,
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'orb') {
      // POST /v1/ingest { events: [{ idempotency_key, customer_id | external_customer_id, event_name, timestamp, properties }] }
      request++;
      const events = (rec.body as { events?: unknown })?.events;
      if (!Array.isArray(events)) throw new RecordingError(`${where}: Orb ingest body must be { "events": [...] }`);
      const batch = `request-${request}`;
      for (const [i, e] of (events as Record<string, unknown>[]).entries()) {
        const props = (e?.properties ?? {}) as Record<string, unknown>;
        out.push({
          id: str(e?.idempotency_key) || `missing-idempotency-key:${where}#${i}`,
          customer: str(e?.external_customer_id ?? e?.customer_id) || '(missing customer)',
          eventName: str(e?.event_name) || '(missing event name)',
          quantity: quantityOf(props, str(e?.event_name)),
          timestamp: str(e?.timestamp),
          ...arrival,
          batch,
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'lago') {
      // POST /api/v1/events { event } or /api/v1/events/batch { events } (all-or-nothing). Lago deduplicates on
      // transaction_id together with the subscription, so the identifier here is both.
      request++;
      const b = (rec.body ?? {}) as { event?: unknown; events?: unknown };
      const events = (b.event ? [b.event] : Array.isArray(b.events) ? b.events : null) as Record<string, unknown>[] | null;
      if (!events) throw new RecordingError(`${where}: Lago body must be { "event": {...} } or { "events": [...] }`);
      const batch = `request-${request}`;
      for (const [i, e] of events.entries()) {
        const props = (e?.properties ?? {}) as Record<string, unknown>;
        const tx = str(e?.transaction_id) || `missing-transaction-id:${where}#${i}`;
        const sub = str(e?.external_subscription_id);
        // Lago timestamps are unix seconds, possibly with a fraction for milliseconds; absent means "now". Lago
        // refuses anything else, an ISO string included (verified on Lago v1.57.0), so it is kept unparseable.
        const ts = e?.timestamp === undefined || e?.timestamp === null ? (sentAt ?? '') : /^\d+(\.\d+)?$/.test(str(e.timestamp))
          ? new Date(Math.round(Number(e.timestamp) * 1000)).toISOString().replace('.000Z', 'Z') : `not unix seconds: ${str(e.timestamp)}`;
        out.push({
          id: tx,
          ...(sub ? { idempotencyKey: `${tx}|${sub}`, scope: sub } : {}),
          customer: str(e?.external_customer_id ?? e?.external_subscription_id) || '(missing customer)',
          eventName: str(e?.code) || '(missing code)',
          quantity: quantityOf(props, str(e?.code)),
          timestamp: ts,
          ...(e?.timestamp === undefined || e?.timestamp === null ? { timeAssumed: true as const } : {}),
          ...arrival,
          ...(b.events ? { batch } : {}),
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'polar') {
      // POST /v1/events/ingest { events: [{ name, external_customer_id | customer_id, external_id?, timestamp?, metadata }] }.
      // Polar deduplicates on external_id only; an event without one is never a duplicate, so it gets its own key, made
      // like Stripe's (auto:): a key of Kirbege's, not an identifier the application sent.
      request++;
      const events = (rec.body as { events?: unknown })?.events;
      if (!Array.isArray(events)) throw new RecordingError(`${where}: Polar ingest body must be { "events": [...] }`);
      const batch = `request-${request}`;
      for (const [i, e] of (events as Record<string, unknown>[]).entries()) {
        const props = (e?.metadata ?? {}) as Record<string, unknown>;
        const externalId = str(e?.external_id);
        out.push({
          id: externalId || `auto:${where}#${i}`,
          customer: str(e?.external_customer_id ?? e?.customer_id) || '(missing customer)',
          eventName: str(e?.name) || '(missing name)',
          quantity: quantityOf(props, str(e?.name)),
          timestamp: e?.timestamp === undefined || e?.timestamp === null ? (sentAt ?? '') : unixToIso(e.timestamp),
          ...(e?.timestamp === undefined || e?.timestamp === null ? { timeAssumed: true as const } : {}),
          ...arrival,
          batch,
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'openmeter') {
      // POST /api/v1/events: one CloudEvent, or an array of them. OpenMeter deduplicates on id together with source;
      // subject is the customer and data holds the values (quantityProperty may be written as a JSONPath, $.tokens).
      request++;
      const body = rec.body;
      const events = (Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : null) as Record<string, unknown>[] | null;
      if (!events) throw new RecordingError(`${where}: OpenMeter body must be a CloudEvent or an array of them`);
      const batch = `request-${request}`;
      const prop = opts.quantityProperty?.replace(/^\$\./, '');
      for (const [i, e] of events.entries()) {
        const data = (e?.data ?? {}) as Record<string, unknown>;
        const id = str(e?.id) || `missing-id:${where}#${i}`;
        out.push({
          id,
          idempotencyKey: `${str(e?.source)}|${id}`,
          scope: str(e?.source),
          customer: str(e?.subject) || '(missing subject)',
          eventName: str(e?.type) || '(missing type)',
          quantity: prop ? str(data[prop]) : '1',
          timestamp: e?.time === undefined || e?.time === null ? (sentAt ?? '') : str(e.time),
          ...(e?.time === undefined || e?.time === null ? { timeAssumed: true as const } : {}),
          ...arrival,
          ...(Array.isArray(body) ? { batch } : {}),
          ...(opts.keepProperties ? { metadata: stringProps(data) } : {}),
        });
      }
    } else if (rec.provider === undefined) {
      if (typeof rec.id !== 'string' || typeof rec.customer !== 'string' || typeof rec.timestamp !== 'string') {
        throw new RecordingError(`${where}: a Kirbege event needs string id, customer and timestamp (or set "provider" to stripe or metronome)`);
      }
      out.push({
        id: rec.id,
        customer: rec.customer,
        eventName: str(rec.eventName),
        quantity: rec.quantity === undefined ? '1' : str(rec.quantity),
        timestamp: rec.timestamp,
        ...(rec.receivedAt !== undefined ? { receivedAt: str(rec.receivedAt) } : arrival),
        ...(rec.idempotencyKey !== undefined ? { idempotencyKey: str(rec.idempotencyKey) } : {}),
        ...(rec.batch !== undefined ? { batch: str(rec.batch) } : {}),
      });
    } else {
      throw new RecordingError(`${where}: unknown provider "${str(rec.provider)}" (expected stripe, metronome, lago, orb, openmeter or polar)`);
    }
  }
}

/**
 * The provider whose rules judge a recording: the one its requests were sent to. A recording of Metronome requests
 * read with Stripe's rules gives a bill no provider would produce, so a declared profile that differs is refused,
 * and with none declared the recording's own provider is used. Undefined when the events name no provider.
 */
export function recordingProvider(events: readonly RecordedEvent[], declared: string | undefined, where: string): string | undefined {
  const providers = [...new Set(events.map((e) => e.provider).filter((p): p is string => p !== undefined))];
  if (providers.length === 0) return undefined;
  if (providers.length > 1) {
    throw new RecordingError(`${where} holds requests for ${providers.join(' and ')}. One check applies one provider's rules: pick one with \`provider\` (eventsFile: { path, provider })`);
  }
  const provider = providers[0]!;
  if (declared !== undefined && declared !== provider) {
    throw new RecordingError(`${where} holds ${provider} requests, but meter.profile is ${declared}. A ${provider} recording is judged by ${provider}'s rules: set meter.profile: ${provider} (single settings such as dedupeWindowHours can still be overridden)`);
  }
  return provider;
}
