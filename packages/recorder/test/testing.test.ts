/** useRecorder: the per-test helper for Node test suites (here Vitest; any framework's beforeEach works). */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { BillingAssertionError, useRecorder } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'kirbege-use-recorder-'));
writeFileSync(join(dir, 'billing-tests.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }
`);
const send = (fetch: typeof globalThis.fetch, id: string, value: string) =>
  fetch('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', body: new URLSearchParams({ event_name: 'api_requests', identifier: id, timestamp: String(Math.floor(Date.now() / 1000)), 'payload[stripe_customer_id]': 'cus_a', 'payload[value]': value }).toString() });

describe('useRecorder', () => {
  const billing = useRecorder({ file: join(dir, 'usage.jsonl'), config: join(dir, 'billing-tests.yml') }, { beforeEach });

  it('passes when what was sent bills as expected', async () => {
    await send(billing.fetch as typeof fetch, 'r1', '2');
    expect(billing.assertBilled({ customers: { cus_a: { usage: 2, total: '0.10' } } }).passed).toBe(true);
  });

  it('starts each test with a fresh session', () => {
    expect(billing.journal()).toEqual([]);
  });

  it('fails with Kirbege\'s report when it does not hold, and names the cause', async () => {
    billing.reset({ loseResponses: [1] });
    await send(billing.fetch as typeof fetch, 'r1', '2').catch(() => undefined);
    await send(billing.fetch as typeof fetch, 'r1-retry', '2'); // a retry under a new identifier: billed twice
    let error: unknown;
    try { billing.assertBilled({ customers: { cus_a: { usage: 2 } } }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(BillingAssertionError);
    expect((error as Error).message).toMatch(/customers\.cus_a\.usage: expected 2, got 4/);
    expect(billing.journal().map((e) => e.outcome)).toEqual(['lost', 'recorded']);
  });

  it('assertSent counts this test\'s requests, and lists them when the count is wrong', async () => {
    billing.reset({ rateLimitRequests: [1] });
    await send(billing.fetch as typeof fetch, 'r1', '2');
    await send(billing.fetch as typeof fetch, 'r1', '2');
    expect(billing.assertSent(2, { customer: 'cus_a' })).toHaveLength(2);
    expect(billing.assertSent(1, { outcome: 'recorded' })[0]).toMatchObject({ request: 2 });
    expect(() => billing.assertSent(1)).toThrow(/expected 1 usage request\(s\), got 2\. The session's requests:\n {2}#1 rate_limited 429 customers=cus_a events=1\n {2}#2 recorded 200/);
  });
});
