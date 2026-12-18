/**
 * CI uploads without a stored token: a GitHub Actions or GitLab CI job proves which repository it runs for with the
 * short-lived ID token its CI gives it (OpenID Connect), and a trust rule of the project (ci_trust_rules, migration
 * 039) says which repository, and optionally which branch or environment, may upload. The hub answers with a project
 * token that expires after CI_TOKEN_TTL_MS, so no long-lived token sits in CI variables.
 *
 * The job names the project it uploads to (KIRBEGE_HUB_PROJECT, not a secret), and only that project's rules are
 * read. A rule is written by whoever administers a project and can name any repository, so it can say who may
 * upload to that project but never where a job's upload goes: found by the repository alone, another organization's
 * rule would receive the job's report, or block the job's own rule.
 *
 * What is checked: the signature (RS256 only) against the issuer's published keys, found through its discovery
 * document; issuer (only those this hub accepts); audience (this hub's own origin, so a token minted for another
 * service is refused); expiry and issue time. Rules match on the repository's path and pin its numeric id and its
 * owner's id at first use: a repository deleted and re-created under the same name, or a renamed owner whose old
 * name someone took, no longer matches. GitHub's `sub` claim changes format for repositories created after
 * 2026-07-15, so it is not used; repository_id and repository_owner_id are (docs.github.com, OIDC reference, read
 * 2026-12-10). GitLab: project_path, project_id, namespace_id, ref, ref_type, ref_protected, environment
 * (docs.gitlab.com, ID token authentication, read 2026-12-10). GitHub jobs get a token only for the events in
 * GITHUB_UPLOAD_EVENTS (event_name): others carry the default branch's ref while acting for someone else.
 */
import { createPublicKey, verify } from 'node:crypto';
import { signingKey, type Jwk, type OidcFetch } from './oidc.js';

/** Clock skew allowed on an ID token's times: it is still accepted up to this long after its exp. */
export const CI_TOKEN_SKEW_S = 60;

/**
 * The GitHub events a job may upload from: each runs code already on the ref it names. Others (pull_request_target,
 * workflow_run, issue_comment, review and discussion events, check runs) carry the default branch's ref while often
 * acting for an outside contributor, so a rule for main would let them in. merge_group runs on GitHub's own
 * gh-readonly-queue ref, which a rule names on purpose.
 */
export const GITHUB_UPLOAD_EVENTS: ReadonlySet<string> = new Set(['push', 'schedule', 'workflow_dispatch', 'release', 'merge_group']);

export const CI_TOKEN_TTL_MS = 30 * 60_000;
export type CiProvider = 'github' | 'gitlab';
export interface CiIssuer { provider: CiProvider; issuer: string }

/** Accepted by every hub. Self-managed GitLab and GitHub Enterprise Server: HUB_CI_ISSUERS (config.ts). */
export const DEFAULT_CI_ISSUERS: CiIssuer[] = [
  { provider: 'github', issuer: 'https://token.actions.githubusercontent.com' },
  { provider: 'gitlab', issuer: 'https://gitlab.com' },
];

/** An issuer as Settings names it: the two every hub accepts by name, one from HUB_CI_ISSUERS with its host. */
export function ciIssuerLabel(i: CiIssuer): string {
  const name = i.provider === 'github' ? 'GitHub Actions' : 'GitLab CI';
  return DEFAULT_CI_ISSUERS.some((d) => d.issuer === i.issuer) ? name : `${name} (${new URL(i.issuer).host})`;
}

export class CiTokenError extends Error {}

