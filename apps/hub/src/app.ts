/**
 * The hub web app: dashboard (sessions) and the upload API (project tokens).
 *
 * Security:
 * - Every tenant read and write goes through db.tenant (row-level security), after checking the user's role.
 * - Cookies are HttpOnly, SameSite=Lax, Secure in production. Every form POST carries a CSRF token derived
 *   from the session, and must come from this origin.
 * - Strict Content-Security-Policy: no scripts; styles, fonts and images from this origin only. The pages that use passkeys (sign-in,
 *   Account, confirm) run one script, /static/passkey.js, from this origin; no other page may run any. The policy,
 *   directive by directive: contentSecurityPolicy() below and docs/security/HTML_RENDERING.md.
 * - Sign-in: email link, passkey, Google, Microsoft or single sign-on (routes/auth.ts, routes/account.ts).
 *   Sensitive actions need a confirmation in the last 10 minutes; organizations can require passkeys or single
 *   sign-on and a shorter session lifetime (routes/shared.ts).
 * - Logs carry request IDs, routes, statuses and durations; never secrets, emails or report contents.
 */
import type { CiIssuer } from './ci-identity.js';
import type { EncryptionKey } from './secrets.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { isDbBusy, type Db } from './db.js';
import { errorText, thrownAt, type Logger } from './log.js';
import type { Mailer } from './mail.js';
import { safeEqual, uuid } from './crypto.js';
import { CSS, CSS_BR, CSS_GZIP, CSS_VERSION, FAVICON_SVG, FONTS, LACE_SVG } from './assets.js';
import { sessionUser } from './auth.js';
import { HubError } from './orgs.js';
import { type StripeAppConfig } from './hosted-scan.js';
import type { FetchLike as StripeFetch } from '@kirbege/stripe';
import { type FetchImpl } from './notify.js';
import { layout } from './views/html.js';
import { errorPage, SERVER_FAULTS, serverErrorPage } from './views/pages.js';
import { makeHubContext, NeedsConfirmation, RedirectToLogin, safeNext, SESSION_COOKIE, SignInRequired, TooManyRequests, type Env } from './routes/shared.js';
import type { RateLimits } from './ratelimit.js';
import { registerAccountRoutes } from './routes/account.js';
import { signInRequiredPage } from './views/account.js';
import type { OidcClient, OidcFetch } from './oidc.js';
import type { Enterprise, WorkosConfig, WorkosFetch } from './enterprise.js';
import { registerApiRoutes } from './routes/api.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerCloseRoutes } from './routes/close.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerCiRoutes } from './routes/ci.js';
import { MinorUnitRangeError } from '@kirbege/core';

export { safeNext } from './routes/shared.js';


export interface HubConfig {
  db: Db;
  mailer: Mailer;
  log: Logger;
  /** Public URL, e.g. https://hub.example.com. Used for links in emails and the origin check. */
  baseUrl: string;
  /** Secure cookies and HSTS. True in production. */
  secure: boolean;
  now?: () => Date;
  /**
   * Whether a reverse proxy in front of the hub sets X-Forwarded-For (HUB_TRUST_PROXY=1). Without one, a client
   * could write that header itself and dodge the per-address sign-in limit, so it is ignored by default.
   */
  trustProxy?: boolean;
  /** Encrypts stored credentials (Slack webhooks). Without it, Slack cannot be set up. */
  encryptionKey?: EncryptionKey;
  /** HTTP for Slack (tests inject a fake). */
  fetch?: FetchImpl;
  /** HUB_HOSTED_SCAN=1: admins may store a restricted Stripe key per project, and the hub scans Stripe itself. */
  hostedScan?: boolean;
  /** HTTP for the hosted scan's Stripe reads (tests inject a fake). */
  stripeFetch?: StripeFetch;
  /** The hub's Stripe App, for "Connect Stripe" (OAuth, read-only permissions). The redirect is <baseUrl>/stripe/connected. */
  stripeApp?: Omit<StripeAppConfig, 'redirectUri'>;
  /** "Continue with Google" / "Continue with Microsoft" (OpenID Connect). Redirects: <baseUrl>/auth/callback/google, …/microsoft. */
  google?: OidcClient;
  microsoft?: OidcClient;
  /** HTTP for Google and Microsoft (tests inject a fake). */
  oidcFetch?: OidcFetch;
  /** Single sign-on and directory sync through WorkOS. Redirect: <baseUrl>/sso/callback; webhook: <baseUrl>/api/webhooks/workos. */
  workos?: WorkosConfig;
  /** HTTP for WorkOS (tests inject a fake). */
  workosFetch?: WorkosFetch;
  /**
   * The Enterprise Edition (src/ee/, Business Source License 1.1), loaded by the entry point only when WorkOS is
   * configured. Without it single sign-on and directory sync are off (enterprise.ts).
   */
  enterprise?: Enterprise;
  /**
   * HUB_SSO_REDIRECT_ORIGINS: origins a meta refresh may go to besides this hub's paths and the WorkOS API (a WorkOS
   * custom authentication domain). Every other refresh target is dropped (views/html.ts, safeRefresh).
   */
  ssoRedirectOrigins?: string[];
  /** HUB_SSO_EVERY_PLAN=1: single sign-on for every organization, whatever its plan (a self-hosted hub with an enterprise licence). */
  ssoEveryPlan?: boolean;
  /** CI providers accepted for uploads without a stored token (ci-identity.ts); GitHub Actions and gitlab.com if unset. */
  ciIssuers?: CiIssuer[];
  /** HTTP for the CI providers' discovery documents and keys (tests inject a fake). */
  ciFetch?: OidcFetch;
  /** Request limits (HUB_RATE_LIMIT_<NAME>); the defaults in ratelimit.ts otherwise. */
  rateLimits?: RateLimits;
  /**
   * Host names the hub answers to. Set for a local-only hub (server.ts): its base URL's host and the loopback names,
   * so a web page elsewhere cannot reach it through DNS rebinding. Unset: any host (remote deployments, tests).
   */
  allowedHosts?: string[];
}

