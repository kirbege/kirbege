/**
 * CI uploads without a stored token (ci-identity.ts, routes/ci.ts): GitHub Actions and GitLab CI are faked at the
 * HTTP boundary (their discovery documents and keys); every check in the hub is real.
 */
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { BASE, EX, startHub } from './helpers.js';
import { clearCiKeyCache, normalizeRef, normalizeRepository, parseCiIssuers } from '../src/ci-identity.js';
import type { OidcFetch } from '../src/oidc.js';
import { main } from '../../../packages/cli/src/cli.js';



const GH = 'https://token.actions.githubusercontent.com';
const GL = 'https://gitlab.com';
/** A self-managed GitLab, accepted only by a hub that lists it in HUB_CI_ISSUERS. */
const OWN_GL = 'https://gitlab.example.com';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'ci-key', alg: 'RS256', use: 'sig' };

function jwt(claims: Record<string, unknown>, key: KeyObject = rsa.privateKey, alg = 'RS256'): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${enc({ alg, kid: 'ci-key', typ: 'JWT' })}.${enc(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}
const now = () => Math.floor(Date.now() / 1000);
const github = (over: Record<string, unknown> = {}) => jwt({
  iss: GH, aud: BASE, iat: now(), exp: now() + 300, jti: randomUUID(), sub: 'repo:acme/billing:ref:refs/heads/main',
  repository: 'acme/billing', repository_id: '111', repository_owner_id: '7', ref: 'refs/heads/main', run_id: '9001', event_name: 'push', ...over,
});
const gitlab = (over: Record<string, unknown> = {}) => jwt({
  iss: GL, aud: BASE, iat: now(), exp: now() + 300, jti: randomUUID(), project_path: 'acme/billing', project_id: 222, namespace_id: 8,
  ref: 'main', ref_type: 'branch', ref_protected: 'true', pipeline_id: '55', ...over,
});

const fetched: string[] = [];
/** What the CI provider's endpoints do: answer, fail to connect, or answer something that is not JSON. */
let provider: 'up' | 'down' | 'garbled' = 'up';
const ciFetch: OidcFetch = async (url) => {
  fetched.push(url);
  if (provider === 'down') throw new Error('connect ETIMEDOUT 140.82.112.21:443');
  if (provider === 'garbled') return { status: 200, json: async () => { throw new SyntaxError('Unexpected token < in JSON'); } };
  if (url === `${GH}/.well-known/openid-configuration`) return { status: 200, json: async () => ({ jwks_uri: `${GH}/.well-known/jwks` }) };
  if (url === `${GL}/.well-known/openid-configuration`) return { status: 200, json: async () => ({ jwks_uri: `${GL}/oauth/discovery/keys` }) };
  if (url === `${OWN_GL}/.well-known/openid-configuration`) return { status: 200, json: async () => ({ jwks_uri: `${OWN_GL}/oauth/discovery/keys` }) };
  if (url === `${GH}/.well-known/jwks` || url === `${GL}/oauth/discovery/keys` || url === `${OWN_GL}/oauth/discovery/keys`) return { status: 200, json: async () => ({ keys: [jwk] }) };
  return { status: 404, json: async () => ({}) };
};

beforeEach(() => { clearCiKeyCache(); fetched.length = 0; provider = 'up'; });

async function setUp(config: Partial<Parameters<typeof startHub>[0]> = {}) {
  const hub = await startHub({ ciFetch, ...config });
  const owner = new hub.Browser();
  await owner.signIn('own@ci.test');
  const { orgId, base, token } = await owner.setUp('CI Co');
  const [project] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from projects where org_id = $1', [orgId]));
  // The job names its project (KIRBEGE_HUB_PROJECT); `extra` names another, or none ({ project: undefined }).
  const exchange = async (idToken: string, extra: Record<string, unknown> = {}) => {
    const res = await hub.app.request(`${BASE}/api/v1/ci/token`, { method: 'POST', body: JSON.stringify({ id_token: idToken, project: project!.id, ...extra }), headers: { 'Content-Type': 'application/json' } });
    return { status: res.status, body: await res.json() as { token?: string; error?: string; expires_at?: string } };
  };
  const trust = (form: Record<string, string>) => owner.post(`/o/${orgId}/settings/ci-rules`, { provider: 'github', repository: 'acme/billing', ref: 'main', project: project!.id, ...form });
  return { hub, owner, orgId, base, token, projectId: project!.id, exchange, trust };
}

describe('CI uploads without a stored token', () => {
  it('a trusted GitHub job gets a project token that uploads and expires; the repository id is pinned at first use', async () => {
    const { hub, owner, orgId, exchange, trust } = await setUp();
    // Nothing trusts the repository yet: refused, and the answer says how to fix it.
    const before = await exchange(github());
    expect(before.status).toBe(401);
    expect(before.body.error).toContain('Settings → API access');
    expect((await trust({ repository: 'https://github.com/Acme/Billing.git' })).res.status).toBe(303);
    const settings = (await owner.get(`/o/${orgId}/settings/access`)).text;
    expect(settings).toContain('acme/billing');
    expect(settings).toContain('id fixed at first upload');

    const ok = await exchange(github());
    expect(ok.status).toBe(200);
    expect(ok.body.token).toMatch(/^kbk_[0-9A-Za-z]{43}$/);
    expect(new Date(ok.body.expires_at!).getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    expect((await hub.api(ok.body.token!, '/api/v1/runs')).status).toBe(200);
    // Only its hash is kept, and it is not listed with the tokens people made.
    const [row] = await hub.db.system((tx) => tx.query<{ token_hash: string; ci_rule_id: string | null }>("select token_hash, ci_rule_id from api_tokens where name = 'CI: acme/billing'"));
    expect(row!.token_hash).not.toContain(ok.body.token!.slice(4));
    expect(row!.ci_rule_id).not.toBeNull();
    expect((await owner.get(`/o/${orgId}/settings/access`)).text).not.toContain('CI: acme/billing');
    // Pinned: the same name with another repository id (deleted and created again) or another owner is refused.
    expect((await exchange(github({ repository_id: '999' }))).status).toBe(401);
    expect((await exchange(github({ repository_owner_id: '70' }))).status).toBe(401);
    expect((await owner.get(`/o/${orgId}/settings/access`)).text).not.toContain('id fixed at first upload');
    // Another branch, a pull request: refused.
    expect((await exchange(github({ ref: 'refs/heads/feature' }))).status).toBe(401);
    expect((await exchange(github({ ref: 'refs/pull/4/merge' }))).status).toBe(401);
    // Audit: the job's repository, ref and run, never the token.
    const log = (await owner.get(`/o/${orgId}/audit`)).text;
    expect(log).toContain('token.issued_to_ci');
    expect(log).toContain('ci_rule.created');
    expect(log).not.toContain(ok.body.token!);
    // Expired tokens stop working and are purged.
    await hub.db.system((tx) => tx.query("update api_tokens set expires_at = now() - interval '1 minute' where ci_rule_id is not null"));
    expect((await hub.api(ok.body.token!, '/api/v1/runs')).status).toBe(401);
    const { purgeExpired } = await import('../src/orgs.js');
    await purgeExpired(hub.db);
    expect(await hub.db.system((tx) => tx.query('select 1 from api_tokens where ci_rule_id is not null'))).toEqual([]);
  }, 60_000);

  it('refuses tokens for another audience, from another issuer, signed by another key, expired, or not RS256', async () => {
    const { exchange, trust } = await setUp();
    await trust({});
    expect((await exchange(github())).status).toBe(200);
    const refused = [
      github({ aud: 'https://other.example' }),
      github({ aud: [BASE, 'https://other.example'] }),
      github({ iss: 'https://evil.example' }),
      github({ exp: now() - 600 }),
      github({ iat: now() + 600 }),
      jwt({ iss: GH, aud: BASE, iat: now(), exp: now() + 300, repository: 'acme/billing', repository_id: '111', repository_owner_id: '7', ref: 'refs/heads/main' }, other.privateKey),
      jwt({ iss: GH, aud: BASE, iat: now(), exp: now() + 300 }, rsa.privateKey, 'HS256'),
      'not-a-token',
    ];
    for (const t of refused) expect((await exchange(t)).status, t.slice(0, 40)).toBe(401);
    expect((await exchange(github({ aud: 'https://other.example' }))).body.error).toContain(`audience ${BASE}`);
    // Jobs that carry the base branch's ref while acting for a pull request get nothing; a push or schedule does.
    for (const event_name of ['pull_request_target', 'workflow_run', 'issue_comment', 'pull_request_review', 'pull_request_review_comment', 'discussion_comment', 'check_run', 'pull_request', 'Push']) {
      const r = await exchange(github({ event_name }));
      expect(r.status, event_name).toBe(401);
      expect(r.body.error).toContain(`A ${event_name} job cannot get a token`);
    }
    expect((await exchange(github({ event_name: undefined }))).body.error).toContain('without an event_name');
    for (const event_name of ['push', 'schedule', 'workflow_dispatch', 'release', 'merge_group']) expect((await exchange(github({ event_name }))).status, event_name).toBe(200);
    // The hub never fetched keys from an issuer it does not accept.
    expect(fetched.some((u) => u.includes('evil.example'))).toBe(false);
  }, 60_000);

  it('refuses a token not valid yet, one too long to be a token, and one signed with a key the provider publishes for something else', async () => {
    // Six hubs in one test: each is closed when its part is done. An in-memory Postgres holds over 200 MB, and all six
    // open at once (1.7 GB) got this file's worker killed at a CI runner's 3 GB limit when the other worker was busy too.
    const { hub: first, exchange, trust } = await setUp();
    await trust({});
    expect((await exchange(github({ nbf: now() + 600 }))).body.error).toContain('not valid yet');
    expect((await exchange(github({ nbf: now() - 5 }))).status).toBe(200);
    // Past 8,192 characters the token is refused unread; past the request's own limit it never reaches the check.
    const long = await exchange(github({ padding: 'x'.repeat(8192) }));
    expect(long.status).toBe(401);
    expect(long.body.error).toContain('too long');
    expect((await exchange(github({ padding: 'x'.repeat(20_000) }))).status).toBe(413);
    expect((await exchange(`${'A'.repeat(4000)}.${'A'.repeat(4000)}`)).status).toBe(401);
    await first.db.close();
    // The provider's keys document lists the token's key id as an encryption key, or for another algorithm: it signs
    // nothing here. Its keys served from another host are not read at all.
    for (const published of [{ ...jwk, use: 'enc' }, { ...jwk, alg: 'RSA-OAEP-256' }, { ...jwk, kty: 'EC' }, { ...jwk, n: 'AQAB' }]) {
      clearCiKeyCache();
      const hub = await setUp({ ciFetch: async (url) => (url.endsWith('/openid-configuration')
        ? { status: 200, json: async () => ({ jwks_uri: `${GH}/.well-known/jwks` }) }
        : { status: 200, json: async () => ({ keys: [published] }) }) });
      await hub.trust({});
      expect((await hub.exchange(github())).status, JSON.stringify(published).slice(0, 60)).toBe(401);
      await hub.hub.db.close();
    }
    clearCiKeyCache();
    const asked: string[] = [];
    const elsewhere = await setUp({ ciFetch: async (url) => { asked.push(url); return { status: 200, json: async () => (url.endsWith('/openid-configuration') ? { jwks_uri: 'https://keys.evil.example/jwks' } : { keys: [jwk] }) }; } });
    await elsewhere.trust({});
    const r = await elsewhere.exchange(github());
    expect(r.status).toBe(401);
    expect(r.body.error).toContain('not on its own host');
    expect(asked.some((u) => u.includes('evil.example'))).toBe(false);
  }, 120_000);

  it('a renamed or transferred repository, and two first jobs at once, cannot move a rule to another repository', async () => {
    const { hub, exchange, trust } = await setUp();
    await trust({});
    // Two jobs arrive together before any id is pinned, each claiming the name with a different repository id (one
    // is the real repository, the other took the name elsewhere): exactly one is let in, and the rule keeps its id.
    const [a, b] = await Promise.all([exchange(github({ repository_id: '111' })), exchange(github({ repository_id: '666', repository_owner_id: '66' }))]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    const [rule] = await hub.db.system((tx) => tx.query<{ repository_id: string; owner_id: string }>('select repository_id, owner_id from ci_trust_rules'));
    const pinned = a.status === 200 ? { repository_id: '111', owner_id: '7' } : { repository_id: '666', owner_id: '66' };
    expect(rule).toEqual(pinned);
    expect(await hub.db.system((tx) => tx.query('select 1 from api_tokens where ci_rule_id is not null'))).toHaveLength(1);
    const mine = { repository_id: pinned.repository_id, repository_owner_id: pinned.owner_id };
    expect((await exchange(github(mine))).status).toBe(200);
    // Renamed: the same repository under a new name has no rule (rules name the path), and is refused until one is added.
    expect((await exchange(github({ ...mine, repository: 'acme/invoicing' }))).status).toBe(401);
    // Transferred to another owner, keeping its name and id; or the old name taken by a new repository: refused.
    expect((await exchange(github({ ...mine, repository_owner_id: '4242' }))).status).toBe(401);
    expect((await exchange(github({ ...mine, repository_id: '31337' }))).status).toBe(401);
    // A fork keeps the name's last part under another owner: another path, another id, refused.
    expect((await exchange(github({ repository: 'mallory/billing', repository_id: '5150', repository_owner_id: '51' }))).status).toBe(401);
  }, 60_000);

  it('GitLab: a protected branch matches, a merge request pipeline (ref not protected) does not; environments must match', async () => {
    const { exchange, trust } = await setUp();
    await trust({ provider: 'gitlab', ref: 'main', environment: 'production' });
    expect((await exchange(gitlab())).status).toBe(401);
    expect((await exchange(gitlab({ environment: 'production' }))).status).toBe(200);
    expect((await exchange(gitlab({ environment: 'production', ref_protected: 'false' }))).status).toBe(401);
    expect((await exchange(gitlab({ environment: 'staging' }))).status).toBe(401);
    // A GitHub token for the same path is not a GitLab job.
    expect((await exchange(github({ environment: 'production' }))).status).toBe(401);
  }, 60_000);

  it('GitLab: an environment named without a branch must be protected, or a job on any branch could name it', async () => {
    const { exchange, trust } = await setUp();
    await trust({ provider: 'gitlab', ref: '', environment: 'production' });
    // Any developer can push a branch whose job says environment: production.
    expect((await exchange(gitlab({ ref: 'my-branch', ref_protected: 'false', environment: 'production' }))).status).toBe(401);
    expect((await exchange(gitlab({ ref: 'my-branch', ref_protected: 'false', environment: 'production', environment_protected: 'false' }))).status).toBe(401);
    // GitLab lets only the people allowed to deploy run a job for a protected environment.
    expect((await exchange(gitlab({ ref: 'my-branch', ref_protected: 'false', environment: 'production', environment_protected: 'true' }))).status).toBe(200);
    expect((await exchange(gitlab({ environment: 'staging', environment_protected: 'true' }))).status).toBe(401);
  }, 60_000);

  it('GitHub: an environment is accepted only with a branch, since its token does not say whether the environment is protected', async () => {
    const { hub, orgId, projectId, exchange, trust } = await setUp();
    const refused = await trust({ ref: '', environment: 'production' });
    expect([refused.res.status, refused.text.includes('name the branch as well as the environment')]).toEqual([400, true]);
    expect(await hub.db.system((tx) => tx.query('select 1 from ci_trust_rules'))).toHaveLength(0);
    // Such a rule put there another way lets no job in.
    await hub.db.system((tx) => tx.query(
      `insert into ci_trust_rules (id, org_id, project_id, provider, issuer, repository, environment, scope)
       values (gen_random_uuid(), $1, $2, 'github', 'https://token.actions.githubusercontent.com', 'acme/billing', 'production', 'write')`, [orgId, projectId]));
    expect((await exchange(github({ ref: 'refs/heads/any-branch', environment: 'production' }))).status).toBe(401);
    // With the branch, the job on that branch and environment is let in; another branch naming the environment is not.
    await trust({ environment: 'production' });
    expect((await exchange(github({ ref: 'refs/heads/any-branch', environment: 'production' }))).status).toBe(401);
    expect((await exchange(github({ environment: 'production' }))).status).toBe(200);
  }, 60_000);

  it('a read-only rule gives a read-only token; removing the rule ends its tokens at once; each project answers for its own rules', async () => {
    const { hub, owner, orgId, exchange, trust, projectId } = await setUp();
    await trust({ scope: 'read' });
    const read = await exchange(github());
    expect(read.body).toMatchObject({ scope: 'read' });
    const up = await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${read.body.token}`, 'Content-Type': 'application/json' } });
    expect(up.status).toBe(403);
    // A second project trusting the same repository: the job gets the project it names, with that project's access.
    // (The free plan has one project: the second is added directly.)
    const [second] = await hub.db.system((tx) => tx.query<{ id: string }>("insert into projects (id, org_id, name, slug) values (gen_random_uuid(), $1, 'Second', 'second') returning id", [orgId]));
    await trust({ project: second!.id });
    expect((await exchange(github(), { project: second!.id })).body).toMatchObject({ scope: 'write' });
    expect((await exchange(github(), { project: projectId })).body).toMatchObject({ scope: 'read' });
    // Two rules of one project that both match: the job gets the wider access, not a refusal.
    await trust({ scope: 'write' });
    expect((await exchange(github())).body).toMatchObject({ scope: 'write' });
    expect((await exchange(github({ ref: 'refs/heads/feature' }))).status).toBe(401);
    // No project named, or something that is not a project id: refused before the ID token is looked at.
    for (const p of [undefined, '', 'billing', 7]) {
      const none = await exchange(github(), { project: p });
      expect(none.status, String(p)).toBe(400);
      expect(none.body.error).toContain('KIRBEGE_HUB_PROJECT');
    }
    const rule = /ci-rules\/([0-9a-f-]{36})\/delete/.exec((await owner.get(`/o/${orgId}/settings/access`)).text)![1]!;
    const [{ n: before }] = await hub.db.system((tx) => tx.query<{ n: number }>('select count(*)::int as n from api_tokens where ci_rule_id = $1', [rule])) as [{ n: number }];
    expect(before).toBeGreaterThan(0);
    expect((await owner.post(`/o/${orgId}/settings/ci-rules/${rule}/delete`, {})).res.status).toBe(303);
    expect(await hub.db.system((tx) => tx.query('select 1 from api_tokens where ci_rule_id = $1', [rule]))).toEqual([]);
    expect((await owner.get(`/o/${orgId}/audit`)).text).toContain('ci_rule.deleted');
  }, 60_000);

  it('uploads need a branch: a write rule with none is refused, an older one gives read only and Settings says so', async () => {
    const { hub, owner, orgId, exchange, trust } = await setUp();
    const refused = await trust({ ref: '', scope: 'write' });
    expect(refused.res.status).toBe(400);
    expect(refused.text).toContain('To let jobs upload, name a branch or tag');
    // GitLab: no branch is accepted with a protected environment (its token says whether the environment is protected).
    expect((await trust({ provider: 'gitlab', ref: '', environment: 'production', scope: 'write' })).res.status).toBe(303);
    expect((await trust({ provider: 'gitlab', ref: '', scope: 'write' })).res.status).toBe(400);
    // Any branch, read only: still allowed.
    expect((await trust({ ref: '', scope: 'read' })).res.status).toBe(303);
    // A write rule saved with no branch before this check: it gives read access, on any branch.
    await hub.db.system((tx) => tx.query("update ci_trust_rules set scope = 'write' where provider = 'github' and ref is null"));
    const any = await exchange(github({ ref: 'refs/pull/4/merge' }));
    expect(any.body).toMatchObject({ scope: 'read' });
    const up = await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${any.body.token}`, 'Content-Type': 'application/json' } });
    expect(up.status).toBe(403);
    expect((await owner.get(`/o/${orgId}/settings/access`)).text).toContain('names no branch, so it may not upload');
    // A GitLab job in the protected environment, on any branch, may upload; in an unprotected one, not at all.
    expect((await exchange(gitlab({ ref: 'feature', ref_protected: 'false', environment: 'production', environment_protected: 'true' }))).body).toMatchObject({ scope: 'write' });
    expect((await exchange(gitlab({ ref: 'feature', ref_protected: 'false', environment: 'production', environment_protected: 'false' }))).status).toBe(401);
  }, 60_000);

  it('an ID token is exchanged once; one without its id (jti) is refused; used ids are purged once expired', async () => {
    const { hub, exchange, trust } = await setUp();
    await trust({});
    const token = github();
    expect((await exchange(token)).status).toBe(200);
    const again = await exchange(token);
    expect(again.status).toBe(401);
    expect(again.body.error).toContain('already exchanged');
    // Another token (its own id) is fine.
    expect((await exchange(github({ jti: 'shared-id' }))).status).toBe(200);
    expect((await exchange(github({ jti: undefined }))).body.error).toContain('without its id (jti)');
    // Only a hash is kept, and it goes once the token has expired.
    const rows = await hub.db.system((tx) => tx.query<{ jti_hash: string }>('select jti_hash from ci_token_uses'));
    expect(rows.length).toBe(2);
    expect(JSON.stringify(rows)).not.toContain('shared-id');
    // A token just past its exp is still accepted (clock skew), so its record outlives a purge run then.
    const { purgeExpired } = await import('../src/orgs.js');
    const late = github({ jti: 'late-id', exp: now() - 30 });
    expect((await exchange(late)).status).toBe(200);
    await purgeExpired(hub.db);
    expect((await exchange(late)).body.error).toContain('already exchanged');
    await hub.db.system((tx) => tx.query("update ci_token_uses set expires_at = now() - interval '1 minute'"));
    await purgeExpired(hub.db);
    expect(await hub.db.system((tx) => tx.query('select 1 from ci_token_uses'))).toEqual([]);
  }, 60_000);

  it('only admins add rules, and another organization cannot add, see or remove them', async () => {
    const { hub, owner, orgId, trust, projectId } = await setUp();
    await trust({});
    await owner.post(`/o/${orgId}/settings/members`, { email: 'mem@ci.test', role: 'member' });
    const member = await new hub.Browser().signIn('mem@ci.test');
    expect((await member.post(`/o/${orgId}/settings/ci-rules`, { provider: 'github', repository: 'x/y', project: projectId })).res.status).toBe(403);
    const outsider = await new hub.Browser().signIn('out@ci.test');
    const theirs = await outsider.setUp('Elsewhere');
    expect((await outsider.post(`/o/${orgId}/settings/ci-rules`, { provider: 'github', repository: 'x/y', ref: 'main', project: projectId })).res.status).toBe(404);
    // Their own organization cannot point a rule at our project.
    expect((await outsider.post(`/o/${theirs.orgId}/settings/ci-rules`, { provider: 'github', repository: 'x/y', ref: 'main', project: projectId })).res.status).toBe(404);
    const rule = /ci-rules\/([0-9a-f-]{36})\/delete/.exec((await owner.get(`/o/${orgId}/settings/access`)).text)![1]!;
    await outsider.post(`/o/${theirs.orgId}/settings/ci-rules/${rule}/delete`, {});
    expect(await hub.db.system((tx) => tx.query('select 1 from ci_trust_rules where id = $1', [rule]))).toHaveLength(1);
    expect((await outsider.get(`/o/${theirs.orgId}/settings/access`)).text).not.toContain('<span class="mono">acme/billing</span>');
  }, 60_000);

  it('another organization\'s rule for the same repository neither receives the job\'s upload nor blocks it', async () => {
    const { hub, exchange, trust, projectId } = await setUp();
    // A stranger on the same hub trusts our repository, any branch (read only: uploads need a branch), for their own
    // project, before we do.
    const stranger = await new hub.Browser().signIn('stranger@ci.test');
    const theirs = await stranger.setUp('Stranger Co');
    const [theirProject] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from projects where org_id = $1', [theirs.orgId]));
    expect((await stranger.post(`/o/${theirs.orgId}/settings/ci-rules`, { provider: 'github', repository: 'acme/billing', ref: '', scope: 'read', project: theirProject!.id })).res.status).toBe(303);
    // A job that names no project gets nothing: the hub does not pick the one project that trusts the repository,
    // which here would be theirs, and the job's report would follow the token.
    expect((await exchange(github(), { project: undefined })).status).toBe(400);
    // Our job names our project, which has no rule yet: refused, and no token for their project is made.
    const before = await exchange(github());
    expect(before.status).toBe(401);
    expect(before.body.error).not.toContain('More than one');
    // On a branch our own rule does not cover, their any-branch rule still gets nothing.
    await trust({});
    expect((await exchange(github({ ref: 'refs/heads/feature' }))).status).toBe(401);
    expect(await hub.db.system((tx) => tx.query('select 1 from api_tokens where project_id = $1 and ci_rule_id is not null', [theirProject!.id]))).toEqual([]);
    // Our rule works as if theirs were not there, and the token is for our project.
    const ok = await exchange(github());
    expect(ok.status).toBe(200);
    const [mine] = await hub.db.system((tx) => tx.query<{ project_id: string }>('select project_id from api_tokens where ci_rule_id is not null'));
    expect(mine!.project_id).toBe(projectId);
    // Their rule was never used, so it pinned nothing of our repository.
    const [rule] = await hub.db.system((tx) => tx.query<{ repository_id: string | null; last_used_at: Date | null }>('select repository_id, last_used_at from ci_trust_rules where project_id = $1', [theirProject!.id]));
    expect(rule).toMatchObject({ repository_id: null, last_used_at: null });
    // A job of theirs could name their project; a job of ours naming it would hand them our report, so the CLI
    // sends only the project the job was configured with, and the hub reads only that project's rules.
    expect((await exchange(github(), { project: '00000000-0000-4000-8000-000000000000' })).status).toBe(401);
  }, 60_000);

  it('a project connected only by a trust rule counts as connected; a token handed to a job does not', async () => {
    const { hub, owner, orgId, projectId, trust, exchange } = await setUp();
    const { projectHealth } = await import('../src/workspace.js');
    const health = () => hub.db.tenant(orgId, (tx) => projectHealth(tx, projectId, new Date()));
    await hub.db.system((tx) => tx.query('delete from api_tokens where project_id = $1', [projectId]));
    expect(await health()).toMatchObject({ uploadTokens: 0, state: 'not_connected' });
    // A read-only rule cannot upload, so it connects nothing.
    await trust({ scope: 'read', ref: 'refs/tags/v1' });
    expect((await health()).uploadTokens).toBe(0);
    await trust({});
    expect(await health()).toMatchObject({ uploadTokens: 1, state: 'awaiting_first_run' });
    // The job's 30-minute token is not one more connection.
    expect((await exchange(github())).status).toBe(200);
    expect((await health()).uploadTokens).toBe(1);
    // Without the rules, the token a job was given does not keep the project "connected".
    for (const m of (await owner.get(`/o/${orgId}/settings/access`)).text.matchAll(/ci-rules\/([0-9a-f-]{36})\/delete/g)) await owner.post(`/o/${orgId}/settings/ci-rules/${m[1]}/delete`, {});
    expect(await health()).toMatchObject({ uploadTokens: 0, state: 'not_connected' });
  }, 60_000);

  it('a self-managed GitLab listed in HUB_CI_ISSUERS can be chosen in Settings, and its jobs upload', async () => {
    const { owner, orgId, exchange, projectId } = await setUp({ ciIssuers: parseCiIssuers(`gitlab=${OWN_GL}`) });
    const page = (await owner.get(`/o/${orgId}/settings/access`)).text;
    expect(page).toContain(`<option value="${OWN_GL}">GitLab CI (gitlab.example.com)</option>`);
    expect(page).toContain(`<option value="${GL}">GitLab CI</option>`);
    // The form sends the issuer, so the rule is for the self-managed GitLab, not for gitlab.com.
    expect((await owner.post(`/o/${orgId}/settings/ci-rules`, { issuer: OWN_GL, repository: 'acme/billing', ref: 'main', project: projectId })).res.status).toBe(303);
    expect((await owner.get(`/o/${orgId}/settings/access`)).text).toContain('GitLab <span class="muted">(gitlab.example.com)</span>');
    expect((await exchange(gitlab({ iss: OWN_GL }))).status).toBe(200);
    // The same path on gitlab.com is another project: its jobs are not let in by this rule.
    expect((await exchange(gitlab())).status).toBe(401);
    // An issuer this hub does not accept cannot be named in a rule.
    expect((await owner.post(`/o/${orgId}/settings/ci-rules`, { issuer: 'https://evil.example', repository: 'acme/billing', project: projectId })).res.status).toBe(400);
  }, 60_000);

  it('a key id the CI provider does not publish is looked up once, not on every request', async () => {
    const { exchange, trust } = await setUp();
    await trust({});
    expect((await exchange(github())).status).toBe(200);
    const fetchesAfterFirst = fetched.length;
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unknownKey = (kid: string) => `${enc({ alg: 'RS256', kid, typ: 'JWT' })}.${enc({ iss: GH, aud: BASE, exp: now() + 300 })}.${Buffer.from('x').toString('base64url')}`;
    for (const kid of ['made-up-1', 'made-up-2', 'made-up-3']) expect((await exchange(unknownKey(kid))).status).toBe(401);
    expect(fetched.length).toBe(fetchesAfterFirst);
    expect((await exchange(github())).status).toBe(200);
  }, 60_000);

  it('a CI provider that cannot be reached is a 503 to try again, asked once, and not held against the job\'s address', async () => {
    let ahead = 0;
    const { exchange, trust } = await setUp({ now: () => new Date(Date.now() + ahead) });
    await trust({});
    for (const state of ['down', 'garbled'] as const) {
      clearCiKeyCache();
      fetched.length = 0;
      provider = state;
      // Several jobs arrive while the provider is away: each is told to try again, none is refused.
      for (let i = 0; i < 5; i++) {
        const res = await exchange(github());
        expect(res.status, state).toBe(503);
        expect(res.body.error).toContain('Try again');
        expect(res.body.error).not.toContain('ETIMEDOUT');
      }
      // The provider was asked once, not by every request.
      expect(fetched.length, state).toBe(1);
    }
    // Back up, and past the wait after a failure: the same job is let in.
    provider = 'up';
    ahead = 31_000;
    expect((await exchange(github())).status).toBe(200);
  }, 60_000);

  it('the CLI uploads from GitLab CI with only its ID token, and never prints it', async () => {
    const { hub, trust, base, projectId } = await setUp();
    await trust({ provider: 'gitlab' });
    const idToken = gitlab();
    let out = '';
    let err = '';
    const code = await main(['assure', '-c', join(EX, 'kirbege.yml'), '--upload', '--hub-url', 'http://localhost', '--fail-on', 'never'], {
      stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, env: { KIRBEGE_ID_TOKEN: idToken, KIRBEGE_HUB_PROJECT: projectId },
      hubFetch: async (url, init) => {
        const res = await hub.app.request(url.replace('http://localhost', BASE), { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
        return { status: res.status, text: () => res.text() };
      },
    });
    expect(code, err).toBe(0);
    expect(out + err).toContain(`${BASE}${base}`);
    expect(out + err).not.toContain(idToken);
    const runs = await hub.db.system((tx) => tx.query('select 1 from runs'));
    expect(runs.length).toBe(1);
  }, 60_000);
});

describe('CI rule inputs', () => {
  it('normalizes repositories and refs, and reads HUB_CI_ISSUERS', () => {
    expect(normalizeRepository('https://github.com/Acme/Billing.git')).toBe('acme/billing');
    expect(normalizeRepository('group/sub/project')).toBe('group/sub/project');
    expect(normalizeRepository('billing')).toBeNull();
    expect(normalizeRepository('acme/../x y')).toBeNull();
    expect(normalizeRef('')).toBeNull();
    expect(normalizeRef('main')).toBe('refs/heads/main');
    expect(normalizeRef('refs/tags/v1')).toBe('refs/tags/v1');
    expect(normalizeRef('refs/pull/1/merge')).toBeUndefined();
    expect(parseCiIssuers('gitlab=https://gitlab.example.com/')).toContainEqual({ provider: 'gitlab', issuer: 'https://gitlab.example.com' });
    expect(() => parseCiIssuers('gitlab=http://gitlab.example.com')).toThrow(/HUB_CI_ISSUERS/);
  });
});
