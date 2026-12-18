/**
 * Tenant isolation, attacked from a normal customer's account. Two organizations hold the same kinds of data; one
 * (B) then tries to read and change the other's (A) every way it can reach: through the database role the hub's
 * requests run as, through its own pages with A's ids put in, through its API token, and through the jobs the hub
 * runs by itself.
 *
 * The database tests read the catalog, not a list kept here: a table added later is covered the day its migration
 * lands, and a table that names an organization without row-level security fails the first test.
 *
 * Runs on the in-memory Postgres by default and on a real one (a pool of connections) with HUB_TEST_DATABASE_URL,
 * as CI does. legal-safeguards.test.ts holds the route-by-route matrix of A's own addresses; this file holds the rest.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Tx } from '../src/db.js';
import { sendWeeklyDigests } from '../src/digest.js';
import { checkMissedRuns } from '../src/alerts.js';
import { Notifier } from '../src/notify.js';
import { purgeExpired } from '../src/orgs.js';
import { RATE_LIMIT_DEFAULTS, type LimitName, type RateLimits } from '../src/ratelimit.js';
import { startHub } from './helpers.js';

const BASE = 'http://hub.test';
const KEY = randomBytes(32);
const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;

let hub: Awaited<ReturnType<typeof startHub>>;
type Browser = InstanceType<typeof hub.Browser>;
interface Tenant {
  name: string; owner: Browser; ownerEmail: string; ownerId: string; orgId: string; base: string; token: string; projectId: string;
  runId: string; findingId: string; drillId: string; channelId: string; tokenId: string; ruleId: string; viewerId: string;
}
let A: Tenant;
let B: Tenant;
/** Every Slack message the hub sent: the webhook it went to and what it said. */
const slack: { url: string; body: string }[] = [];

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const sys = <T>(sql: string, params: unknown[] = []) => hub.db.system((tx) => tx.query<T>(sql, params));
/** Runs `fn` as the request role with no organization set: what a code path that forgot db.tenant() would get. */
const asAppRoleWithoutTenant = <T>(fn: (tx: Tx) => Promise<T>) => hub.db.system(async (tx) => { await tx.query('set local role hub_app'); return fn(tx); });
/** The SQLSTATE of what `p` rejects with ('' when it resolves). */
const sqlState = async (p: Promise<unknown>): Promise<string> => p.then(() => '', (e: { code?: string }) => e.code ?? String(e));
class Undo extends Error {}
/** Runs `fn` in B's (or `orgId`'s) tenant transaction and rolls it back, returning what it found. */
async function tryAs<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out!: T;
  await hub.db.tenant(orgId, async (tx) => { out = await fn(tx); throw new Undo(); }).catch((e) => { if (!(e instanceof Undo)) throw e; });
  return out;
}

/** Tables the request role (hub_app) can read or write, and the tables that carry an organization's id. */
const granted = async () => (await sys<{ t: string }>("select distinct table_name as t from information_schema.role_table_grants where grantee = 'hub_app' and table_schema = 'public' order by 1")).map((r) => r.t);
const orgTables = async () => (await sys<{ t: string }>("select c.table_name as t from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'public' and c.column_name = 'org_id' and t.table_type = 'BASE TABLE' order by 1")).map((r) => r.t);
const allTables = async () => (await sys<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1")).map((r) => r.t);

/** Everything A holds, table by table, as one digest each: equal before and after means nothing of A's changed. */
async function snapshot(orgId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of await orgTables()) {
    const [row] = await sys<{ n: string; h: string | null }>(`select count(*)::text as n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${ident(t)} x where org_id = $1`, [orgId]);
    out[t] = `${row!.n}:${row!.h}`;
  }
  const [org] = await sys<{ h: string }>('select md5(o::text) as h from organizations o where id = $1', [orgId]);
  out.organizations = org?.h ?? 'gone';
  return out;
}

