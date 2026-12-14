/**
 * Stripe's meter error reports, read from the API instead of a saved file (`--stripe-meter-errors stripe`).
 *
 * The same two steps the sandbox check of 3 December 2026 used: list the meter's v2 events
 * (GET /v2/core/events?object_id=<meter>, which needs a Stripe-Version header), keep the error reports, and fetch
 * each in full (GET /v2/core/events/<id>), because the sample errors with their identifiers are in the full event.
 * GET only, so a restricted live key with read access works.
 *
 * Not covered: `v1.billing.meter.no_meter_found` belongs to no meter (no meter matched the event name), so listing by
 * meter does not find it. Save those from an event destination and pass the file instead.
 */
import type { StripeClient } from './client.js';

/** The API version the v2 events endpoint was read with in the sandbox check. */
export const STRIPE_V2_VERSION = '2025-09-30.clover';
const ERROR_TYPES = new Set(['v1.billing.meter.error_report_triggered', 'v1.billing.meter.no_meter_found']);
const MAX_PAGES = 20;

interface V2List { data?: { id?: string; type?: string; created?: string }[]; next_page_url?: string | null }

export interface FetchedMeterErrors {
  /** Full events, as the parser reads them (parseStripeMeterErrors). */
  events: unknown[];
  /** For the report's source line. */
  source: string;
  warnings: string[];
}

export async function fetchStripeMeterErrors(client: StripeClient, meters: string[], opts: { since?: string } = {}): Promise<FetchedMeterErrors> {
  const headers = { 'Stripe-Version': STRIPE_V2_VERSION };
  const warnings: string[] = [];
  const events: unknown[] = [];
  const since = opts.since ? Date.parse(opts.since) : null;
  for (const meter of [...new Set(meters)]) {
    const ids: string[] = [];
    let page: V2List = await client.request<V2List>('GET', '/v2/core/events', { object_id: meter }, headers);
    for (let n = 1; ; n++) {
      for (const e of page.data ?? []) {
        if (!e.id || !ERROR_TYPES.has(e.type ?? '')) continue;
        if (since !== null && e.created && Date.parse(e.created) < since) continue;
        ids.push(e.id);
      }
      if (!page.next_page_url) break;
      if (n >= MAX_PAGES) { warnings.push(`Stripe meter ${meter}: stopped after ${MAX_PAGES} pages of events; older error reports were not read.`); break; }
      const next = new URL(page.next_page_url, 'https://api.stripe.com');
      page = await client.request<V2List>('GET', next.pathname, Object.fromEntries(next.searchParams), headers);
    }
    for (const id of ids) events.push(await client.request('GET', `/v2/core/events/${encodeURIComponent(id)}`, {}, headers));
  }
  const n = events.length;
  return { events, source: `Stripe's meter error reports (${n} read from ${meters.length === 1 ? `meter ${meters[0]}` : `${meters.length} meters`})`, warnings };
}