/** What a verified CI ID token says about the job, the same shape for GitHub and GitLab. */
export interface CiIdentity {
  provider: CiProvider;
  issuer: string;
  /** owner/name (GitHub) or group/subgroup/project (GitLab), lowercased. */
  repository: string;
  repositoryId: string;
  ownerId: string;
  /** refs/heads/<branch> or refs/tags/<tag> (GitHub: also refs/pull/<n>/merge). */
  ref: string;
  /** GitLab: whether the ref is protected. GitHub: null (its rules use branch protection on the repository). */
  refProtected: boolean | null;
  environment: string | null;
  /**
   * GitLab: whether the environment is protected (only then does GitLab limit who may deploy to it). GitHub: null
   * (its token does not say whether an environment has protection rules).
   */
  environmentProtected: boolean | null;
  /** The token's own id (jti) and its expiry (exp, seconds): an ID token is exchanged once (routes/ci.ts). */
  jti: string;
  exp: number;
  /** The workflow run (GitHub run_id) or pipeline (GitLab pipeline_id), for the audit log. */
  runId: string | null;
}

const keyCache = new Map<string, { at: number; keys: Jwk[] }>();
const KEY_REFETCH_MS = 60_000;
/** For tests: forget cached discovery documents and keys. */
export function clearCiKeyCache(): void { keyCache.clear(); failedAt.clear(); }

/** The CI provider could not be asked for its keys (it is down, slow, or answered something unreadable): try again later. */
export class CiUnavailableError extends Error {}
const failedAt = new Map<string, number>();
const RETRY_AFTER_FAILURE_MS = 30_000;
export const CI_UNAVAILABLE_RETRY_S = RETRY_AFTER_FAILURE_MS / 1000;

/** The issuer's signing keys, through its discovery document. The keys must be served from the issuer's own host. */
async function issuerKeys(fetchImpl: OidcFetch, issuer: string, kid: string, now: number): Promise<Jwk | undefined> {
  const cached = keyCache.get(issuer);
  const hit = cached && now - cached.at < 3_600_000 ? cached.keys.find((k) => signingKey(k, kid)) : undefined;
  if (hit) return hit;
  // A key id the issuer did not publish a minute ago is most likely made up: asked again at most once a minute, so
  // tokens naming keys that do not exist cannot make this hub fetch from the CI provider on every request. (A key
  // the issuer has just rotated in is known a minute late at worst.)
  if (cached && now - cached.at < KEY_REFETCH_MS) return undefined;
  // The same after a failed lookup: a provider that is down is not asked again by every request that arrives.
  const failed = failedAt.get(issuer);
  if (failed !== undefined && now - failed < RETRY_AFTER_FAILURE_MS) throw new CiUnavailableError('the CI provider\'s signing keys could not be read');
  let keys: Jwk[];
  try {
    keys = await fetchKeys(fetchImpl, issuer);
  } catch (err) {
    // What the provider's documents say (a keys address elsewhere, no keys named) is a refusal, and is not retried
    // sooner either; anything else (no answer, an answer that is not JSON) means the provider could not be asked.
    failedAt.set(issuer, now);
    if (err instanceof CiTokenError) throw err;
    throw new CiUnavailableError('the CI provider\'s signing keys could not be read');
  }
  failedAt.delete(issuer);
  keyCache.set(issuer, { at: now, keys });
  // signingKey: a key the issuer publishes for encryption, or for another algorithm, signs nothing here.
  return keys.find((k) => signingKey(k, kid));
}

async function fetchKeys(fetchImpl: OidcFetch, issuer: string): Promise<Jwk[]> {
  const disco = await fetchImpl(`${issuer}/.well-known/openid-configuration`);
  if (disco.status !== 200) throw new CiUnavailableError('discovery');
  const jwksUri = ((await disco.json()) as { jwks_uri?: unknown } | null)?.jwks_uri;
  if (typeof jwksUri !== 'string') throw new CiTokenError('the CI provider\'s discovery document names no keys');
  let u: URL;
  try { u = new URL(jwksUri); } catch { throw new CiTokenError('the CI provider\'s keys address is not a URL'); }
  if (u.protocol !== 'https:' || u.host !== new URL(issuer).host) throw new CiTokenError('the CI provider\'s keys are not on its own host');
  const res = await fetchImpl(u.toString());
  if (res.status !== 200) throw new CiUnavailableError('keys');
  const keys = ((await res.json()) as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new CiUnavailableError('keys');
  return keys.filter((k): k is Jwk => Boolean(k) && typeof k === 'object');
}

function part(s: string | undefined): Record<string, unknown> {
  if (!s) throw new CiTokenError('malformed ID token');
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* falls through */ }
  throw new CiTokenError('malformed ID token');
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 255 ? v : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : null);

