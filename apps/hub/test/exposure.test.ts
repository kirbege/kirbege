import { beforeAll, describe, expect, it } from 'vitest';
import { recoveryPath, RECOVERY_PATHS, type Exposure } from '@kirbege/core';
import { listDiscrepancies } from '../src/queries.js';
import { startHub } from './helpers.js';

// The sample's January, two days after its invoice closed: what was never sent or arrived too old can only be
// billed by hand now, the stale price is a credit, and the retry is potential.
const NOW = new Date('2026-02-03T12:00:00Z');
let hub: Awaited<ReturnType<typeof startHub>>;
let org: { orgId: string; base: string; token: string };
let b: InstanceType<typeof hub.Browser>;

beforeAll(async () => {
  hub = await startHub({ now: () => NOW });
  b = await new hub.Browser().signIn('cfo@risk.test');
  org = await b.setUp('Risk Co');
  await b.post(`${org.base}/sample`, {});
}, 60_000);

describe('revenue at risk dashboard', () => {
  it('leads with confirmed money, keeps potential apart, and splits it by how it can be recovered', async () => {
    // The detail moved to Reports; the overview leads with the same confirmed figure.
    expect((await b.get(org.base)).text).toMatch(/Confirmed, not billed<\/dt><dd><a class="figure-value under"[^>]*>300\.00 USD<\/a>/);
    const page = (await b.get(`${org.base}/reports`)).text;
    expect(page).toContain('<h2 id="risk-title">Revenue at risk</h2>');
    expect(page).toMatch(/Confirmed, not billed<\/span><strong class="under">300\.00 USD<\/strong>/);
    expect(page).toMatch(/Potential, not billed<\/span><strong>0\.00 USD<\/strong>/);
    expect(page).toContain('never added to the confirmed amount');
    expect(page).toMatch(/Bill by hand<\/span>\s*<strong><span class="under">300\.00 USD<\/span> not billed<\/strong>\s*<small>2 issues/);
    expect(page).toMatch(/Credit back<\/span>\s*<strong><span class="over">120\.00 USD<\/span> over-billed<\/strong>/);
    expect(page).toMatch(/Confirm first<\/span>\s*<strong><span class="over">180\.00 USD<\/span> over-billed<\/strong>/);
    expect(page).toContain('href="/o/' + org.orgId);
    expect(page).toContain('/discrepancies?active=1&amp;path=manual');
    expect(page).toContain('How these numbers are counted');
    expect(page).toContain('Where the money is');
  });

  it('each number opens exactly the findings behind it', async () => {
    const manual = (await b.get(`${org.base}/discrepancies?active=1&path=manual`)).text;
    expect(manual).toContain('Event evt_3 was never sent');
    expect(manual).toContain('rejected: too_old');
    expect(manual).not.toContain('plan growth prices them');
    expect((await b.get(`${org.base}/discrepancies?active=1&path=credit`)).text).toContain('plan growth prices them at 240.00');
    expect((await b.get(`${org.base}/discrepancies?active=1&path=investigate`)).text).toContain('retry-9f2c');
    expect((await b.get(`${org.base}/discrepancies?active=1&path=before_close`)).text).toContain('Nothing can be fixed before an invoice closes right now.');
  });

  it('serves the same numbers on the API', async () => {
    const r = await hub.api(org.token, '/api/v1/exposure');
    expect(r.status).toBe(200);
    const e = (await r.json() as { data: Exposure }).data;
    expect(e.revenueAtRisk).toEqual({ confirmedMinor: 30_000, potentialMinor: 0 });
    expect(e.confirmed).toEqual({ underMinor: 30_000, overMinor: 12_000, count: 3 });
    expect(e.paths.manual).toEqual({ underMinor: 30_000, overMinor: 0, count: 2 });
    expect(e.paths.credit).toEqual({ underMinor: 0, overMinor: 12_000, count: 1 });
    expect(e.paths.investigate).toEqual({ underMinor: 0, overMinor: 18_000, count: 1 });
    expect(e.customers).toBe(3);
    expect(e.byProvider.map((p) => p.provider)).toEqual(['stripe']);
  });

  it('shows a difference to investigate with its size, in its own tile, and counts it in neither amount', async () => {
    // No tile while nothing is to investigate.
    expect((await b.get(`${org.base}/reports`)).text).not.toContain('<span class="label">To investigate</span>');
    // The sample's potential finding (the retry, 180.00 over-billed) becomes an unexplained difference.
    const [row] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("update discrepancies set confidence = 'investigate' where cause = 'retry_new_identifier' returning id"));
    expect(row).toBeDefined();
    try {
      const page = (await b.get(`${org.base}/reports`)).text;
      expect(page).toMatch(/<span class="label">To investigate<\/span><strong class="muted"><span class="over">180\.00 USD<\/span> over-billed<\/strong>/);
      expect(page).toMatch(/discrepancies\?active=1&(amp;)?confidence=investigate">1 difference<\/a> of this size, not yet explained: not counted as confirmed or potential/);
      expect(page).toContain('1 to investigate</a>, sized above and counted in neither amount');
      // The confirmed and potential figures do not move, and the potential over-billing is gone from them.
      expect(page).toMatch(/Confirmed, not billed<\/span><strong class="under">300\.00 USD<\/strong>/);
      expect(page).toMatch(/Potential, not billed<\/span><strong>0\.00 USD<\/strong>/);
      expect(page).not.toContain('more potential');

      const e = (await (await hub.api(org.token, '/api/v1/exposure')).json() as { data: Exposure }).data;
      expect(e.investigateCount).toBe(1);
      expect(e.investigate).toEqual({ underMinor: 0, overMinor: 18_000, count: 1 });
      expect(e.potential).toEqual({ underMinor: 0, overMinor: 0, count: 0 });
      expect(e.confirmed).toEqual({ underMinor: 30_000, overMinor: 12_000, count: 3 });
      expect(e.revenueAtRisk).toEqual({ confirmedMinor: 30_000, potentialMinor: 0 });
      // On its path it is counted, with no money.
      expect(e.paths.investigate).toEqual({ underMinor: 0, overMinor: 0, count: 1 });
      expect((await b.get(`${org.base}/discrepancies?active=1&confidence=investigate`)).text).toContain('retry-9f2c');
    } finally {
      await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set confidence = 'potential' where id = $1", [row!.id]));
    }
  });

  it('keeps each organization to its own money', async () => {
    const other = await new hub.Browser().signIn('cfo@other.test');
    const o2 = await other.setUp('Other Co');
    expect((await (await hub.api(o2.token, '/api/v1/exposure')).json() as { data: unknown }).data).toBeNull();
    expect((await other.get(`${o2.base}/discrepancies?active=1&path=manual`)).text).toContain('class="empty-note"');
  });

  it('drops a finding the latest run no longer detects, and counts recovered money once it is settled', async () => {
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    await b.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'resolved', resolution: 'invoiced', recovered: '100.00', reference: 'ii_1QxAcme' });
    const e = (await (await hub.api(org.token, '/api/v1/exposure')).json() as { data: Exposure }).data;
    expect(e.revenueAtRisk.confirmedMinor).toBe(20_000);
    expect(e.recoveredMinor).toBe(10_000);
    expect(e.paths.manual.count).toBe(1);
    await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set still_detected = false where cause = 'retry_new_identifier'"));
    const after = (await (await hub.api(org.token, '/api/v1/exposure')).json() as { data: Exposure }).data;
    expect(after.paths.investigate.count).toBe(0);
    expect(after.openCount).toBe(2);
  });
});

