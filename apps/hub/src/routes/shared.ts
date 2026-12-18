/** Shared by the hub's route modules: the context every module gets, and small helpers. */
import { effectivePolicy, NO_ENTERPRISE, WORKOS_API_DEFAULT } from '../enterprise.js';
import { Hono, type Context } from 'hono';
import { makeLimiters } from '../ratelimit.js';
import { getConnInfo } from '@hono/node-server/conninfo';
import { sha256 } from '../crypto.js';
import { endSession, membershipsOf, recentlyConfirmed, ROLE_RANK, type Membership, type Role, type SessionInfo, type SessionUser } from '../auth.js';
import { approvalRequested, relyingParty } from '../passkeys.js';
import { HubError, listProjects, projectBySlug, type Project } from '../orgs.js';
import { scanAlerts, type ScanDeps, type StripeAppConfig } from '../hosted-scan.js';
import { Notifier } from '../notify.js';
import { SORT_KEYS, type Filters, type SortKey } from '../queries.js';
import { issueCounts, projectHealth } from '../workspace.js';
import { layout, type PageContext } from '../views/html.js';
import { RECOVERY_PATHS, type RecoveryPath } from '@kirbege/core';
import type { HubConfig } from '../app.js';
import { exactMinor } from '@kirbege/core';
import type { Materiality } from '../totals.js';

export const SESSION_COOKIE = 'kb_session';
/** Issues per page in the list. */
export const PAGE_SIZE = 50;

/** scripts: the page runs /static/passkey.js, so its Content-Security-Policy allows scripts from this origin. */
export type Env = { Variables: {
  user: SessionUser | null; session: string | null; sessionInfo: SessionInfo | null; requestId: string; scripts?: boolean;
  /** A limit counted per organization (app.ts, classifyRequest), still to be counted: orgAccess does, once access is known. */
  orgLimit?: 'scan';
} };

/** A path on this hub to return to after signing in, or null: organization pages and the Account page only, no scheme, host or `//`. */
export function safeNext(p: string | undefined | null): string | null {
  if (!p || p.length > 300) return null;
  if (/\/\.{1,2}(\/|\?|$)/.test(p)) return null; // no . or .. segments
  if (/^\/account(\?[A-Za-z0-9_=&.-]*)?$/.test(p)) return p;
  return /^\/o\/[A-Za-z0-9-]+(\/[A-Za-z0-9_.-]+)*(\?[A-Za-z0-9_=&.-]*)?$/.test(p) ? p : null;
}

/**
 * Where to send the browser after a sign-in or a confirmation: `next` when safeNext still accepts it, else home.
 * `next` was checked when it was read, but it may have waited in auth_flows meanwhile: checked again at the redirect,
 * so a stored row or a future caller cannot send anyone to another site.
 */
export function localRedirect(next: string | null | undefined, fallback = '/'): string {
  return safeNext(next) ?? fallback;
}

