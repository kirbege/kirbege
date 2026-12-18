import { beforeAll, describe, expect, it } from 'vitest';
import type { Exposure } from '@kirbege/core';
import { WORKFLOW, WORKFLOW_SQL, workflowOf } from '../src/queries.js';
import { startHub } from './helpers.js';

const NOW = new Date('2026-02-03T12:00:00Z');
let hub: Awaited<ReturnType<typeof startHub>>;
let org: { orgId: string; base: string; token: string };
let b: InstanceType<typeof hub.Browser>;
const idOf = async (cause: string) => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies where cause = $1', [cause])))[0]!.id;
const row = async (id: string) => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ status: string; resolution: string | null; recovered_minor: string | null }>('select status, resolution, recovered_minor from discrepancies where id = $1', [id])))[0]!;
const risk = async () => ((await (await hub.api(org.token, '/api/v1/exposure')).json()) as { data: Exposure }).data;

beforeAll(async () => {
  hub = await startHub({ now: () => NOW });
  b = await new hub.Browser().signIn('ops@flow.test');
  org = await b.setUp('Flow Co');
  await b.post(`${org.base}/sample`, {});
}, 60_000);

describe('finding workflow', () => {
  it('maps every stored status to exactly one workflow status, and back', () => {
    const stored: [string, string | null][] = [['open', null], ['acknowledged', null], ['investigating', null], ['correction_prepared', null],
      ['resolved', 'invoiced'], ['resolved', 'usage_corrected'], ['resolved', 'credited'], ['resolved', 'written_off'], ['resolved', 'not_an_issue'], ['ignored', null]];
    expect(stored.map(([s, r]) => workflowOf(s, r))).toEqual(['new', 'acknowledged', 'investigating', 'correction_prepared', 'recovered', 'recovered', 'recovered', 'accepted_risk', 'false_positive', 'accepted_risk']);
    expect(Object.keys(WORKFLOW_SQL)).toEqual([...WORKFLOW]);
  });

  it('new findings show as New; acknowledged and correction prepared still count as revenue at risk', async () => {
    expect((await b.get(`${org.base}/discrepancies?active=1`)).text).toContain('<span class="chip fail">New</span>');
    const before = await risk();
    const id = await idOf('never_sent');
    expect((await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'acknowledged', note: 'mine' })).res.status).toBe(303);
    expect((await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'correction_prepared', note: 'resend.jsonl ready for approval' })).res.status).toBe(303);
    expect(await row(id)).toMatchObject({ status: 'correction_prepared', resolution: null });
    expect(await risk()).toEqual(before);
    const page = (await b.get(`${org.base}/discrepancies/${id}`)).text;
    expect(page).toContain('Correction prepared');
    expect(page).toContain('nothing is sent automatically');
    expect((await b.get(`${org.base}/discrepancies?status=correction_prepared`)).text).toContain('Event evt_3 was never sent');
  });

  it('recovered must say how, and counts the money; accepted risk and false positive recover nothing', async () => {
    const id = await idOf('never_sent');
    const refused = await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'recovered', note: '' });
    expect(refused.res.status).toBe(400);
    expect(refused.text).toContain('Say how it was recovered');
    await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'recovered', resolution: 'invoiced', note: 'invoice item', reference: 'ii_1QxWork' });
    expect(await row(id)).toMatchObject({ status: 'resolved', resolution: 'invoiced' });
    expect((await risk()).recoveredMinor).toBe(10_000);

    const stale = await idOf('usage_price');
    await b.post(`${org.base}/discrepancies/${stale}/status`, { status: 'accepted_risk', resolution: 'invoiced', note: 'contract allows it' });
    expect(await row(stale)).toMatchObject({ status: 'resolved', resolution: 'written_off', recovered_minor: null });
    const retry = await idOf('retry_new_identifier');
    await b.post(`${org.base}/discrepancies/${retry}/status`, { status: 'false_positive', note: 'two real requests' });
    expect(await row(retry)).toMatchObject({ status: 'resolved', resolution: 'not_an_issue' });
    expect((await risk()).recoveredMinor).toBe(10_000);

    const list = (await b.get(`${org.base}/discrepancies?status=accepted_risk`)).text;
    expect(list).toContain('Accepted risk');
    expect(list).not.toContain('Event evt_3 was never sent');
    const csv = (await b.get(`${org.base}/discrepancies.csv?preamble=0`)).text;
    expect(csv.split('\n')[0]).toMatch(/,workflow,counted_in,part_counted_in,counted,conflicts_with$/);
    expect(csv).toMatch(/,false_positive,,,-180\.00,\r?$/m);
  });

  it('older clients keep working: the stored vocabulary is still accepted, and the API reports both', async () => {
    const id = await idOf('never_sent');
    await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'open', note: '' });
    expect(await row(id)).toMatchObject({ status: 'open', resolution: null });
    await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'ignored', note: '' });
    const r = await hub.api(org.token, '/api/v1/discrepancies?status=accepted_risk');
    const items = ((await r.json()) as { data: { id: string; status: string; workflow: string }[] }).data;
    expect(items.find((d) => d.id === id)).toMatchObject({ status: 'ignored', workflow: 'accepted_risk' });
  });

  it('the CLI sees the work-in-progress states as investigating', async () => {
    const id = await idOf('never_sent');
    await b.post(`${org.base}/discrepancies/${id}/status`, { status: 'acknowledged', note: '' });
    const r = await hub.api(org.token, '/api/v1/statuses?start=2026-01-01T00:00:00Z&end=2026-02-01T00:00:00Z');
    const s = (await r.json()) as { data?: { discrepancies: { id: string; status: string }[] }; discrepancies?: { id: string; status: string }[] };
    const list = s.data?.discrepancies ?? s.discrepancies ?? [];
    expect(list.find((d) => d.id === id)?.status).toBe('investigating');
  });
});