describe('the SQL path filter matches core recoveryPath', () => {
  it('on every combination of confidence, money, action and deadline', async () => {
    const [row] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; project_id: string }>('select id, project_id from discrepancies limit 1'));
    const past = '2026-02-01T01:00:00Z', future = '2026-02-04T00:00:00Z';
    let checked = 0;
    for (const confidence of ['confirmed', 'potential', 'investigate'] as const) {
      for (const amount of [null, 0, 500, -500]) {
        for (const action of [null, 'resend', 'cancel', 'invoice_item', 'credit', 'fix_setup']) {
          for (const deadline of [null, past, future]) {
            const expected = recoveryPath({ confidence, amountMinor: amount, ...(action ? { action } : {}), ...(deadline ? { deadline } : {}) }, NOW);
            const got = await hub.db.tenant(org.orgId, async (tx) => {
              await tx.query('update discrepancies set confidence = $2, impact_minor = $3, recovery_action = $4, recovery_deadline = $5, status = $6, still_detected = true where id = $1',
                [row!.id, confidence, amount, action, deadline, 'open']);
              const hits = await Promise.all(RECOVERY_PATHS.map(async (p) => ((await listDiscrepancies(tx, row!.project_id, { path: p, now: NOW })).some((d) => d.id === row!.id) ? p : null)));
              return hits.filter(Boolean);
            });
            expect(got, `${confidence} ${amount} ${action} ${deadline}`).toEqual([expected]);
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(216);
  });
});
