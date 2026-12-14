/**
 * `kirbege scan --drafts`: the Stripe invoices still in draft, and how long until Stripe finalizes each. Until then,
 * usage that reaches the meter for the invoice's period can still be billed on it the normal way; after, it is a
 * manual invoice item. Reads with GET only.
 *
 * The time comes from Stripe itself: each draft's `automatically_finalizes_at`. A draft without one is not scheduled
 * to finalize (automatic advancement is off, `auto_advance: false`): someone finalizes it by hand, so there is no
 * deadline to state. Nothing here assumes a grace period.
 *
 * Verified in test mode on 2026-12-05 (docs/stripe-verification.md): drafts created at a period's end carried
 * `automatically_finalizes_at` one hour later and were finalized at exactly that time; usage that reached the meter
 * while the invoice was a draft was billed on it, and usage that arrived after was counted by the meter but never
 * billed. A draft's usage lines are recomputed when it finalizes: before then they do not show late usage, so a
 * draft's total can be lower than what it will bill.
 */
import type { StripeClient } from './client.js';
import { isoFromUnix } from '@kirbege/core';

interface DraftLine {
  id: string;
  amount?: number;
  quantity?: number | null;
  period?: { start: number; end: number } | null;
  pricing?: { price_details?: { price?: string | { id: string } } | null } | null;
  price?: string | { id: string } | null;
}
interface StripeDraft {
  id: string;
  customer: string | { id: string };
  currency: string;
  status: string | null;
  created: number;
  auto_advance?: boolean | null;
  automatically_finalizes_at?: number | null;
  total?: number;
  period_start?: number;
  period_end?: number;
  lines?: { data: DraftLine[]; has_more?: boolean };
}

export interface DraftInvoice {
  id: string;
  customer: string;
  currency: string;
  createdAt: string;
  periodStart: string | null;
  periodEnd: string | null;
  /** When Stripe will finalize it (its own schedule), or null when it is not scheduled. */
  finalizesAt: string | null;
  /** Whole minutes from now until then; 0 when the time has passed; null when not scheduled. */
  minutesLeft: number | null;
  autoAdvance: boolean | null;
  /** In minor units of the currency, as Stripe states it now; a draft's total can still change. */
  totalMinor: number | null;
  lines: number;
}

export interface DraftsResult {
  at: string;
  drafts: DraftInvoice[];
  notes: string[];
  requests: number;
}

export const DRAFTS_VERIFICATION_NOTE = "Finalization times are Stripe's own (automatically_finalizes_at). A draft's usage lines are recomputed when it finalizes, so usage sent now does not show on the draft yet, but is billed on it (checked in test mode, 2026-12-05).";

const ref = (v: string | { id: string } | null | undefined) => (v == null ? '' : typeof v === 'string' ? v : v.id);
const iso = isoFromUnix;

/**
 * `testClock`: drafts of the customers on one test clock, at the clock's time. Stripe leaves test-clock invoices out
 * of the account-wide invoice list (see scan.ts), so they are listed per customer.
 */
export async function listStripeDrafts(client: StripeClient, opts: { now: Date; maxInvoices?: number; testClock?: string }): Promise<DraftsResult> {
  let requests = 0;
  const get = async <T>(path: string, params: Record<string, string | number>) => { requests++; return client.request<T>('GET', path, params); };
  let nowMs = opts.now.getTime();
  let customers: (string | undefined)[] = [undefined];
  if (opts.testClock) {
    const clock = await get<{ id: string; frozen_time: number }>(`/v1/test_helpers/test_clocks/${encodeURIComponent(opts.testClock)}`, {});
    nowMs = clock.frozen_time * 1000;
    customers = [];
    for (let after: string | undefined; ;) {
      const page = await get<{ data: { id: string }[]; has_more?: boolean }>('/v1/customers', { limit: 100, test_clock: clock.id, ...(after ? { starting_after: after } : {}) });
      customers.push(...page.data.map((c) => c.id));
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
  }
  const max = opts.maxInvoices ?? 1000;
  const drafts: DraftInvoice[] = [];
  const notes: string[] = [];
  outer: for (const customer of customers) {
    for (let after: string | undefined; ;) {
      const page = await get<{ data: StripeDraft[]; has_more?: boolean }>('/v1/invoices', { status: 'draft', limit: 100, ...(customer ? { customer } : {}), ...(after ? { starting_after: after } : {}) });
      for (const inv of page.data) {
        if (inv.status !== 'draft') continue;
        if (drafts.length >= max) { notes.push(`Stopped after ${max} drafts (--max-invoices).`); break outer; }
        const at = inv.automatically_finalizes_at ?? null;
        drafts.push({
          id: inv.id, customer: ref(inv.customer), currency: inv.currency, createdAt: iso(inv.created),
          periodStart: inv.period_start ? iso(inv.period_start) : null, periodEnd: inv.period_end ? iso(inv.period_end) : null,
          finalizesAt: at === null ? null : iso(at), minutesLeft: at === null ? null : Math.max(0, Math.floor((at * 1000 - nowMs) / 60_000)),
          autoAdvance: inv.auto_advance ?? null, totalMinor: typeof inv.total === 'number' ? inv.total : null, lines: inv.lines?.data.length ?? 0,
        });
      }
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
  }
  // Soonest first; unscheduled drafts last.
  drafts.sort((a, b) => (a.finalizesAt === null ? 1 : 0) - (b.finalizesAt === null ? 1 : 0) || (a.finalizesAt ?? '').localeCompare(b.finalizesAt ?? '') || a.id.localeCompare(b.id));
  const unscheduled = drafts.filter((d) => d.finalizesAt === null).length;
  if (unscheduled) notes.push(`${unscheduled} draft${unscheduled === 1 ? ' is' : 's are'} not scheduled to finalize (automatic advancement off): ${unscheduled === 1 ? 'it is' : 'they are'} finalized by hand, so no deadline is given.`);
  notes.push(DRAFTS_VERIFICATION_NOTE);
  return { at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'), drafts, notes, requests };
}

/** "2h 05m", "3 days 4h": the time left, for reading. */
export function timeLeft(minutes: number | null): string {
  if (minutes === null) return 'not scheduled';
  if (minutes === 0) return 'due now';
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d > 0) return `${d} day${d === 1 ? '' : 's'} ${h}h`;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

export function formatDrafts(r: DraftsResult): string {
  const out: string[] = [];
  if (r.drafts.length === 0) out.push(`No draft invoices at ${r.at}.`);
  else {
    out.push(`${r.drafts.length} draft invoice${r.drafts.length === 1 ? '' : 's'} at ${r.at}, soonest to finalize first:`, '');
    for (const d of r.drafts) {
      const period = d.periodStart && d.periodEnd ? ` period ${d.periodStart} → ${d.periodEnd}` : '';
      out.push(`  ${d.id}  ${d.customer}  ${d.finalizesAt ? `finalizes ${d.finalizesAt} (${timeLeft(d.minutesLeft)} left)` : 'not scheduled to finalize'}${period}`);
    }
    out.push('', 'Until a draft finalizes, usage that reaches the meter for its period can still be billed on it the normal way. After, it can only be billed by hand.');
  }
  out.push(...r.notes.map((n) => `Note: ${n}`));
  return `${out.join('\n')}\n`;
}
