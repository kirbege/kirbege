/**
 * CI uploads without a stored token (ci-identity.ts): the exchange a CI job calls, and the trust rules admins keep in
 * Settings → API access.
 */
import { bodyLimit } from 'hono/body-limit';
import { hashSecret, newSecret, uuid } from '../crypto.js';
import { createHash } from 'node:crypto';
import { CI_TOKEN_SKEW_S, CI_TOKEN_TTL_MS, CI_UNAVAILABLE_RETRY_S, CiTokenError, CiUnavailableError, DEFAULT_CI_ISSUERS, effectiveScope, normalizeRef, normalizeRepository, ruleMatches, verifyCiToken, type CiIdentity, type CiProvider, type CiRule } from '../ci-identity.js';
import { audit, HubError } from '../orgs.js';
import { clientAddress, TooManyRequests, type HubContext } from './shared.js';
import { boundedFetch } from '@kirbege/core';

export interface CiRuleRow { id: string; project: string; project_id: string; provider: CiProvider; issuer: string; repository: string; repository_id: string | null; ref: string | null; environment: string | null; scope: 'read' | 'write'; created_at: Date; last_used_at: Date | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function registerCiRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, limiters, orgAccess, requireConfirmed } = h;
  const issuers = cfg.ciIssuers ?? DEFAULT_CI_ISSUERS;
  const ciFetch = cfg.ciFetch ?? boundedFetch(10_000);
  const audience = new URL(cfg.baseUrl).origin;

  // ---------------------------------------------------------------- the exchange (a CI job, no session)

  app.post('/api/v1/ci/token', bodyLimit({ maxSize: 16_384, onError: (c) => c.json({ error: 'Request is too large' }, 413) }), async (c) => {
    const address = `ip:${clientAddress(c, Boolean(cfg.trustProxy))}`;
    const refuse = async (message: string, status: 400 | 401 = 401) => {
      const r = await limiters.apiAuthFailures.hit(address, now());
      if (!r.allowed) throw new TooManyRequests(r.retryAfterS, 'Too many refused requests from this address. Wait and try again.');
      return c.json({ error: message }, status);
    };
    const shape = 'Send JSON: {"id_token": "<your CI\'s ID token>", "project": "<the project id shown with the trust rule>"}';
    let body: { id_token?: unknown; project?: unknown };
    try { body = await c.req.json(); } catch { return refuse(shape, 400); }
    if (!body || typeof body !== 'object' || typeof body.id_token !== 'string') return refuse(shape, 400);
    // The job names the project it uploads to. A rule says who may upload; it must never also decide where an upload
    // goes: any organization can write a rule naming any repository, so a rule found by the repository alone would
    // let a stranger's rule take a job's report into their project, or stand in the way of the job's own rule.
    const project = typeof body.project === 'string' ? body.project.trim().toLowerCase() : '';
    if (!UUID.test(project)) return refuse('Name the project to upload to: set KIRBEGE_HUB_PROJECT to the project id shown with the trust rule (Settings → API access).', 400);
    let id: CiIdentity;
    try {
      id = await verifyCiToken(body.id_token, { audience, issuers, fetch: ciFetch, now: now() });
    } catch (err) {
      if (err instanceof CiTokenError) return refuse(`The CI ID token was refused: ${err.message}`);
      // The CI provider did not answer: not the job's doing, so it does not count against its address, and the
      // answer says to try again rather than a bare 500.
      if (err instanceof CiUnavailableError) {
        log.warn('ci provider keys unavailable', { id: c.get('requestId'), status: 503 });
        c.header('Retry-After', String(CI_UNAVAILABLE_RETRY_S));
        return c.json({ error: 'The hub could not read the CI provider\'s signing keys to check the ID token. Try again in a minute.' }, 503);
      }
      throw err;
    }
    // The named project's rules for this repository (a system query, like resolving a token: the project's
    // organization is not known until a rule is found). Rules add up: the job gets the widest access a matching rule
    // gives, the oldest such rule first.
    const rules = (await db.system((tx) => tx.query<CiRule>(
      'select id, org_id, project_id, provider, issuer, repository, repository_id, owner_id, ref, environment, scope from ci_trust_rules where project_id = $1 and issuer = $2 and repository = $3 order by created_at, id',
      [project, id.issuer, id.repository]))).filter((r) => ruleMatches(r, id)).map((r) => ({ ...r, scope: effectiveScope(r) }));
    // The same answer whether the project does not exist, has no rule for this repository, or has one for another
    // ref: nothing about any organization's projects or rules is told.
    const noRule = `No trust rule of that project lets ${id.repository} (${id.ref}${id.environment ? `, environment ${id.environment}` : ''}) upload. Check KIRBEGE_HUB_PROJECT, or add a rule in Settings → API access.`;
    const rule = rules.find((r) => r.scope === 'write') ?? rules[0];
    if (!rule) return refuse(noRule);
    const r = await limiters.apiRead.hit(`project:${rule.project_id}`, now());
    if (!r.allowed) throw new TooManyRequests(r.retryAfterS, 'Too many API requests for this project. Wait and try again.');
    // One exchange per ID token: a token copied from a job's log or environment gets nothing a second time. Kept until
    // the token can no longer be accepted (its exp, the allowed clock skew and a minute more), as a hash of its issuer
    // and id (system role; purged daily).
    const jtiHash = createHash('sha256').update(`${id.issuer}\u0000${id.jti}`).digest('hex');
    const first = await db.system((tx) => tx.query('insert into ci_token_uses (jti_hash, expires_at) values ($1, to_timestamp($2)) on conflict do nothing returning 1', [jtiHash, id.exp + CI_TOKEN_SKEW_S + 60]));
    if (first.length === 0) return refuse('This CI ID token was already exchanged: ask your CI for a new one in each job.');

    const secret = newSecret('kbk_');
    const expiresAt = new Date(now().getTime() + CI_TOKEN_TTL_MS);
    const issued = await db.tenant(rule.org_id, async (tx) => {
      // Pins the repository's and its owner's ids at first use, only if still unpinned (two first jobs at once agree).
      const [still] = await tx.query<{ id: string }>(
        `update ci_trust_rules set last_used_at = $2, repository_id = coalesce(repository_id, $3), owner_id = coalesce(owner_id, $4)
         where id = $1 and (repository_id is null or repository_id = $3) and (owner_id is null or owner_id = $4) returning id`,
        [rule.id, now(), id.repositoryId, id.ownerId]);
      if (!still) return null;
      const tokenId = uuid();
      await tx.query('insert into api_tokens (id, org_id, project_id, name, token_hash, prefix, scope, expires_at, ci_rule_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
        tokenId, rule.org_id, rule.project_id, `CI: ${id.repository}`.slice(0, 80), hashSecret(secret), secret.slice(0, 8), rule.scope, expiresAt, rule.id,
      ]);
      await audit(tx, rule.org_id, { type: 'token', id: tokenId }, 'token.issued_to_ci', rule.id, { repository: id.repository, ref: id.ref, ...(id.environment ? { environment: id.environment } : {}), ...(id.runId ? { run: id.runId } : {}) });
      return tokenId;
    });
    if (!issued) return refuse(noRule);
    log.info('ci token issued', { id: c.get('requestId'), project: rule.project_id });
    return c.json({ token: secret, expires_at: expiresAt.toISOString(), scope: rule.scope });
  });

  // ---------------------------------------------------------------- trust rules (Settings → API access)

  app.post('/o/:org/settings/ci-rules', async (c) => {
    const a = await orgAccess(c, 'admin');
    requireConfirmed(c, `/o/${a.m.orgId}/settings/access`);
    const body = await c.req.parseBody();
    // The form names the issuer (a hub with HUB_CI_ISSUERS has several of one provider: gitlab.com and a
    // self-managed GitLab). A request naming only the provider gets that provider's default issuer.
    const named = String(body.issuer ?? '');
    const issuer = named ? issuers.find((i) => i.issuer === named) : issuers.find((i) => i.provider === String(body.provider ?? ''));
    if (!issuer) throw new HubError('Choose the CI the job runs on: GitHub Actions, GitLab CI, or one this hub lists in HUB_CI_ISSUERS');
    const provider = issuer.provider;
    const repository = normalizeRepository(String(body.repository ?? ''));
    if (!repository) throw new HubError(provider === 'github' ? 'Enter the repository as owner/name' : 'Enter the project path, as group/project');
    const ref = normalizeRef(String(body.ref ?? ''));
    if (ref === undefined) throw new HubError('Enter a branch (main), a tag (refs/tags/v1), or leave it empty for any');
    const environment = String(body.environment ?? '').trim() || null;
    if (environment && environment.length > 255) throw new HubError('Environment names are at most 255 characters');
    // GitHub's ID token does not say whether an environment has protection rules, and a workflow on any branch can
    // name one that has none: alone, the name would limit nothing. (GitLab's token says, and ruleMatches checks it.)
    if (provider === 'github' && environment && ref === null) {
      throw new HubError('On GitHub, name the branch as well as the environment: a workflow on any branch can name an environment that has no protection rules, and the hub cannot tell whether it has them');
    }
    const scope = body.scope === 'read' ? 'read' : 'write';
    if (scope === 'write' && effectiveScope({ provider, ref, environment, scope }) !== 'write') {
      throw new HubError(provider === 'gitlab'
        ? 'To let jobs upload, name a branch or tag (or a protected environment): with neither, any branch could upload. Leave both empty only for read-only access.'
        : 'To let jobs upload, name a branch or tag: with none, any branch could upload, a pull request\'s included. Leave it empty only for read-only access.');
    }
    const projectId = String(body.project ?? '');
    await db.tenant(a.m.orgId, async (tx) => {
      if ((await tx.query('select 1 from projects where id = $1', [projectId])).length === 0) throw new HubError('Unknown project', 404);
      const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from ci_trust_rules') as [{ n: number }];
      if (n >= 50) throw new HubError('An organization has at most 50 CI trust rules');
      const id = uuid();
      await tx.query('insert into ci_trust_rules (id, org_id, project_id, provider, issuer, repository, ref, environment, scope, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [id, a.m.orgId, projectId, provider, issuer.issuer, repository, ref, environment, scope, a.user.userId]);
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'ci_rule.created', id, { provider, repository, ref, environment, scope });
    }, a.user.userId);
    return c.redirect(`/o/${a.m.orgId}/settings/access#ci-rules`, 303);
  });

  // Removing a rule protects the organization, so like revoking a token it needs no confirmation. Tokens it gave
  // to CI jobs end with it (on delete cascade).
  app.post('/o/:org/settings/ci-rules/:id/delete', async (c) => {
    const a = await orgAccess(c, 'admin');
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HubError('No such rule', 404);
    await db.tenant(a.m.orgId, async (tx) => {
      const [gone] = await tx.query<{ repository: string }>('delete from ci_trust_rules where id = $1 returning repository', [id]);
      if (!gone) throw new HubError('No such rule', 404);
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'ci_rule.deleted', id, { repository: gone.repository });
    }, a.user.userId);
    return c.redirect(`/o/${a.m.orgId}/settings/access#ci-rules`, 303);
  });
}

/** The organization's rules, for Settings (inside db.tenant). */
export async function listCiRules(tx: { query<T>(sql: string, params?: unknown[]): Promise<T[]> }): Promise<CiRuleRow[]> {
  return tx.query<CiRuleRow>(
    `select r.id, p.name as project, p.id as project_id, r.provider, r.issuer, r.repository, r.repository_id, r.ref, r.environment, r.scope, r.created_at, r.last_used_at
     from ci_trust_rules r join projects p on p.id = r.project_id order by r.created_at desc`);
}
