/**
 * Billing assertions in a Node test suite, in any framework (Vitest, Jest, Mocha, node:test): one recorder for the
 * file, a fresh session before each test, and assertions that fail with Kirbege's explanation.
 *
 *   import { beforeEach } from 'vitest';
 *   import { useRecorder } from '@kirbege/recorder';
 *
 *   const billing = useRecorder({ file: 'recordings/usage.jsonl', config: 'billing-tests.yml' }, { beforeEach });
 *
 *   it('bills a retried request once', async () => {
 *     billing.reset({ loseResponses: [2] });                       // the faults this test is about
 *     const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(billing.fetch) });
 *     await reportUsage(stripe, ...);
 *     billing.assertBilled({ customers: { cus_a: { usage: 3 } } });  // throws with the report when it does not hold
 *   });
 *
 * A request that is not a usage request makes the SDK call reject (unless `fallback` answers it), so a usage request
 * sent to the wrong path fails the test that sent it.
 */
import { loadTestFile } from '@kirbege/core';
import { createRecorder, type Recorder, type RecorderOptions } from './index.js';
import type { CheckRequest, Faults, JournalEntry, JournalFilter, SessionCheck } from './log.js';

/** A billing expectation that did not hold. Its message is Kirbege's report: what differs, and the likely cause. */
export class BillingAssertionError extends Error {
  override name = 'BillingAssertionError';
  constructor(readonly result: SessionCheck) {
    super(`\n${result.report}`);
  }
}

/** Checks `expect` against the session so far and throws a BillingAssertionError with the report when it does not hold. */
export function assertBilled(recorder: Recorder, expect: unknown, request: Omit<CheckRequest, 'expect'> = {}, session?: string): SessionCheck {
  const result = recorder.expect(expect, request, session);
  if (!result.passed) throw new BillingAssertionError(result);
  return result;
}

/**
 * Asserts how many usage requests the session sent (for a customer, with an outcome), like a mock server's
 * verify(exactly(n)). The error lists every request of the session.
 */
export function assertSent(recorder: Recorder, count: number, filter: Omit<JournalFilter, 'limit'> = {}, session?: string): JournalEntry[] {
  const found = recorder.journal(filter, session);
  if (found.length !== count) {
    const what = [filter.customer ? `for ${filter.customer}` : '', filter.outcome ? `with outcome ${filter.outcome}` : ''].filter(Boolean).join(' ');
    const sent = recorder.journal({}, session).map((e) => `  #${e.request} ${e.outcome}${e.status !== undefined ? ` ${e.status}` : ''} customers=${e.customers.join(',') || '-'} events=${e.events}`).join('\n') || '  (none)';
    throw new Error(`expected ${count} usage request(s)${what ? ` ${what}` : ''}, got ${found.length}. The session's requests:\n${sent}`);
  }
  return found;
}

export interface UseRecorderOptions extends Omit<RecorderOptions, 'billing'> {
  /** The scenario file whose meter and plans price what was sent (or give `billing` yourself). */
  config?: string;
  billing?: RecorderOptions['billing'];
  /** Faults every test starts with (a test can call reset() with its own). */
  faults?: Faults;
}

export interface RecorderForTests extends Recorder {
  /** Checks the scenario `expect` against this test's requests; throws with Kirbege's report when it fails. */
  assertBilled(expect: unknown, request?: Omit<CheckRequest, 'expect'>): SessionCheck;
  /** Asserts how many usage requests this test sent (for a customer, with an outcome). */
  assertSent(count: number, filter?: Omit<JournalFilter, 'limit'>): JournalEntry[];
}

/** One recorder for a test file, reset before each test through the framework's `beforeEach`. */
export function useRecorder(opts: UseRecorderOptions, hooks: { beforeEach: (fn: () => void) => unknown }): RecorderForTests {
  const { config, faults, ...rest } = opts;
  const billing = rest.billing ?? (config ? { file: loadTestFile(config) } : undefined);
  const recorder = createRecorder({ ...rest, ...(billing ? { billing } : {}) });
  hooks.beforeEach(() => { recorder.reset(faults ?? {}); });
  return Object.assign(Object.create(null) as object, {
    fetch: recorder.fetch,
    get requests() { return recorder.requests; },
    get recorded() { return recorder.recorded; },
    reset: (f?: Faults, session?: string) => recorder.reset(f ?? faults ?? {}, session),
    bill: recorder.bill,
    expect: recorder.expect,
    journal: recorder.journal,
    assertBilled: (expect: unknown, request: Omit<CheckRequest, 'expect'> = {}) => assertBilled(recorder, expect, request),
    assertSent: (count: number, filter: Omit<JournalFilter, 'limit'> = {}) => assertSent(recorder, count, filter),
  }) as RecorderForTests;
}