/** What every route module shares: configuration, services, and the session and access helpers. */
export function makeHubContext(app: Hono<Env>, cfg: HubConfig) {
  const { db, log } = cfg;
  const now = cfg.now ?? (() => new Date());
  // One clock for the application and for what its transactions stamp (the audit log's times).
  if (cfg.now) db.clock = cfg.now;
  // Single sign-on needs both WorkOS credentials and the Enterprise Edition; without either it is off.
  const enterprise = cfg.workos && cfg.enterprise ? cfg.enterprise : NO_ENTERPRISE;
  const ssoAvailable = enterprise !== NO_ENTERPRISE;
  const ssoAllowed = (o: { plan: string; ssoAddon: boolean }) => enterprise.ssoAllowed(o, Boolean(cfg.ssoEveryPlan));
  const origin = new URL(cfg.baseUrl).origin;
  // Where a page's meta refresh may go besides this hub's own paths: only single sign-on uses one (/sso/start, to
  // WorkOS), so the WorkOS API's origin when single sign-on is on, and HUB_SSO_REDIRECT_ORIGINS. Nothing otherwise.
  const refreshOrigins: readonly string[] = ssoAvailable ? [new URL(cfg.workos?.apiBase ?? WORKOS_API_DEFAULT).origin, ...(cfg.ssoRedirectOrigins ?? [])] : [];
  // Request limits in the database (ratelimit.ts): sign-in links per email address (5 per 15 minutes, 20 a day: without
  // the daily cap, many addresses sending 5 every 15 minutes could flood one inbox), sign-in attempts per client
  // address, and the API, export, scan, settings and account limits. Each can be changed with HUB_RATE_LIMIT_<NAME>.
  const limiters = makeLimiters(db, cfg.rateLimits);
  const { perEmail, perEmailDay, perIp, perIpAuth } = limiters;
  const rp = relyingParty(cfg.baseUrl);
  const notifier = new Notifier(db, cfg.mailer, log, cfg.encryptionKey, cfg.fetch, now);
  const stripeApp: StripeAppConfig | undefined = cfg.stripeApp ? { ...cfg.stripeApp, redirectUri: `${origin}/stripe/connected` } : undefined;
  const stripeAuthorizeOrigin = stripeApp ? new URL(stripeApp.authorizeUrl ?? 'https://marketplace.stripe.com/oauth/v2/authorize').origin : '';
  const scanDeps: ScanDeps = {
    db, encryptionKey: cfg.encryptionKey, now, ...(cfg.stripeFetch ? { stripeFetch: cfg.stripeFetch } : {}), ...(stripeApp ? { stripeApp } : {}),
    log,
    afterIngest: scanAlerts(notifier, cfg.baseUrl),
  };

  const csrfFor = (session: string) => sha256(`${session}:csrf`).slice(0, 32);

  const page = (c: Context<Env>, ctx: Omit<PageContext, 'user' | 'csrf' | 'refreshOrigins'>, body: Parameters<typeof layout>[1], status: 200 | 400 | 403 | 404 = 200) => {
    const user = c.get('user');
    const session = c.get('session');
    return c.html(layout({ ...ctx, refreshOrigins, ...(user ? { user: { email: user.email } } : {}), ...(session ? { csrf: csrfFor(session) } : {}) }, body), status);
  };

  const requireUser = (c: Context<Env>): SessionUser => {
    const user = c.get('user');
    if (!user) throw new RedirectToLogin();
    return user;
  };

  /**
   * Sensitive actions (API tokens, members, credentials, security settings, passkeys, linked accounts, exports):
   * the session must have confirmed who it is in the last 10 minutes, by signing in or on /confirm. `back` is the
   * page to return to (a POST cannot be replayed after confirming, so the person submits it again there).
   */
  const requireConfirmed = (c: Context<Env>, back: string) => {
    const info = c.get('sessionInfo');
    if (!info || !recentlyConfirmed(info, now())) throw new NeedsConfirmation(safeNext(back));
  };

  /** The user's role in the organization in the URL, or 404 (not 403: do not reveal that it exists). */
  const orgAccess = async (c: Context<Env>, min: Role = 'viewer'): Promise<{ user: SessionUser; m: Membership; memberships: Membership[] }> => {
    const user = requireUser(c);
    const memberships = await membershipsOf(db, user.userId);
    const m = memberships.find((x) => x.orgId === c.req.param('org'));
    if (!m) throw new HubError('No such organization', 404);
    await enforceSignInRules(c, m);
    if (ROLE_RANK[m.role] < ROLE_RANK[min]) throw new HubError(`This needs the ${min} role`, 403);
    // A limit shared by the whole organization (scans) is counted here, after the membership and role checks, never
    // from the path alone: someone outside the organization, or without the role, cannot use up its allowance.
    const pending = c.get('orgLimit');
    if (pending) {
      c.set('orgLimit', undefined);
      const r = await limiters[pending].hit(`org:${m.orgId}`, now());
      if (!r.allowed) throw new TooManyRequests(r.retryAfterS);
    }
    return { user, m, memberships };
  };

  const projectAccess = async (c: Context<Env>, min: Role = 'viewer') => {
    const a = await orgAccess(c, min);
    const at = now();
    const { project, projects, counts, health } = await db.tenant(a.m.orgId, async (tx) => {
      const project = await projectBySlug(tx, c.req.param('project') ?? '');
      return { project, projects: await listProjects(tx), counts: project ? await issueCounts(tx, project.id, at) : null, health: project ? await projectHealth(tx, project.id, at) : null };
    }, a.user.userId);
    if (!project) throw new HubError('No such project', 404);
    const base = `/o/${a.m.orgId}/p/${project.slug}`;
    const ctx = (title: string, nav: PageContext['nav'], trail?: PageContext['trail']): Omit<PageContext, 'user' | 'csrf'> => ({
      title, nav, org: { id: a.m.orgId, name: a.m.orgName, role: a.m.role }, project, projects,
      ...(counts ? { counts } : {}), ...(health ? { integrations: health.state } : {}), ...(trail ? { trail } : {}),
    });
    return { ...a, project, base, ctx, health: health!, counts: counts! };
  };

  /**
   * The organization's sign-in rules (Settings → Security): a session older than its limit is ended; a session that
   * did not sign in the way the organization requires is shown how to (SignInRequired), not let in.
   */
  const enforceSignInRules = async (c: Context<Env>, m: Membership) => {
    const info = c.get('sessionInfo');
    if (!info) throw new RedirectToLogin();
    if (m.sessionMaxHours && now().getTime() - info.createdAt.getTime() > m.sessionMaxHours * 3_600_000) {
      const session = c.get('session');
      if (session) await endSession(db, session);
      throw new RedirectToLogin();
    }
    // "Single sign-on only" while the plan no longer includes it: passkey or single sign-on, so nobody is locked out.
    const rules = { ...m, signInPolicy: effectivePolicy(m.signInPolicy, ssoAllowed(m)) };
    if (!meetsPolicy(rules, info)) {
      // Used a passkey that this organization has not approved: say so, or the person would just use it again.
      // Its admins are shown the passkey only if the person asks (POST /o/:org/passkey-request), never for coming here:
      // signing in opens a person's oldest organization by itself, and they may have been added to it unasked.
      const used = info.passkeyAt !== null && info.passkey !== null && !passkeyCounts(m.orgId, info) ? info.passkey.id : null;
      const approval = used === null ? null : { passkeyId: used, requested: await db.tenant(m.orgId, (tx) => approvalRequested(tx, used), c.get('user')?.userId) };
      throw new SignInRequired(m.orgId, m.orgName, rules.signInPolicy as 'passkey' | 'sso', m.role === 'owner', ssoAllowed(m), approval);
    }
  };

  /** The project's materiality threshold, in minor units of its currency (0: fold nothing). */
  const materialityOf = (p: Project): Materiality => ({ minor: exactMinor(p.materiality_minor ?? 0), currency: p.materiality_currency ?? null, digits: p.materiality_digits ?? 2 });

  const filtersFrom = (c: Context<Env>): Filters => {
    const q = (k: string) => { const v = c.req.query(k); return v && v.length <= 300 ? v : undefined; };
    const f: Filters = {};
    for (const k of ['category', 'customer', 'confidence', 'status', 'period', 'group', 'provider', 'resolution'] as const) { const v = q(k); if (v) f[k] = v; }
    const path = q('path');
    if (path && (RECOVERY_PATHS as string[]).includes(path)) f.path = path as RecoveryPath;
    const direction = c.req.query('direction');
    if (direction === 'under' || direction === 'over') f.direction = direction;
    f.now = now();
    const assignee = q('assignee');
    if (assignee) f.assignee = assignee === 'me' ? (c.get('user')?.userId ?? '00000000-0000-0000-0000-000000000000') : assignee;
    if (q('active') === '1') f.active = true;
    if (q('pending') === '1') f.pending = true;
    const search = q('q');
    if (search?.trim()) f.q = search.trim().slice(0, 100);
    const sort = q('sort');
    if (sort && (SORT_KEYS as readonly string[]).includes(sort)) f.sort = sort as SortKey;
    if (q('dir') === 'asc' || q('dir') === 'desc') f.dir = q('dir') as 'asc' | 'desc';
    const pageNo = Number(q('page') ?? '1');
    if (Number.isInteger(pageNo) && pageNo > 1 && pageNo <= 1000) f.offset = (pageNo - 1) * PAGE_SIZE;
    return f;
  };

  return { app, cfg, db, log, now, origin, limiters, enterprise, ssoAvailable, ssoAllowed, perEmail, perEmailDay, perIp, perIpAuth, rp, requireConfirmed, notifier, stripeApp, stripeAuthorizeOrigin, scanDeps, csrfFor, page, requireUser, orgAccess, projectAccess, materialityOf, filtersFrom };
}

