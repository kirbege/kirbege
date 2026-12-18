/**
 * The materiality rule (migration 020): small confirmed findings accepted as risk by a project rule, off by default;
 * never when their cause adds up to the threshold; proposed instead under a second approval; reopened when they grow.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');
type Row = { id: string; status: string; resolution: string | null; confidence: string; impact_minor: string | number | null; group_id: string | null; accepted_by_rule: boolean; status_note: string | null; status_by: string | null; pending: Record<string, unknown> | null };

async function setUp(email: string, name: string) {
  const owner = await new hub.Browser().signIn(email);
  const org = await owner.setUp(name);
  const [project] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  const rows = () => hub.db.tenant(org.orgId, (tx) => tx.query<Row>('select id, status, resolution, confidence, impact_minor, group_id, accepted_by_rule, status_note, status_by, pending from discrepancies order by id'));
  const settings = (path: string, form: Record<string, string>) => owner.post(`/o/${org.orgId}/settings/projects/${project!.id}/${path}`, form);
  return { owner, org, projectId: project!.id, rows, settings };
}
const abs = (v: string | number | null) => (v === null ? 0n : BigInt(v) < 0n ? -BigInt(v) : BigInt(v));

describe('materiality rule', () => {
  let t: Awaited<ReturnType<typeof setUp>>;
  beforeAll(async () => {
    t = await setUp('owner@rule.test', 'Rule Co');
    await hub.assure(t.org.token);
  });

  it('is off by default: a threshold folds findings and changes no status', async () => {
    const before = await t.rows();
    expect((await t.settings('materiality', { amount: '150' })).res.status).toBe(303);
    expect(await t.rows()).toEqual(before);
    expect(text((await t.owner.get(`/o/${t.org.orgId}/settings/rules`)).text)).toContain('Accept small issues by rule');
  });

  it('cannot be turned on without a threshold', async () => {
    const other = await setUp('owner2@rule.test', 'Rule Two Co');
    const r = await other.settings('auto-accept', { on: '1' });
    expect(r.res.status).toBe(400);
    expect(text(r.text)).toContain('Set a materiality threshold for this project first');
  });

  it('accepts confirmed findings under the threshold; leaves potential ones, larger ones, and causes that add up', async () => {
    // Two confirmed findings of 100.00 each in one cause (200.00 together): under a 150.00 threshold each, not together.
    const open = (await t.rows()).filter((r) => r.status === 'open' && r.confidence === 'confirmed' && abs(r.impact_minor) > 0n);
    expect(open.length).toBeGreaterThanOrEqual(3);
    const [a, b] = open;
    await hub.db.system((tx) => tx.query("update discrepancies set impact_minor = 10000, group_id = 'grp_00000000000000aa' where id = any($1::text[])", [[a!.id, b!.id]]));
    expect((await t.settings('materiality', { amount: '150' })).res.status).toBe(303);
    const before = await t.rows();
    expect((await t.settings('auto-accept', { on: '1' })).res.status).toBe(303);
    const after = await t.rows();
    const expected = before.filter((r) => r.status === 'open' && r.confidence === 'confirmed' && abs(r.impact_minor) > 0n && abs(r.impact_minor) < 15000n && r.group_id !== 'grp_00000000000000aa'
      && before.filter((o) => o.group_id === r.group_id && o.status === 'open' && abs(o.impact_minor) > 0n).reduce((s, o) => s + abs(o.impact_minor), 0n) < 15000n);
    expect(expected.length).toBeGreaterThan(0);
    for (const r of after) {
      const was = before.find((x) => x.id === r.id)!;
      if (expected.some((e) => e.id === r.id)) {
        expect(r, r.id).toMatchObject({ status: 'resolved', resolution: 'written_off', accepted_by_rule: true, status_by: null });
        expect(r.status_note).toContain("Below the project's materiality threshold of 150.00 USD");
      } else {
        expect({ status: r.status, resolution: r.resolution }, r.id).toEqual({ status: was.status, resolution: was.resolution });
      }
    }
    expect(after.find((r) => r.id === a!.id)!.status).toBe('open');
    expect(after.filter((r) => r.confidence !== 'confirmed').every((r) => !r.accepted_by_rule)).toBe(true);
    const [entry] = await hub.db.tenant(t.org.orgId, (tx) => tx.query<{ actor_type: string; detail: { count: number; rule: string } }>("select actor_type, detail from audit_log where action = 'discrepancy.rule_accepted'"));
    expect(entry!.detail).toMatchObject({ count: expected.length, rule: 'materiality' });
    const page = text((await t.owner.get(`${t.org.base}/discrepancies/${expected[0]!.id}`)).text);
    expect(page).toContain("by the project's materiality rule");
  });

  it('reopens what it accepted when the threshold drops below the amount', async () => {
    const accepted = (await t.rows()).filter((r) => r.accepted_by_rule);
    // biome-ignore lint/complexity/useMathMinMax: these are bigints, which Math.min does not take
    const lowest = accepted.reduce((m, r) => (abs(r.impact_minor) < m ? abs(r.impact_minor) : m), abs(accepted[0]!.impact_minor));
    // A threshold at the smallest accepted amount: every accepted finding is now at or above it.
    expect((await t.settings('materiality', { amount: (Number(lowest) / 100).toFixed(2) })).res.status).toBe(303);
    const rows = await t.rows();
    for (const r of accepted) expect(rows.find((x) => x.id === r.id), r.id).toMatchObject({ status: 'open', resolution: null, accepted_by_rule: false });
    const reopened = await hub.db.tenant(t.org.orgId, (tx) => tx.query<{ detail: { previous: string } }>("select detail from audit_log where action = 'discrepancy.reopened'"));
    expect(reopened.map((r) => r.detail.previous)).toEqual(accepted.map(() => 'below_materiality'));
    // Nobody corrected anything: neither its page nor Home says that a correction failed.
    for (const path of [`/discrepancies/${accepted[0]!.id}`, '']) {
      const page = text((await t.owner.get(`${t.org.base}${path}`)).text);
      expect([path, page.includes("Reopened: now at or above the project's materiality threshold"), page.includes('the correction did not reach the bill')]).toEqual([path, true, false]);
    }
  });

  it('a person changing a finding the rule accepted takes it over', async () => {
    await t.settings('materiality', { amount: '150' });
    const [r] = (await t.rows()).filter((x) => x.accepted_by_rule);
    expect(r).toBeDefined();
    await t.owner.post(`${t.org.base}/discrepancies/${r!.id}/status`, { status: 'investigating', note: '' });
    await t.owner.post(`${t.org.base}/discrepancies/${r!.id}/status`, { status: 'accepted_risk', note: 'Mine' });
    expect((await t.rows()).find((x) => x.id === r!.id)).toMatchObject({ status: 'resolved', accepted_by_rule: false, status_note: 'Mine' });
  });

  it('never accepts again a finding a person reopened, nor one someone is working on', async () => {
    const mine = await setUp('owner5@rule.test', 'Rule Reopen Co');
    await hub.assure(mine.org.token);
    await mine.settings('materiality', { amount: '150' });
    await mine.settings('auto-accept', { on: '1' });
    const [r] = (await mine.rows()).filter((x) => x.accepted_by_rule);
    expect(r).toBeDefined();
    // Reopened by a person: back to New, and the rule leaves it alone from now on.
    await mine.owner.post(`${mine.org.base}/discrepancies/${r!.id}/status`, { status: 'new', note: 'Bill this one' });
    await mine.settings('auto-accept', { on: '0' });
    await mine.settings('auto-accept', { on: '1' });
    await hub.assure(mine.org.token, ['--fail-on', 'never']);
    expect((await mine.rows()).find((x) => x.id === r!.id)).toMatchObject({ status: 'open', accepted_by_rule: false, status_note: 'Bill this one' });
    // Acknowledged before the rule ran: someone owns it, so the rule does not close it.
    const other = await setUp('owner3@rule.test', 'Rule Three Co');
    await hub.assure(other.org.token);
    await other.settings('materiality', { amount: '150' });
    const [small] = (await other.rows()).filter((x) => x.confidence === 'confirmed' && x.impact_minor !== null && abs(x.impact_minor) > 0n && abs(x.impact_minor) < 15000n);
    expect(small).toBeDefined();
    await other.owner.post(`${other.org.base}/discrepancies/${small!.id}/status`, { status: 'acknowledged', note: '' });
    await other.settings('auto-accept', { on: '1' });
    expect((await other.rows()).find((x) => x.id === small!.id)).toMatchObject({ status: 'acknowledged', accepted_by_rule: false });
  });

  it('turned off, it accepts nothing new; what it accepted stays', async () => {
    const accepted = (await t.rows()).filter((x) => x.accepted_by_rule).map((x) => x.id);
    expect((await t.settings('auto-accept', { on: '0' })).res.status).toBe(303);
    expect((await t.rows()).filter((x) => x.accepted_by_rule).map((x) => x.id)).toEqual(accepted);
  });
});

describe('materiality rule on upload, and under a second approval', () => {
  it('runs after each upload, and only proposes when a second approval is required', async () => {
    const t = await setUp('owner@rule2.test', 'Rule Upload Co');
    await t.settings('materiality', { amount: '150' });
    await t.settings('auto-accept', { on: '1' });
    await t.owner.post(`/o/${t.org.orgId}/settings/second-approval`, { on: '1' });
    await t.owner.post(`/o/${t.org.orgId}/settings/members`, { email: 'checker@rule2.test', role: 'member' });
    await hub.assure(t.org.token);
    const rows = await t.rows();
    const proposed = rows.filter((r) => r.pending !== null);
    expect(proposed.length).toBeGreaterThan(0);
    expect(rows.every((r) => !r.accepted_by_rule && r.status !== 'resolved')).toBe(true);
    for (const r of proposed) expect(r.pending).toMatchObject({ status: 'resolved', resolution: 'written_off', rule: 'materiality' });
    const page = text((await t.owner.get(`${t.org.base}/discrepancies/${proposed[0]!.id}`)).text);
    expect(page).toContain("The project's materiality rule proposed Accepted risk");
    // Nobody proposed it, so any member may approve, the owner included.
    expect((await t.owner.post(`${t.org.base}/discrepancies/${proposed[0]!.id}/approve`, { note: '' })).res.status).toBe(303);
    expect((await t.rows()).find((r) => r.id === proposed[0]!.id)).toMatchObject({ status: 'resolved', resolution: 'written_off', accepted_by_rule: true, status_by: null, pending: null });
    const actions = (await hub.db.tenant(t.org.orgId, (tx) => tx.query<{ action: string; actor_type: string }>("select action, actor_type from audit_log where action like 'discrepancy.rule_%'")));
    expect(actions).toEqual([{ action: 'discrepancy.rule_proposed', actor_type: 'system' }]);
  });

  it('a rejected proposal is not made again on the next upload', async () => {
    const t = await setUp('owner@rule4.test', 'Rule Reject Co');
    await t.settings('materiality', { amount: '150' });
    await t.settings('auto-accept', { on: '1' });
    await t.owner.post(`/o/${t.org.orgId}/settings/second-approval`, { on: '1' });
    await hub.assure(t.org.token);
    const proposed = (await t.rows()).filter((r) => r.pending !== null);
    expect(proposed.length).toBeGreaterThan(0);
    const [first, ...rest] = proposed;
    // One overruled by a status change, the others rejected.
    expect((await t.owner.post(`${t.org.base}/discrepancies/${first!.id}/status`, { status: 'new', note: '' })).res.status).toBe(303);
    for (const p of rest) expect((await t.owner.post(`${t.org.base}/discrepancies/${p.id}/reject`, { note: 'We bill these' })).res.status).toBe(303);
    await hub.assure(t.org.token, ['--fail-on', 'never']);
    expect((await t.rows()).filter((r) => r.pending !== null)).toEqual([]);
  });
});
