import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRecording } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');

async function cli(args: string[], now: string, extra: Record<string, unknown> = {}) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date(now), ...extra };
  return { code: await main(args, io as never), out, err };
}

/** A provider API with no invoices for anyone (GET only). */
const noInvoices = async (url: string, init: { method: string }) => {
  if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
  const path = new URL(url).pathname;
  return { status: 200, text: async () => JSON.stringify(path.includes('/api/v2/') ? { list: [] } : { data: [], pagination_metadata: { has_more: false, next_cursor: null } }) };
};

const FEB = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
/** A February period still open on Feb 10: evt_2 was never sent, evt_1 was (the provider counted 600, confirming it). */
function openPeriod(profile: string, extraMeter = '', invoiced = false) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-corrections-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nevt_1,acme,600,2026-02-03T10:00:00Z\nevt_2,acme,500,2026-02-04T10:00:00Z\n');
  writeFileSync(join(dir, 'recording.jsonl'), `${JSON.stringify({ id: 'evt_1', customer: 'acme', eventName: 'api_requests', quantity: '600', timestamp: '2026-02-03T10:00:00Z', receivedAt: '2026-02-03T10:00:01Z' })}\n`);
  writeFileSync(join(dir, 'provider-usage.csv'), 'customer,quantity\nacme,600\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: ${profile}${extraMeter} }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, usage: { file: provider-usage.csv }${invoiced ? ', invoices: { file: invoices.json }' : ''}, corrections: out, failOn: never }
`);
  // What was counted, billed: it shows that they were billed for February, and that no credit paid for it.
  if (invoiced) writeFileSync(join(dir, 'invoices.json'), JSON.stringify([{ id: 'in_1', customer: 'acme', period: FEB, currency: 'usd', status: 'paid', lines: [{ id: 'u', kind: 'usage', quantity: '600', amountMinor: 6000 }], totalMinor: 6000 }]));
  return dir;
}

describe('assure --corrections', () => {
  it('writes the never-sent event as a request the provider takes, checked against its rules, and sends nothing', async () => {
    const dir = openPeriod('stripe');
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-10T09:00:00Z');
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/Corrections pack: .*CORRECTIONS\.md \(1 correction, 0 by hand, 0 to confirm first; nothing was sent\)/);
    const lines = readFileSync(join(dir, 'out/resend.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([{
      provider: 'stripe', finding: expect.stringMatching(/^disc_/),
      body: { event_name: 'api_requests', identifier: 'evt_2', timestamp: '1770199200', payload: { stripe_customer_id: 'acme', value: '500' } },
    }]);
    // The file is a recording: the same tools read it.
    expect(parseRecording(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8'), 'resend')).toEqual([expect.objectContaining({ id: 'evt_2', customer: 'acme', quantity: '500' })]);
    const md = readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8');
    expect(md).toContain('sent nothing');
    expect(md).toContain('## Send again: 1 event (1 finding, 50.00 USD potential)');
    expect(md).toContain('**Send before 2026-03-01 01:00 UTC**');
    expect(md).toContain("Checked against stripe's rules as if sent now: all 1 would be billed for this period.");
  });

  it('past the provider\'s age limit, bills the event by hand instead of resending it', async () => {
    // With a 20-day age limit, evt_2 (Feb 4) can no longer be sent on Feb 26, though the period is still open.
    const dir = openPeriod('stripe', ', maxEventAgeDays: 20, lateArrivalGraceSeconds: 864000', true);
    await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-26T09:00:00Z');
    const md = readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8');
    // Past the age limit, recovery already says to bill by hand: nothing is put in the resend file.
    expect(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(dir, 'out/charges.csv'), 'utf8')).toContain(',acme,acme,,charge,50.00,USD,Event evt_2 was never sent to the provider');
    expect(md).toContain('## Bill or credit by hand: 1');
    // With no invoice read, nobody is charged by hand before somebody has looked: an event sent again needs no more than
    // the count to be wrong, and a charge needs the loss to be one.
    const open = openPeriod('stripe', ', maxEventAgeDays: 20, lateArrivalGraceSeconds: 864000');
    await cli(['assure', '-c', join(open, 'kirbege.yml')], '2026-02-26T09:00:00Z');
    expect(readFileSync(join(open, 'out/charges.csv'), 'utf8')).not.toContain('evt_2');
    expect(readFileSync(join(open, 'out/CORRECTIONS.md'), 'utf8')).toContain('## Confirm first: 1');
  });

  it('writes each provider\'s own ingest shape, and leaves Lago to do by hand', async () => {
    const shapes: Record<string, unknown> = {};
    for (const p of ['metronome', 'orb', 'polar', 'openmeter']) {
      // Orb with a 30-day grace period set on the meter: the six-day-old event is still sent the normal way.
      const dir = openPeriod(p, p === 'orb' ? ', maxEventAgeDays: 30' : '');
      await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--quantity-property', 'requests'], '2026-02-10T09:00:00Z');
      shapes[p] = (JSON.parse(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')) as { body: unknown }).body;
      expect(readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8')).toContain('all 1 would be billed');
    }
    expect(shapes.metronome).toEqual([{ transaction_id: 'evt_2', customer_id: 'acme', event_type: 'api_requests', timestamp: '2026-02-04T10:00:00Z', properties: { requests: '500' } }]);
    expect(shapes.orb).toEqual({ events: [{ idempotency_key: 'evt_2', external_customer_id: 'acme', event_name: 'api_requests', timestamp: '2026-02-04T10:00:00Z', properties: { requests: '500' } }] });
    expect(shapes.polar).toEqual({ events: [{ name: 'api_requests', external_customer_id: 'acme', external_id: 'evt_2', timestamp: '2026-02-04T10:00:00Z', metadata: { requests: '500' } }] });
    expect(shapes.openmeter).toMatchObject({ specversion: '1.0', id: 'evt_2', source: 'kirbege-corrections', subject: 'acme', data: { requests: '500' } });
    // Each provider's own files are written for that provider only.
    const metronome = openPeriod('metronome');
    await cli(['assure', '-c', join(metronome, 'kirbege.yml'), '--quantity-property', 'requests'], '2026-02-10T09:00:00Z');
    expect(JSON.parse(readFileSync(join(metronome, 'out/preview.jsonl'), 'utf8'))).toEqual({
      provider: 'metronome', customer: 'acme', customer_id_sent: 'acme', findings: [expect.stringMatching(/^disc_/)],
      body: { mode: 'merge', events: [{ transaction_id: 'evt_2', event_type: 'api_requests', timestamp: '2026-02-04T10:00:00Z', properties: { requests: '500' } }] },
    });
    expect(readFileSync(join(metronome, 'out/CORRECTIONS.md'), 'utf8')).toMatch(/## Price it first in Metronome: 1 preview request[\s\S]*## Metronome's own tools/);
    expect(existsSync(join(metronome, 'out/backfill.jsonl'))).toBe(false);
    const polar = openPeriod('polar');
    await cli(['assure', '-c', join(polar, 'kirbege.yml')], '2026-02-10T09:00:00Z');
    expect(['backfill.jsonl', 'amend.jsonl', 'preview.jsonl'].filter((f) => existsSync(join(polar, 'out', f)))).toEqual([]);
    const lago = openPeriod('lago');
    await cli(['assure', '-c', join(lago, 'kirbege.yml')], '2026-02-10T09:00:00Z');
    expect(readFileSync(join(lago, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(lago, 'out/CORRECTIONS.md'), 'utf8')).toMatch(/## By hand: 1[\s\S]*Lago needs the subscription/);
  });

  it('Orb: an event older than the grace period is written as a backfill, not to be sent the normal way', async () => {
    // evt_2 happened on Feb 4; on Feb 10 it is far older than Orb's 12 hours, so normal ingest would refuse it.
    const dir = openPeriod('orb');
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--quantity-property', 'requests'], '2026-02-10T09:00:00Z');
    expect(r.err).toMatch(/Corrections pack: .*CORRECTIONS\.md \(1 correction, 0 by hand, 0 to confirm first; nothing was sent\)/);
    expect(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(JSON.parse(readFileSync(join(dir, 'out/backfill.jsonl'), 'utf8'))).toEqual({
      provider: 'orb', customer: 'acme', findings: [expect.stringMatching(/^disc_/)],
      create: { timeframe_start: '2026-02-04T10:00:00Z', timeframe_end: '2026-02-04T10:00:01Z', external_customer_id: 'acme', replace_existing_events: false },
      ingest: [{ events: [{ idempotency_key: 'evt_2', external_customer_id: 'acme', event_name: 'api_requests', timestamp: '2026-02-04T10:00:00Z', properties: { requests: '500' } }] }],
    });
    expect(readFileSync(join(dir, 'out/amend.jsonl'), 'utf8')).toBe('');
    const md = readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8');
    expect(md).toContain('## Backfill in Orb: 1 event in 1 backfill (1 finding, 50.00 USD potential)');
    // Orb issues the invoice 12 hours after the period ends: the backfill has to be closed by then.
    expect(md).toContain('**Close each before 2026-03-01 12:00 UTC**');
    expect(md).toContain("## Orb's own tools");
    expect(md).not.toContain('Checked against');
    // On the day itself the event is inside the grace period and is sent the normal way.
    const fresh = openPeriod('orb');
    await cli(['assure', '-c', join(fresh, 'kirbege.yml'), '--quantity-property', 'requests'], '2026-02-04T18:00:00Z');
    expect(readFileSync(join(fresh, 'out/backfill.jsonl'), 'utf8')).toBe('');
    expect(JSON.parse(readFileSync(join(fresh, 'out/resend.jsonl'), 'utf8'))).toMatchObject({ provider: 'orb', body: { events: [{ idempotency_key: 'evt_2' }] } });
  });

  it('Orb: with the account\'s grace period stated on the meter, an older event is still a backfill, not a charge by hand', async () => {
    // maxEventAgeDays: 0.5 is Orb's documented 12 hours, set as the provider matrix advises. The age limit ends normal
    // ingestion only: the event is six days old, the period is open, and a backfill still puts it on the invoice.
    const dir = openPeriod('orb', ', maxEventAgeDays: 0.5');
    await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--quantity-property', 'requests', '-o', join(dir, 'report.json')], '2026-02-10T09:00:00Z');
    expect(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(dir, 'out/charges.csv'), 'utf8')).not.toContain('evt_2');
    expect(JSON.parse(readFileSync(join(dir, 'out/backfill.jsonl'), 'utf8'))).toMatchObject({ provider: 'orb', create: { replace_existing_events: false }, ingest: [{ events: [{ idempotency_key: 'evt_2' }] }] });
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as { discrepancies: { recovery?: { action: string; text: string; deadline?: string } }[] };
    const recovery = report.discrepancies.find((d) => d.recovery?.action === 'resend')!.recovery!;
    expect(recovery.text).toMatch(/^Send it in an Orb backfill, closed by 2026-03-01 12:00 UTC/);
    expect(recovery.deadline).toBe('2026-03-01T12:00:00Z');
    // Once Orb has issued the invoice, a backfill no longer reaches it: by hand.
    const late = openPeriod('orb', ', maxEventAgeDays: 0.5', true);
    await cli(['assure', '-c', join(late, 'kirbege.yml')], '2026-03-02T09:00:00Z');
    expect(readFileSync(join(late, 'out/backfill.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(late, 'out/charges.csv'), 'utf8')).toContain('evt_2');
  });

  it('without a meter profile, shapes corrections for the provider the run reads from, not Stripe', async () => {
    const lago = openPeriod('lago');
    writeFileSync(join(lago, 'kirbege.yml'), readFileSync(join(lago, 'kirbege.yml'), 'utf8').replace(', profile: lago', ''));
    const r = await cli(['assure', '-c', join(lago, 'kirbege.yml'), '--invoices-from', 'lago', '--allow-live-read'], '2026-02-10T09:00:00Z', { env: { LAGO_API_KEY: 'lago_key' }, providerFetch: noInvoices });
    expect(r.err).toContain('Reading Lago data');
    expect(readFileSync(join(lago, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(lago, 'out/CORRECTIONS.md'), 'utf8')).toMatch(/## By hand: 1[\s\S]*Lago needs the subscription/);
  });

  it('read by a reader that never ran against a real account, nothing is written to send: it is to be confirmed first', async () => {
    for (const [provider, env] of [['orb', { ORB_API_KEY: 'orb_key' }], ['chargebee', { CHARGEBEE_API_KEY: 'cb_key', CHARGEBEE_SITE: 'acme-test' }]] as const) {
      const dir = openPeriod(provider === 'orb' ? 'orb' : 'stripe');
      if (provider === 'chargebee') writeFileSync(join(dir, 'kirbege.yml'), readFileSync(join(dir, 'kirbege.yml'), 'utf8').replace(', profile: stripe', ''));
      const r = await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--invoices-from', provider, '--allow-live-read', '--quantity-property', 'requests'], '2026-02-10T09:00:00Z', { env, providerFetch: noInvoices });
      expect(r.err, provider).toContain('0 corrections, 0 by hand, 1 to confirm first; nothing was sent');
      expect(['resend.jsonl', 'backfill.jsonl'].filter((f) => existsSync(join(dir, 'out', f)) && readFileSync(join(dir, 'out', f), 'utf8') !== ''), provider).toEqual([]);
    }
  });

  it('an event whose quantity goes in a property nobody named is not written without it: it would bill nothing (2026-12-16 review)', async () => {
    for (const profile of ['metronome', 'orb', 'polar', 'openmeter']) {
      const dir = openPeriod(profile);
      await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-10T09:00:00Z');
      expect(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8') + (profile === 'orb' ? readFileSync(join(dir, 'out/backfill.jsonl'), 'utf8') : ''), profile).toBe('');
      expect(readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8'), profile).toMatch(/## By hand: 1[\s\S]*set --quantity-property to the one your meter for api_requests adds up/);
      // A meter that counts events needs none.
      const counted = openPeriod(profile, ', aggregation: count');
      await cli(['assure', '-c', join(counted, 'kirbege.yml')], '2026-02-04T18:00:00Z');
      expect(readFileSync(join(counted, 'out/CORRECTIONS.md'), 'utf8'), profile).not.toContain('--quantity-property');
    }
  });

  // 2026-12-16 review: 100 images at 1.00 were written as 100 API calls at 0.01, and their identifier with them.
  it.each([['event_name', 'images', 'api_requests'], ['model', 'large', 'small']])('usage priced by %s is written with the value its price depends on', async (key, dear, cheap) => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-corrections-'));
    writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp,${key}\nevt_1,acme,600,2026-02-03T10:00:00Z,${cheap}\nevt_2,acme,100,2026-02-04T10:00:00Z,${dear}\nevt_3,acme,100,2026-02-05T10:00:00Z,${dear}\n`);
    const name = (v: string) => (key === 'event_name' ? v : 'api_requests');
    const sent = (id: string, v: string, q: string, at: string) => JSON.stringify({ provider: 'stripe', sentAt: at, body: { event_name: name(v), identifier: id, timestamp: String(Date.parse(at) / 1000), payload: { stripe_customer_id: 'acme', value: q, ...(key === 'event_name' ? {} : { [key]: v }) } } });
    writeFileSync(join(dir, 'recording.jsonl'), `${sent('evt_1', cheap, '600', '2026-02-03T10:00:00Z')}\n${sent('evt_3', dear, '100', '2026-02-05T10:00:00Z')}\n`);
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  cheap: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } }
  dear: { currency: usd, usage: { type: per_unit, unitPrice: "1.00" } }