/** Verifies a CI ID token for this hub (audience: its origin) and returns who the job is. */
export async function verifyCiToken(idToken: string, o: { audience: string; issuers: CiIssuer[]; fetch: OidcFetch; now: Date }): Promise<CiIdentity> {
  if (idToken.length > 8192) throw new CiTokenError('ID token is too long');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new CiTokenError('malformed ID token');
  const header = part(parts[0]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new CiTokenError('unexpected ID token algorithm (RS256 only)');
  // The issuer is read before the signature is checked only to choose whose keys to check it with: it must be one
  // this hub accepts, so nobody can point the hub at keys of their own.
  const unverified = part(parts[1]);
  const issuer = o.issuers.find((i) => i.issuer === unverified.iss);
  if (!issuer) throw new CiTokenError('ID token from a CI provider this hub does not accept');
  const jwk = await issuerKeys(o.fetch, issuer.issuer, header.kid, o.now.getTime());
  if (!jwk || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') throw new CiTokenError('unknown ID token signing key');
  // A key that cannot be read, or a signature of the wrong shape, is a token that does not verify, not a fault here.
  let verified = false;
  try {
    const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    verified = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, 'base64url'));
  } catch { verified = false; }
  if (!verified) throw new CiTokenError('ID token signature does not verify');
  const c = unverified;

  const t = o.now.getTime() / 1000;
  const skew = CI_TOKEN_SKEW_S;
  if (typeof c.exp !== 'number' || c.exp < t - skew) throw new CiTokenError('ID token expired');
  if (typeof c.iat === 'number' && c.iat > t + skew) throw new CiTokenError('ID token issued in the future');
  if (typeof c.nbf === 'number' && c.nbf > t + skew) throw new CiTokenError('ID token not valid yet');
  const aud = c.aud;
  if (!(aud === o.audience || (Array.isArray(aud) && aud.length === 1 && aud[0] === o.audience))) {
    throw new CiTokenError(`ID token is for another audience: ask your CI for one with audience ${o.audience}`);
  }
  // GitHub and GitLab both give each ID token its own id: without one, the hub could not refuse a token used twice.
  const jti = str(c.jti);
  if (!jti || jti.length > 255) throw new CiTokenError('ID token without its id (jti)');
  const exp = c.exp;

  if (issuer.provider === 'github') {
    const repository = str(c.repository); const repositoryId = str(c.repository_id); const ownerId = str(c.repository_owner_id); const ref = str(c.ref);
    if (!repository || !repositoryId || !ownerId || !ref) throw new CiTokenError('ID token without the repository claims');
    // Only events that run the ref's own code get a token, whatever the rule (GITHUB_UPLOAD_EVENTS).
    const event = str(c.event_name);
    if (!event || !GITHUB_UPLOAD_EVENTS.has(event)) {
      throw new CiTokenError(`A ${event ?? 'job without an event_name'}${event ? ' job' : ''} cannot get a token: only push, schedule, workflow_dispatch, release and merge_group jobs can, because other events can run someone else's code under the branch's name.`);
    }
    return { provider: 'github', issuer: issuer.issuer, repository: repository.toLowerCase(), repositoryId, ownerId, ref, refProtected: null, environment: str(c.environment), environmentProtected: null, runId: str(c.run_id), jti, exp };
  }
  const repository = str(c.project_path); const repositoryId = str(c.project_id); const ownerId = str(c.namespace_id); const name = str(c.ref);
  if (!repository || !repositoryId || !ownerId || !name) throw new CiTokenError('ID token without the project claims');
  const ref = c.ref_type === 'tag' ? `refs/tags/${name}` : `refs/heads/${name}`;
  const refProtected = c.ref_protected === true || c.ref_protected === 'true';
  const environmentProtected = c.environment_protected === true || c.environment_protected === 'true';
  return { provider: 'gitlab', issuer: issuer.issuer, repository: repository.toLowerCase(), repositoryId, ownerId, ref, refProtected, environment: str(c.environment), environmentProtected, runId: str(c.pipeline_id), jti, exp };
}