describe('recovered money needs its provider document', () => {
  it('refuses billed after or credited without an invoice, invoice item or credit note ID, and keeps it with the finding', async () => {
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where status <> 'resolved' and impact_minor is not null order by id limit 1"));
    const url = `${org.base}/discrepancies/${d!.id}/status`;
    const missing = await b.post(url, { status: 'recovered', resolution: 'credited', recovered: '5.00' });
    expect(missing.res.status).toBe(400);
    expect(missing.text).toContain('credit note');
    expect((await b.post(url, { status: 'recovered', resolution: 'invoiced', reference: 'x' })).res.status).toBe(400);
    expect((await b.post(url, { status: 'recovered', resolution: 'invoiced', reference: 'in_1Qx; drop' })).res.status).toBe(400);
    expect((await b.post(url, { status: 'recovered', resolution: 'invoiced', recovered: '5.00', reference: 'ii_1QxDoc' })).res.status).toBe(303);
    const page = (await b.get(`${org.base}/discrepancies/${d!.id}`)).text;
    expect(page).toContain('document <span class="mono">ii_1QxDoc</span>');
    // Corrected usage before the close needs no document: the invoice itself bills it.
    const [e] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where status <> 'resolved' order by id limit 1"));
    expect((await b.post(`${org.base}/discrepancies/${e!.id}/status`, { status: 'recovered', resolution: 'usage_corrected' })).res.status).toBe(303);
  });

  it('shows money recorded without a document apart, and never counts it as recovered', async () => {
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where impact_minor > 0 and (recovered_ref is null or resolution <> 'invoiced') order by id limit 1"));
    // An older record, from before documents were asked for.
    await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set status = 'resolved', resolution = 'invoiced', recovered_minor = 1234, recovered_ref = null where id = $1", [d!.id]));
    const overview = (await b.get(`${org.base}/reports`)).text;
    expect(overview).toContain('12.34 USD recorded without a provider document, not counted');
    expect((await b.get(`${org.base}/discrepancies/${d!.id}`)).text).toContain('no document recorded: not counted as recovered');
  });
});
