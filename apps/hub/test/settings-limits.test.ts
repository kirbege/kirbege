/**
 * Limits on what an administrator's session, an invitation and an address can do: settings that silence the hub
 * need a recent confirmation, invitations are limited per inviter and per address, a person owns a bounded number
 * of organizations, the organization export is one streamed document, and an address the hub cannot read is a 400.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { classifyRequest } from '../src/app.js';
import { MAX_OWNED_ORGANIZATIONS } from '../src/orgs.js';
import { RATE_LIMIT_DEFAULTS } from '../src/ratelimit.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

const one = async <T>(sql: string, params: unknown[] = []) => (await hub.db.system((tx) => tx.query<T>(sql, params)))[0]!;
const stale = () => hub.db.system((tx) => tx.query("update sessions set confirmed_at = now() - interval '11 minutes'"));
const fresh = () => hub.db.system((tx) => tx.query('update sessions set confirmed_at = now()'));

describe('settings that decide what the hub reports or alerts on', () => {
  it('need a recent confirmation: materiality, auto-accept, anomaly thresholds and the upload schedule', async () => {
    const owner = await new hub.Browser().signIn('owner@confirm-rules.test');
    const org = await owner.setUp('Confirm Rules Co');
    const { id } = await one<{ id: string }>('select id from projects where org_id = $1', [org.orgId]);
    const posts: [string, Record<string, string>][] = [
      [`projects/${id}/materiality`, { amount: '500' }],
      [`projects/${id}/auto-accept`, { on: '1' }],
      [`projects/${id}/anomaly-thresholds`, { drop: '99', spike: '100000' }],
      [`projects/${id}/schedule`, { hours: '' }],
    ];
    const before = await one<Record<string, unknown>>('select materiality_minor, auto_accept_small, expected_every_hours from projects where id = $1', [id]);
    await stale();
    for (const [path, form] of posts) {
      const r = await owner.post(`/o/${org.orgId}/settings/${path}`, form);
      expect(r.res.status, path).toBe(303);
      expect(r.res.headers.get('location'), path).toMatch(/^\/confirm\?next=/);
    }
    // Nothing changed while the session was not confirmed.
    expect(await one('select materiality_minor, auto_accept_small, expected_every_hours from projects where id = $1', [id])).toEqual(before);
    await fresh();
    for (const [path, form] of posts) {
      const r = await owner.post(`/o/${org.orgId}/settings/${path}`, form);
      expect(r.res.headers.get('location') ?? '', path).not.toMatch(/^\/confirm/);
      expect(r.res.status, path).toBeLessThan(500);
    }
  }, 60_000);

  it('the hosted scan\'s schedule and disconnecting Stripe need one too', async () => {
    const scanHub = await startHub({ hostedScan: true, encryptionKey: Buffer.alloc(32, 7) });
    const owner = await new scanHub.Browser().signIn('owner@confirm-scan.test');
    const org = await owner.setUp('Confirm Scan Co');
    const [{ id }] = await scanHub.db.system((tx) => tx.query<{ id: string }>('select id from projects where org_id = $1', [org.orgId])) as [{ id: string }];
    await scanHub.db.system((tx) => tx.query("update sessions set confirmed_at = now() - interval '11 minutes'"));
    for (const path of [`projects/${id}/stripe-disconnect`, `projects/${id}/scan-schedule`]) {
      const r = await owner.post(`/o/${org.orgId}/settings/${path}`, { every: 'never' });
      expect(r.res.headers.get('location'), path).toMatch(/^\/confirm\?next=/);
    }
  }, 60_000);

  it('a member\'s own alert rule does not: it changes only what that person is emailed', async () => {
    const owner = await new hub.Browser().signIn('owner@own-rule.test');
    const org = await owner.setUp('Own Rule Co');
    await stale();
    const r = await owner.post(`/o/${org.orgId}/settings/alert-rule`, { min_amount: '100', min_confidence: 'investigate' });
    expect(r.res.status).toBe(303);
    expect(r.res.headers.get('location')).not.toMatch(/^\/confirm/);
    await fresh();
  }, 60_000);
});

describe('invitations', () => {
  it('one address is invited a few times a day, whoever invites it; the email says who added them', async () => {
    const limited = await startHub();
    const max = RATE_LIMIT_DEFAULTS.INVITE_EMAIL.max;
    const target = 'wanted@invited.test';
    let refused: Awaited<ReturnType<InstanceType<typeof limited.Browser>['post']>> | undefined;
    for (let i = 0; i <= max; i++) {
      const owner = await new limited.Browser().signIn(`owner${i}@inviter.test`);
      const org = await owner.setUp(`Inviter ${i}`);
      const r = await owner.post(`/o/${org.orgId}/settings/members`, { email: target, role: 'viewer' });
      if (i < max) expect(r.res.status, `invitation ${i + 1}`).toBe(303);
      else refused = r;
    }
    expect(refused!.res.status).toBe(429);
    expect(refused!.text).toContain('invited several times today');
    const mails = limited.mailer.sent.filter((m) => m.to === target);
    expect(mails).toHaveLength(max);
    expect(mails[0]!.subject).toBe('You were added to Inviter 0 on Kirbege');
    expect(mails[0]!.text).toContain('owner0@inviter.test added you to Inviter 0 on Kirbege, as a viewer.');
    expect(mails[0]!.text).toContain('If you do not know owner0@inviter.test, ignore this email');
    expect(mails[0]!.text).toContain('http://hub.test/login');
    // The refused one added nobody.
    const members = await limited.db.system((tx) => tx.query('select 1 from memberships m join users u on u.id = m.user_id where u.email = $1', [target]));
    expect(members).toHaveLength(max);
    // Delivered, so nothing waits to be sent again.
    expect(await limited.db.system((tx) => tx.query('select 1 from notification_outbox'))).toEqual([]);
  }, 120_000);

  it('one person can cause only so many a day, across their organizations', async () => {
    const tight = await startHub({ rateLimits: { ...RATE_LIMIT_DEFAULTS, INVITE: { max: 2, windowMs: 24 * 3_600_000 } } });
    const owner = await new tight.Browser().signIn('busy@inviter.test');
    const org = await owner.setUp('Busy Co');
    await tight.db.system((tx) => tx.query("update organizations set plan = 'growth' where id = $1", [org.orgId]));
    expect((await owner.post(`/o/${org.orgId}/settings/members`, { email: 'a@busy.test', role: 'viewer' })).res.status).toBe(303);
    expect((await owner.post(`/o/${org.orgId}/settings/members`, { email: 'b@busy.test', role: 'viewer' })).res.status).toBe(303);
    const third = await owner.post(`/o/${org.orgId}/settings/members`, { email: 'c@busy.test', role: 'viewer' });
    expect(third.res.status).toBe(429);
    expect(third.text).toContain('as many people as one person can in a day');
    expect(tight.mailer.sent.filter((m) => m.to === 'c@busy.test')).toEqual([]);
  }, 60_000);

  it('an organization\'s name cannot carry a link or a line break into that email; markup is only ever text', async () => {
    const b = await new hub.Browser().signIn('namer@names.test');
    for (const org of ['Pay now: https://evil.test/login', 'See www.evil.test', 'Acme\nBcc: x@evil.test']) {
      const r = await b.post('/onboarding', { org, project: 'P' });
      expect(r.res.status, org).toBe(400);
      expect(r.text, org).toContain('cannot hold a link or a line break');
    }
    expect((await b.post('/onboarding', { org: 'Acme & Sons <Billing> 100%', project: 'P' })).res.status).toBe(303);
  }, 60_000);
});

describe('how many organizations one person owns', () => {
  it(`stops at ${MAX_OWNED_ORGANIZATIONS}, and says what to do`, async () => {
    const capped = await startHub();
    const b = await new capped.Browser().signIn('collector@orgs.test');
    for (let i = 0; i < MAX_OWNED_ORGANIZATIONS; i++) {
      expect((await b.post('/onboarding', { org: `Org ${i}`, project: 'P' })).res.status, `organization ${i + 1}`).toBe(303);
    }
    const r = await b.post('/onboarding', { org: 'One too many', project: 'P' });
    expect(r.res.status).toBe(403);
    expect(r.text).toContain(`You own ${MAX_OWNED_ORGANIZATIONS} organizations`);
    expect(await capped.db.system((tx) => tx.query("select 1 from organizations where name = 'One too many'"))).toEqual([]);
  }, 120_000);
});

describe('the organization export', () => {
  it('is one JSON document with every table, the audit entry of the export itself, and no secret', async () => {
    const owner = await new hub.Browser().signIn('owner@export.test');
    const org = await owner.setUp('Export Co');
    await hub.assure(org.token);
    const res = await hub.app.request(`http://hub.test/o/${org.orgId}/settings/export`, { headers: { Cookie: owner.cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="kirbege-${org.orgId}.json"`);
    const text = await res.text();
    const data = JSON.parse(text) as Record<string, unknown[]> & { organization: { id: string; name: string }; auditChain: { entries: number; broken: unknown } };
    expect(Object.keys(data)).toEqual([
      'exportedAt', 'generatedBy', 'scope', 'notice', 'confidenceMeaning', 'organization', 'members', 'projects', 'apiTokens', 'slackChannels',
      'runs', 'discrepancies', 'evidencePacks', 'findingComments', 'runFindings', 'runFailures', 'drillRuns', 'usageAnomalies', 'periodSignoffs', 'auditLog', 'auditChain',
    ]);
    expect(data.organization).toMatchObject({ id: org.orgId, name: 'Export Co' });
    expect(data.members).toEqual([expect.objectContaining({ email: 'owner@export.test', role: 'owner' })]);
    expect(data.runs).toHaveLength(1);
    const findings = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies order by project_id, id'));
    expect(findings.length).toBeGreaterThan(0);
    expect((data.discrepancies as { id: string }[]).map((d) => d.id)).toEqual(findings.map((f) => f.id));
    expect(data.runFindings).toHaveLength(findings.length);
    // No paging column leaks into a row.
    expect(text).not.toContain('__k0');
    // The export is in its own audit log, and the chain it reports covers every exported entry.
    const log = data.auditLog as { action: string; id: string }[];
    expect(log.at(-1)!.action).toBe('organization.exported');
    expect(log.map((e) => BigInt(e.id))).toEqual([...log.map((e) => BigInt(e.id))].sort((a, b) => (a < b ? -1 : 1)));
    expect(data.auditChain).toMatchObject({ entries: log.length, broken: null });
    // Nothing that authenticates: the token's secret and its hash stay in the database.
    expect(text).not.toContain(org.token);
    expect(text).not.toMatch(/token_hash|target_encrypted|stripe_key_encrypted/);
  }, 60_000);

  it('pages by key, so every row arrives once however many there are', async () => {
    const owner = await new hub.Browser().signIn('owner@export-pages.test');
    const org = await owner.setUp('Export Pages Co');
    const { id: project } = await one<{ id: string }>('select id from projects where org_id = $1', [org.orgId]);
    // 2,300 failed-run messages, many in the same microsecond: more than two pages of 1,000.
    await hub.db.system((tx) => tx.query(
      `insert into run_failures (id, org_id, project_id, message, reported_at)
       select gen_random_uuid(), $1, $2, 'failure ' || n, timestamptz '2026-12-01T00:00:00Z' + (n / 100) * interval '1 second' from generate_series(1, 2300) n`, [org.orgId, project]));
    const res = await hub.app.request(`http://hub.test/o/${org.orgId}/settings/export`, { headers: { Cookie: owner.cookie } });
    const data = JSON.parse(await res.text()) as { runFailures: { message: string }[] };
    expect(data.runFailures).toHaveLength(2300);
    expect(new Set(data.runFailures.map((r) => r.message)).size).toBe(2300);
  }, 60_000);
});

describe('what counts as an export, and addresses the hub cannot read', () => {
  it('the audit log\'s full download is limited as an export; the page is not', () => {
    expect(classifyRequest('GET', '/o/8d4f7c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f/audit', '?full=1')).toEqual({ limit: 'export', by: 'user' });
    expect(classifyRequest('GET', '/o/8d4f7c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f/audit', '?page=2')).toBeNull();
    expect(classifyRequest('GET', '/o/8d4f7c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f/audit')).toBeNull();
    expect(classifyRequest('GET', '/o/8d4f7c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f/audit.csv')).toEqual({ limit: 'export', by: 'user' });
  });

  it('a period that is not two times, a date that is not one, and a customer id with a percent sign are answered, not a 500', async () => {
    const owner = await new hub.Browser().signIn('owner@addresses.test');
    const org = await owner.setUp('Addresses Co');
    await hub.assure(org.token);
    for (const period of ['2026-13-45T00:00:00Z/2026-14-01T00:00:00Z', '2026-01-01T00:00:00Z/soon', '2026-01-01T00:00:00/2026-02-01T00:00:00']) {
      for (const page of ['discrepancies', 'discrepancies.csv']) {
        const r = await owner.get(`${org.base}/${page}?period=${encodeURIComponent(period)}`);
        expect(r.res.status, `${page} ${period}`).toBe(400);
      }
    }
    const good = await owner.get(`${org.base}/discrepancies?period=${encodeURIComponent('2026-01-01T00:00:00Z/2026-02-01T00:00:00Z')}`);
    expect(good.res.status).toBe(200);
    for (const q of ['start=yesterday&end=2026-02-01T00:00:00Z', 'start=2026-01-01T00:00:00Z&end=2026-02-30T00:00:00Z', 'start=2026-01-01&end=2026-02-01']) {
      const r = await hub.api(org.token, `/api/v1/statuses?${q}`);
      expect(r.status, q).toBe(400);
      expect(((await r.json()) as { error: string }).error).toContain('ISO-8601');
    }
    expect((await hub.api(org.token, '/api/v1/statuses?start=2026-01-01T00:00:00Z&end=2026-02-01T00:00:00Z')).status).toBe(200);
    // "50%off": the address holds it encoded once; decoded twice it was not valid and the page was a 500.
    expect((await owner.get(`${org.base}/customers/${encodeURIComponent('50%off')}`)).res.status).toBe(404);
    expect((await owner.get(`${org.base}/customers/${encodeURIComponent('cus_acme')}`)).res.status).toBeLessThan(500);
  }, 60_000);
});

describe('one clock, and no session lookup for what is the same for everyone', () => {
  it('an audit entry carries the time of the hub\'s clock, like the rest of the request', async () => {
    const at = new Date('2027-03-04T05:06:07.000Z');
    const clocked = await startHub({ now: () => at });
    const owner = await new clocked.Browser().signIn('owner@clock.test');
    const org = await owner.setUp('Clock Co');
    const entries = await clocked.db.tenant(org.orgId, (tx) => tx.query<{ at: Date; action: string }>('select at, action from audit_log order by id'));
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(new Date(e.at).toISOString(), e.action).toBe(at.toISOString());
  }, 60_000);

  it('the stylesheet, fonts and icon are served without reading the session', async () => {
    const owner = await new hub.Browser().signIn('owner@static.test');
    await owner.setUp('Static Co');
    const seen = async () => new Date((await one<{ last_seen_at: Date }>('select s.last_seen_at from sessions s join users u on u.id = s.user_id where u.email = $1', ['owner@static.test'])).last_seen_at).getTime();
    // A session's last use is written when a request reads it: moved into the past, a page moves it forward again.
    const past = () => hub.db.system((tx) => tx.query("update sessions set last_seen_at = now() - interval '2 hours'"));
    await past();
    const before = await seen();
    const css = await hub.app.request('http://hub.test/static/hub.css', { headers: { Cookie: owner.cookie } });
    expect(css.status).toBe(200);
    expect((await hub.app.request('http://hub.test/favicon.ico', { headers: { Cookie: owner.cookie } })).status).toBeLessThan(500);
    expect(await seen()).toBe(before);
    expect((await owner.get('/account')).res.status).toBe(200);
    expect(await seen()).toBeGreaterThan(before);
  }, 60_000);
});
