/** `kirbege scan --drafts`: Stripe's draft invoices and the time left before Stripe finalizes each, read with GET only. */
import { describe, expect, it } from 'vitest';
import { formatDrafts, listStripeDrafts, StripeClient, timeLeft, type FetchLike } from '../src/index.js';
import { KEY } from './fake-catalog.js';

const NOW = new Date('2026-02-01T00:30:00Z');
const unix = (iso: string) => Date.parse(iso) / 1000;
const draft = (id: string, customer: string, finalizes: string | null, over: Record<string, unknown> = {}) => ({
  id, customer, currency: 'usd', status: 'draft', created: unix('2026-02-01T00:00:00Z'), auto_advance: finalizes !== null,
  automatically_finalizes_at: finalizes === null ? null : unix(finalizes), total: 1234, period_start: unix('2026-01-01T00:00:00Z'), period_end: unix('2026-02-01T00:00:00Z'),
  lines: { data: [{ id: 'il_1' }, { id: 'il_2' }], has_more: false }, ...over,
});

function fake(pages: unknown[][], clockCustomers: string[] = []) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const u = new URL(url);
    const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
    if (u.pathname === '/v1/invoices') {
      expect(u.searchParams.get('status')).toBe('draft');
      const c = u.searchParams.get('customer');
      if (c) return reply({ data: [draft(`in_${c}`, c, '2026-01-01T02:00:00Z')], has_more: false });
      const page = u.searchParams.get('starting_after') ? 1 : 0;
      return reply({ data: pages[page], has_more: page + 1 < pages.length });
    }
    if (u.pathname === '/v1/test_helpers/test_clocks/clock_1') return reply({ id: 'clock_1', frozen_time: unix('2026-01-01T00:00:00Z') });
    if (u.pathname === '/v1/customers') return reply({ data: clockCustomers.map((id) => ({ id })), has_more: false });
    return { status: 404, text: async () => JSON.stringify({ error: { message: 'no' } }) } as never;
  };
  return { fetch, calls };
}

describe('kirbege scan --drafts (Stripe, read-only)', () => {
  it('lists drafts soonest first, with Stripe\'s own finalization time and the minutes left; unscheduled last', async () => {
    const { fetch, calls } = fake([[draft('in_b', 'cus_b', '2026-02-01T03:15:00Z'), draft('in_n', 'cus_n', null), { ...draft('in_paid', 'cus_x', null), status: 'open' }], [draft('in_a', 'cus_a', '2026-02-01T01:30:00Z'), draft('in_late', 'cus_l', '2026-02-01T00:00:00Z')]]);
    const r = await listStripeDrafts(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(r.drafts.map((d) => [d.id, d.finalizesAt, d.minutesLeft])).toEqual([
      ['in_late', '2026-02-01T00:00:00Z', 0], ['in_a', '2026-02-01T01:30:00Z', 60], ['in_b', '2026-02-01T03:15:00Z', 165], ['in_n', null, null],
    ]);
    expect(r.drafts[1]).toEqual({
      id: 'in_a', customer: 'cus_a', currency: 'usd', createdAt: '2026-02-01T00:00:00Z', periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z',
      finalizesAt: '2026-02-01T01:30:00Z', minutesLeft: 60, autoAdvance: true, totalMinor: 1234, lines: 2,
    });
    expect(r.notes).toEqual([
      '1 draft is not scheduled to finalize (automatic advancement off): it is finalized by hand, so no deadline is given.',
      "Finalization times are Stripe's own (automatically_finalizes_at). A draft's usage lines are recomputed when it finalizes, so usage sent now does not show on the draft yet, but is billed on it (checked in test mode, 2026-12-05).",
    ]);
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(r.requests).toBe(2);
  });

  it('stops at the limit, and says so', async () => {
    const { fetch } = fake([[draft('in_1', 'c1', '2026-02-01T01:00:00Z'), draft('in_2', 'c2', '2026-02-01T02:00:00Z'), draft('in_3', 'c3', '2026-02-01T03:00:00Z')]]);
    const r = await listStripeDrafts(new StripeClient(KEY, { fetch }), { now: NOW, maxInvoices: 2 });
    expect(r.drafts.map((d) => d.id)).toEqual(['in_1', 'in_2']);
    expect(r.notes[0]).toBe('Stopped after 2 drafts (--max-invoices).');
  });

  it('on a test clock: the clock\'s customers, at the clock\'s time', async () => {
    const { fetch, calls } = fake([[]], ['cus_k1', 'cus_k2']);
    const r = await listStripeDrafts(new StripeClient(KEY, { fetch }), { now: NOW, testClock: 'clock_1' });
    expect(r.at).toBe('2026-01-01T00:00:00Z');
    expect(r.drafts.map((d) => [d.id, d.minutesLeft])).toEqual([['in_cus_k1', 120], ['in_cus_k2', 120]]);
    expect(calls.filter((c) => c.includes('/v1/invoices')).map((c) => new URL(c.slice(4)).searchParams.get('customer'))).toEqual(['cus_k1', 'cus_k2']);
  });

  it('words the time left, and prints a listing a person can read', async () => {
    expect([null, 0, 1, 59, 60, 61, 1439, 1440, 3 * 1440 + 240].map(timeLeft)).toEqual(['not scheduled', 'due now', '1m', '59m', '1h 00m', '1h 01m', '23h 59m', '1 day 0h', '3 days 4h']);
    const { fetch } = fake([[draft('in_a', 'cus_a', '2026-02-01T01:30:00Z')]]);
    const text = formatDrafts(await listStripeDrafts(new StripeClient(KEY, { fetch }), { now: NOW }));
    expect(text).toContain('1 draft invoice at 2026-02-01T00:30:00Z, soonest to finalize first:');
    expect(text).toContain('in_a  cus_a  finalizes 2026-02-01T01:30:00Z (1h 00m left) period 2026-01-01T00:00:00Z → 2026-02-01T00:00:00Z');
    expect(text).toContain('Note: Finalization times are Stripe\'s own');
    const none = formatDrafts(await listStripeDrafts(new StripeClient(KEY, { fetch: fake([[]]).fetch }), { now: NOW }));
    expect(none.split('\n')[0]).toBe('No draft invoices at 2026-02-01T00:30:00Z.');
  });
});
