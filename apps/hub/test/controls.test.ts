/**
 * Finance controls: the hash-chained audit log, the auditor role (with an end date), and a second person approving
 * period sign-offs and decisions that settle findings (maker-checker).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { audit, auditHash, canonicalJson, checkAuditChain, verifyAuditChain } from '../src/orgs.js';
import { bulkSetStatus } from '../src/queries.js';
import { BASE, EX, startHub } from './helpers.js';
import { join } from 'node:path';
import { main } from '../../../packages/cli/src/cli.js';
import type { AssuranceReport } from '../../../packages/core/src/index.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');
const periodOf = (html: string) => /value="(\d{4}-\d{2}-\d{2}T[^"/]+\/[^"]+)"/.exec(html)![1]!;

describe('audit hash chain', () => {
  it('hashes canonical JSON: key order cannot change a hash', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null }, u: undefined })).toBe('{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
    const e = { orgId: 'o', actorType: 'user', actorId: 'u', action: 'x', target: null, detail: { b: 1, a: 2 }, at: '2026-12-04T00:00:00.000Z' };
    expect(auditHash(null, e)).toBe(auditHash(null, { ...e, detail: { a: 2, b: 1 } }));
    expect(auditHash(null, e)).not.toBe(auditHash('0'.repeat(64), e));
    expect(auditHash(null, e)).toMatch(/^[0-9a-f]{64}$/);
  });

  let org: { orgId: string; base: string; token: string };
  beforeAll(async () => {
    const b = await new hub.Browser().signIn('owner@chain.test');
    org = await b.setUp('Chain Co');
    await hub.assure(org.token);
  });
  const verify = () => hub.db.tenant(org.orgId, (tx) => verifyAuditChain(tx, org.orgId));

  it('every entry of a new organization is chained, and the chain checks out', async () => {
    const r = await verify();
    expect(r.entries).toBeGreaterThan(2);
    expect(r.broken).toBeNull();
    expect(r.headHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stays one line when many entries are written at once', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => hub.db.tenant(org.orgId, (tx) => audit(tx, org.orgId, { type: 'system' }, 'test.parallel', String(i), { i, nested: { b: 1, a: [i] } }))));
    const r = await verify();
    expect(r.broken, JSON.stringify(r.broken)).toBeNull();
    const forks = await hub.db.system((tx) => tx.query("select prev_hash from audit_log where org_id = $1 group by prev_hash having count(*) > 1", [org.orgId]));
    expect(forks).toEqual([]);
  });

  it('the hub itself cannot change or delete entries', async () => {
    await expect(hub.db.tenant(org.orgId, (tx) => tx.query("update audit_log set action = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(hub.db.tenant(org.orgId, (tx) => tx.query('delete from audit_log'))).rejects.toThrow(/permission denied/);
  });

  it('a change made directly in the database breaks the chain at that entry', async () => {
    const [mid] = await hub.db.system((tx) => tx.query<{ id: string; detail: unknown }>("select id::text as id, detail from audit_log where org_id = $1 and action = 'test.parallel' order by id limit 1 offset 5", [org.orgId]));
    await hub.db.system((tx) => tx.query("update audit_log set detail = '{\"i\": 999}' where id = $1", [mid!.id]));
    const r = await verify();
    expect(r.broken).toMatchObject({ id: mid!.id, reason: expect.stringContaining('changed after it was written') });
    await hub.db.system((tx) => tx.query('update audit_log set detail = $2 where id = $1', [mid!.id, JSON.stringify(mid!.detail)]));
    expect((await verify()).broken).toBeNull();
  });

  it('an entry with no hash breaks the chain, wherever it is: nothing counts as "from before the chain"', async () => {
    const rows = await hub.db.system((tx) => tx.query<{ id: string; hash: string; prev_hash: string | null }>('select id::text as id, hash, prev_hash from audit_log where org_id = $1 order by id', [org.orgId]));
    for (const at of [0, 3, rows.length - 1]) {
      const row = rows[at]!;
      await hub.db.system((tx) => tx.query('update audit_log set hash = null, prev_hash = null where id = $1', [row.id]));
      expect((await verify()).broken, `entry ${at}`).toMatchObject({ id: row.id, reason: 'this entry has no hash' });
      // The page view's shorter check (from the last checkpoint) finds it too, or falls back to the full one.
      expect((await hub.db.tenant(org.orgId, (tx) => checkAuditChain(tx, org.orgId))).broken, `entry ${at}`).not.toBeNull();
      await hub.db.system((tx) => tx.query('update audit_log set hash = $2, prev_hash = $3 where id = $1', [row.id, row.hash, row.prev_hash]));
      expect((await verify()).broken).toBeNull();
    }
    // The first entries stripped of their hashes, as a log "from before the chain" would look: broken at the first.
    await hub.db.system((tx) => tx.query('update audit_log set hash = null, prev_hash = null where id in ($1, $2)', [rows[0]!.id, rows[1]!.id]));
    expect((await verify()).broken).toMatchObject({ id: rows[0]!.id, reason: 'this entry has no hash' });
    for (const row of rows.slice(0, 2)) await hub.db.system((tx) => tx.query('update audit_log set hash = $2, prev_hash = $3 where id = $1', [row.id, row.hash, row.prev_hash]));
    expect((await verify()).broken).toBeNull();
  });

  it('a removed entry breaks the chain at the next one', async () => {
    const rows = await hub.db.system((tx) => tx.query<{ id: string }>("select id::text as id from audit_log where org_id = $1 and action = 'test.parallel' order by id", [org.orgId]));
    await hub.db.system((tx) => tx.query('delete from audit_log where id = $1', [rows[3]!.id]));
    const r = await verify();
    expect(r.broken).toMatchObject({ id: rows[4]!.id, reason: expect.stringContaining('does not follow') });
  });
});

describe('audit log page and auditors', () => {
  let org: { orgId: string; base: string; token: string };
  let owner: InstanceType<typeof hub.Browser>;
  beforeAll(async () => {
    owner = await new hub.Browser().signIn('owner@audit.test');
    org = await owner.setUp('Audit Co');
    // More members than the trial plan allows.
    await hub.db.system((tx) => tx.query("update organizations set plan = 'growth' where id = $1", [org.orgId]));
    await hub.assure(org.token);
  });

  it('owners see the full log with the chain checked, and download it with hashes', async () => {
    const page = await owner.get(`/o/${org.orgId}/audit`);
    expect(page.res.status).toBe(200);
    const t = text(page.text);
    expect(t).toMatch(/All \d+ chained entries check out/);
    expect(t).toContain('Latest hash');
    const csv = (await owner.get(`/o/${org.orgId}/audit.csv`)).text.trim().split('\n');
    expect(csv[0]).toBe('id,at,actor_type,actor_email,action,target,detail,prev_hash,hash');
    expect(csv.at(-1)).toMatch(/,[0-9a-f]{64}$/);
    const exported = JSON.parse((await owner.get(`/o/${org.orgId}/settings/export`)).text) as { auditChain: { broken: unknown; headHash: string }; auditLog: { hash: string }[] };
    expect(exported.auditChain.broken).toBeNull();
    expect(exported.auditLog.at(-1)!.hash).toBe(exported.auditChain.headHash);
  });

  it('an auditor reads everything, sees the audit log, changes nothing, and gets no emails by default', async () => {
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    expect((await owner.post(`/o/${org.orgId}/settings/members`, { email: 'ext@auditor.test', role: 'auditor', access_until: until })).res.status).toBe(303);
    const [m] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ alerts: boolean; digest: boolean; access_until: Date }>("select m.alerts, m.digest, m.access_until from memberships m join users u on u.id = m.user_id where u.email = 'ext@auditor.test'"));
    expect(m).toMatchObject({ alerts: false, digest: false });
    expect(new Date(m!.access_until).toISOString()).toBe(`${until}T23:59:59.000Z`);
    const a = await new hub.Browser().signIn('ext@auditor.test');
    for (const path of [org.base, `${org.base}/close`, `${org.base}/discrepancies`, `/o/${org.orgId}/audit`, `/o/${org.orgId}/audit.csv`]) {
      expect((await a.get(path)).res.status, path).toBe(200);
    }
    const p = periodOf((await a.get(`${org.base}/close`)).text);
    expect((await a.post(`${org.base}/close/sign-off`, { period: p, note: 'x' })).res.status).toBe(403);
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies limit 1'));
    expect((await a.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'acknowledged', note: '' })).res.status).toBe(403);
    expect((await a.post(`${org.base}/discrepancies/${d!.id}/comments`, { body: 'x' })).res.status).toBe(403);
    expect((await a.post(`/o/${org.orgId}/settings/members`, { email: 'x@y.test', role: 'member' })).res.status).toBe(403);
    // Findings are assigned to people who can work on them.
    const [au] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ user_id: string }>("select m.user_id from memberships m join users u on u.id = m.user_id where u.email = 'ext@auditor.test'"));
    expect((await owner.post(`${org.base}/discrepancies/${d!.id}/assign`, { assignee: au!.user_id })).res.status).toBe(400);
  });

  it('members and viewers cannot open the full audit log', async () => {
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'm@audit.test', role: 'member' });
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'v@audit.test', role: 'viewer' });
    for (const who of ['m@audit.test', 'v@audit.test']) {
      const b = await new hub.Browser().signIn(who);
      expect((await b.get(`/o/${org.orgId}/audit`)).res.status, who).toBe(403);
      expect((await b.get(`/o/${org.orgId}/audit.csv`)).res.status, who).toBe(403);
    }
  });

  it('auditor access ends on its date', async () => {
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'gone@auditor.test', role: 'auditor' });
    const a = await new hub.Browser().signIn('gone@auditor.test');
    expect((await a.get(org.base)).res.status).toBe(200);
    await hub.db.system((tx) => tx.query("update memberships set access_until = now() - interval '1 minute' where user_id = (select id from users where email = 'gone@auditor.test')"));
    expect((await a.get(org.base)).res.status).toBe(404);
    expect((await a.get(`/o/${org.orgId}/audit`)).res.status).toBe(404);
  });

  it('an end date must be in the future, and only auditors have one', async () => {
    expect((await owner.post(`/o/${org.orgId}/settings/members`, { email: 'past@auditor.test', role: 'auditor', access_until: '2020-01-01' })).res.status).toBe(400);
    expect((await owner.post(`/o/${org.orgId}/settings/members`, { email: 'bad@auditor.test', role: 'auditor', access_until: 'soon' })).res.status).toBe(400);
    const future = new Date(Date.now() + 86_400_000 * 5).toISOString().slice(0, 10);
    expect((await owner.post(`/o/${org.orgId}/settings/members`, { email: 'mem@dated.test', role: 'member', access_until: future })).res.status).toBe(400);
  });
});

describe('audit chain checkpoints and the streamed CSV', () => {
  it('a page view checks from the last checkpoint; a full check finds what that skips; the CSV has every entry', async () => {
    const owner = await new hub.Browser().signIn('owner@checkpoint.test');
    const org = await owner.setUp('Checkpoint Co');
    await hub.assure(org.token);
    // First view: no checkpoint yet, so a check from the start, which records one.
    expect(text((await owner.get(`/o/${org.orgId}/audit`)).text)).toMatch(/All \d+ chained entries check out/);
    const cps = () => hub.db.tenant(org.orgId, (tx) => tx.query<{ last_id: string; entries: number }>('select last_id::text as last_id, entries from audit_checkpoints order by id'));
    const [cp] = await cps();
    expect(cp).toBeDefined();
    await hub.assure(org.token, ['--fail-on', 'never']);
    const page = text((await owner.get(`/o/${org.orgId}/audit`)).text);
    expect(page).toContain('The whole chain was last checked from its first entry');
    const total = (await hub.db.tenant(org.orgId, (tx) => tx.query('select 1 from audit_log'))).length;
    expect(page).toContain(`All ${total} chained entries check out`);
    expect(await cps()).toHaveLength(1);
    // A change before the checkpoint: a page view, which starts after it, does not see it; the full check does.
    const [early] = await hub.db.system((tx) => tx.query<{ id: string; detail: unknown }>('select id::text as id, detail from audit_log where org_id = $1 order by id limit 1 offset 1', [org.orgId]));
    await hub.db.system((tx) => tx.query("update audit_log set detail = '{\"x\": 1}' where id = $1", [early!.id]));
    expect(text((await owner.get(`/o/${org.orgId}/audit`)).text)).toMatch(/chained entries check out/);
    expect(text((await owner.get(`/o/${org.orgId}/audit?full=1`)).text)).toContain(`The hash chain breaks at entry ${early!.id}`);
    // A change to the checkpoint's own entry: the page view falls back to the start, and finds it.
    await hub.db.system((tx) => tx.query('update audit_log set detail = $2 where id = $1', [early!.id, JSON.stringify(early!.detail)]));
    await hub.db.system((tx) => tx.query("update audit_log set action = 'tampered' where id = $1", [cp!.last_id]));
    expect(text((await owner.get(`/o/${org.orgId}/audit`)).text)).toContain(`The hash chain breaks at entry ${cp!.last_id}`);
    const csv = (await owner.get(`/o/${org.orgId}/audit.csv`)).text.trim().split('\n');
    expect(csv[0]).toBe('id,at,actor_type,actor_email,action,target,detail,prev_hash,hash');
    const all = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id::text as id from audit_log order by id'));
    expect(csv.slice(1).map((l) => l.split(',')[0])).toEqual(all.map((r) => r.id));
  });
});

describe('second approval of period sign-offs', () => {
  let org: { orgId: string; base: string; token: string };
  let maker: InstanceType<typeof hub.Browser>;
  let checker: InstanceType<typeof hub.Browser>;
  let p: string;
  beforeAll(async () => {
    maker = await new hub.Browser().signIn('maker@mc.test');
    org = await maker.setUp('Maker Checker Co');
    await hub.assure(org.token);
    await maker.post(`/o/${org.orgId}/settings/members`, { email: 'checker@mc.test', role: 'member' });
    checker = await new hub.Browser().signIn('checker@mc.test');
    p = periodOf((await maker.get(`${org.base}/close`)).text);
  });

  it('is off by default; an admin turns it on, and it is audited', async () => {
    expect(text((await maker.get(`/o/${org.orgId}/settings/rules`)).text)).toContain('Require a second approval');
    expect((await checker.post(`/o/${org.orgId}/settings/second-approval`, { on: '1' })).res.status).toBe(403);
    expect((await maker.post(`/o/${org.orgId}/settings/second-approval`, { on: '1' })).res.status).toBe(303);
    expect(text((await maker.get(`/o/${org.orgId}/settings/rules`)).text)).toContain('A second person must approve each period sign-off');
    const log = await hub.db.tenant(org.orgId, (tx) => tx.query("select detail from audit_log where action = 'organization.second_approval_changed'"));
    expect(log).toHaveLength(1);
  });

  it('the preparer cannot approve their own sign-off; a different member can, on the same numbers', async () => {
    expect((await maker.post(`${org.base}/close/sign-off`, { period: p, note: 'Billing the two by hand; FIN-7' })).res.status).toBe(303);
    const mine = text((await maker.get(`${org.base}/close`)).text);
    expect(mine).toContain('Waiting for a second approval');
    expect(mine).toContain('You prepared this sign-off, so a different member approves it');
    const [so] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; kind: string }>('select id, kind from period_signoffs'));
    expect(so!.kind).toBe('prepared');
    const self = await maker.post(`${org.base}/close/approve`, { period: p, signoff: so!.id, note: '' });
    expect(self.res.status).toBe(400);
    expect(text(self.text)).toContain('A second person must approve: you prepared this sign-off');
    expect(text((await checker.get(`${org.base}/close`)).text)).toContain('Approve the sign-off');
    expect((await checker.post(`${org.base}/close/approve`, { period: p, signoff: so!.id, note: 'Checked against the invoices' })).res.status).toBe(303);
    const t = text((await maker.get(`${org.base}/close`)).text);
    expect(t).toMatch(/Approved .* by checker@mc\.test ; prepared .* by maker@mc\.test \. Note: “Checked against the invoices”/);
    const actions = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where action like 'period.%' order by id"))).map((r) => r.action);
    expect(actions).toEqual(['period.sign_off_prepared', 'period.sign_off_approved']);
  });

  it('refuses to approve when the numbers moved after preparing, or a sign-off that is not the latest', async () => {
    await maker.post(`${org.base}/close/sign-off`, { period: p, note: 'Again' });
    const [prepared] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from period_signoffs where kind = 'prepared' order by signed_at desc limit 1"));
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    await maker.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'recovered', resolution: 'usage_corrected', note: '' });
    // With a second approval required the recovery is only proposed; the numbers move once the checker approves it.
    expect((await checker.post(`${org.base}/discrepancies/${d!.id}/approve`, { note: '' })).res.status).toBe(303);
    const moved = await checker.post(`${org.base}/close/approve`, { period: p, signoff: prepared!.id, note: '' });
    expect(moved.res.status).toBe(400);
    expect(text(moved.text)).toContain('The numbers changed after this sign-off was prepared');
    const [old] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from period_signoffs where kind = 'approved'"));
    const stale = await checker.post(`${org.base}/close/approve`, { period: p, signoff: old!.id, note: '' });
    expect(text(stale.text)).toContain('There is no sign-off waiting for approval');
    expect(text((await checker.get(`${org.base}/close`)).text)).toContain('Changed since it was prepared');
  });
});

describe('second approval of decisions on findings', () => {
  let org: { orgId: string; base: string; token: string };
  let maker: InstanceType<typeof hub.Browser>;
  let checker: InstanceType<typeof hub.Browser>;
  let viewer: InstanceType<typeof hub.Browser>;
  const finding = (cause: string) => hub.db.tenant(org.orgId, async (tx) => (await tx.query<{
    id: string; status: string; resolution: string | null; impact_minor: string; recovered_minor: string | null; recovered_ref: string | null; status_note: string | null;
    pending: Record<string, unknown> | null; status_by: string | null; approved_by: string | null; approved_at: Date | null;
  }>('select * from discrepancies where cause = $1 order by id limit 1', [cause]))[0]!);
  const actions = async (id: string) => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string }>('select action from audit_log where target = $1 order by id', [id]))).map((r) => r.action);
  const userId = async (email: string) => (await hub.db.system((tx) => tx.query<{ id: string }>('select id from users where email = $1', [email])))[0]!.id;

  beforeAll(async () => {
    maker = await new hub.Browser().signIn('maker@dec.test');
    org = await maker.setUp('Decision Co');
    await hub.assure(org.token);
    await maker.post(`/o/${org.orgId}/settings/members`, { email: 'checker@dec.test', role: 'member' });
    await maker.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@dec.test', role: 'viewer' });
    checker = await new hub.Browser().signIn('checker@dec.test');
    viewer = await new hub.Browser().signIn('viewer@dec.test');
  });

  it('without the setting, a recovery applies at once, as before', async () => {
    const d = await finding('never_sent');
    expect((await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'acknowledged', note: '' })).res.status).toBe(303);
    expect((await finding('never_sent')).status).toBe('acknowledged');
    expect((await maker.post(`/o/${org.orgId}/settings/second-approval`, { on: '1' })).res.status).toBe(303);
    expect(text((await maker.get(`/o/${org.orgId}/settings/rules`)).text)).toContain('each decision that settles an issue with an amount');
  });

  it('a recovery is proposed, not applied: status, numbers and the CLI statuses stay as they were', async () => {
    const d = await finding('never_sent');
    const before = (await hub.db.tenant(org.orgId, (tx) => tx.query('select status, resolution, recovered_minor from discrepancies order by id')));
    expect((await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'ii_1QxDEC', recovered: '0.50', note: 'Billed on the Feb invoice' })).res.status).toBe(303);
    const after = await finding('never_sent');
    expect(after).toMatchObject({ status: 'acknowledged', resolution: null, recovered_minor: null });
    expect(after.pending).toMatchObject({ status: 'resolved', resolution: 'invoiced', reference: 'ii_1QxDEC', recovered_minor: '50', note: 'Billed on the Feb invoice', impact_minor: String(after.impact_minor) });
    expect(await hub.db.tenant(org.orgId, (tx) => tx.query('select status, resolution, recovered_minor from discrepancies order by id'))).toEqual(before);
    expect(await actions(d.id)).toEqual(['discrepancy.status_changed', 'discrepancy.decision_proposed']);
    const page = text((await maker.get(`${org.base}/discrepancies/${d.id}`)).text);
    expect(page).toContain('Waiting for a second approval');
    expect(page).toContain('maker@dec.test proposed Recovered (Billed after all');
    expect(page).toContain('document ii_1QxDEC');
    expect(page).toContain('You proposed this, so a different member approves it');
    expect(page).not.toContain('>Approve<');
    const listed = (await (await hub.api(org.token, '/api/v1/discrepancies')).json()) as { data: { id: string; awaitingApproval: string | null; workflow: string }[] };
    const row = listed.data.find((r) => r.id === d.id)!;
    expect(row).toMatchObject({ awaitingApproval: 'recovered', workflow: 'acknowledged' });
  });

  it('the proposer cannot approve; a viewer cannot either; a different member can, and it applies as proposed', async () => {
    const d = await finding('never_sent');
    const self = await maker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' });
    expect(self.res.status).toBe(400);
    expect(text(self.text)).toContain('A second person must approve: you proposed this decision');
    expect((await viewer.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' })).res.status).toBe(403);
    expect(text((await checker.get(`${org.base}/discrepancies/${d.id}`)).text)).toContain('Approve');
    expect(text((await checker.get(org.base)).text)).toContain('1 decision is waiting for a second approval');
    expect((await checker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: 'Saw ii_1QxDEC in Stripe' })).res.status).toBe(303);
    const done = await finding('never_sent');
    expect(Number(done.recovered_minor)).toBe(50);
    expect(done).toMatchObject({ status: 'resolved', resolution: 'invoiced', recovered_ref: 'ii_1QxDEC', status_note: 'Billed on the Feb invoice', pending: null });
    expect(done.status_by).toBe(await userId('maker@dec.test'));
    expect(done.approved_by).toBe(await userId('checker@dec.test'));
    expect(text((await maker.get(`${org.base}/discrepancies/${d.id}`)).text)).toMatch(/Set to Recovered .* by maker@dec\.test , approved .* by checker@dec\.test \./);
    const [entry] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ detail: Record<string, unknown> }>("select detail from audit_log where action = 'discrepancy.decision_approved'"));
    expect(entry!.detail).toMatchObject({ workflow: 'recovered', resolution: 'invoiced', note: 'Saw ii_1QxDEC in Stripe' });
    const again = await checker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' });
    expect(again.res.status).toBe(409);
  });

  it('a write-off can be rejected, or withdrawn by the one who proposed it', async () => {
    const d = await finding('retry_new_identifier');
    expect((await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'accepted_risk', note: 'Too small to chase' })).res.status).toBe(303);
    expect((await finding('retry_new_identifier')).pending).toMatchObject({ status: 'resolved', resolution: 'written_off' });
    expect((await checker.post(`${org.base}/discrepancies/${d.id}/reject`, { note: 'Bill it' })).res.status).toBe(303);
    expect(await finding('retry_new_identifier')).toMatchObject({ pending: null, status: d.status, resolution: null });
    await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'false_positive', note: '' });
    expect((await maker.post(`${org.base}/discrepancies/${d.id}/reject`, { note: '' })).res.status).toBe(303);
    expect((await finding('retry_new_identifier')).pending).toBeNull();
    expect((await actions(d.id)).slice(-4)).toEqual(['discrepancy.decision_proposed', 'discrepancy.decision_rejected', 'discrepancy.decision_proposed', 'discrepancy.decision_withdrawn']);
  });

  it('refuses an approval when the amount changed after the proposal', async () => {
    const d = await finding('retry_new_identifier');
    await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'accepted_risk', note: '' });
    await hub.db.system((tx) => tx.query('update discrepancies set impact_minor = impact_minor + 1 where id = $1', [d.id]));
    const r = await checker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' });
    expect(r.res.status).toBe(409);
    expect(text(r.text)).toContain('The amount of this issue changed after the decision was proposed');
    expect((await finding('retry_new_identifier')).status).toBe(d.status);
    await hub.db.system((tx) => tx.query('update discrepancies set impact_minor = impact_minor - 1 where id = $1', [d.id]));
    await maker.post(`${org.base}/discrepancies/${d.id}/reject`, { note: '' });
  });

  it('a change that does not settle applies at once and drops a waiting proposal', async () => {
    const d = await finding('retry_new_identifier');
    await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'accepted_risk', note: '' });
    expect((await checker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'investigating', note: 'Looking first' })).res.status).toBe(303);
    expect(await finding('retry_new_identifier')).toMatchObject({ status: 'investigating', pending: null, approved_by: null });
    const [e] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ detail: Record<string, unknown> }>("select detail from audit_log where target = $1 order by id desc limit 1", [d.id]));
    expect(e!.detail).toMatchObject({ dropped_proposal: true });
  });

  it('bulk: findings with an amount are proposed, the rest apply; the list filters and the close page count them', async () => {
    const open = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; impact_minor: string | null }>("select id, impact_minor from discrepancies where status in ('open', 'acknowledged', 'investigating', 'correction_prepared') and still_detected order by id"));
    expect(open.length).toBeGreaterThan(1);
    // One finding without an amount, so both paths run.
    await hub.db.system((tx) => tx.query('update discrepancies set impact_minor = null where id = $1', [open[0]!.id]));
    const [project] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const makerId = await userId('maker@dec.test');
    const n = await hub.db.tenant(org.orgId, (tx) => bulkSetStatus(tx, org.orgId, project!.id, makerId, { ids: open.map((o) => o.id) }, { status: 'accepted_risk', note: 'Quarter-end clean-up' }));
    expect(n).toEqual({ applied: 1, proposed: open.length - 1 });
    const rows = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; status: string; pending: unknown }>('select id, status, pending from discrepancies where id = any($1::text[]) order by id', [open.map((o) => o.id)]));
    expect(rows.find((r) => r.id === open[0]!.id)).toMatchObject({ status: 'resolved', pending: null });
    expect(rows.filter((r) => r.pending !== null)).toHaveLength(open.length - 1);
    const list = text((await checker.get(`${org.base}/discrepancies?pending=1`)).text);
    expect(list).toContain('Accepted risk: waiting for approval');
    expect(list).not.toContain('Open issues by cause');
    const close = text((await checker.get(`${org.base}/close`)).text);
    expect(close).toMatch(/\d+ decisions? on (an issue|issues) in this period (is|are) waiting for a second approval/);
    const audited = await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string; detail: { count: number } }>("select action, detail from audit_log where action like 'discrepancy.bulk_%' order by id"));
    expect(audited.map((a) => [a.action, a.detail.count])).toEqual([['discrepancy.bulk_status_changed', 1], ['discrepancy.bulk_decision_proposed', open.length - 1]]);
  });
});

// The CLI carries statuses over from its previous report (--previous). On a finding the hub has not seen, a decision
// that settles it used to apply on upload, with the upload token alone: no second person, even where one is required.
describe('a proposed decision met by several answers at once', () => {
  it('is decided once: one approval or one withdrawal, never both, and the money is recorded once', async () => {
    const maker = await new hub.Browser().signIn('maker@race.test');
    const org = await maker.setUp('Race Co');
    await hub.assure(org.token);
    await maker.post(`/o/${org.orgId}/settings/members`, { email: 'checker@race.test', role: 'member' });
    const checker = await new hub.Browser().signIn('checker@race.test');
    expect((await maker.post(`/o/${org.orgId}/settings/second-approval`, { on: '1' })).res.status).toBe(303);
    const one = async () => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; status: string; resolution: string | null; recovered_minor: string | null; pending: unknown; impact_minor: string }>(
      "select id, status, resolution, recovered_minor::text, pending, impact_minor::text from discrepancies where cause = 'never_sent' order by id limit 1")))[0]!;
    const d = await one();
    for (let round = 0; round < 3; round++) {
      await hub.db.system((tx) => tx.query("update discrepancies set status = 'open', resolution = null, recovered_minor = null, recovered_ref = null, pending = null, pending_by = null, pending_at = null, approved_by = null, approved_at = null where id = $1 and org_id = $2", [d.id, org.orgId]));
      expect((await maker.post(`${org.base}/discrepancies/${d.id}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'ii_1QxRACE', recovered: '0.50', note: 'n' })).res.status).toBe(303);
      const mark = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select max(id)::text as id from audit_log')))[0]!.id;
      const answers = await Promise.all([
        checker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' }), checker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' }),
        maker.post(`${org.base}/discrepancies/${d.id}/reject`, { note: '' }), checker.post(`${org.base}/discrepancies/${d.id}/reject`, { note: '' }),
        maker.post(`${org.base}/discrepancies/${d.id}/approve`, { note: '' }),
      ]);
      const decided = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where target = $1 and id > $2::bigint and action like 'discrepancy.decision_%' order by id", [d.id, mark]))).map((r) => r.action);
      expect(decided, `round ${round}`).toHaveLength(1);
      expect(answers.filter((a) => a.res.status === 303), `round ${round}`).toHaveLength(1);
      // The proposer's own approval is never the one that went through.
      expect(answers[4]!.res.status).not.toBe(303);
      const after = await one();
      expect(after.pending).toBeNull();
      if (decided[0] === 'discrepancy.decision_approved') expect(after).toMatchObject({ status: 'resolved', resolution: 'invoiced', recovered_minor: '50' });
      else expect(after).toMatchObject({ status: 'open', resolution: null, recovered_minor: null });
    }
  }, 60_000);
});

describe('decisions an uploaded report carries', () => {
  type Row = { id: string; status: string; resolution: string | null; recovered_minor: string | null; recovered_ref: string | null; status_note: string | null; pending: Record<string, unknown> | null; impact_minor: string; approved_by: string | null };
  const rows = async (orgId: string) => new Map((await hub.db.tenant(orgId, (tx) => tx.query<Row>('select id, status, resolution, recovered_minor, recovered_ref, status_note, pending, impact_minor, approved_by from discrepancies'))).map((r) => [r.id, r]));
  const carriedLog = async (orgId: string) => (await hub.db.tenant(orgId, (tx) => tx.query<{ detail: Record<string, unknown>; actor_type: string }>("select detail, actor_type from audit_log where action = 'report.decisions_carried'")));
  const upload = (token: string, body: unknown) => hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  let report: AssuranceReport;
  let ids: { billed: string; ignored: string; noDocument: string; working: string };

  beforeAll(async () => {
    let out = '';
    await main(['assure', '-c', join(EX, 'kirbege.yml'), '--json', '--fail-on', 'never'], { stdout: (x) => { out += x; }, stderr: () => undefined, color: false });
    report = JSON.parse(out) as AssuranceReport;
    const withAmount = report.discrepancies.filter((d) => d.impact.amountMinor);
    expect(withAmount.length).toBeGreaterThanOrEqual(3);
    const [a, b, c] = withAmount as [typeof withAmount[number], typeof withAmount[number], typeof withAmount[number]];
    const d = report.discrepancies.find((x) => ![a.id, b.id, c.id].includes(x.id))!;
    ids = { billed: a.id, ignored: b.id, noDocument: c.id, working: d.id };
    Object.assign(a, { status: 'resolved', note: 'Billed on the February invoice', resolution: { kind: 'invoiced', recoveredMinor: 1234, reference: 'in_1QxFEB' } });
    Object.assign(b, { status: 'ignored', note: 'Agreed with the customer' });
    Object.assign(c, { status: 'resolved', resolution: { kind: 'credited' } });
    Object.assign(d, { status: 'investigating' });
  });

  it('without a second approval required, they apply as before, and the audit log says which', async () => {
    const owner = await new hub.Browser().signIn('owner@carried-off.test');
    const org = await owner.setUp('Carried Off Co');
    const res = await upload(org.token, report);
    expect(res.status).toBe(201);
    expect((await res.json()) as { awaitingApproval: number }).toMatchObject({ awaitingApproval: 0 });
    const r = await rows(org.orgId);
    expect(r.get(ids.billed)).toMatchObject({ status: 'resolved', resolution: 'invoiced', recovered_ref: 'in_1QxFEB', pending: null });
    expect(Number(r.get(ids.billed)!.recovered_minor)).toBe(1234);
    expect(r.get(ids.ignored)).toMatchObject({ status: 'ignored', pending: null });
    expect(r.get(ids.noDocument)).toMatchObject({ status: 'resolved', resolution: 'credited', recovered_ref: null, pending: null });
    expect(r.get(ids.working)).toMatchObject({ status: 'investigating', pending: null });
    const [entry] = await carriedLog(org.orgId);
    expect(entry).toMatchObject({ actor_type: 'token', detail: { second_approval: false, applied: { count: 3, ids: expect.arrayContaining([ids.billed, ids.ignored, ids.noDocument]) } } });
    expect(entry!.detail).not.toHaveProperty('proposed');
  });

  it('with a second approval required, they arrive open and proposed; nothing counts as recovered until a member approves', async () => {
    const owner = await new hub.Browser().signIn('owner@carried-on.test');
    const org = await owner.setUp('Carried On Co');
    expect((await owner.post(`/o/${org.orgId}/settings/second-approval`, { on: '1' })).res.status).toBe(303);
    const res = await upload(org.token, report);
    expect(res.status).toBe(201);
    expect((await res.json()) as { awaitingApproval: number }).toMatchObject({ awaitingApproval: 2 });
    let r = await rows(org.orgId);
    const billed = r.get(ids.billed)!;
    expect(billed).toMatchObject({ status: 'open', resolution: null, recovered_minor: null, recovered_ref: null, status_note: null, approved_by: null });
    expect(billed.pending).toEqual({ status: 'resolved', resolution: 'invoiced', note: 'Billed on the February invoice', reference: 'in_1QxFEB', recovered_minor: '1234', impact_minor: String(billed.impact_minor), source: 'upload' });
    expect(r.get(ids.ignored)).toMatchObject({ status: 'open', pending: { status: 'ignored', resolution: null, note: 'Agreed with the customer', source: 'upload' } });
    // The dashboard would refuse "credited" without its credit note, so this one is not proposed: it arrives open, saying why.
    expect(r.get(ids.noDocument)).toMatchObject({ status: 'open', resolution: null, pending: null, status_note: expect.stringMatching(/^The uploaded report marked this resolved \(credited\), which needs a second approval here and cannot be proposed as it is: Enter the credit note/) });
    // A status that settles nothing still applies.
    expect(r.get(ids.working)).toMatchObject({ status: 'investigating', pending: null });
    const [entry] = await carriedLog(org.orgId);
    expect(entry!.detail).toMatchObject({ second_approval: true, proposed: { count: 2 }, refused: { count: 1, ids: [ids.noDocument] } });
    expect(entry!.detail).not.toHaveProperty('applied');
    // Open and unrecovered everywhere: the read API, and the page that names who proposed it.
    const listed = (await (await hub.api(org.token, '/api/v1/discrepancies')).json()) as { data: { id: string; awaitingApproval: string | null; workflow: string; recoveredMinor: number | null }[] };
    expect(listed.data.find((x) => x.id === ids.billed)).toMatchObject({ workflow: 'new', awaitingApproval: 'recovered', recoveredMinor: null });
    const page = text((await owner.get(`${org.base}/discrepancies/${ids.billed}`)).text);
    expect(page).toContain('An uploaded report proposed Recovered (Billed after all');
    expect(page).toContain('document in_1QxFEB');
    // Any member is the second party to an upload: approving applies it as proposed.
    expect((await owner.post(`${org.base}/discrepancies/${ids.billed}/approve`, { note: 'Saw in_1QxFEB in Stripe' })).res.status).toBe(303);
    r = await rows(org.orgId);
    expect(r.get(ids.billed)).toMatchObject({ status: 'resolved', resolution: 'invoiced', recovered_ref: 'in_1QxFEB', status_note: 'Billed on the February invoice', pending: null, approved_by: expect.any(String) });
    expect(Number(r.get(ids.billed)!.recovered_minor)).toBe(1234);
    // Rejecting leaves the finding open.
    expect((await owner.post(`${org.base}/discrepancies/${ids.ignored}/reject`, { note: 'Not agreed' })).res.status).toBe(303);
    expect((await rows(org.orgId)).get(ids.ignored)).toMatchObject({ status: 'open', pending: null });
  });
});