/**
 * Which request limit (ratelimit.ts) a signed-in page request falls under, and whose count it is ("user" or the organization in the path),
 * or null for requests that are not limited here (pages, sign-in, the API, which limits itself).
 */
export function classifyRequest(method: string, path: string, query = ''): { limit: 'export' | 'admin' | 'account' | 'write'; by: 'user' } | { limit: 'scan'; by: 'org' } | null {
  if (path.startsWith('/api/') || path.startsWith('/static/')) return null;
  // Hono answers a HEAD by running the GET route and dropping the body: the same work, so the same limit.
  if (method === 'GET' || method === 'HEAD') {
    // The audit log with ?full=1 recomputes every hash in the organization's chain from its first entry: as heavy
    // as exporting it, and counted as one.
    if (/^\/o\/[^/]+\/audit$/.test(path) && new URLSearchParams(query).get('full') === '1') return { limit: 'export', by: 'user' };
    if (/^\/o\/[^/]+\/(p\/[^/]+\/[^/]+\.csv|audit\.csv|settings\/export)$/.test(path)) return { limit: 'export', by: 'user' };
    if (/^\/o\/[^/]+\/p\/[^/]+\/evidence\/[^/]+\/(pack\.md|events\.csv)$/.test(path)) return { limit: 'export', by: 'user' };
    return null;
  }
  if (method !== 'POST') return null;
  if (/^\/o\/[^/]+\/settings\/projects\/[^/]+\/scan$/.test(path) || /^\/o\/[^/]+\/p\/[^/]+\/sample$/.test(path)) return { limit: 'scan', by: 'org' };
  if (/^\/o\/[^/]+\/settings(\/|$)/.test(path)) return { limit: 'admin', by: 'user' };
  if (/^\/(account|confirm|logout-all)(\/|$)/.test(path)) return { limit: 'account', by: 'user' };
  if (/^\/o\//.test(path) || path === '/onboarding') return { limit: 'write', by: 'user' };
  return null;
}

/**
 * The Content-Security-Policy of every answer. Each directive, and why:
 *   default-src 'none'         Anything not named below (objects, frames, media, workers, manifests) is refused.
 *   script-src 'self'          Only on pages that set c.set('scripts', true) (sign-in, Account, confirm, sign-in
 *                              required): /static/passkey.js. Never 'unsafe-inline' or 'unsafe-eval', so an injected
 *                              <script> or on*= attribute does not run even if escaping were bypassed. Every other
 *                              page has no script-src at all, so default-src 'none' refuses every script there.
 *   connect-src 'self'         Same pages only: passkey.js posts to /auth/passkey/*.
 *   require-trusted-types-for 'script'; trusted-types 'none'
 *                              DOM sinks (innerHTML, eval, javascript: navigations) refuse strings, and no policy may
 *                              be made to allow them. passkey.js uses none (textContent, location.assign of a path).
 *   style-src, img-src, font-src 'self'   hub.css, the fonts, the favicon. No inline style attributes in pages.
 *   form-action 'self' (+ Stripe's authorize origin when Connect Stripe is set up): forms post here only; the Stripe
 *                              form redirects there. Single sign-on leaves by meta refresh instead (safeRefresh).
 *   frame-ancestors 'none'     No page may be framed (clickjacking).
 *   base-uri 'none'            An injected <base> cannot re-point relative links and form actions.
 */
export function contentSecurityPolicy(o: { scripts: boolean; formTargets: string[] }): string {
  const scripts = o.scripts ? " script-src 'self'; connect-src 'self';" : '';
  const forms = o.formTargets.map((t) => ` ${t}`).join('');
  return `default-src 'none';${scripts} style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'${forms}; frame-ancestors 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types 'none'`;
}

const PASSKEY_JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'static', 'passkey.js'), 'utf8');