export type HubContext = ReturnType<typeof makeHubContext>;

export class RedirectToLogin extends Error {}

/** Over a request limit: 429, with Retry-After. */
export class TooManyRequests extends HubError {
  constructor(readonly retryAfterS: number, message = 'Too many requests. Wait a little and try again.') { super(message, 429); }
}

/** A sensitive action needs a fresh confirmation: off to /confirm, then back to `next`. */
export class NeedsConfirmation extends Error {
  constructor(readonly next: string | null) { super('confirmation needed'); }
}

/**
 * The organization requires a stronger sign-in than this session's. approval: the session used a passkey the
 * organization has not approved, and whether the person asked for that.
 */
export class SignInRequired extends Error {
  constructor(readonly orgId: string, readonly orgName: string, readonly policy: 'passkey' | 'sso', readonly owner: boolean, readonly ssoIncluded = true, readonly approval: { passkeyId: string; requested: boolean } | null = null) { super('sign-in required'); }
}

/**
 * Whether a session satisfies an organization's sign-in policy:
 *   any: every session; passkey: a passkey, or this organization's single sign-on; sso: this organization's single
 *   sign-on, or for owners a passkey (so a broken identity provider cannot lock the organization out).
 */
export function meetsPolicy(m: Pick<Membership, 'orgId' | 'role' | 'signInPolicy'>, s: Pick<SessionInfo, 'method' | 'ssoOrgId' | 'passkeyAt' | 'passkey'>): boolean {
  const sso = s.method === 'sso' && s.ssoOrgId === m.orgId;
  const passkey = passkeyCounts(m.orgId, s);
  if (m.signInPolicy === 'passkey') return sso || passkey;
  if (m.signInPolicy === 'sso') return sso || (m.role === 'owner' && passkey);
  return true;
}

/**
 * Whether this session used a passkey that counts for the organization: using one (signing in with it, or "Use my
 * passkey"), never only adding one; and a passkey this organization approved (migration 038),
 * because adding one needs only an email confirmation: whoever holds the mailbox could add their own.
 */
export function passkeyCounts(orgId: string, s: Pick<SessionInfo, 'passkeyAt' | 'passkey'>): boolean {
  return s.passkeyAt !== null && s.passkey?.approvedFor.includes(orgId) === true;
}

/** The client's address for rate limits: the proxy's header only when a trusted proxy sets it. */
export function clientAddress(c: Parameters<typeof getConnInfo>[0], trustProxy: boolean): string {
  if (trustProxy) {
    // The last entry: the one the trusted proxy appended. Earlier entries came from the client, who can write anything.
    const forwarded = c.req.header('X-Forwarded-For')?.split(',').at(-1)?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown'; // not served by Node (tests call app.request directly)
  }
}