export interface CiRule { id: string; org_id: string; project_id: string; provider: CiProvider; issuer: string; repository: string; repository_id: string | null; owner_id: string | null; ref: string | null; environment: string | null; scope: 'read' | 'write' }

/**
 * Whether a rule lets this job in. Ids are compared once pinned (the first exchange pins them, ci-routes); a rule
 * with a ref or environment needs exactly that one. A GitLab rule's ref must also be protected, so a merge request
 * pipeline (ref_protected false) cannot pose as the branch. A rule with an environment and no ref needs the environment
 * to be known protected: any job on any branch can name an unprotected environment, so by itself that name limits
 * nothing. GitLab's token says whether it is; GitHub's does not, so a GitHub rule with an environment needs a ref
 * (the settings form refuses one without).
 */
export function ruleMatches(r: CiRule, id: CiIdentity): boolean {
  if (r.provider !== id.provider || r.issuer !== id.issuer || r.repository !== id.repository) return false;
  if (r.repository_id !== null && r.repository_id !== id.repositoryId) return false;
  if (r.owner_id !== null && r.owner_id !== id.ownerId) return false;
  if (r.ref !== null && (r.ref !== id.ref || id.refProtected === false)) return false;
  if (r.environment !== null && (r.environment !== id.environment || (r.ref === null && id.environmentProtected !== true))) return false;
  return true;
}

/**
 * The access a rule gives. Uploads need a rule that names a branch or tag (or, on GitLab, a protected environment):
 * with neither, any branch of the repository could upload, a pull request's branch included. A rule saved with upload
 * access and no ref (possible before this check) gives read access only, and Settings says so.
 */
export function effectiveScope(r: Pick<CiRule, 'provider' | 'ref' | 'environment' | 'scope'>): 'read' | 'write' {
  return r.scope === 'write' && (r.ref !== null || (r.provider === 'gitlab' && r.environment !== null)) ? 'write' : 'read';
}

/** A repository path as people type it: owner/name, or a GitLab group path. Lowercased; null if not one. */
export function normalizeRepository(s: string): string | null {
  const v = s.trim().replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
  return /^[a-z0-9_.-]+(\/[a-z0-9_.-]+)+$/.test(v) && v.length <= 255 ? v : null;
}

/** A branch, tag or full ref: a bare name means a branch. Empty: any ref. */
export function normalizeRef(s: string): string | null | undefined {
  const v = s.trim();
  if (!v) return null;
  const ref = v.startsWith('refs/') ? v : `refs/heads/${v}`;
  return /^refs\/(heads|tags)\/[^\s~^:?*[\\]{1,240}$/.test(ref) ? ref : undefined;
}

/** HUB_CI_ISSUERS: "gitlab=https://gitlab.example.com,github=https://ghe.example.com/_services/token". */
export function parseCiIssuers(raw: string | undefined): CiIssuer[] {
  const extra: CiIssuer[] = [];
  for (const item of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(github|gitlab)=(https:\/\/[^\s,]+?)\/?$/.exec(item);
    if (!m) throw new Error(`HUB_CI_ISSUERS: "${item}" is not provider=https://issuer (provider github or gitlab)`);
    extra.push({ provider: m[1] as CiProvider, issuer: m[2]! });
  }
  return [...DEFAULT_CI_ISSUERS, ...extra.filter((e) => !DEFAULT_CI_ISSUERS.some((d) => d.issuer === e.issuer))];
}