export function createHubApp(cfg: HubConfig): Hono<Env> {
  const app = new Hono<Env>();
  const h = makeHubContext(app, cfg);
  const { db, log, now, origin, stripeAuthorizeOrigin, csrfFor } = h;

  app.use('*', async (c, next) => {
    const requestId = uuid();
    c.set('requestId', requestId);
    const started = performance.now();
    await next();
    c.header('X-Request-Id', requestId);
    // form-action also allows Stripe's authorize page when Connect Stripe is set up: "Connect Stripe" is a form post
    // that redirects there, and browsers apply form-action to the redirect.
    // Single sign-on is not listed: WorkOS redirects on to each customer's identity provider, which no list can name,
    // so /sso/start answers with a page that moves on by meta refresh, which form-action does not govern.
    c.header('Content-Security-Policy', contentSecurityPolicy({ scripts: Boolean(c.get('scripts')), formTargets: [stripeAuthorizeOrigin].filter(Boolean) }));
    c.header('X-Content-Type-Options', 'nosniff');
    // No camera, microphone, location or payment APIs; and no cross-origin window or resource sharing (the hub loads
    // nothing from another origin, and Connect Stripe is a redirect, not a popup).
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Embedder-Policy', 'require-corp');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on form posts, which the origin check refuses.
    c.header('Referrer-Policy', 'same-origin');
    if (cfg.secure) c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!c.req.path.startsWith('/static/')) c.header('Cache-Control', 'no-store');
    if (c.req.path !== '/healthz') log.info('request', { id: requestId, method: c.req.method, route: c.req.routePath, status: c.res.status, ms: Math.round(performance.now() - started) });
  });

  // A local-only hub answers only to its own address and the loopback names: a page on another site that points its
  // own domain at 127.0.0.1 (DNS rebinding) gets a refusal, not the dashboard. The health check is exempt: container
  // health checks call it by address.
  if (cfg.allowedHosts) {
    const allowed = new Set(cfg.allowedHosts.map((x) => x.toLowerCase()));
    app.use('*', async (c, next) => {
      if (c.req.path === '/healthz') return next();
      const host = (c.req.header('Host') ?? '').toLowerCase().replace(/:\d+$/, '');
      if (!allowed.has(host)) return c.text('This hub answers only on its own address.', 421);
      return next();
    });
  }

  // Health check for the host and the container: the process is up and the database answers. No session, no
  // details: a load balancer calls it every few seconds.
  app.get('/healthz', async (c) => {
    try {
      await db.system((tx) => tx.query('select 1'));
      return c.text('ok');
    } catch {
      return c.text('database unavailable', 503);
    }
  });

  // Sessions for everything but the API.
  app.use('*', async (c, next) => {
    c.set('user', null);
    c.set('session', null);
    c.set('sessionInfo', null);
    // Nor for the stylesheet, fonts, script and icon: they are the same for everyone, a page asks for several, and
    // each lookup is a database transaction.
    const path = c.req.path;
    if (!path.startsWith('/api/') && !path.startsWith('/static/') && path !== '/favicon.ico') {
      const secret = getCookie(c, SESSION_COOKIE);
      if (secret && /^kbs_[0-9A-Za-z]{43}$/.test(secret)) {
        const found = await sessionUser(db, secret, now());
        if (found) { c.set('user', { userId: found.userId, email: found.email }); c.set('session', secret); c.set('sessionInfo', found.session); }
      }
    }
    await next();
  });

  // Form posts are small (the largest, a bulk decision, is a few kilobytes): refuse big bodies before reading them.
  // API uploads set their own limits per route.
  const formLimit = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.html(layout({ title: 'Too large' }, errorPage(413, 'That form is too large.')), 413) });
  app.use('*', async (c, next) => (c.req.method === 'POST' && !c.req.path.startsWith('/api/') ? formLimit(c, next) : next()));

  // Form posts must come from this site and carry the session's CSRF token.
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && !c.req.path.startsWith('/api/')) {
      const o = c.req.header('Origin');
      if (o && o !== origin) return c.html(layout({ title: 'Not allowed' }, errorPage(403, 'This form was sent from another site.')), 403);
      const session = c.get('session');
      // Without a session there is no CSRF token to check (sign-in), so the post must show it came from this hub:
      // its Origin, or failing that its Referer (sent same-origin under our Referrer-Policy). Neither: refused, so a
      // page elsewhere cannot sign a visitor in to an account it chose.
      const referer = c.req.header('Referer');
      if (!session && !o && !(referer && (referer === origin || referer.startsWith(`${origin}/`)))) {
        return c.html(layout({ title: 'Not allowed' }, errorPage(403, 'This form was sent from another site.')), 403);
      }
      if (session) {
        // all: true, because Hono caches the first parse and the bulk form repeats its "id" field.
        const body = await c.req.parseBody({ all: true });
        if (typeof body.csrf !== 'string' || !safeEqual(body.csrf, csrfFor(session))) {
          return c.html(layout({ title: 'Not allowed' }, errorPage(403, 'The form expired. Go back, reload and try again.')), 403);
        }
      }
    }
    await next();
  });

  // After the origin and CSRF checks, so a forged post from another site cannot use up someone's allowance.
  // Request limits for signed-in people (ratelimit.ts): exports, scans, settings and account changes, and other
  // changes, counted per person (or per organization for scans), so opening more sessions is no way around them.
  // Sign-in and the API keep their own limits (routes/auth.ts, routes/api.ts).
  app.use('*', async (c, next) => {
    const user = c.get('user');
    const kind = user ? classifyRequest(c.req.method, c.req.path, new URL(c.req.url).search) : null;
    if (user && kind) {
      // A limit per organization (scans) is counted by orgAccess, once the route has checked that this person may do
      // this there: counted here, from the path, anyone signed in could use up another organization's allowance.
      // Here the request counts as a change by this person, so refused attempts are limited too.
      if (kind.by === 'org') c.set('orgLimit', kind.limit);
      const r = await h.limiters[kind.by === 'org' ? 'write' : kind.limit].hit(`user:${user.userId}`, now());
      if (!r.allowed) throw new TooManyRequests(r.retryAfterS);
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof RedirectToLogin) {
      // Back to the page asked for after signing in (a link from an alert): only this hub's own pages.
      const next = c.req.method === 'GET' ? safeNext(new URL(c.req.url).pathname + new URL(c.req.url).search) : null;
      return c.redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login', 303);
    }
    if (err instanceof NeedsConfirmation) {
      return c.redirect(err.next ? `/confirm?next=${encodeURIComponent(err.next)}` : '/confirm', 303);
    }
    if (err instanceof SignInRequired) {
      c.set('scripts', true);
      const session = c.get('session');
      return c.html(layout({ title: 'Sign-in required', scripts: true, ...(c.get('user') ? { user: { email: c.get('user')!.email } } : {}), ...(session ? { csrf: h.csrfFor(session) } : {}) },
        signInRequiredPage({ orgName: err.orgName, orgId: err.orgId, policy: err.policy, owner: err.owner, sso: h.ssoAvailable && err.ssoIncluded, approval: err.approval === null ? null : err.approval.requested ? 'requested' : 'needed', csrf: session ? h.csrfFor(session) : '' })), 403);
    }
    if (err instanceof HubError) {
      if (err.status === 401) c.header('WWW-Authenticate', 'Bearer');
      if (err instanceof TooManyRequests) {
        c.header('Retry-After', String(err.retryAfterS));
        log.warn('rate limited', { id: c.get('requestId'), route: c.req.routePath, status: 429 });
      }
      if (c.req.path.startsWith('/api/')) return c.json({ error: err.message }, err.status);
      return c.html(layout({ title: 'Error' }, errorPage(err.status, err.message)), err.status);
    }
    // The database refused a value as not being of its column's type (SQLSTATE 22P02): an id in the address or a form
    // that is not an id. The request's mistake, answered as one; left as a fault, anyone could fill the error log and
    // set off its alerts by typing junk into an address. Logged all the same, with the route, in case the value was
    // the hub's own.
    // The same for a date the database cannot read or that is no date (22007, 22008: "2026-02-31"). The routes check
    // the dates they take; this is what is left if one does not.
    const sqlState = (err as { code?: unknown }).code;
    if (sqlState === '22P02' || sqlState === '22007' || sqlState === '22008') {
      log.warn('a value the database refused as malformed', { id: c.get('requestId'), route: c.req.routePath, status: 400 });
      const message = sqlState === '22P02' ? 'That address or form names something by an id that is not one.' : 'That address or form holds a date that is not one.';
      if (c.req.path.startsWith('/api/')) return c.json({ error: message }, 400);
      return c.html(layout({ title: 'Error' }, errorPage(400, message)), 400);
    }
    // No database connection in time, or a statement the database cancelled at its time limit (db.ts): the hub is
    // overloaded or its database is not answering. The transaction was rolled back; the client is told to come back.
    if (isDbBusy(err)) {
      log.error('database busy', { id: c.get('requestId'), route: c.req.routePath, status: 503, error: err.name, message: errorText(err) });
      c.header('Retry-After', '5');
      if (c.req.path.startsWith('/api/')) return c.json({ error: `${SERVER_FAULTS.busy} Reference: ${c.get('requestId')}`, requestId: c.get('requestId') }, 503);
      return c.html(layout({ title: 'Error' }, serverErrorPage('busy', c.get('requestId'))), 503);
    }
    // The message with addresses and URLs taken out (errorText), and where it was thrown: enough to find the bug,
    // without report contents or secrets.
    log.error('unhandled', { id: c.get('requestId'), route: c.req.routePath, error: err.name, message: errorText(err), at: thrownAt(err) });
    // An amount or a total past what a JSON integer holds exactly (2^53 - 1 minor units): refused, with the reason,
    // instead of being returned rounded. Reports are checked for this on upload, so only sums across runs get here.
    // Past this point the answer is a 5xx: a fixed sentence and the request ID, never the error's message, stack or a
    // database's words (they are in the log line above, through errorText).
    if (err instanceof MinorUnitRangeError) {
      if (c.req.path.startsWith('/api/')) return c.json({ error: `${SERVER_FAULTS.amount_too_large} Reference: ${c.get('requestId')}`, requestId: c.get('requestId') }, 500);
      return c.html(layout({ title: 'Error' }, serverErrorPage('amount_too_large', c.get('requestId'))), 500);
    }
    if (c.req.path.startsWith('/api/')) return c.json({ error: 'internal error', requestId: c.get('requestId') }, 500);
    return c.html(layout({ title: 'Error' }, serverErrorPage('internal', c.get('requestId'))), 500);
  });

  app.get('/favicon.ico', (c) => {
    c.header('Content-Type', 'image/svg+xml');
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(FAVICON_SVG);
  });

  app.get('/static/passkey.js', (c) => { c.header('Content-Type', 'text/javascript; charset=utf-8'); c.header('Cache-Control', 'public, max-age=3600'); return c.body(PASSKEY_JS); });
  app.get('/static/hub.css', (c) => {
    c.header('Content-Type', 'text/css; charset=utf-8');
    // Pages ask for it by its content's hash (?v=), so that address never changes meaning: a year, immutable. Without
    // the current hash (a page from an older release, or none), an hour, as before.
    c.header('Cache-Control', c.req.query('v') === CSS_VERSION ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
    c.header('Vary', 'Accept-Encoding');
    const accepts = c.req.header('Accept-Encoding') ?? '';
    if (/\bbr\b/.test(accepts)) { c.header('Content-Encoding', 'br'); return c.body(new Uint8Array(CSS_BR)); }
    if (/\bgzip\b/.test(accepts)) { c.header('Content-Encoding', 'gzip'); return c.body(new Uint8Array(CSS_GZIP)); }
    return c.body(CSS);
  });
  app.get('/static/guilloche.svg', (c) => { c.header('Content-Type', 'image/svg+xml'); c.header('Cache-Control', 'public, max-age=604800'); return c.body(LACE_SVG); });
  app.get('/static/fonts/:file', (c) => {
    const font = FONTS.get(c.req.param('file'));
    if (!font) return c.notFound();
    c.header('Content-Type', 'font/woff2');
    c.header('Cache-Control', 'public, max-age=604800');
    return c.body(new Uint8Array(font));
  });


  registerApiRoutes(h);
  registerAuthRoutes(h);
  registerAccountRoutes(h);
  registerDashboardRoutes(h);
  registerCloseRoutes(h);
  registerSettingsRoutes(h);
  registerCiRoutes(h);

  return app;
}
