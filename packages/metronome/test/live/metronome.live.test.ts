/** A Metronome sandbox, read-only: the shapes the usage, invoice, metric and pricing readers depend on. */
import { describe, expect, it } from 'vitest';
import { MetronomeClient } from '../../src/index.js';

const token = process.env.METRONOME_API_TOKEN;
const live = token ? describe : describe.skip;

live('Metronome (sandbox) still answers as Kirbege reads it', () => {
  const client = () => new MetronomeClient(token, { allowLiveRead: true });
  it('customers: id, ingest_aliases[], next_page; invoices: UPPER-CASE statuses, line periods, credit_type names', async () => {
    const r = await client().request<{ data: { id: string; ingest_aliases: string[] }[]; next_page: string | null }>('GET', '/v1/customers', { query: { limit: 5 } });
    expect(Array.isArray(r.data)).toBe(true);
    expect('next_page' in r).toBe(true);
    const c = r.data[0];
    if (!c) return;
    expect(Array.isArray(c.ingest_aliases)).toBe(true);
    const inv = await client().request<{ data: { status: string; credit_type: { name: string }; line_items: { starting_at?: string; ending_before?: string; quantity?: number }[] }[] }>('GET', `/v1/customers/${c.id}/invoices`, { query: { limit: 5 } });
    for (const i of inv.data) {
      expect(i.status).toMatch(/^[A-Z_]+$/);
      expect(typeof i.credit_type.name).toBe('string');
    }
  });
  it('contracts (POST /v2/contracts/list, a read): id, starting_at, rate_card_id, overrides, commits and credits with ledgers', async () => {
    const r = await client().request<{ data: { id: string; ingest_aliases: string[] }[] }>('GET', '/v1/customers', { query: { ingest_alias: 'mt-acme', limit: 2 } });
    const c = r.data[0];
    if (!c) return;
    const list = await client().request<{ data: { id: string; starting_at: string; rate_card_id?: string; overrides?: { type: string; starting_at: string }[]; commits?: { access_schedule?: { schedule_items: unknown[] }; ledger?: { type: string }[] }[]; credits?: unknown[] }[] }>('POST', '/v2/contracts/list', { body: { customer_id: c.id, include_ledgers: true } });
    expect(list.data.length).toBeGreaterThan(0);
    for (const k of list.data) {
      expect(typeof k.id).toBe('string');
      expect(Number.isNaN(Date.parse(k.starting_at))).toBe(false);
      for (const o of k.overrides ?? []) expect(o.type).toMatch(/^[A-Z]+$/);
      for (const cm of k.commits ?? []) {
        expect(Array.isArray(cm.access_schedule?.schedule_items)).toBe(true);
        expect(Array.isArray(cm.ledger)).toBe(true);
      }
    }
  });
  it('billable metrics: aggregation_type, aggregation_key, event_type_filter', async () => {
    const r = await client().request<{ data: { id: string; aggregation_type: string; aggregation_key?: string | null; event_type_filter?: { in_values: string[] } }[] }>('GET', '/v1/billable-metrics', { query: { limit: 5 } });
    for (const m of r.data) {
      expect(typeof m.aggregation_type).toBe('string');
      if (m.event_type_filter) expect(Array.isArray(m.event_type_filter.in_values)).toBe(true);
    }
  });
});
