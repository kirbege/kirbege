/**
 * Webhook failure simulation: plays Stripe against your app's webhook endpoint, in a test environment, and checks
 * what billing integrations most often get wrong. Stripe delivers each event at least once, in any order, and
 * retries until it gets a 2xx; a handler that is not ready for that charges twice, fulfils twice, or lets an old
 * subscription update overwrite a new one.
 *
 * Events are signed exactly as Stripe signs them (Stripe-Signature: t=…,v1=HMAC-SHA256(secret, "t.payload")), with
 * the endpoint's test signing secret. Forged events can trigger real side effects, so only local and private
 * addresses are accepted unless the caller confirms the target is a test environment.
 *
 * Checks that need to see the app's state (duplicates, redelivery, order) use two test-only endpoints of the app:
 * a state URL (GET → JSON describing what the handler did) and a reset URL (POST → back to a clean state).
 * Without them those checks are reported as not run.
 */
import { createHmac, randomBytes } from 'node:crypto';

export interface WebhookTarget {
  url: string;
  /** whsec_… of the test endpoint. Never printed. */
  secret: string;
  stateUrl?: string;
  resetUrl?: string;
  /** IDs your test environment knows, put into the events. */
  customer?: string;
  subscription?: string;
  /** A slow answer: Stripe expects a quick 2xx and treats a timeout as a failure. Default 10 s. */
  timeoutMs?: number;
  /** How long to wait before "redelivering" a timed-out event in the redelivery check. Default 1 s. */
  abortAfterMs?: number;
  /** Accept a non-local URL: the caller confirms it is a test environment. */
  allowRemote?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
}

export type CheckStatus = 'pass' | 'fail' | 'not_run';
export interface WebhookCheck { name: string; status: CheckStatus; detail: string; fix?: string }
export interface WebhookResult { ok: boolean; checks: WebhookCheck[] }

export class WebhookTargetError extends Error {
  override name = 'WebhookTargetError';
}