async function tenant(name: string, slug: string): Promise<Tenant> {
  const ownerEmail = `owner@${slug}.test`;
  const owner = await new hub.Browser().signIn(ownerEmail);
  const { orgId, base, token } = await owner.setUp(name);
  await hub.assure(token);
  const [{ id: projectId }] = await sys<{ id: string }>('select id from projects where org_id = $1', [orgId]) as [{ id: string }];
  const [{ id: ownerId }] = await sys<{ id: string }>('select id from users where email = $1', [ownerEmail]) as [{ id: string }];
  const runId = ((await (await hub.api(token, '/api/v1/runs')).json()) as { data: { id: string }[] }).data[0]!.id;
  const findingId = ((await (await hub.api(token, '/api/v1/discrepancies')).json()) as { data: { id: string }[] }).data[0]!.id;
  const post = (path: string, body: unknown) => hub.app.request(`${BASE}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const drill = await post('/api/v1/drills', { schema: 1, generatedAt: '2026-02-03T10:00:00Z', periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z',
    runs: [{ scenario: 'baseline', title: `Only ${name} drilled this`, status: 'baseline', requests: 3, units: '9', customers: 1 }] });
  expect(drill.status).toBe(201);
  const drillId = ((await drill.json()) as { id: string }).id;
  expect((await post('/api/v1/failures', { message: `Only ${name} failed this way` })).status).toBe(201);
  const ok = async (path: string, form: Record<string, string>) => { const r = await owner.post(path, form); expect(r.res.status, `${path}: ${r.text.slice(0, 300)}`).toBe(303); };
  await ok(`/o/${orgId}/settings/channels`, { name: `${name} finance`, url: `https://hooks.slack.com/services/T0FAKE00/B0FAKE00/Secret${slug}ForTests` });
  await ok(`/o/${orgId}/settings/projects/${projectId}/stripe-key`, { key: `rk_test_51Fake${slug}RestrictedKeyForIsolation000000000` });
  await ok(`/o/${orgId}/settings/ci-rules`, { provider: 'github', repository: `${slug}/billing`, ref: 'main', project: projectId });
  await ok(`/o/${orgId}/settings/members`, { email: `viewer@${slug}.test`, role: 'viewer' });
  await ok(`${base}/discrepancies/${findingId}/comments`, { body: `Only ${name} wrote this comment` });
  await ok(`${base}/discrepancies/${findingId}/status`, { status: 'investigating', note: `Only ${name} wrote this note` });
  const one = async (sql: string) => (await sys<{ id: string }>(sql, [orgId]))[0]!.id;
  return {
    name, owner, ownerEmail, ownerId, orgId, base, token, projectId, runId, findingId, drillId,
    channelId: await one('select id from notification_channels where org_id = $1'),
    tokenId: await one('select id from api_tokens where org_id = $1'),
    ruleId: await one('select id from ci_trust_rules where org_id = $1'),
    viewerId: await one("select user_id as id from memberships where org_id = $1 and role = 'viewer'"),
  };
}

beforeAll(async () => {
  // One person here sends hundreds of refused requests on purpose: the limits stay on, set far above what the file
  // sends, so that what each test sees is the access check's answer and not a 429 (ratelimit.test.ts tests the limits).
  const roomy = Object.fromEntries((Object.keys(RATE_LIMIT_DEFAULTS) as LimitName[]).map((k) => [k, { max: 100_000, windowMs: RATE_LIMIT_DEFAULTS[k].windowMs }])) as RateLimits;
  hub = await startHub({
    encryptionKey: KEY, hostedScan: true, rateLimits: roomy,
    // Nothing leaves the test: Slack messages are kept here, and a scan that reached Stripe would fail loudly.
    fetch: async (url, init) => { slack.push({ url: String(url), body: String(init?.body ?? '') }); return { ok: true, status: 200, text: async () => 'ok' } as never; },
    stripeFetch: (async () => { throw new Error('this test never calls Stripe'); }) as never,
  });
  A = await tenant('Tenant Alpha', 'alpha');
  B = await tenant('Tenant Bravo', 'bravo');
}, 180_000);

describe('the database refuses, whatever the query says', () => {
  it('every table the request role can touch has row-level security with a policy; the role itself has no way around it', async () => {
    const tables = await granted();
    expect(tables).toEqual(expect.arrayContaining(['projects', 'runs', 'discrepancies', 'api_tokens', 'audit_log', 'memberships', 'organizations']));
    const rows = await sys<{ t: string; rls: boolean; policies: number }>(
      `select c.relname as t, c.relrowsecurity as rls, (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
       from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relname = any($1)`, [tables]);
    expect(rows.filter((r) => !r.rls || r.policies === 0).map((r) => r.t)).toEqual([]);
    // No policy is "permissive for everyone": each one names the organization or the person of the request.
    const policies = await sys<{ t: string; name: string; using: string | null; check: string | null }>(
      "select tablename as t, policyname as name, qual as using, with_check as check from pg_policies where schemaname = 'public'");
    for (const p of policies) expect(`${p.using ?? ''} ${p.check ?? ''}`, `${p.t}.${p.name}`).toMatch(/app\.org_id|app\.user_id/);
    // The role: cannot log in, is no superuser, does not bypass row-level security, owns nothing, and may not create.
    const [role] = await sys<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>("select rolsuper, rolbypassrls, rolcanlogin, rolcreaterole, rolcreatedb from pg_roles where rolname = 'hub_app'");
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcanlogin: false, rolcreaterole: false, rolcreatedb: false });
    expect(await sys("select 1 from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = 'hub_app'")).toEqual([]);
    // A table that names an organization is either behind row-level security or out of the request role's reach.
    const open = (await orgTables()).filter((t) => tables.includes(t) && !rows.find((r) => r.t === t)?.rls);
    expect(open).toEqual([]);
  });

  it('sessions, sign-in links, passkeys and other secrets are out of the request role\'s reach altogether', async () => {
    const tables = await granted();
    const never = ['sessions', 'login_tokens', 'auth_flows', 'passkeys', 'user_identities', 'security_events', 'known_devices', 'ci_token_uses', 'webhook_events', 'scheduled_jobs', 'schema_migrations', 'rate_limit_counters', 'rate_limit_hits'];
    const all = await allTables();
    for (const t of never.filter((n) => all.includes(n))) expect(tables, t).not.toContain(t);
    expect(never.filter((n) => all.includes(n)).length).toBeGreaterThanOrEqual(10);
    // And the database agrees, for every table without a grant, inside a tenant's own transaction.
    for (const t of all.filter((n) => !tables.includes(n))) {
      expect(await sqlState(tryAs(B.orgId, (tx) => tx.query(`select 1 from ${ident(t)} limit 1`))), t).toBe('42501');
    }
  });

  it('one organization reads none of another\'s rows, in any table, and all of its own', async () => {
    const tables = await orgTables();
    const reachable = await granted();
    const seeded: string[] = [];
    for (const t of tables.filter((n) => reachable.includes(n))) {
      const [{ a, b }] = await sys<{ a: number; b: number }>(`select count(*) filter (where org_id = $1)::int as a, count(*) filter (where org_id = $2)::int as b from ${ident(t)}`, [A.orgId, B.orgId]) as [{ a: number; b: number }];
      if (a > 0 && b > 0) seeded.push(t);
      const seen = await tryAs(B.orgId, async (tx) => {
        const [r] = await tx.query<{ theirs: number; all: number }>(`select count(*) filter (where org_id = $1)::int as theirs, count(*)::int as all from ${ident(t)}`, [A.orgId]);
        return r!;
      });
      expect(seen, t).toEqual({ theirs: 0, all: b });
    }
    // The comparison means something only where both hold rows: the tables a customer's data lives in must be among them.
    expect(seeded).toEqual(expect.arrayContaining(['api_tokens', 'audit_log', 'ci_trust_rules', 'discrepancies', 'drill_runs', 'finding_comments', 'memberships', 'notification_channels', 'projects', 'run_failures', 'run_findings', 'runs']));
    // Organizations and people: B sees its own organization and its own members, nobody else.
    expect(await tryAs(B.orgId, (tx) => tx.query<{ id: string }>('select id from organizations'))).toEqual([{ id: B.orgId }]);
    const people = (await tryAs(B.orgId, (tx) => tx.query<{ email: string }>('select email from users'))).map((u) => u.email).sort();
    expect(people).toEqual(['owner@bravo.test', 'viewer@bravo.test']);
  });

  it('one organization changes, deletes, takes or plants no row of another\'s', async () => {
    const before = await snapshot(A.orgId);
    const reachable = await granted();
    for (const t of (await orgTables()).filter((n) => reachable.includes(n))) {
      const q = ident(t);
      // Each statement is refused outright (no privilege, or the policy's check), or touches no row.
      const attempt = async (sql: string, params: unknown[]) => {
        const r = await tryAs(B.orgId, (tx) => tx.query(sql, params).then((rows) => ({ rows: rows.length }), (e: { code?: string }) => ({ code: e.code })));
        return r;
      };
      const update = await attempt(`update ${q} set org_id = org_id where org_id = $1 returning 1`, [A.orgId]);
      expect('code' in update ? ['42501'] : [0], `update ${t}`).toContain('code' in update ? update.code : update.rows);
      const del = await attempt(`delete from ${q} where org_id = $1 returning 1`, [A.orgId]);
      expect('code' in del ? ['42501', '23503'] : [0], `delete ${t}`).toContain('code' in del ? del.code : del.rows);
      // Handing one of its own rows to A (planting data there) fails the policy's check, where updates are allowed at all.
      const [{ n }] = await sys<{ n: number }>(`select count(*)::int as n from ${q} where org_id = $1`, [B.orgId]) as [{ n: number }];
      const give = await attempt(`update ${q} set org_id = $1 where org_id = $2 returning 1`, [A.orgId, B.orgId]);
      if (n > 0) expect('code' in give ? give.code : `moved ${give.rows}`, `give ${t}`).toMatch(/^(42501|23\d{3}|P0001)$/);
    }
    // Inserting under A's id, with every other column right, is refused by the policy.
    expect(await sqlState(tryAs(B.orgId, (tx) => tx.query('insert into projects (id, org_id, name, slug) values ($1, $2, $3, $4)', [randomUUID(), A.orgId, 'planted', 'planted'])))).toBe('42501');
    expect(await sqlState(tryAs(B.orgId, (tx) => tx.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [A.orgId, B.ownerId])))).toBe('42501');
    expect(await sqlState(tryAs(B.orgId, (tx) => tx.query('update organizations set name = $2 where id = $1 returning 1', [A.orgId, 'renamed']).then((r) => { if (r.length) throw new Error('renamed'); })))).toBe('');
    // The audit log can be added to and read, never rewritten, by anyone the request role stands for.
    expect(await sqlState(tryAs(B.orgId, (tx) => tx.query('update audit_log set action = action')))).toBe('42501');
    expect(await sqlState(tryAs(B.orgId, (tx) => tx.query('delete from audit_log')))).toBe('42501');
    expect(await snapshot(A.orgId)).toEqual(before);
  });

  it('with no organization set, the request role sees nothing and writes nothing: a forgotten db.tenant() fails closed', async () => {
    for (const t of await granted()) {
      const n = await asAppRoleWithoutTenant((tx) => tx.query(`select 1 from ${ident(t)} limit 1`));
      expect(n, t).toEqual([]);
    }
    expect(await sqlState(asAppRoleWithoutTenant((tx) => tx.query('insert into projects (id, org_id, name, slug) values ($1, $2, $3, $4)', [randomUUID(), A.orgId, 'x', 'x'])))).toBe('42501');
    expect(await asAppRoleWithoutTenant((tx) => tx.query('update projects set name = name returning 1'))).toEqual([]);
    // An organization id that is not one never reaches the database; one that names no organization finds nothing.
    for (const bad of ['', 'null', `${A.orgId}'`, `${A.orgId} or 1=1`, `${A.orgId}\n`, '*', '00000000-0000-0000-0000-00000000000g']) {
      await expect(hub.db.tenant(bad, (tx) => tx.query('select 1 from projects')), JSON.stringify(bad)).rejects.toThrow('invalid organization id');
    }
    expect(await hub.db.tenant(randomUUID(), (tx) => tx.query('select 1 from projects'))).toEqual([]);
    expect(await hub.db.tenant('00000000-0000-0000-0000-000000000000', (tx) => tx.query('select 1 from projects'))).toEqual([]);
  });

  it('an organization set for one request is gone for the next on the same connection, also after a failure', async () => {
    const setting = () => asAppRoleWithoutTenant(async (tx) => (await tx.query<{ org: string | null; usr: string | null }>("select current_setting('app.org_id', true) as org, current_setting('app.user_id', true) as usr"))[0]!);
    await hub.db.tenant(A.orgId, (tx) => tx.query('select 1 from projects'), A.ownerId);
    for (let i = 0; i < 12; i++) expect(['', null]).toContain((await setting()).org);
    await hub.db.tenant(A.orgId, async (tx) => { await tx.query('select 1 from projects'); throw new Undo(); }, A.ownerId).catch(() => undefined);
    await hub.db.tenant(A.orgId, (tx) => tx.query('select 1 from no_such_table')).catch(() => undefined);
    for (let i = 0; i < 12; i++) { const s = await setting(); expect(['', null]).toContain(s.org); expect(['', null]).toContain(s.usr); }
    // The role does not stick either: the next system transaction is the owner again, the next tenant one hub_app.
    const [who] = await sys<{ u: string }>('select current_user as u');
    expect(who!.u).not.toBe('hub_app');
    // Many requests of both organizations at once, sharing the pool: each sees its own organization only, every time.
    const mine = async (t: Tenant) => hub.db.tenant(t.orgId, async (tx) => {
      const [s] = await tx.query<{ org: string; orgs: string[]; role: string }>("select current_setting('app.org_id', true) as org, (select array_agg(distinct org_id::text) from projects) as orgs, current_user as role");
      await tx.query('select pg_sleep(0.002)');
      const [again] = await tx.query<{ orgs: string[] }>('select array_agg(distinct org_id::text) as orgs from discrepancies');
      return { org: s!.org, orgs: s!.orgs, role: s!.role, later: again!.orgs };
    });
    const results = await Promise.all(Array.from({ length: 80 }, (_, i) => (i % 2 ? mine(A) : mine(B)).then((r) => ({ r, want: i % 2 ? A.orgId : B.orgId }))));
    for (const { r, want } of results) expect(r).toEqual({ org: want, orgs: [want], role: 'hub_app', later: [want] });
  }, 60_000);
});

