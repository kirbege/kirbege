/**
 * Evidence packs kept in the hub (migration 021): sent only with --upload-evidence, checked against their hashes,
 * never changed, read with an audit entry, and shown on the customer and finding pages.
 */
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');

describe('evidence packs in the hub', () => {
  let owner: InstanceType<typeof hub.Browser>;
  let org: { orgId: string; base: string; token: string };
  let dir: string;
  let runId: string;
  /** The packs of the latest run that has any. */
  const packs = () => hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; customer: string; events_sha256: string; run_id: string }>(
    `select id, customer, events_sha256, run_id from evidence_packs where run_id = (select run_id from evidence_packs order by uploaded_at desc limit 1) order by customer`));
  const allPacks = async () => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ n: number }>('select count(*)::int as n from evidence_packs')))[0]!.n;
  const post = (path: string, body: unknown) => hub.app.request(`http://hub.test${path}`, { method: 'POST', headers: { Authorization: `Bearer ${org.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  beforeAll(async () => {
    owner = await new hub.Browser().signIn('owner@evidence.test');
    org = await owner.setUp('Evidence Co');
  });

  it('an upload without --upload-evidence sends no pack, even with --evidence', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mt-evidence-'));
    const r = await hub.assure(org.token, ['--evidence', dir]);
    expect(r.err).toContain('Evidence packs written to');
    expect(r.err).not.toContain('stored in the hub');
    expect(await packs()).toEqual([]);
  });

  it('--upload-evidence needs --evidence', async () => {
    const r = await hub.assure(org.token, ['--upload-evidence']).catch((e: Error) => ({ code: -1, out: '', err: e.message }));
    expect(`${r.err}`).toContain('--upload-evidence needs --upload and --evidence');
  });

  it('with --upload-evidence, every pack the run wrote is stored, matching the files on disk', async () => {
    const r = await hub.assure(org.token, ['--evidence', dir, '--upload-evidence']);
    expect(r.err).toMatch(/Evidence packs stored in the hub: \d+ new/);
    const stored = await packs();
    const csvs = readdirSync(dir).filter((f) => f.endsWith('-events.csv'));
    expect(stored).toHaveLength(csvs.length);
    for (const p of stored) {
      const md = readFileSync(join(dir, `${p.customer}.md`), 'utf8');
      expect(md).toContain(p.events_sha256);
    }
    runId = stored[0]!.run_id;
    // Sending the same pack for the same run again keeps the first one.
    const [p] = stored;
    const body = { customer: p!.customer, markdown: readFileSync(join(dir, `${p!.customer}.md`), 'utf8'), eventsCsv: readFileSync(join(dir, `${p!.customer}-events.csv`), 'utf8'), eventsSha256: p!.events_sha256 };
    const dup = await post(`/api/v1/runs/${runId}/evidence`, body);
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ id: p!.id, duplicate: true });
    expect(await allPacks()).toBe(stored.length);
  });

  it('refuses a pack whose CSV does not match its hash, or whose summary names another hash', async () => {
    const [p] = await packs();
    const md = readFileSync(join(dir, `${p!.customer}.md`), 'utf8');
    const csv = readFileSync(join(dir, `${p!.customer}-events.csv`), 'utf8');
    const changed = await post(`/api/v1/runs/${runId}/evidence`, { customer: 'cus_new', markdown: md, eventsCsv: `${csv}x`, eventsSha256: p!.events_sha256 });
    expect(changed.status).toBe(400);
    expect(((await changed.json()) as { error: string }).error).toContain('does not match eventsSha256');
    const { createHash } = await import('node:crypto');
    const other = `${csv}\n`;
    const mismatch = await post(`/api/v1/runs/${runId}/evidence`, { customer: p!.customer, markdown: md, eventsCsv: other, eventsSha256: createHash('sha256').update(other).digest('hex') });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as { error: string }).error).toContain('not from the same pack');
  });

  it('refuses a customer not in the run, an unknown run, and another organization\'s run', async () => {
    const [p] = await packs();
    const md = readFileSync(join(dir, `${p!.customer}.md`), 'utf8');
    const csv = readFileSync(join(dir, `${p!.customer}-events.csv`), 'utf8');
    const body = { customer: 'cus_nobody', markdown: md, eventsCsv: csv, eventsSha256: p!.events_sha256 };
    expect((await post(`/api/v1/runs/${runId}/evidence`, body)).status).toBe(400);
    expect((await post('/api/v1/runs/00000000-0000-0000-0000-000000000000/evidence', { ...body, customer: p!.customer })).status).toBe(404);
    const otherOwner = await new hub.Browser().signIn('other@evidence.test');
    const other = await otherOwner.setUp('Other Co');
    const res = await hub.app.request(`http://hub.test/api/v1/runs/${runId}/evidence`, { method: 'POST', headers: { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, customer: p!.customer }) });
    expect(res.status).toBe(404);
  });

  it('refuses a pack once the organization\'s evidence storage is full for its plan', async () => {
    const [p] = await packs();
    const md = readFileSync(join(dir, `${p!.customer}.md`), 'utf8');
    const csv = readFileSync(join(dir, `${p!.customer}-events.csv`), 'utf8');
    const all = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; bytes: number }>('select id, bytes from evidence_packs'));
    // Trial plan: 100 MB. Pretend what is kept fills it.
    await hub.db.system((tx) => tx.query('update evidence_packs set bytes = $2 where id = $1', [all[0]!.id, 100 * 1024 ** 2]));
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from runs order by uploaded_at limit 1'));
    const r = await post(`/api/v1/runs/${run!.id}/evidence`, { customer: p!.customer, markdown: md, eventsCsv: csv, eventsSha256: p!.events_sha256 });
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: string }).error).toContain('Evidence storage is full: your plan keeps 100 MB');
    await hub.db.system((tx) => tx.query('update evidence_packs set bytes = $2 where id = $1', [all[0]!.id, all[0]!.bytes]));
  });

  it('the hub cannot change or delete a stored pack', async () => {
    await expect(hub.db.tenant(org.orgId, (tx) => tx.query("update evidence_packs set markdown = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(hub.db.tenant(org.orgId, (tx) => tx.query('delete from evidence_packs'))).rejects.toThrow(/permission denied/);
  });

  it('the customer and finding pages link to the pack; opening and downloading it is audited', async () => {
    const [p] = await packs();
    const customerPage = text((await owner.get(`${org.base}/customers/${encodeURIComponent(p!.customer)}`)).text);
    expect(customerPage).toContain('Evidence packs');
    expect(customerPage).toContain(p!.events_sha256);
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies where customer = $1 limit 1', [p!.customer]));
    if (d) expect(text((await owner.get(`${org.base}/discrepancies/${d.id}`)).text)).toContain('Open the evidence pack');
    const page = await owner.get(`${org.base}/evidence/${p!.id}`);
    expect(page.res.status).toBe(200);
    expect(text(page.text)).toContain('Both files match the SHA-256 hashes stored with them');
    const csv = await owner.get(`${org.base}/evidence/${p!.id}/events.csv`);
    expect(csv.res.headers.get('content-disposition')).toMatch(/attachment; filename=".+-events\.csv"/);
    expect(csv.text).toBe(readFileSync(join(dir, `${p!.customer}-events.csv`), 'utf8'));
    const md = await owner.get(`${org.base}/evidence/${p!.id}/pack.md`);
    expect(md.text).toBe(readFileSync(join(dir, `${p!.customer}.md`), 'utf8'));
    const actions = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where action like 'evidence.%' and target = $1 order by id", [p!.id]))).map((r) => r.action);
    expect(actions).toEqual(['evidence.stored', 'evidence.viewed', 'evidence.downloaded', 'evidence.downloaded']);
  });

  it('a pack changed in the database is flagged on its page', async () => {
    const [p] = await packs();
    await hub.db.system((tx) => tx.query("update evidence_packs set events_csv = events_csv || 'x' where id = $1", [p!.id]));
    expect(text((await owner.get(`${org.base}/evidence/${p!.id}`)).text)).toContain('no longer match the hashes');
  });

  it('a viewer can read packs; another organization cannot', async () => {
    const [p] = await packs();
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@evidence.test', role: 'viewer' });
    const viewer = await new hub.Browser().signIn('viewer@evidence.test');
    expect((await viewer.get(`${org.base}/evidence/${p!.id}`)).res.status).toBe(200);
    const outsider = await new hub.Browser().signIn('other@evidence.test');
    expect((await outsider.get(`${org.base}/evidence/${p!.id}`)).res.status).toBe(404);
  });
});
