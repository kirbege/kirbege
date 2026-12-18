/**
 * A shortfall billed by hand stays a difference between the meter and the invoice line, so the next scan finds it again
 * (2026-12-16 review; every release before it called it confirmed, with nothing said). A one-off charge made since is
 * named, and where it is exactly this amount the finding is no longer confirmed.
 */
import { describe, expect, it } from 'vitest';
import { formatScan, scanAdvice, scanStripe, scanToReports, StripeClient, type FetchLike } from '../src/index.js';
import { KEY } from './fake-catalog.js';

const JAN = 1767225600; // 2026-01-01T00:00:00Z
const FEB = 1769904000;
const MAR = 1772323200;
const usage = (id: string, quantity: number, from: number, to: number) => ({ id, amount: quantity * 20, quantity, period: { start: from, end: to }, pricing: { price_details: { price: 'price_metered' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } });
const item = (amount: number, over: object = {}) => ({ id: 'il_item', amount, quantity: 1, description: 'January usage, billed late', period: { start: MAR, end: MAR }, pricing: { price_details: { price: 'price_item' } }, parent: { type: 'invoice_item_details', invoice_item_details: { proration: false, subscription: null } }, ...over });
const inv = (id: string, at: number, lines: object[], over: object = {}) => ({ id, customer: 'cus_a', currency: 'usd', status: 'paid', created: at, status_transitions: { finalized_at: at }, lines: { data: lines, has_more: false }, ...over });

/** January: 1,300 counted and 1,250 billed, 10.00 short. Then these invoices. */
async function scan(...later: object[]) { return scanWith({}, ...later); }
/** With what the meter counted for other periods, by their start. */
async function scanWith(counts: Record<number, number>, ...later: object[]) {
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
    if (u.pathname === '/v1/invoices') return reply({ data: [...later, inv('in_jan', FEB + 3600, [usage('il_jan', 1250, JAN, FEB)])], has_more: false });
    if (u.pathname === '/v1/prices/price_metered') return reply({ id: 'price_metered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
    if (u.pathname === '/v1/prices/price_item') return reply({ id: 'price_item', active: false, currency: 'usd', type: 'one_time', billing_scheme: 'per_unit', unit_amount_decimal: '1000', recurring: null });
    if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: counts[Number(u.searchParams.get('start_time'))] ?? (u.searchParams.get('start_time') === String(JAN) ? 1300 : 900) }], has_more: false });
    return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  };
  return scanStripe(new StripeClient(KEY, { fetch }), { now: new Date('2026-03-10T00:00:00Z') });
}
const feb = (...more: object[]) => inv('in_feb', MAR + 3600, [usage('il_feb', 900, FEB, MAR), ...more]);

