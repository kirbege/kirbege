import { beforeAll, describe, expect, it } from 'vitest';
import type { Exposure } from '@kirbege/core';
import { startHub } from './helpers.js';

const NOW = new Date('2026-02-03T12:00:00Z');
let hub: Awaited<ReturnType<typeof startHub>>;
let org: { orgId: string; base: string; token: string };
let b: InstanceType<typeof hub.Browser>;
const idOf = async (cause: string) => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies where cause = $1', [cause])))[0]!.id;
const risk = async () => ((await (await hub.api(org.token, '/api/v1/exposure')).json()) as { data: Exposure }).data;

beforeAll(async () => {
  hub = await startHub({ now: () => NOW });
  b = await new hub.Browser().signIn('ops@outcomes.test');
  org = await b.setUp('Outcome Co');
  await b.post(`${org.base}/sample`, {});
}, 60_000);

describe('outcomes and chain coverage on the dashboard', () => {
  it('stores the run\'s coverage and shows which links it checked', async () => {
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ coverage: { checked: number; of: number } | null }>('select coverage from runs order by uploaded_at desc limit 1'));
    expect(run!.coverage).toMatchObject({ checked: 4, of: 4 });
    const page = (await b.get(`${org.base}/reports`)).text;
    expect(page).toContain('Chain coverage: 4 of 4 links checked');
    expect(page).toContain('Sent → counted by the provider');
  });

  it('shows no outcomes until a finding is settled, then each outcome with its money and a link to its findings', async () => {
    expect((await b.get(`${org.base}/reports`)).text).not.toContain('<h2>Outcomes</h2>');
    expect((await risk()).outcomes.prevented).toEqual({ minor: 0, count: 0 });
    const sent = await idOf('never_sent');
    await b.post(`${org.base}/discrepancies/${sent}/status`, { status: 'recovered', resolution: 'usage_corrected', note: 'resent before the close' });
    const stale = await idOf('usage_price');
    await b.post(`${org.base}/discrepancies/${stale}/status`, { status: 'accepted_risk', note: 'contract allows it' });
    const o = (await risk()).outcomes;
    expect(o.prevented).toEqual({ minor: 10_000, count: 1 });
    expect(o.writtenOff.count).toBe(1);
    expect(o.writtenOff.minor).toBeGreaterThan(0);
    const page = (await b.get(`${org.base}/reports`)).text;
    expect(page).toContain('<h2>Outcomes</h2>');
    expect(page).toContain('fixed in the provider before the invoice');
    expect(page).toContain('discrepancies?resolution=usage_corrected');
    const list = (await b.get(`${org.base}/discrepancies?resolution=usage_corrected`)).text;
    expect(list).toContain('Event evt_3 was never sent');
    expect((await b.get(`${org.base}/discrepancies?resolution=written_off`)).text).not.toContain('Event evt_3 was never sent');
  });

  it('a report without coverage (an older CLI) still uploads, and shows none', async () => {
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from runs order by uploaded_at desc limit 1'));
    await hub.db.tenant(org.orgId, (tx) => tx.query('update runs set coverage = null where id = $1', [run!.id]));
    expect((await b.get(org.base)).text).not.toContain('Chain coverage');
  });
});