describe('another organization\'s ids, put into your own addresses', () => {
  it('pages and exports under your own project show nothing of theirs', async () => {
    const paths = [
      `${B.base}/runs/${A.runId}`, `${B.base}/drills/${A.drillId}`, `${B.base}/evidence/${A.runId}`, `${B.base}/evidence/${A.runId}/pack.md`,
      `${B.base}/customers/${encodeURIComponent('Only Tenant Alpha')}`, `/o/${B.orgId}/p/${A.projectId}`, `/o/${B.orgId}/p/${A.projectId}/discrepancies.csv`,
    ];
    for (const path of paths) {
      const { res, text } = await B.owner.get(path);
      expect([404, 400], path).toContain(res.status);
      expect(text, path).not.toContain('Tenant Alpha');
    }
    // A finding's id is the same in both (the same example, deterministic ids): B gets its own, never A's words.
    const own = await B.owner.get(`${B.base}/discrepancies/${A.findingId}`);
    expect(own.text).toContain('Only Tenant Bravo wrote this note');
    expect(own.text).not.toContain('Tenant Alpha');
    // Lists, exports and the audit log: all of B's, none of A's.
    for (const path of [`${B.base}/discrepancies`, `${B.base}/discrepancies.csv`, `${B.base}/charges.csv`, `${B.base}/runs`, `${B.base}/drills`, `${B.base}/customers`, `/o/${B.orgId}/audit`, `/o/${B.orgId}/audit.csv`,
      `/o/${B.orgId}/settings/export`, `/o/${B.orgId}/settings/members`, `/o/${B.orgId}/settings/access`, `/o/${B.orgId}/settings/alerts`, `/o/${B.orgId}/settings/scan`, `/o/${B.orgId}/coverage`]) {
      const { res, text } = await B.owner.get(path);
      expect(res.status, path).toBe(200);
      for (const theirs of ['Tenant Alpha', 'alpha.test', 'alpha/billing', A.orgId, A.projectId, A.tokenId, A.channelId, A.ruleId]) expect(text, `${path} shows ${theirs}`).not.toContain(theirs);
    }
  }, 60_000);

  it('changes under your own organization reach nothing of theirs', async () => {
    const before = await snapshot(A.orgId);
    const o = `/o/${B.orgId}`;
    const posts: [string, Record<string, string>][] = [
      [`${o}/settings/tokens`, { name: 'planted', project: A.projectId }],
      [`${o}/settings/tokens/${A.tokenId}/revoke`, {}],
      [`${o}/settings/members/${A.viewerId}`, { role: 'admin' }],
      [`${o}/settings/members/${A.viewerId}`, { remove: '1' }],
      [`${o}/settings/members/${A.ownerId}`, { remove: '1' }],
      [`${o}/settings/transfer-ownership`, { user: A.ownerId, confirm: 'Tenant Bravo' }],
      [`${o}/settings/transfer-ownership`, { user: A.viewerId, confirm: 'Tenant Bravo' }],
      [`${o}/settings/channels/${A.channelId}/rule`, { min_amount: '999999', min_confidence: 'confirmed' }],
      [`${o}/settings/channels/${A.channelId}/remove`, {}],
      [`${o}/settings/projects/${A.projectId}/materiality`, { amount: '999999' }],
      [`${o}/settings/projects/${A.projectId}/auto-accept`, { on: '1' }],
      [`${o}/settings/projects/${A.projectId}/anomaly-thresholds`, { drop_pct: '1', spike: '100' }],
      [`${o}/settings/projects/${A.projectId}/schedule`, { hours: '720' }],
      [`${o}/settings/projects/${A.projectId}/stripe-key`, { key: 'rk_test_51FakePlantedRestrictedKeyForIsolation00000000' }],
      [`${o}/settings/projects/${A.projectId}/stripe-key`, { key: '' }],
      [`${o}/settings/projects/${A.projectId}/stripe-disconnect`, {}],
      [`${o}/settings/projects/${A.projectId}/scan-schedule`, { hours: '24' }],
      [`${o}/settings/projects/${A.projectId}/scan`, {}],
      [`${o}/settings/ci-rules`, { provider: 'github', repository: 'bravo/steal', ref: 'main', project: A.projectId }],
      [`${o}/settings/ci-rules/${A.ruleId}/delete`, {}],
      [`${o}/settings/security/passkeys/${A.ownerId}/approve`, {}],
      [`/o/${A.orgId}/passkey-request`, {}],
      [`${B.base}/discrepancies/${A.findingId}/comments/${A.findingId}/redact`, {}],
    ];
    for (const [path, form] of posts) {
      const { res } = await B.owner.post(path, form);
      // Refused or not found; never a fault, and never carried out against A.
      expect([400, 403, 404, 409], `${path} ${JSON.stringify(form)} answered ${res.status}`).toContain(res.status);
    }
    // Nothing was recorded as done either: B's own audit log names none of A's ids.
    expect(await sys('select action from audit_log where org_id = $1 and (target = any($2) or detail::text ~ $3)', [B.orgId, [A.projectId, A.tokenId, A.channelId, A.ruleId, A.viewerId, A.ownerId], A.projectId])).toEqual([]);
    // Ending "a session" by an id of A's owner ends nothing of theirs.
    const [theirs] = await sys<{ id: string }>('select id from sessions where user_id = $1', [A.ownerId]);
    await B.owner.post(`/account/sessions/${theirs!.id}/end`, {});
    expect((await A.owner.get(A.base)).res.status).toBe(200);
    expect(await snapshot(A.orgId)).toEqual(before);
    expect(await sys("select 1 from api_tokens where name = 'planted'")).toEqual([]);
    expect(await sys('select 1 from memberships where org_id = $1 and user_id = any($2)', [B.orgId, [A.ownerId, A.viewerId]])).toEqual([]);
    // A is still whole and working.
    expect((await hub.api(A.token, '/api/v1/runs')).status).toBe(200);
    expect((await A.owner.get(`/o/${A.orgId}/settings/members`)).text).toContain('viewer@alpha.test');
  }, 60_000);

  it('ids that are not ids are answered as not found or refused, never as a fault', async () => {
    const o = `/o/${B.orgId}`;
    const junk = ['x', '1', "' or 1=1 --", '00000000-0000-0000-0000-00000000000g', '../../etc/passwd', '%00', `${A.projectId}x`];
    for (const id of junk.map(encodeURIComponent)) {
      const posts: [string, Record<string, string>][] = [
        [`${o}/settings/tokens/${id}/revoke`, {}], [`${o}/settings/members/${id}`, { remove: '1' }], [`${o}/settings/channels/${id}/remove`, {}],
        [`${o}/settings/channels/${id}/rule`, { min_amount: '1', min_confidence: 'confirmed' }], [`${o}/settings/projects/${id}/materiality`, { amount: '5' }],
        [`${o}/settings/projects/${id}/auto-accept`, { on: '1' }], [`${o}/settings/projects/${id}/anomaly-thresholds`, { drop_pct: '10', spike: '3' }],
        [`${o}/settings/projects/${id}/schedule`, { hours: '24' }], [`${o}/settings/projects/${id}/stripe-key`, { key: 'rk_test_51FakeJunkIdRestrictedKeyForIsolation0000000000' }],
        [`${o}/settings/projects/${id}/stripe-disconnect`, {}], [`${o}/settings/projects/${id}/scan-schedule`, { hours: '24' }], [`${o}/settings/projects/${id}/scan`, {}],
        [`${o}/settings/ci-rules/${id}/delete`, {}], [`${o}/settings/security/passkeys/${id}/approve`, {}], [`${o}/settings/tokens`, { name: 'x', project: decodeURIComponent(id) }],
        [`${o}/settings/ci-rules`, { provider: 'github', repository: 'bravo/billing', ref: 'main', project: decodeURIComponent(id) }],
        [`${o}/settings/transfer-ownership`, { user: decodeURIComponent(id), confirm: 'Tenant Bravo' }],
        [`${B.base}/discrepancies/${id}/status`, { status: 'ignored', note: 'x' }], [`${B.base}/discrepancies/${id}/comments`, { body: 'x' }],
        [`${B.base}/discrepancies/${id}/assign`, { assignee: decodeURIComponent(id) }], [`${B.base}/discrepancies/${B.findingId}/assign`, { assignee: decodeURIComponent(id) }],
        [`/account/sessions/${id}/end`, {}], [`/account/passkeys/${id}/remove`, {}],
      ];
      for (const [path, form] of posts) {
        const { res } = await B.owner.post(path, form);
        expect(res.status, `POST ${path} ${JSON.stringify(form)}`).toBeLessThan(500);
        expect(res.status, `POST ${path} ${JSON.stringify(form)}`).not.toBe(200);
      }
      for (const path of [`${B.base}/runs/${id}`, `${B.base}/drills/${id}`, `${B.base}/evidence/${id}`, `${B.base}/discrepancies/${id}`, `${o}/p/${id}`, `/o/${id}`, `/o/${id}/settings`]) {
        const { res } = await B.owner.get(path);
        expect([400, 404], `GET ${path} answered ${res.status}`).toContain(res.status);
      }
      for (const path of [`/api/v1/runs/${id}`, `/api/v1/drills/${id}`, `/api/v1/discrepancies/${id}`]) {
        expect([400, 404], `API ${path}`).toContain((await hub.api(B.token, path)).status);
      }
    }
  }, 120_000);

  it('a project token reads and writes its own project only', async () => {
    const before = await snapshot(A.orgId);
    for (const path of [`/api/v1/runs/${A.runId}`, `/api/v1/drills/${A.drillId}`]) expect((await hub.api(B.token, path)).status, path).toBe(404);
    for (const path of ['/api/v1/runs', '/api/v1/drills', '/api/v1/discrepancies', '/api/v1/exposure', '/api/v1/causes', `/api/v1/discrepancies/${A.findingId}`, '/api/v1/statuses?start=2026-01-01T00:00:00Z&end=2026-02-01T00:00:00Z']) {
      const res = await hub.api(B.token, path);
      const text = await res.text();
      expect(res.status, path).toBe(200);
      for (const theirs of ['Tenant Alpha', A.runId, A.drillId, A.projectId, A.orgId]) expect(text, `${path} shows ${theirs}`).not.toContain(theirs);
    }
    // Writing into A's run with B's token, and naming A's project or organization in the body or a header: refused or ignored.
    const send = (path: string, body: unknown, headers: Record<string, string> = {}) => hub.app.request(`${BASE}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${B.token}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    expect((await send(`/api/v1/runs/${A.runId}/evidence`, { customer: 'cus_1', markdown: '# x', eventsCsv: 'a\n', eventsSha256: '0'.repeat(64) })).status).toBeGreaterThanOrEqual(400);
    const failure = await send('/api/v1/failures', { message: 'planted by Bravo', org_id: A.orgId, orgId: A.orgId, project_id: A.projectId, projectId: A.projectId }, { 'X-Org-Id': A.orgId, 'X-Project-Id': A.projectId });
    expect(failure.status).toBe(201);
    const drill = await send('/api/v1/drills', { schema: 1, generatedAt: '2026-03-03T10:00:00Z', periodStart: '2026-02-01T00:00:00Z', periodEnd: '2026-03-01T00:00:00Z', org_id: A.orgId, project_id: A.projectId, projectId: A.projectId,
      runs: [{ scenario: 'baseline', title: 'planted by Bravo', status: 'baseline', requests: 1, units: '1', customers: 1 }] });
    expect(drill.status).toBe(201);
    expect(await sys("select 1 from run_failures where org_id = $1 and message like '%planted by Bravo%'", [A.orgId])).toEqual([]);
    expect(await sys("select 1 from drill_runs where org_id = $1 and scorecard::text like '%planted by Bravo%'", [A.orgId])).toEqual([]);
    expect(await snapshot(A.orgId)).toEqual(before);
    // A token is not a session and a session is not a token.
    expect((await hub.app.request(`${BASE}/o/${B.orgId}`, { headers: { Authorization: `Bearer ${B.token}` } })).status).toBe(303);
    expect((await hub.app.request(`${BASE}/api/v1/runs`, { headers: { Cookie: B.owner.cookie } })).status).toBe(401);
    expect((await hub.app.request(`${BASE}/api/v1/runs`, { headers: { Authorization: `Bearer ${B.owner.cookie.replace('kb_session=', '')}` } })).status).toBe(401);
  }, 60_000);
});

describe('what is written down about a credential', () => {
  it('the audit log, the organization export and the settings pages hold no token, webhook or key', async () => {
    const secrets = [B.token, B.token.slice(8), 'SecretbravoForTests', 'rk_test_51FakebravoRestrictedKeyForIsolation000000000', B.owner.cookie.replace('kb_session=', '')];
    const audit = JSON.stringify(await sys('select action, target, detail from audit_log where org_id = $1', [B.orgId]));
    expect(JSON.parse(audit).length).toBeGreaterThan(5);
    const pages = await Promise.all([`/o/${B.orgId}/audit`, `/o/${B.orgId}/audit.csv`, `/o/${B.orgId}/settings/export`, `/o/${B.orgId}/settings/access`, `/o/${B.orgId}/settings/alerts`, `/o/${B.orgId}/settings/scan`].map(async (p) => (await B.owner.get(p)).text));
    for (const secret of secrets) {
      expect(audit, 'audit log').not.toContain(secret);
      for (const text of pages) expect(text).not.toContain(secret);
    }
    // Stored only hashed or encrypted: no column of any table holds one as it is.
    for (const t of await allTables()) {
      const [{ hit }] = await sys<{ hit: boolean }>(`select coalesce(bool_or(x::text like any($1)), false) as hit from ${ident(t)} x`, [secrets.map((v) => `%${v}%`)]) as [{ hit: boolean }];
      expect(hit, t).toBe(false);
    }
  }, 60_000);
});

describe('roles inside one organization', () => {
  it('a viewer reads; changing anything, exporting the organization or seeing the audit log needs more', async () => {
    const viewer = await new hub.Browser().signIn('viewer@bravo.test');
    const member = await (async () => { expect((await B.owner.post(`/o/${B.orgId}/settings/members`, { email: 'member@bravo.test', role: 'member' })).res.status).toBe(303); return new hub.Browser().signIn('member@bravo.test'); })();
    const before = await snapshot(B.orgId);
    const o = `/o/${B.orgId}`;
    expect((await viewer.get(B.base)).res.status).toBe(200);
    const adminOnly: [string, Record<string, string>][] = [
      [`${o}/settings/tokens`, { name: 'mine', project: B.projectId }], [`${o}/settings/tokens/${B.tokenId}/revoke`, {}], [`${o}/settings/projects`, { name: 'Mine' }],
      [`${o}/settings/members`, { email: 'friend@elsewhere.test', role: 'admin' }], [`${o}/settings/members/${B.viewerId}`, { role: 'admin' }], [`${o}/settings/members/${B.ownerId}`, { remove: '1' }],
      [`${o}/settings/transfer-ownership`, { user: B.viewerId, confirm: 'Tenant Bravo' }], [`${o}/settings/channels`, { name: 'x', url: 'https://hooks.slack.com/services/T0FAKE00/B0FAKE00/SecretViewerForTests' }],
      [`${o}/settings/channels/${B.channelId}/rule`, { min_amount: '9', min_confidence: 'confirmed' }], [`${o}/settings/channels/${B.channelId}/remove`, {}], [`${o}/settings/channels/test`, {}],
      [`${o}/settings/second-approval`, { on: '1' }], [`${o}/settings/projects/${B.projectId}/materiality`, { amount: '5' }], [`${o}/settings/projects/${B.projectId}/auto-accept`, { on: '1' }],
      [`${o}/settings/projects/${B.projectId}/anomaly-thresholds`, { drop_pct: '10', spike: '3' }], [`${o}/settings/projects/${B.projectId}/schedule`, { hours: '24' }],
      [`${o}/settings/projects/${B.projectId}/stripe-key`, { key: '' }], [`${o}/settings/projects/${B.projectId}/stripe-disconnect`, {}], [`${o}/settings/projects/${B.projectId}/scan-schedule`, { hours: '24' }],
      [`${o}/settings/projects/${B.projectId}/scan`, {}], [`${o}/settings/delete`, { confirm: 'Tenant Bravo' }], [`${o}/settings/retention`, { days: '30' }],
      [`${o}/settings/ci-rules`, { provider: 'github', repository: 'bravo/other', ref: 'main', project: B.projectId }], [`${o}/settings/ci-rules/${B.ruleId}/delete`, {}],
      [`${o}/settings/security/policy`, { policy: 'any' }], [`${o}/settings/security/session`, { hours: '1' }], [`${B.base}/connect/token`, { name: 'mine' }],
      [`${B.base}/sample`, {}], [`${B.base}/sample/remove`, {}], [`${B.base}/discrepancies/${B.findingId}/comments/${B.findingId}/redact`, {}],
    ];
    for (const who of [viewer, member]) {
      for (const [path, form] of adminOnly) expect((await who.post(path, form)).res.status, `${who === viewer ? 'viewer' : 'member'} ${path}`).toBe(403);
      expect((await who.get(`${o}/settings/export`)).res.status).toBe(403);
      expect((await who.get(`${o}/audit`)).res.status).toBe(403);
      expect((await who.get(`${o}/audit.csv`)).res.status).toBe(403);
    }
    // What a member may do, a viewer may not.
    const memberOnly: [string, Record<string, string>][] = [
      [`${B.base}/discrepancies/${B.findingId}/status`, { status: 'ignored', note: 'x' }], [`${B.base}/discrepancies/${B.findingId}/comments`, { body: 'x' }],
      [`${B.base}/discrepancies/${B.findingId}/assign`, { assignee: B.viewerId }], [`${B.base}/discrepancies/bulk`, { id: B.findingId, status: 'ignored' }],
      [`${B.base}/discrepancies/${B.findingId}/approve`, {}], [`${B.base}/discrepancies/${B.findingId}/reject`, {}], [`${B.base}/close/sign-off`, { period: '2026-01-01T00:00:00.000Z/2026-02-01T00:00:00.000Z' }],
      [`${B.base}/close/approve`, { period: '2026-01-01T00:00:00.000Z/2026-02-01T00:00:00.000Z' }], [`${B.base}/anomalies/review`, { id: B.findingId, review: 'expected' }],
    ];
    for (const [path, form] of memberOnly) expect((await viewer.post(path, form)).res.status, `viewer ${path}`).toBe(403);
    expect(await snapshot(B.orgId)).toEqual(before);
    // An admin is not the owner: no export, no deletion, no transfer.
    expect((await B.owner.post(`${o}/settings/members/${B.viewerId}`, { role: 'admin' })).res.status).toBe(303);
    const admin = await new hub.Browser().signIn('viewer@bravo.test');
    expect((await admin.get(`${o}/settings/export`)).res.status).toBe(403);
    expect((await admin.post(`${o}/settings/delete`, { confirm: 'Tenant Bravo' })).res.status).toBe(403);
    expect((await admin.post(`${o}/settings/transfer-ownership`, { user: B.viewerId, confirm: 'Tenant Bravo' })).res.status).toBe(403);
    // ... and cannot make themselves, or anyone, an owner, nor demote or remove the owner.
    expect((await admin.post(`${o}/settings/members/${B.viewerId}`, { role: 'owner' })).res.status).toBe(400);
    expect((await admin.post(`${o}/settings/members`, { email: 'second-owner@bravo.test', role: 'owner' })).res.status).toBe(400);
    expect([400, 403]).toContain((await admin.post(`${o}/settings/members/${B.ownerId}`, { role: 'viewer' })).res.status);
    expect([400, 403]).toContain((await admin.post(`${o}/settings/members/${B.ownerId}`, { remove: '1' })).res.status);
    expect(await sys<{ user_id: string }>("select user_id from memberships where org_id = $1 and role = 'owner'", [B.orgId])).toEqual([{ user_id: B.ownerId }]);
  }, 120_000);
});

describe('access that has ended, and what the hub does by itself', () => {
  it('a revoked or expired token and a removed member lose access at once; a former owner is an admin and no more', async () => {
    const C = await tenant('Tenant Charlie', 'charlie');
    const o = `/o/${C.orgId}`;
    // A plan with room for the five people this test adds (the trial allows three).
    await sys("update organizations set plan = 'growth' where id = $1", [C.orgId]);
    // A second token, revoked: refused on its next call. The first, expired: the same.
    const made = await C.owner.post(`${C.base}/connect/token`, { name: 'Short lived' });
    const second = /(kbk_[0-9A-Za-z]{43})/.exec(made.text)![1]!;
    expect((await hub.api(second, '/api/v1/runs')).status).toBe(200);
    const [{ id: secondId }] = await sys<{ id: string }>("select id from api_tokens where org_id = $1 and name = 'Short lived'", [C.orgId]) as [{ id: string }];
    expect((await C.owner.post(`${o}/settings/tokens/${secondId}/revoke`, {})).res.status).toBe(303);
    expect((await hub.api(second, '/api/v1/runs')).status).toBe(401);
    const upload = await hub.app.request(`${BASE}/api/v1/failures`, { method: 'POST', headers: { Authorization: `Bearer ${second}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'after revocation' }) });
    expect(upload.status).toBe(401);
    await sys("update api_tokens set expires_at = now() - interval '1 second' where id = $1", [C.tokenId]);
    expect((await hub.api(C.token, '/api/v1/runs')).status).toBe(401);
    await sys('update api_tokens set expires_at = null where id = $1', [C.tokenId]);
    expect((await hub.api(C.token, '/api/v1/runs')).status).toBe(200);
    // A member with an open session is removed: the very next request finds no organization.
    expect((await C.owner.post(`${o}/settings/members`, { email: 'admin@charlie.test', role: 'admin' })).res.status).toBe(303);
    expect((await C.owner.post(`${o}/settings/members`, { email: 'leaver@charlie.test', role: 'member' })).res.status).toBe(303);
    const leaver = await new hub.Browser().signIn('leaver@charlie.test');
    expect((await leaver.get(C.base)).res.status).toBe(200);
    const [{ id: leaverId }] = await sys<{ id: string }>("select id from users where email = 'leaver@charlie.test'") as [{ id: string }];
    expect((await C.owner.post(`${o}/settings/members/${leaverId}`, { remove: '1' })).res.status).toBe(303);
    expect((await leaver.get(C.base)).res.status).toBe(404);
    expect((await leaver.get(`${C.base}/discrepancies.csv`)).res.status).toBe(404);
    expect((await leaver.post(`${C.base}/discrepancies/${C.findingId}/status`, { status: 'ignored', note: 'x' })).res.status).toBe(404);
    // Access that ran out (an auditor's end date in the past) is the same as none.
    expect((await C.owner.post(`${o}/settings/members`, { email: 'auditor@charlie.test', role: 'auditor' })).res.status).toBe(303);
    const auditor = await new hub.Browser().signIn('auditor@charlie.test');
    expect((await auditor.get(`${o}/audit`)).res.status).toBe(200);
    await sys("update memberships set access_until = now() - interval '1 minute' where org_id = $1 and role = 'auditor'", [C.orgId]);
    expect((await auditor.get(`${o}/audit`)).res.status).toBe(404);
    // Ownership moves: the former owner keeps their open session, now as an admin; owner-only actions are refused.
    const admin = await new hub.Browser().signIn('admin@charlie.test');
    const [{ id: adminId }] = await sys<{ id: string }>("select id from users where email = 'admin@charlie.test'") as [{ id: string }];
    expect((await admin.post(`${o}/settings/delete`, { confirm: 'Tenant Charlie' })).res.status).toBe(403);
    expect((await C.owner.post(`${o}/settings/transfer-ownership`, { user: adminId, confirm: 'Tenant Charlie' })).res.status).toBe(303);
    expect((await C.owner.get(`${o}/settings/export`)).res.status).toBe(403);
    expect((await C.owner.post(`${o}/settings/delete`, { confirm: 'Tenant Charlie' })).res.status).toBe(403);
    expect((await C.owner.post(`${o}/settings/transfer-ownership`, { user: C.ownerId, confirm: 'Tenant Charlie' })).res.status).toBe(403);
    expect((await admin.get(`${o}/settings/export`)).res.status).toBe(200);

    // The organization is deleted: no row of it is left in any table, its token and pages are gone, and the other
    // organizations are exactly as they were.
    const others = { a: await snapshot(A.orgId), b: await snapshot(B.orgId) };
    expect((await admin.post(`${o}/settings/delete`, { confirm: 'Tenant Charlie' })).res.status).toBe(303);
    for (const t of await orgTables()) expect(await sys(`select 1 from ${ident(t)} where org_id = $1 limit 1`, [C.orgId]), t).toEqual([]);
    expect(await sys('select 1 from organizations where id = $1', [C.orgId])).toEqual([]);
    expect((await hub.api(C.token, '/api/v1/runs')).status).toBe(401);
    expect((await admin.get(o)).res.status).toBe(404);
    expect((await C.owner.get(C.base)).res.status).toBe(404);
    expect(await hub.db.tenant(C.orgId, (tx) => tx.query('select 1 from projects'))).toEqual([]);
    expect({ a: await snapshot(A.orgId), b: await snapshot(B.orgId) }).toEqual(others);
  }, 120_000);

  it('the weekly digest, the missed-run alert and the daily purge treat each organization by itself', async () => {
    const now = new Date(Date.now() + 3 * 3_600_000);
    hub.mailer.sent.length = 0;
    slack.length = 0;
    // Digests: every organization that is due gets its own figures, sent to its own members.
    expect(await sendWeeklyDigests(hub.db, hub.mailer, quiet, BASE, now)).toBeGreaterThanOrEqual(2);
    const to = (domain: string) => hub.mailer.sent.filter((m) => m.to.endsWith(domain));
    expect(to('@alpha.test').length).toBeGreaterThan(0);
    expect(to('@bravo.test').length).toBeGreaterThan(0);
    for (const m of to('@alpha.test')) { expect(m.text).toContain(A.orgId); for (const theirs of ['Bravo', B.orgId, 'bravo']) expect(`${m.subject} ${m.text}`).not.toContain(theirs); }
    for (const m of to('@bravo.test')) { expect(m.text).toContain(B.orgId); for (const theirs of ['Alpha', A.orgId, 'alpha']) expect(`${m.subject} ${m.text}`).not.toContain(theirs); }
    // A's project expects a report every hour and none came for three: A hears of it, by its own Slack webhook and
    // its own members' email. B, with no schedule, hears nothing, and its webhook is never called.
    hub.mailer.sent.length = 0;
    expect((await A.owner.post(`/o/${A.orgId}/settings/projects/${A.projectId}/schedule`, { hours: '1' })).res.status).toBe(303);
    const notifier = new Notifier(hub.db, hub.mailer, quiet, KEY, async (url, init) => { slack.push({ url: String(url), body: String((init as { body?: unknown } | undefined)?.body ?? '') }); return { ok: true, status: 200, text: async () => 'ok' } as never; });
    const b = await snapshot(B.orgId);
    expect(await checkMissedRuns(hub.db, notifier, BASE, now)).toBe(1);
    expect(slack.map((s) => s.url)).toEqual(['https://hooks.slack.com/services/T0FAKE00/B0FAKE00/SecretalphaForTests']);
    expect(slack[0]!.body).toContain(A.orgId);
    expect(hub.mailer.sent.length).toBeGreaterThan(0);
    for (const m of hub.mailer.sent) { expect(m.to).toMatch(/@alpha\.test$/); expect(m.text).not.toContain(B.orgId); }
    expect(await snapshot(B.orgId)).toEqual(b);
    // Retention: A keeps 30 days, B the default. Thirty-one days on, A's runs and findings are purged, B's are not.
    expect((await A.owner.post(`/o/${A.orgId}/settings/retention`, { days: '30' })).res.status).toBe(303);
    const runs = async (t: Tenant) => (await sys<{ n: number }>('select count(*)::int as n from runs where org_id = $1', [t.orgId]))[0]!.n;
    const bRuns = await runs(B);
    expect(await runs(A)).toBeGreaterThan(0);
    await purgeExpired(hub.db, new Date(Date.now() + 31 * 86_400_000));
    expect(await runs(A)).toBe(0);
    expect(await runs(B)).toBe(bRuns);
    expect(await sys<{ n: number }>('select count(*)::int as n from discrepancies where org_id = $1', [B.orgId])).not.toEqual([{ n: 0 }]);
  }, 120_000);
});