describe('scan: a shortfall that was billed by hand', () => {
  it('a one-off charge of exactly that amount since: potential, with the invoice it is on', async () => {
    const r = await scan(feb(item(1000)));
    expect(r.findings.map((f) => [f.confidence, f.invoice, f.amountMinor, f.billedSince])).toEqual([['potential', 'in_jan', 1000, [{ invoice: 'in_feb', line: 'il_item', amountMinor: 1000, description: 'January usage, billed late' }]]]);
    expect(r.totals.usd).toMatchObject({ confirmedUnderMinor: 0, potentialUnderMinor: 1000 });
    const d = scanToReports(r, '2026-03-10T00:00:00Z')[0]!.discrepancies[0]!;
    expect(d.recovery!.text).toMatch(/^Check invoice in_feb first: a one-off charge of 10 USD was made since \("January usage, billed late"\), exactly this amount/);
    expect([d.notKnown, d.evidence.find((e) => e.kind === 'not_known')!.detail]).toEqual([['invoiced'], expect.stringContaining('a one-off charge made since may be for this')]);
    // Cited apart from the lines compared, by which the hub tells that two findings are about the same money.
    expect(d.evidence.filter((e) => e.ref.includes('/')).map((e) => [e.kind, e.ref])).toEqual([['invoice', 'in_jan/il_jan'], ['charge_since', 'in_feb/il_item']]);
    expect(formatScan(r)).toContain('may be billed already');
  });

  it('the same charge on a draft that is still to be sent: potential too, and said to be a draft (2026-12-17 review)', async () => {
    const draft = (amount: number) => feb(item(amount));
    const r = await scan({ ...draft(1000), status: 'draft', status_transitions: { finalized_at: null } });
    expect(r.findings.map((f) => [f.confidence, f.invoice, f.amountMinor, f.maybeBilled])).toEqual([['potential', 'in_jan', 1000, { invoice: 'in_feb', line: 'il_item', amountMinor: 1000, description: 'January usage, billed late', draft: true }]]);
    expect(r.findings[0]!.why).toContain('Draft invoice in_feb will charge the customer exactly this amount as a one-off ("January usage, billed late")');
    expect(formatScan(r)).toContain('may be billed already: a one-off charge of exactly 10.00 USD on draft in_feb');
    const d = scanToReports(r, '2026-03-10T00:00:00Z')[0]!.discrepancies[0]!;
    expect(d.recovery!.text).toMatch(/^Check invoice in_feb first: a one-off charge of 10 USD is on it, a draft \("January usage, billed late"\), exactly this amount/);
    expect(d.evidence.find((e) => e.kind === 'charge_since')).toMatchObject({ ref: 'in_feb/il_item', detail: expect.stringContaining('one-off charge on a draft') });
    // Another amount there is named, and takes nothing from what is known.
    const other = await scan({ ...draft(2500), status: 'draft', status_transitions: { finalized_at: null } });
    expect(other.findings.map((f) => [f.confidence, f.billedSince?.map((b) => [b.amountMinor, b.draft])])).toEqual([['confirmed', [[2500, true]]]]);
    expect(formatScan(other)).toContain('one-off charges since: 25.00 USD on draft in_feb');
    expect(scanToReports(other, '2026-03-10T00:00:00Z')[0]!.discrepancies[0]!.recovery!.text).toContain('25 USD on draft invoice in_feb');
  });

  it('one charge for two months\' shortfalls together: both potential', async () => {
    const r = await scanWith({ [FEB]: 1000 }, inv('in_mar', MAR + 86_400, [item(3000)]), feb());
    expect(r.findings.map((f) => [f.invoice, f.confidence, f.amountMinor, f.maybeBilled?.amountMinor])).toEqual([['in_feb', 'potential', 2000, 3000], ['in_jan', 'potential', 1000, 3000]]);
    expect(r.findings[0]!.why).toContain('exactly what all their differences come to');
  });

  it('a charge of another amount is named, and the finding stays confirmed', async () => {
    const r = await scan(feb(item(2500)));
    expect(r.findings.map((f) => [f.confidence, f.billedSince?.map((b) => b.amountMinor)])).toEqual([['confirmed', [2500]]]);
    expect(scanToReports(r, '2026-03-10T00:00:00Z')[0]!.discrepancies[0]!.recovery!.text).toContain('Check first that it is not in a one-off charge made since: 25 USD on invoice in_feb');
  });

  it('not a proration, a credit, a charge before the invoice, in another currency, of another customer, or on a voided invoice', async () => {
    const proration = { parent: { type: 'invoice_item_details', invoice_item_details: { proration: true, subscription: 'sub_1' } } };
    for (const later of [[feb()], [feb(item(1000, proration))], [feb(item(-1000))], [feb(), inv('in_old', FEB, [item(1000)])], [feb(), inv('in_eur', MAR, [item(1000)], { currency: 'eur' })], [feb(), inv('in_b', MAR, [item(1000)], { customer: 'cus_b' })], [feb(), inv('in_v', MAR, [item(1000)], { status: 'void' })]]) {
      expect((await scan(...later)).findings.map((f) => [f.confidence, f.billedSince])).toEqual([['confirmed', undefined]]);
    }
  });

  it('the advice says that the scan goes on finding it', async () => {
    expect(scanAdvice(await scan(feb()))).toContain('A shortfall you billed by hand is still a difference here');
    expect(scanAdvice(await scan(feb()))).toContain('An invoice item that is on no invoice yet is not seen.');
  });
});
