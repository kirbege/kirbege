/**
 * Product safeguards from docs/legal/DEVELOPMENT_SAFETY_RULES.md, exercised through the real hub (routes, database
 * with row-level security, the CLI uploading a real report):
 *   - tenant isolation, route by route: another organization's every page, export, setting and API object is
 *     "not found", and every change to it is refused;
 *   - credentials are never returned (pages, exports, API) nor stored in plaintext, and never logged;
 *   - unhandled errors show the visitor nothing but a reference;
 *   - a person can delete their own account; retention reaches every table that names customers;
 *   - every export says when it was made, for whom, over what scope, and that it is diagnostic.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DIAGNOSTIC_NOTICE } from '@kirbege/core';
import type { Logger } from '../src/log.js';
import { createHubApp } from '../src/app.js';
import type { Db } from '../src/db.js';
import { MemoryMailer } from '../src/mail.js';
import { errorText, redactSecrets } from '../src/log.js';
import { purgeExpired } from '../src/orgs.js';
import { startHub } from './helpers.js';

const KEY = randomBytes(32);
const SLACK = 'https://hooks.slack.com/services/T0FAKE00/B0FAKE00/SlackSecretForTests';
const RK = 'rk_test_51FakeRestrictedKeyForHubTests0000000000legal';

let hub: Awaited<ReturnType<typeof startHub>>;
type B = InstanceType<typeof hub.Browser>;
let owner: B;
let outsider: B;
let A: { orgId: string; base: string; token: string };
let Bo: { orgId: string; base: string; token: string };
let runId: string;
let findingId: string;
let projectId: string;
let drillId: string;

beforeAll(async () => {
  hub = await startHub({ encryptionKey: KEY, hostedScan: true });
  owner = await new hub.Browser().signIn('owner@tenant-a.test');
  A = await owner.setUp('Tenant A');
  outsider = await new hub.Browser().signIn('owner@tenant-b.test');
  Bo = await outsider.setUp('Tenant B');
  await hub.assure(A.token);
  await hub.assure(Bo.token);
  const runs = await (await hub.api(A.token, '/api/v1/runs')).json() as { data: { id: string }[] };
  runId = runs.data[0]!.id;
  const found = await (await hub.api(A.token, '/api/v1/discrepancies')).json() as { data: { id: string }[] };
  findingId = found.data[0]!.id;
  [{ id: projectId }] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  // A reporting drill's scorecard for A.
  const drill = await hub.app.request('http://hub.test/api/v1/drills', { method: 'POST', headers: { Authorization: `Bearer ${A.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({
    schema: 1, generatedAt: '2026-02-03T10:00:00Z', periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z',
    runs: [{ scenario: 'baseline', title: 'Only tenant A drilled this', status: 'baseline', requests: 3, units: '9', customers: 1 }],
  }) });
  expect(drill.status).toBe(201);
  drillId = (await drill.json() as { id: string }).id;
  // Credentials the hub keeps for A: a Slack webhook and a hosted-scan Stripe test key.
  expect((await owner.post(`/o/${A.orgId}/settings/channels`, { name: 'Finance', url: SLACK })).res.status).toBe(303);
  expect((await owner.post(`/o/${A.orgId}/settings/projects/${projectId}/stripe-key`, { key: RK })).res.status).toBe(303);
}, 120_000);

describe('tenant isolation, route by route', () => {
  it('every page and export of another organization is not found', async () => {
    const paths = [
      `/o/${A.orgId}`, A.base, `${A.base}/reports`, `${A.base}/discrepancies`, `${A.base}/discrepancies/${findingId}`,
      `${A.base}/discrepancies.csv`, `${A.base}/charges.csv`, `${A.base}/close`, `${A.base}/close.csv?period=2026-01-01T00:00:00.000Z..2026-02-01T00:00:00.000Z`,
      `${A.base}/customers`, `${A.base}/runs`, `${A.base}/runs/${runId}`, `${A.base}/connect`, `${A.base}/drills`, `${A.base}/drills/${drillId}`,
      `/o/${A.orgId}/settings`, `/o/${A.orgId}/settings/members`, `/o/${A.orgId}/settings/access`, `/o/${A.orgId}/settings/alerts`, `/o/${A.orgId}/settings/rules`,
      `/o/${A.orgId}/settings/scan`, `/o/${A.orgId}/settings/data`, `/o/${A.orgId}/settings/export`, `/o/${A.orgId}/audit`, `/o/${A.orgId}/audit.csv`, `/o/${A.orgId}/coverage`,
    ];
    for (const path of paths) {
      const { res, text } = await outsider.get(path);
      expect(res.status, path).toBe(404);
      expect(text, path).not.toContain('Tenant A');
    }
  });

  it('every change to another organization is refused, and changes nothing', async () => {
    const before = await hub.db.system((tx) => tx.query('select status, status_note from discrepancies where org_id = $1 order by id', [A.orgId]));
    const posts: [string, Record<string, string>][] = [
      [`${A.base}/discrepancies/${findingId}/status`, { status: 'ignored', note: 'x' }],
      [`${A.base}/discrepancies/${findingId}/comments`, { body: 'x' }],
      [`${A.base}/discrepancies/${findingId}/comments/00000000-0000-4000-8000-000000000000/redact`, {}],
      [`/o/${A.orgId}/settings/transfer-ownership`, { user: 'x', confirm: 'Tenant A' }],
      [`${A.base}/discrepancies/bulk`, { id: findingId, status: 'ignored' }],
      [`${A.base}/connect/token`, { name: 'stolen' }],
      [`/o/${A.orgId}/settings/tokens`, { name: 'stolen', project: projectId }],
      [`/o/${A.orgId}/settings/members`, { email: 'owner@tenant-b.test', role: 'owner' }],
      [`/o/${A.orgId}/settings/retention`, { days: '30' }],
      [`/o/${A.orgId}/settings/projects/${projectId}/stripe-key`, { key: '' }],
      [`/o/${A.orgId}/settings/projects/${projectId}/stripe-disconnect`, {}],
      [`/o/${A.orgId}/settings/delete`, { confirm: 'Tenant A' }],
      [`/o/${A.orgId}/settings/security/passkeys/00000000-0000-4000-8000-000000000000/approve`, {}],
      [`/o/${A.orgId}/passkey-request`, {}],
      [`/o/${A.orgId}/settings/ci-rules`, { provider: 'github', repository: 'evil/repo', project: projectId }],
      [`/o/${A.orgId}/settings/ci-rules/00000000-0000-4000-8000-000000000000/delete`, {}],
    ];
    for (const [path, form] of posts) expect((await outsider.post(path, form)).res.status, path).toBe(404);
    expect(await hub.db.system((tx) => tx.query('select status, status_note from discrepancies where org_id = $1 order by id', [A.orgId]))).toEqual(before);
    expect(await hub.db.system((tx) => tx.query<{ n: number }>('select count(*)::int as n from organizations where id = $1', [A.orgId]))).toEqual([{ n: 1 }]);
    expect(await hub.db.system((tx) => tx.query<{ n: number }>("select count(*)::int as n from api_tokens where name = 'stolen'"))).toEqual([{ n: 0 }]);
  });

  it('a project token reads only its own project: another organization\'s run and finding are not found', async () => {
    expect((await hub.api(Bo.token, `/api/v1/runs/${runId}`)).status).toBe(404);
    expect((await hub.api(Bo.token, `/api/v1/drills/${drillId}`)).status).toBe(404);
    expect(await (await hub.api(Bo.token, '/api/v1/drills')).text()).not.toContain('Only tenant A drilled this');
    expect(await (await hub.api(A.token, `/api/v1/drills/${drillId}`)).text()).toContain('Only tenant A drilled this');
    // Both organizations uploaded the same example, so B has a finding with the same (deterministic) ID: B must get
    // its own, never A's. A's carries a note only A wrote.
    expect((await owner.post(`${A.base}/discrepancies/${findingId}/status`, { status: 'investigating', note: 'Only tenant A wrote this' })).res.status).toBe(303);
    const seenByB = await hub.api(Bo.token, `/api/v1/discrepancies/${findingId}`);
    expect(await seenByB.text()).not.toContain('Only tenant A wrote this');
    expect(await (await hub.api(A.token, `/api/v1/discrepancies/${findingId}`)).text()).toContain('Only tenant A wrote this');
    const listed = await (await hub.api(Bo.token, '/api/v1/runs')).json() as { data: { id: string }[] };
    expect(listed.data.map((r) => r.id)).not.toContain(runId);
  });

  it('member information of another organization is not visible, even to a buggy tenant query', async () => {
    const emails = await hub.db.tenant(Bo.orgId, (tx) => tx.query<{ email: string }>('select email from users'));
    expect(emails.map((e) => e.email)).not.toContain('owner@tenant-a.test');
  });
});

describe('credentials', () => {
  const plaintexts = [SLACK, 'SlackSecretForTests', RK];

  it('are never returned by pages, the organization export or the API', async () => {
    const bodies = [
      ...(await Promise.all(['', '/members', '/access', '/alerts', '/rules', '/scan', '/data'].map(async (s) => (await owner.get(`/o/${A.orgId}/settings${s}`)).text))),
      (await owner.get(`/o/${A.orgId}/settings/export`)).text,
      await (await hub.api(A.token, '/api/v1/runs')).text(),
      await (await hub.api(A.token, '/api/v1/discrepancies')).text(),
      await (await hub.api(A.token, `/api/v1/runs/${runId}`)).text(),
    ];
    for (const body of bodies) for (const secret of plaintexts) expect(body).not.toContain(secret);
  });

  it('are stored encrypted: no table holds one in plaintext', async () => {
    const tables = await hub.db.system((tx) => tx.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public'"));
    for (const { name } of tables) {
      const dump = JSON.stringify(await hub.db.system((tx) => tx.query(`select * from "${name}"`)));
      for (const secret of [...plaintexts, A.token, Bo.token]) expect(dump, name).not.toContain(secret);
    }
  });

  it('never reach the log or the visitor, whatever an error quotes', async () => {
    // A database that fails with an error quoting secrets and a customer's email, behind the hub's real error handler.
    const leaky = `Stripe said no to ${RK} and rt_${'R'.repeat(24)} for jane@customer.test (Bearer ${A.token})`;
    const failing: Db = { ...hub.db, system: async () => { throw new Error(leaky); } };
    const lines: string[] = [];
    const log: Logger = { info: (m, f) => lines.push(JSON.stringify({ m, ...f })), warn: (m, f) => lines.push(JSON.stringify({ m, ...f })), error: (m, f) => lines.push(JSON.stringify({ m, ...f })) };
    const app = createHubApp({ db: failing, mailer: new MemoryMailer(), log, baseUrl: 'http://hub.test', secure: false });
    const res = await app.request('http://hub.test/login', { method: 'POST', body: new URLSearchParams({ email: 'jane@customer.test' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://hub.test' } });
    const body = await res.text();
    expect(res.status).toBe(500);
    // The visitor gets a reference, never the message.
    expect(body).toMatch(/Something went wrong\. Reference: [0-9a-f-]{36}/);
    expect(lines.some((l) => l.includes('unhandled'))).toBe(true);
    for (const leaked of [RK, 'jane@customer.test', A.token, 'R'.repeat(24)]) {
      expect(body).not.toContain(leaked);
      expect(lines.join('\n')).not.toContain(leaked);
    }
  });

  it('a failure message a client uploads is stored and alerted with secrets taken out', async () => {
    const res = await hub.app.request('http://hub.test/api/v1/failures', {
      method: 'POST', headers: { Authorization: `Bearer ${A.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `StripeApiError: invalid key sk_live_${'x'.repeat(24)} rejected` }),
    });
    expect(res.status).toBe(201);
    const [row] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ message: string }>('select message from run_failures order by reported_at desc limit 1'));
    expect(row!.message).toBe('StripeApiError: invalid key [secret] rejected');
    for (const m of hub.mailer.sent) expect(m.text).not.toContain('x'.repeat(24));
  });

  it('errorText and redactSecrets take out every credential shape the hub handles', () => {
    const text = `keys sk_test_abc123 rk_live_def456 pk_live_ghi refresh rt_${'a'.repeat(20)} whsec_${'b'.repeat(20)} token kbk_${'c'.repeat(43)} session kbs_${'d'.repeat(43)} Authorization: Bearer eyJhbGciOi.payload.sig`;
    const out = redactSecrets(text);
    expect(out).not.toMatch(/abc123|def456|ghi\b|aaaa|bbbb|cccc|dddd|eyJhbGciOi/);
    expect(errorText(new Error(text))).not.toMatch(/abc123|def456|eyJhbGciOi/);
  });
});

describe('deleting your own account', () => {
  it('is refused while you are an organization\'s only owner', async () => {
    const { text } = await owner.post('/account/delete', { confirm: 'owner@tenant-a.test' });
    expect(text).toContain('You are the owner of Tenant A. Transfer ownership to another member');
    expect(await hub.db.system((tx) => tx.query<{ n: number }>("select count(*)::int as n from users where email = 'owner@tenant-a.test'"))).toEqual([{ n: 1 }]);
  });

  it('needs the email typed out', async () => {
    const member = await new hub.Browser().signIn('typo@tenant-a.test');
    const { text } = await member.post('/account/delete', { confirm: 'someone@else.test' });
    expect(text).toContain('Type your email address exactly');
  });

  it('deletes the person and everything that is theirs, keeps the organization\'s records without them, and ends their sessions', async () => {
    expect((await owner.post(`/o/${A.orgId}/settings/members`, { email: 'leaver@tenant-a.test', role: 'member' })).res.status).toBe(303);
    const leaver = await new hub.Browser().signIn('leaver@tenant-a.test');
    const [{ id: leaverId }] = await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'leaver@tenant-a.test'"));
    // Their marks on the organization's data: a comment, and an unusual-usage review (the reference migration 035 fixed).
    expect((await leaver.post(`${A.base}/discrepancies/${findingId}/comments`, { body: 'Checked with the customer.' })).res.status).toBe(303);
    await hub.db.system((tx) => tx.query(
      "insert into usage_anomalies (org_id, project_id, period_start, period_end, customer, kind, previous, current, first_run_id, reviewed_by) values ($1, $2, '2025-12-01', '2026-01-01', 'cus_x', 'stopped', '10', '0', $3, $4)",
      [A.orgId, projectId, runId, leaverId]));

    const { res } = await leaver.post('/account/delete', { confirm: 'Leaver@Tenant-A.test' });
    expect([res.status, res.headers.get('location')]).toEqual([303, '/login?deleted=1']);

    const left = async (sql: string) => (await hub.db.system((tx) => tx.query<{ n: number }>(sql, [leaverId])))[0]!.n;
    for (const table of ['users where id', 'memberships where user_id', 'sessions where user_id', 'security_events where user_id', 'known_devices where user_id']) {
      expect(await left(`select count(*)::int as n from ${table} = $1`), table).toBe(0);
    }
    expect(await hub.db.system((tx) => tx.query<{ n: number }>("select count(*)::int as n from login_tokens where email = 'leaver@tenant-a.test'"))).toEqual([{ n: 0 }]);
    // The organization keeps the comment's text and the review, without the person.
    const [comment] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ user_id: string | null; body: string }>("select user_id, body from finding_comments where body = 'Checked with the customer.'"));
    expect(comment).toEqual({ user_id: null, body: 'Checked with the customer.' });
    const [anomaly] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ reviewed_by: string | null }>("select reviewed_by from usage_anomalies where customer = 'cus_x'"));
    expect(anomaly!.reviewed_by).toBeNull();
    const [entry] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where action = 'member.account_deleted'"));
    expect(entry).toBeDefined();
    // Their old session cookie signs nobody in.
    expect((await leaver.get('/account')).res.status).toBe(303);
  });
});

describe('retention', () => {
  it('reaches failed-run messages, unusual-usage rows and drill scorecards, not only runs and findings', async () => {
    const count = async (table: string) => (await hub.db.system((tx) => tx.query<{ n: number }>(`select count(*)::int as n from ${table} where org_id = $1`, [A.orgId])))[0]!.n;
    expect(await count('run_failures')).toBeGreaterThan(0);
    expect(await count('usage_anomalies')).toBeGreaterThan(0);
    expect(await count('drill_runs')).toBeGreaterThan(0);
    await purgeExpired(hub.db, new Date(Date.now() + 401 * 86_400_000));
    expect(await count('run_failures')).toBe(0);
    expect(await count('usage_anomalies')).toBe(0);
    expect(await count('drill_runs')).toBe(0);
  });
});

describe('exports say what they are', () => {
  let fresh: { orgId: string; base: string; token: string };
  let b: B;
  beforeAll(async () => {
    b = await new hub.Browser().signIn('exports@tenant-c.test');
    fresh = await b.setUp('Tenant C');
    await hub.assure(fresh.token);
  }, 60_000);

  it('CSV exports open with when, for whom, the scope and the diagnostic notice; ?preamble=0 gives the bare table', async () => {
    for (const path of ['discrepancies.csv', 'charges.csv']) {
      const { text } = await b.get(`${fresh.base}/${path}`);
      const lines = text.split('\n');
      expect(lines[0], path).toMatch(/^# Generated by Kirbege at \d{4}-\d\d-\d\dT/);
      expect(text, path).toContain(`# Organization ${fresh.orgId}, project Production billing (production-billing)`);
      expect(text, path).toContain('# Diagnostic only: differences between records, not a determination of what any customer owes.');
      const bare = (await b.get(`${fresh.base}/${path}?preamble=0`)).text;
      expect(bare.startsWith('#'), path).toBe(false);
      expect(text.endsWith(bare), path).toBe(true);
    }
    expect((await b.get(`${fresh.base}/charges.csv`)).text).toContain('not an invoice: check each against the customer\'s contract');
  });

  it('the organization\'s JSON export carries the notice and what each confidence level means', async () => {
    const data = JSON.parse((await b.get(`/o/${fresh.orgId}/settings/export`)).text) as { notice: string; confidenceMeaning: Record<string, string>; exportedAt: string };
    expect(data.notice).toBe(DIAGNOSTIC_NOTICE);
    expect(Object.keys(data.confidenceMeaning).sort()).toEqual(['confirmed', 'investigate', 'potential']);
  });

  it('a finding\'s page asks for the evidence and the contract to be checked before anyone is billed or credited', async () => {
    const found = await (await hub.api(fresh.token, '/api/v1/discrepancies')).json() as { data: { id: string; recovery: unknown }[] };
    const withAction = found.data.find((d) => d.recovery)!;
    const { text } = await b.get(`${fresh.base}/discrepancies/${withAction.id}`);
    expect(text).toContain('Before billing or crediting anyone:');
    expect(text).toContain('Kirbege does not decide what a customer owes.');
  });
});
