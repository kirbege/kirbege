import { describe, expect, it } from 'vitest';
import { buildCorrections, chargesCsv, correctionsSummary, type AssuranceReport, type Discrepancy } from '../src/index.js';

const finding = (over: Partial<Discrepancy>): Discrepancy => ({
  id: 'disc_1', category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'acme',
  period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, title: 'Event e1 was never sent', expected: '5', actual: '0',
  measure: 'units', units: '5', impact: { amountMinor: 50, amount: '0.50', currency: 'usd', direction: 'under_billed', method: '' },
  evidence: [{ kind: 'ledger', ref: 'e1', detail: '' }], detectedAt: '2026-02-10T00:00:00Z', status: 'open', cause: 'never_sent', group: 'g',
  recovery: { action: 'resend', deadline: '2026-03-01T00:00:00Z', identifier: 'e1', text: 'Send it now.' }, ...over,
});
const report = (ds: Discrepancy[]) => ({ version: 1, period: ds[0]!.period, currency: 'usd', minorUnitDigits: 2, discrepancies: ds }) as unknown as AssuranceReport;
const usage = [{ id: 'e1', customer: 'acme', quantity: '5', timestamp: '2026-02-04T10:00:00Z' }];

describe('buildCorrections', () => {
  it('leaves Chargebee and 3scale resends to be done by hand: both take usage per subscription or application', () => {
    for (const [provider, why] of [['chargebee', /Chargebee records usage on a subscription/], ['threescale', /3scale counts usage per application/]] as const) {
      const pack = buildCorrections(report([finding({})]), { provider, eventName: 'api', usage });
      expect(pack.resend).toEqual([]);
      expect(pack.manual.map((m) => m.why)).toEqual([expect.stringMatching(why)]);
    }
  });

  it('writes the value a price depends on for every provider, and the event name where that is it (2026-12-16 review)', () => {
    const body = (provider: string, dimension: Discrepancy['dimension'], over: object = {}) => {
      const pack = buildCorrections(report([finding({ ...(dimension ? { dimension } : {}) })]), { provider, eventName: 'api', usage, quantityProperty: 'n', aggregation: 'sum', ...over });
      return pack.resend.length ? JSON.parse(pack.resend[0]!.line) : pack.manual.map((m) => m.why).join();
    };
    const model = { key: 'model', value: 'large' };
    expect(body('stripe', model).body.payload).toEqual({ stripe_customer_id: 'acme', value: '5', model: 'large' });
    expect(body('metronome', model).body[0].properties).toEqual({ model: 'large', n: '5' });
    expect(body('orb', model).body.events[0].properties).toEqual({ model: 'large', n: '5' });
    expect(body('polar', model).body.events[0].metadata).toEqual({ model: 'large', n: '5' });
    expect(body('openmeter', model).body.data).toEqual({ model: 'large', n: '5' });
    expect(body('kirbege', model)).toMatchObject({ eventName: 'api', metadata: { model: 'large' } });
    const meter = { key: 'event_name', value: 'images' };
    expect([body('stripe', meter).body.event_name, body('metronome', meter).body[0].event_type, body('orb', meter).body.events[0].event_name, body('polar', meter).body.events[0].name, body('openmeter', meter).body.type, body('kirbege', meter).eventName])
      .toEqual(Array(6).fill('images'));
    expect(body('metronome', meter, { quantityProperties: { images: 'pictures' } }).body[0].properties).toEqual({ pictures: '5' });
    // Without the property an event bills nothing on a meter that adds it up; one that counts events needs none.
    const noProperty = { quantityProperty: undefined };
    for (const p of ['metronome', 'orb', 'polar', 'openmeter']) {
      expect(body(p, undefined, noProperty), p).toContain('set --quantity-property');
      expect(body(p, undefined, { ...noProperty, aggregation: 'count' }), p).toMatchObject({ provider: p, finding: 'disc_1' });
    }
    // Not known which value: by hand. A part of a price change is no field of the event.
    expect(body('stripe', { key: 'model', value: '(none)' })).toContain('the ledger gives no model for this usage');
    expect(body('stripe', { key: 'price from', value: '2026-02-03' }).body).toMatchObject({ event_name: 'api', payload: { stripe_customer_id: 'acme', value: '5' } });
    expect(Object.keys(body('stripe', { key: 'price from', value: '2026-02-03' }).body.payload)).toEqual(['stripe_customer_id', 'value']);

    // Orb's own files carry it too, and a cancellation names the meter the event went to.
    const orb = (cause: string, now?: number) => buildCorrections(report([finding({ dimension: model, cause })]), { provider: 'orb', eventName: 'api', usage, quantityProperty: 'n', ...(now ? { now } : {}) });
    expect(JSON.parse(orb('never_sent', Date.parse('2026-02-10T00:00:00Z')).backfill[0]!.line).ingest[0].events[0].properties).toEqual({ model: 'large', n: '5' });
    expect(JSON.parse(orb('wrong_quantity').amend[0]!.line).body.properties).toEqual({ model: 'large', n: '5' });
    const cancel = finding({ dimension: meter, recovery: { action: 'cancel', identifier: 'e1-retry', text: '' } as Discrepancy['recovery'] });
    expect(JSON.parse(buildCorrections(report([cancel]), { provider: 'stripe', eventName: 'api', usage }).cancel[0]!.line).body.event_name).toBe('images');
  });

  it('turns a confirmed Stripe duplicate into a cancellation by identifier, with its deadline', () => {
    const d = finding({ id: 'disc_dup', category: 'duplicate_usage', impact: { amountMinor: -50, amount: '-0.50', currency: 'usd', direction: 'over_billed', method: '' }, recovery: { action: 'cancel', deadline: '2026-02-05T10:00:00Z', identifier: 'e1-retry', text: 'Cancel it.' } });
    const pack = buildCorrections(report([d]), { provider: 'stripe', eventName: 'api', usage });
    expect(pack.cancel.map((c) => JSON.parse(c.line))).toEqual([{ provider: 'stripe', body: { type: 'cancel', event_name: 'api', cancel: { identifier: 'e1-retry' } }, finding: 'disc_dup' }]);
    expect(correctionsSummary(pack, report([d]), { provider: 'stripe', files: { resend: 'r', cancel: 'c', charges: 'x' } })).toContain('**Before 2026-02-05 10:00 UTC**');
    // Metronome has no cancellation by identifier: by hand.
    expect(buildCorrections(report([d]), { provider: 'metronome', eventName: 'api', usage }).manual).toHaveLength(1);
  });

  it('the heading keeps what is confirmed apart from what is potential, and adds neither to the other (2026-12-17 review)', () => {
    const now = Date.parse('2026-02-10T12:00:00Z');
    const rows = ['2026-02-10T03:00:00Z', '2026-02-04T10:00:00Z'].flatMap((timestamp, i) => ['a', 'b', 'c'].map((x) => ({ id: `${x}${i}`, customer: 'acme', quantity: '5', timestamp })));
    const of = (id: string, amount: string | null, potential = false) => finding({
      id: `disc_${id}`, evidence: rows.filter((r) => r.id.startsWith(id)).map((r) => ({ kind: 'ledger', ref: r.id, detail: '' })), impact: { ...finding({}).impact, amountMinor: amount === null ? null : Number(amount) * 100, amount },
      ...(potential ? { confidence: 'potential', notKnown: ['credit'] } : {}),
    });
    const heads = (...ds: Discrepancy[]) => correctionsSummary(buildCorrections(report(ds), { provider: 'orb', eventName: 'api', usage: rows, quantityProperty: 'tokens', now }), report(ds), { provider: 'orb', files: { resend: 'r', cancel: 'c', charges: 'x' } }).match(/^## (?:Send again|Backfill).*$/gm)!.map((h) => h.replace(/^.*finding(s?), /, ''));
    expect(heads(of('a', '10.00'), of('b', '5.00', true))).toEqual(['10.00 USD confirmed, 5.00 USD potential)', '10.00 USD confirmed, 5.00 USD potential)']);
    expect(heads(of('a', '10.00'), of('b', '5.00'))).toEqual(['15.00 USD)', '15.00 USD)']);
    expect(heads(of('a', '10.00', true), of('b', '5.00', true))).toEqual(['15.00 USD potential)', '15.00 USD potential)']);
  });

  it('Orb: an event older than the grace period goes to a backfill that only adds events, a newer one is sent the normal way', () => {
    const now = Date.parse('2026-02-10T12:00:00Z');
    const rows = [
      { id: 'old1', customer: 'acme', quantity: '5', timestamp: '2026-02-04T10:00:00Z' },
      { id: 'old2', customer: 'acme', quantity: '2', timestamp: '2026-02-06T08:30:00Z' },
      { id: 'new1', customer: 'acme', quantity: '1', timestamp: '2026-02-10T03:00:00Z' },
    ];
    const d = finding({ evidence: rows.map((r) => ({ kind: 'ledger', ref: r.id, detail: '' })) });
    const pack = buildCorrections(report([d]), { provider: 'orb', eventName: 'api', usage: rows, quantityProperty: 'tokens', now });
    expect(pack.resend.map((r) => JSON.parse(r.line).body.events[0].idempotency_key)).toEqual(['new1']);
    expect(pack.backfill).toHaveLength(1);
    expect(pack.backfill[0]).toMatchObject({ findings: ['disc_1'], customer: 'acme', events: 2, deadline: '2026-03-01T00:00:00Z' });
    const line = JSON.parse(pack.backfill[0]!.line);
    expect(Object.keys(line)).toEqual(['provider', 'customer', 'findings', 'create', 'ingest']);
    // The timeframe covers exactly these events (the end is exclusive), for this customer only, and replaces nothing.
    expect(line.create).toEqual({ timeframe_start: '2026-02-04T10:00:00Z', timeframe_end: '2026-02-06T08:30:01Z', external_customer_id: 'acme', replace_existing_events: false });
    expect(line.ingest).toEqual([{ events: [
      { idempotency_key: 'old1', external_customer_id: 'acme', event_name: 'api', timestamp: '2026-02-04T10:00:00Z', properties: { tokens: '5' } },
      { idempotency_key: 'old2', external_customer_id: 'acme', event_name: 'api', timestamp: '2026-02-06T08:30:00Z', properties: { tokens: '2' } },
    ] }]);
    const md = correctionsSummary(pack, report([d]), { provider: 'orb', files: { resend: 'r', cancel: 'c', charges: 'x' } });
    expect(md).toContain('## Backfill in Orb: 2 events in 1 backfill (1 finding, 0.50 USD)');
    expect(md).toContain('`replace_existing_events` to false');
    expect(md).toContain('`POST /v1/events/backfills` with the line\'s `create` as the body');
    expect(md).toContain('**Close each before 2026-03-01 00:00 UTC**');
    expect(md).toContain("## Orb's own tools");
    // An account with a longer grace period: nothing is old enough for a backfill.
    expect(buildCorrections(report([d]), { provider: 'orb', eventName: 'api', usage: rows, now, orbGraceHours: 24 * 30 }).backfill).toEqual([]);
    // Without a time, and for every other provider, events are written to be sent the normal way, as before.
    expect(buildCorrections(report([d]), { provider: 'orb', eventName: 'api', usage: rows }).backfill).toEqual([]);
    expect(buildCorrections(report([d]), { provider: 'stripe', eventName: 'api', usage: rows, now }).resend).toHaveLength(3);
  });

  it('Orb: a backfill never spans more than 31 days, takes 500 events a request, and is per customer', () => {
    const now = Date.parse('2026-06-01T00:00:00Z');
    const at = (day: number) => new Date(Date.parse('2026-02-01T00:00:00Z') + day * 86_400_000).toISOString().replace('.000Z', 'Z');
    const rows = [
      ...[0, 30, 31, 45].map((day) => ({ id: `a${day}`, customer: 'acme', quantity: '1', timestamp: at(day) })),
      ...Array.from({ length: 501 }, (_, i) => ({ id: `b${i}`, customer: 'beta', quantity: '1', timestamp: at(1) })),
    ];
    const ds = [
      finding({ id: 'd_a', period: { start: '2026-02-01T00:00:00Z', end: '2026-04-01T00:00:00Z' }, evidence: rows.filter((r) => r.customer === 'acme').map((r) => ({ kind: 'ledger', ref: r.id, detail: '' })) }),
      finding({ id: 'd_b', customer: 'beta', evidence: rows.filter((r) => r.customer === 'beta').map((r) => ({ kind: 'ledger', ref: r.id, detail: '' })) }),
    ];
    const pack = buildCorrections(report(ds), { provider: 'orb', eventName: 'api', usage: rows, now });
    const lines = pack.backfill.map((b) => JSON.parse(b.line));
    const acme = lines.filter((l) => l.customer === 'acme');
    // Day 0 to day 30 fit one backfill; day 31 would make it 31 days and a second, so it starts the next.
    expect(acme.map((l) => l.ingest.flatMap((b: { events: { idempotency_key: string }[] }) => b.events.map((e) => e.idempotency_key)))).toEqual([['a0', 'a30'], ['a31', 'a45']]);
    for (const l of acme) expect(Date.parse(l.create.timeframe_end) - Date.parse(l.create.timeframe_start)).toBeLessThanOrEqual(31 * 86_400_000);
    const beta = lines.filter((l) => l.customer === 'beta');
    expect(beta).toHaveLength(1);
    expect(beta[0].ingest.map((b: { events: unknown[] }) => b.events.length)).toEqual([500, 1]);
    expect(beta[0].create.external_customer_id).toBe('beta');
  });

  it('a wrong quantity is amended in Orb, and elsewhere left to do by hand: the same identifier sent again is not a fix', () => {
    const d = finding({ id: 'disc_q', category: 'quantity_mismatch', cause: 'wrong_quantity', units: '3', title: 'Event e1 was sent with quantity 2; the ledger says 5' });
    const orb = buildCorrections(report([d]), { provider: 'orb', eventName: 'api', usage, quantityProperty: 'tokens', now: Date.parse('2026-02-20T00:00:00Z') });
    expect([orb.resend, orb.backfill]).toEqual([[], []]);
    // The line names the event by its idempotency key, and the body carries none (Orb refuses one there).
    expect(orb.amend.map((a) => JSON.parse(a.line))).toEqual([{ provider: 'orb', amend: 'e1', body: { external_customer_id: 'acme', event_name: 'api', timestamp: '2026-02-04T10:00:00Z', properties: { tokens: '5' } }, finding: 'disc_q' }]);
    expect(correctionsSummary(orb, report([d]), { provider: 'orb', files: { resend: 'r', cancel: 'c', charges: 'x' } })).toMatch(/## Amend in Orb: 1 event[\s\S]*PUT \/v1\/events\/<amend>[\s\S]*Complete each body first/);
    for (const provider of ['stripe', 'metronome', 'openmeter', 'polar']) {
      const pack = buildCorrections(report([d]), { provider, eventName: 'api', usage });
      expect([pack.resend, pack.amend]).toEqual([[], []]);
      expect(pack.manual.map((m) => m.why)).toEqual([expect.stringMatching(/already counted this event under its identifier.*send the difference \(3 units\) under a new identifier/)]);
    }
  });

  it('Orb: a confirmed duplicate becomes a deprecation by idempotency key, with its deadline', () => {
    const d = finding({ id: 'disc_dup', category: 'duplicate_usage', cause: 'retry_new_identifier', recovery: { action: 'cancel', deadline: '2026-03-01T12:00:00Z', identifier: 'evt/1 retry?', text: 'Deprecate it.' } });
    const pack = buildCorrections(report([d]), { provider: 'orb', eventName: 'api', usage });
    expect(pack.cancel.map((c) => JSON.parse(c.line))).toEqual([{ provider: 'orb', deprecate: 'evt/1 retry?', finding: 'disc_dup' }]);
    const md = correctionsSummary(pack, report([d]), { provider: 'orb', files: { resend: 'r', cancel: 'c', charges: 'x' } });
    expect(md).toContain('`PUT /v1/events/<deprecate>/deprecate`');
    expect(md).toContain('URL-encoded). **Before 2026-03-01 12:00 UTC**');
  });

  it('Metronome: the resend events are also written as preview bodies, 500 each, without the customer in the body', () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({ id: `m${i}`, customer: 'acme', quantity: '2', timestamp: '2026-02-04T10:00:00Z' }));
    const d = finding({ evidence: rows.map((r) => ({ kind: 'ledger', ref: r.id, detail: '' })) });
    const pack = buildCorrections(report([d]), { provider: 'metronome', eventName: 'api', usage: rows, quantityProperty: 'tokens', toProvider: () => 'alias_1' });
    expect(pack.resend).toHaveLength(501);
    expect(pack.preview.map((p) => p.events)).toEqual([500, 1]);
    const first = JSON.parse(pack.preview[0]!.line);
    expect(first).toMatchObject({ provider: 'metronome', customer: 'acme', customer_id_sent: 'alias_1', findings: ['disc_1'] });
    expect(first.body.mode).toBe('merge');
    expect(first.body.events[0]).toEqual({ transaction_id: 'm0', event_type: 'api', timestamp: '2026-02-04T10:00:00Z', properties: { tokens: '2' } });
    const md = correctionsSummary(pack, report([d]), { provider: 'metronome', files: { resend: 'resend.jsonl', cancel: 'c', charges: 'x' } });
    expect(md).toContain('## Price it first in Metronome: 2 preview requests');
    expect(md).toContain('`POST /v1/customers/<customer_id>/previewEvents`');
    expect(md).toContain('Unbillable invoice rules');
    // No other provider gets preview requests.
    expect(buildCorrections(report([d]), { provider: 'stripe', eventName: 'api', usage: rows }).preview).toEqual([]);
  });

  it('sends to the provider\'s customer ID through the map, and leaves unmapped customers to do by hand', () => {
    const mapped = buildCorrections(report([finding({})]), { provider: 'orb', eventName: 'api', usage, toProvider: (c) => (c === 'acme' ? 'orb_cus_9' : undefined) });
    expect(JSON.parse(mapped.resend[0]!.line).body.events[0].external_customer_id).toBe('orb_cus_9');
    const unmapped = buildCorrections(report([finding({})]), { provider: 'orb', eventName: 'api', usage, toProvider: () => undefined });
    expect(unmapped.resend).toEqual([]);
    expect(unmapped.manual[0]!.why).toBe('no provider customer is mapped to acme');
  });

  it('skips resolved and ignored findings, and keeps investigate findings out of the pack', () => {
    const pack = buildCorrections(report([
      finding({ id: 'a', status: 'resolved' }), finding({ id: 'b', status: 'ignored' }),
      finding({ id: 'c', confidence: 'investigate', recovery: { action: 'investigate', text: 'Look.' } }),
    ]), { provider: 'stripe', eventName: 'api', usage });
    expect([pack.resend, pack.cancel, pack.charges, pack.manual, pack.toConfirm].flat()).toEqual([]);
  });

  it('a totals-only shortfall has no events to resend: by hand, saying why', () => {
    const d = finding({ cause: 'provider_shortfall', evidence: [{ kind: 'ledger', ref: 'ledger.csv', detail: 'acme: 5 units' }] });
    expect(buildCorrections(report([d]), { provider: 'stripe', eventName: 'api', usage }).manual[0]!.why).toMatch(/difference is in the totals/);
  });

  it('writes charges as CSV with quoting, and sums amounts without floating point', () => {
    const ds = [
      finding({ id: 'x', recovery: { action: 'invoice_item', text: '' }, title: 'Price, "wrong"', impact: { amountMinor: 10, amount: '0.10', currency: 'usd', direction: 'under_billed', method: '' } }),
      finding({ id: 'y', recovery: { action: 'invoice_item', text: '' }, impact: { amountMinor: 20, amount: '0.20', currency: 'usd', direction: 'under_billed', method: '' } }),
    ];
    const pack = buildCorrections(report(ds), { provider: 'stripe', eventName: 'api', usage });
    expect(chargesCsv(pack).split('\n')[1]).toBe('x,acme,acme,,charge,0.10,USD,"Price, ""wrong""",2026-02-01..2026-03-01');
    // A customer name from the export that a spreadsheet would run as a formula is kept as text.
    const named = buildCorrections(report([finding({ id: 'z', customerName: '=HYPERLINK("http://x")', recovery: { action: 'invoice_item', text: '' } })]), { provider: 'stripe', eventName: 'api', usage });
    expect(chargesCsv(named).split('\n')[1]).toContain(`"'=HYPERLINK(""http://x"")"`);
    // 0.1 + 0.2 in floating point is 0.30000000000000004.
    expect(correctionsSummary(pack, report(ds), { provider: 'stripe', files: { resend: 'r', cancel: 'c', charges: 'x' } })).toContain('2 charges (0.30 USD)');
  });
});