/** Loopback, private ranges and host names without a dot (docker services). */
export function isPrivateTarget(url: string): boolean {
  const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || !h.includes('.') && !h.includes(':')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  // fc00::/7, IPv6's private range. Only an IPv6 address holds a colon here: a name such as fcshop.example.com is public.
  if (!m) return /^f[cd][0-9a-f]{2}:/.test(h);
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function signPayload(payload: string, secret: string, timestamp: number): string {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

const id = (prefix: string) => `${prefix}_kirbege${randomBytes(8).toString('hex')}`;

/** A Stripe event envelope (test mode) around an object. */
export function stripeEvent(type: string, object: Record<string, unknown>, created: number): Record<string, unknown> {
  return {
    id: id('evt'), object: 'event', api_version: '2026-09-30.endive', created, livemode: false, pending_webhooks: 1,
    request: { id: null, idempotency_key: null }, type, data: { object },
  };
}

function invoice(customer: string, subscription: string, status: 'paid' | 'open', created: number) {
  return {
    id: id('in'), object: 'invoice', customer, subscription, status, currency: 'usd', livemode: false,
    amount_due: 4900, amount_paid: status === 'paid' ? 4900 : 0, amount_remaining: status === 'paid' ? 0 : 4900,
    created, period_start: created - 30 * 86_400, period_end: created, attempt_count: status === 'paid' ? 1 : 2,
  };
}

function subscription(customer: string, sub: string, status: string, created: number) {
  return { id: sub, object: 'subscription', customer, status, livemode: false, created: created - 90 * 86_400, current_period_start: created, current_period_end: created + 30 * 86_400 };
}

interface Delivery { status: number | null; ms: number; error?: string }

export async function runWebhookChecks(t: WebhookTarget): Promise<WebhookResult> {
  if (!/^https?:\/\//.test(t.url)) throw new WebhookTargetError('the webhook URL must start with http:// or https://');
  for (const u of [t.url, t.stateUrl, t.resetUrl].filter(Boolean) as string[]) {
    if (!t.allowRemote && !isPrivateTarget(u)) {
      throw new WebhookTargetError(`${new URL(u).host} is not a local or private address. Signed test events can trigger real side effects: point this at a test environment, and pass --test-environment to confirm a non-local one.`);
    }
  }
  if (!/^whsec_\S+$/.test(t.secret)) throw new WebhookTargetError('the signing secret must be the endpoint\'s whsec_... (test) secret');
  const f = t.fetch ?? fetch;
  const now = t.now ?? (() => Date.now());
  const sec = () => Math.floor(now() / 1000);
  const timeout = t.timeoutMs ?? 10_000;
  const customer = t.customer ?? 'cus_kirbege_webhooks';
  const sub = t.subscription ?? 'sub_kirbege_webhooks';

  const deliver = async (event: Record<string, unknown>, opts: { signature?: string; abortMs?: number } = {}): Promise<Delivery> => {
    const payload = JSON.stringify(event);
    const started = now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.abortMs ?? timeout);
    try {
      const res = await f(t.url, {
        method: 'POST', signal: ac.signal,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'Stripe/1.0 (+https://stripe.com/docs/webhooks)', 'Stripe-Signature': opts.signature ?? signPayload(payload, t.secret, sec()) },
        body: payload,
      });
      await res.text().catch(() => '');
      return { status: res.status, ms: now() - started };
    } catch (err) {
      return { status: null, ms: now() - started, error: ac.signal.aborted ? 'no answer in time' : (err as Error).message };
    } finally {
      clearTimeout(timer);
    }
  };
  const stateful = Boolean(t.stateUrl && t.resetUrl);
  const reset = async () => {
    const r = await f(t.resetUrl!, { method: 'POST' });
    if (r.status >= 300) throw new WebhookTargetError(`the reset URL answered HTTP ${r.status}`);
  };
  const state = async (): Promise<string> => {
    const r = await f(t.stateUrl!, { method: 'GET' });
    if (r.status >= 300) throw new WebhookTargetError(`the state URL answered HTTP ${r.status}`);
    return canonical(await r.text());
  };
  const ok2xx = (d: Delivery) => d.status !== null && d.status >= 200 && d.status < 300;
  const show = (d: Delivery) => (d.status === null ? d.error ?? 'no answer' : `HTTP ${d.status}`);
  const checks: WebhookCheck[] = [];

  // 1. A correctly signed event is accepted, quickly.
  if (stateful) await reset();
  const paid = stripeEvent('invoice.paid', invoice(customer, sub, 'paid', sec()), sec());
  const first = await deliver(paid);
  checks.push(ok2xx(first)
    ? { name: 'accepts a signed event', status: 'pass', detail: `invoice.paid → ${show(first)} in ${first.ms} ms` }
    : { name: 'accepts a signed event', status: 'fail', detail: `invoice.paid → ${show(first)}`, fix: 'Return 2xx once the event is verified and stored. Anything else makes Stripe retry it for days, and eventually disable the endpoint.' });
  if (ok2xx(first) && first.ms > timeout / 2) {
    checks.push({ name: 'answers quickly', status: 'fail', detail: `${first.ms} ms`, fix: 'Acknowledge first, then do slow work (emails, provisioning, API calls) in a background job: a slow answer is a failed delivery to Stripe.' });
  } else if (ok2xx(first)) checks.push({ name: 'answers quickly', status: 'pass', detail: `${first.ms} ms` });

  // 2. Forged, tampered and stale events are refused.
  const forged = await deliver(stripeEvent('invoice.paid', invoice(customer, sub, 'paid', sec()), sec()), { signature: signPayload('{}', 'whsec_not_the_real_secret', sec()) });
  checks.push(forged.status !== null && forged.status >= 400 && forged.status < 500
    ? { name: 'refuses a forged signature', status: 'pass', detail: show(forged) }
    : { name: 'refuses a forged signature', status: 'fail', detail: `a wrongly signed invoice.paid → ${show(forged)}`, fix: 'Verify Stripe-Signature with the endpoint secret (stripe.webhooks.constructEvent) on the raw request body, and answer 400 when it fails. Otherwise anyone can mark invoices paid.' });
  const tamperedEvent = stripeEvent('invoice.paid', invoice(customer, sub, 'paid', sec()), sec());
  const tamperedSig = signPayload(JSON.stringify(tamperedEvent), t.secret, sec());
  (tamperedEvent.data as { object: { amount_paid: number } }).object.amount_paid = 1;
  const tampered = await deliver(tamperedEvent, { signature: tamperedSig });
  checks.push(tampered.status !== null && tampered.status >= 400 && tampered.status < 500
    ? { name: 'refuses a tampered body', status: 'pass', detail: show(tampered) }
    : { name: 'refuses a tampered body', status: 'fail', detail: `a body changed after signing → ${show(tampered)}`, fix: 'Verify the signature against the raw body bytes, before any JSON parsing or re-serialising.' });
  const oldEvent = stripeEvent('invoice.paid', invoice(customer, sub, 'paid', sec() - 3600), sec() - 3600);
  const replayed = await deliver(oldEvent, { signature: signPayload(JSON.stringify(oldEvent), t.secret, sec() - 3600) });
  checks.push(replayed.status !== null && replayed.status >= 400 && replayed.status < 500
    ? { name: 'refuses a replayed (stale) signature', status: 'pass', detail: show(replayed) }
    : { name: 'refuses a replayed (stale) signature', status: 'fail', detail: `a correctly signed event from an hour ago → ${show(replayed)}`, fix: 'Check the signature timestamp: Stripe\'s libraries refuse anything older than 5 minutes by default. Without it, a captured request can be replayed.' });

  // 3. Event types the app does not handle are still acknowledged.
  const unknown = await deliver(stripeEvent('kirbege.unhandled_event', { id: id('obj'), object: 'kirbege' }, sec()));
  checks.push(ok2xx(unknown)
    ? { name: 'acknowledges events it does not handle', status: 'pass', detail: show(unknown) }
    : { name: 'acknowledges events it does not handle', status: 'fail', detail: `an unhandled event type → ${show(unknown)}`, fix: 'Answer 2xx for every verified event, handled or not. Failing unknown types makes Stripe retry them and can get the endpoint disabled, taking the events you do handle with it.' });

  // 4-6: need the app's state.
  const notRun = (name: string) => checks.push({ name, status: 'not_run', detail: 'needs --state-url and --reset-url (test-only endpoints of your app)' });
  if (!stateful) {
    notRun('the same event twice changes nothing');
    notRun('a redelivery after a timeout changes nothing');
    notRun('an older event arriving late does not win');
  } else {
    // Duplicate delivery: Stripe delivers at least once.
    const dupe = stripeEvent('invoice.paid', invoice(customer, sub, 'paid', sec()), sec());
    await reset();
    await deliver(dupe);
    const once = await state();
    const again = await deliver(dupe);
    const twice = await state();
    checks.push(once === twice && ok2xx(again)
      ? { name: 'the same event twice changes nothing', status: 'pass', detail: 'state after one delivery = state after two' }
      : { name: 'the same event twice changes nothing', status: 'fail', detail: once !== twice ? `state after one delivery: ${clip(once)}; after two: ${clip(twice)}` : `the second delivery → ${show(again)}`, fix: 'Record each event ID you have processed and skip repeats (a unique constraint on the event ID), answering 2xx. Stripe delivers events at least once.' });

    // A delivery that times out on Stripe's side, then the redelivery.
    const slow = stripeEvent('invoice.paid', invoice(customer, sub, 'paid', sec()), sec());
    await reset();
    await deliver(slow);
    const reference = await state();
    await reset();
    await deliver(slow, { abortMs: t.abortAfterMs ?? 1000 });
    await new Promise((r) => setTimeout(r, Math.min(t.abortAfterMs ?? 1000, 2000)));
    await deliver(slow);
    const afterRetry = await state();
    checks.push(afterRetry === reference
      ? { name: 'a redelivery after a timeout changes nothing', status: 'pass', detail: 'state after a cut-off delivery and its retry = state after one delivery' }
      : { name: 'a redelivery after a timeout changes nothing', status: 'fail', detail: `after one delivery: ${clip(reference)}; after a cut-off delivery and its retry: ${clip(afterRetry)}`, fix: 'A handler that keeps working after Stripe gave up, then runs again on the retry, applies the event twice. Make processing idempotent by event ID, in one transaction with its effects.' });

    // Out of order: an older subscription update delivered after a newer one.
    const tOld = sec() - 120;
    const older = stripeEvent('customer.subscription.updated', subscription(customer, sub, 'past_due', tOld), tOld);
    const newer = stripeEvent('customer.subscription.updated', subscription(customer, sub, 'active', sec()), sec());
    await reset();
    await deliver(older);
    await deliver(newer);
    const inOrder = await state();
    await reset();
    await deliver(newer);
    await deliver(older);
    const outOfOrder = await state();
    checks.push(inOrder === outOfOrder
      ? { name: 'an older event arriving late does not win', status: 'pass', detail: 'the same state whichever order the two updates arrive in' }
      : { name: 'an older event arriving late does not win', status: 'fail', detail: `in order: ${clip(inOrder)}; newer first: ${clip(outOfOrder)}`, fix: 'Stripe does not guarantee order. Ignore an update older than the one you have (compare the event\'s created time, or fetch the object from the API before applying it).' });
    await reset();
  }
  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

/** JSON compared without key order, so two equal states always match. */
function canonical(text: string): string {
  try {
    const sort = (v: unknown): unknown => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v);
    return JSON.stringify(sort(JSON.parse(text)));
  } catch {
    return text.trim();
  }
}
const clip = (s: string) => (s.length > 160 ? `${s.slice(0, 160)}…` : s);

export function formatWebhookChecks(r: WebhookResult): string {
  const mark = { pass: '✓', fail: '✗', not_run: '·' } as const;
  const out = r.checks.flatMap((c) => [`${mark[c.status]} ${c.name}: ${c.detail}`, ...(c.status === 'fail' && c.fix ? [`    → ${c.fix}`] : [])]);
  const failed = r.checks.filter((c) => c.status === 'fail').length;
  const notRun = r.checks.filter((c) => c.status === 'not_run').length;
  out.push('', failed ? `${failed} check${failed === 1 ? '' : 's'} failed.` : `All ${r.checks.length - notRun} checks passed${notRun ? ` (${notRun} not run)` : ''}.`);
  return `${out.join('\n')}\n`;
}