dimension: { key: ${key}, plans: { ${cheap}: cheap, ${dear}: dear } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, corrections: out, failOn: never }
`);
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-10T09:00:00Z');
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')).body).toEqual({
      event_name: name(dear), identifier: 'evt_2', timestamp: '1770199200', payload: { stripe_customer_id: 'acme', value: '100', ...(key === 'event_name' ? {} : { model: 'large' }) },
    });
    const md = readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8');
    expect(md).toContain('## Send again: 1 event (1 finding, 100.00 USD potential)');
    expect(md).toContain('all 1 would be billed for this period');
  });

  it('the check before sending reads an event of another meter by that meter\'s name: one the meter would refuse is named', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-corrections-'));
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp,event_name\nevt_1,acme,600,2026-02-03T10:00:00Z,api_requests\nevt_2,acme,100.5,2026-02-04T10:00:00Z,images\nevt_3,acme,600,2026-02-05T10:00:00Z,images\n');
    const sent = (id: string, at: string, eventName: string) => JSON.stringify({ id, customer: 'acme', eventName, quantity: '600', timestamp: at, receivedAt: at.replace(':00Z', ':01Z') });
    writeFileSync(join(dir, 'recording.jsonl'), `${sent('evt_1', '2026-02-03T10:00:00Z', 'api_requests')}\n${sent('evt_3', '2026-02-05T10:00:00Z', 'images')}\n`);
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe, integerOnly: true }
plans:
  cheap: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } }
  dear: { currency: usd, usage: { type: per_unit, unitPrice: "1.00" } }
dimension: { key: event_name, plans: { api_requests: cheap, images: dear } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, corrections: out, failOn: never }
`);
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-10T09:00:00Z');
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8')).toContain("Checked against stripe's rules as if sent now: 1 of 1 would NOT be billed for this period:\n- evt_2:");
  });

  it('a charge someone already decided in the hub, and a second person has yet to approve, is listed by hand (2026-12-16 review)', async () => {
    const dir = openPeriod('stripe', '', true);
    const config = join(dir, 'kirbege.yml');
    const report = join(dir, 'report.json');
    const LATE = '2026-03-02T09:00:00Z'; // the period is closed: by hand
    const rows = () => readFileSync(join(dir, 'out/charges.csv'), 'utf8').trim().split('\n').slice(1);
    await cli(['assure', '-c', config, '-o', report], LATE);
    expect(rows()).toHaveLength(1);
    const { id } = (JSON.parse(readFileSync(report, 'utf8')) as { discrepancies: { id: string }[] }).discrepancies[0]!;
    const hub = (hold?: string) => ({ env: { KIRBEGE_HUB_URL: 'https://hub.test', KIRBEGE_HUB_TOKEN: `kbk_${'a'.repeat(43)}` }, hubFetch: async (url: string) => ({ status: 200, text: async () => JSON.stringify(url.includes('/statuses') ? { version: 1, discrepancies: [{ id, status: 'open', detectedAt: LATE, ...(hold ? { hold } : {}) }] } : { runId: 'r', url: 'u', duplicate: false, new: 0, newConfirmed: 0 }) }) });
    const open = await cli(['assure', '-c', config, '--upload'], LATE, hub());
    expect([open.code, rows().length], open.err).toEqual([0, 1]);
    const held = await cli(['assure', '-c', config, '--upload', '-o', report], LATE, hub('a decision on it is waiting for a second approval in the hub'));
    expect([held.code, rows().length], held.err).toEqual([0, 0]);
    expect(readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8')).toMatch(/## By hand: 1[\s\S]*waiting for a second approval in the hub/);
    expect(readFileSync(report, 'utf8')).not.toContain('waiting for a second approval');
  });

  it('several plans in the config: the files are written (before: the run stopped and asked for a plan)', async () => {
    const dir = openPeriod('stripe');
    const config = join(dir, 'kirbege.yml');
    writeFileSync(config, readFileSync(config, 'utf8').replace('assure: {', '  other: { currency: usd, usage: { type: per_unit, unitPrice: "0.20" } }\nassure: { plan: growth,'));
    const r = await cli(['assure', '-c', config], '2026-02-10T09:00:00Z');
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8')).toContain('all 1 would be billed for this period');
  });

  it('on the example: confirmed findings become charges and credits, the predicted duplicate waits for confirmation', async () => {
    const out = mkdtempSync(join(tmpdir(), 'kirbege-corrections-'));
    await cli(['assure', '-c', join(EX, 'kirbege.yml'), '--corrections', out], '2026-02-02T09:00:00Z');
    expect(readFileSync(join(out, 'charges.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').slice(1, 7).join(','))).toEqual([
      'cus_acme,cus_acme,,charge,100.00,USD',
      'cus_bolt,cus_bolt,,credit,120.00,USD',
      'cus_cove,cus_cove,,charge,200.00,USD',
    ]);
    const md = readFileSync(join(out, 'CORRECTIONS.md'), 'utf8');
    expect(md).toContain('2 charges (300.00 USD), 1 credit (120.00 USD)');
    expect(md).toMatch(/## Confirm first: 1[\s\S]*cus_bolt[\s\S]*retry-9f2c/);
  });
});
