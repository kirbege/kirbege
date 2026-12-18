/**
 * The hub's configuration, read from the environment. Pure: it returns what it found, with the reasons the hub must
 * not start (`errors`) and what the operator should know (`warnings`); server.ts logs them and exits.
 *
 *   DATABASE_URL      Postgres connection string. Without it, an embedded database in HUB_DATA_DIR (local use).
 *   HUB_BASE_URL      Public URL (default http://localhost:8787).
 *   PORT              Default 8787.
 *   HUB_HOST          The address the hub listens on (default 127.0.0.1: this machine only). Any other address
 *                     (0.0.0.0, ::, a LAN address) serves other machines and is refused unless HUB_REMOTE_ACCESS=1,
 *                     or HUB_IN_CONTAINER=1 inside a container whose published port decides who can reach it.
 *   HUB_REMOTE_ACCESS 1: the hub is meant to be reached from other machines (a server, a reverse proxy, a tunnel).
 *                     Needs an https HUB_BASE_URL (TLS terminated in front of the hub) and everything https needs: a
 *                     real database, mailer and encryption key. Without it, HUB_BASE_URL must be on this machine.
 *   HUB_IN_CONTAINER  1 (the container image sets it): HUB_HOST may be 0.0.0.0 inside the container's own network,
 *                     where the port publishing (compose.yaml: 127.0.0.1 by default) decides who reaches it.
 *   HUB_PUBLISH_ADDRESS  The host address the container's port is published on (compose.yaml passes it, default
 *                     127.0.0.1), so the hub refuses a non-local one without HUB_REMOTE_ACCESS=1. Required in a
 *                     container listening beyond loopback without HUB_REMOTE_ACCESS=1: the hub cannot see it otherwise.
 *   HUB_RATE_LIMIT_<NAME>  Overrides one request limit, as max/seconds (ratelimit.ts lists the names and defaults).
 *   HUB_DATA_DIR      Where the embedded database lives without DATABASE_URL (default ./.hub-data).
 *   RESEND_API_KEY, HUB_EMAIL_FROM   Email via Resend. Without them, emails are printed (local use only).
 *   HUB_DEV_EMAIL_TO_LOG  1: print every email, sign-in links included, to this process's output instead of sending
 *                     it. For a private demo (for example behind a tunnel). Refused with NODE_ENV=production.
 *   HUB_ENCRYPTION_KEY  32 bytes, base64 (openssl rand -base64 32): encrypts stored credentials (Slack webhooks, Stripe keys).
 *   HUB_ENCRYPTION_KEYS_PREVIOUS  Earlier keys, comma-separated: used only to decrypt (secrets.ts).
 *   HUB_TRUST_PROXY   1 when exactly one reverse proxy in front of the hub appends X-Forwarded-For.
 *   HUB_HOSTED_SCAN   1 to turn on hosted Stripe scans (off by default): admins connect Stripe, or paste a test key.
 *   HUB_STRIPE_APP_CLIENT_ID  The Kirbege Stripe App's client id: offers "Connect Stripe" (OAuth, read-only).
 *   HUB_STRIPE_APP_KEY        The app developer account's key for the token exchange: a restricted key with Write
 *                             on "Connect OAuth" is enough. Allow <HUB_BASE_URL>/stripe/connected as a redirect.
 *   HUB_STRIPE_APP_AUTHORIZE_URL  Optional: another authorize URL (a test install link).
 *   HUB_GOOGLE_CLIENT_ID, HUB_GOOGLE_CLIENT_SECRET  "Continue with Google" (OpenID Connect). Authorized redirect URI:
 *                     <HUB_BASE_URL>/auth/callback/google.
 *   HUB_MICROSOFT_CLIENT_ID, HUB_MICROSOFT_CLIENT_SECRET  "Continue with Microsoft" (Entra app registration, any
 *                     organization's directory and personal accounts). Redirect URI <HUB_BASE_URL>/auth/callback/microsoft;
 *                     add the optional ID token claims "email" and "xms_edov", or work accounts must link from Account.
 *   HUB_WORKOS_API_KEY, HUB_WORKOS_CLIENT_ID  Single sign-on through WorkOS. Redirect URI <HUB_BASE_URL>/sso/callback.
 *                     Setting these loads the Enterprise Edition (src/ee/, Business Source License 1.1): production
 *                     use needs a commercial licence. Without them no code from src/ee/ is loaded.
 *   HUB_WORKOS_WEBHOOK_SECRET  Directory sync: the secret of a WorkOS webhook to <HUB_BASE_URL>/api/webhooks/workos.
 *   HUB_SSO_REDIRECT_ORIGINS  Optional, comma-separated https origins (https://auth.example.com): where the single
 *                     sign-on page may send the browser besides the WorkOS API (its default allowlist). For a WorkOS
 *                     custom authentication domain. Origins only: no path, no wildcard.
 *   HUB_SSO_EVERY_PLAN  1: single sign-on and directory sync for every organization, not only plans that include them.
 *                     For a self-hosted hub with a commercial licence for src/ee/.
 *   HUB_CI_ISSUERS    Optional, comma-separated provider=issuer pairs for CI uploads without a stored token, besides
 *                     GitHub Actions and gitlab.com: gitlab=https://gitlab.example.com (self-managed GitLab),
 *                     github=https://ghe.example.com/_services/token (GitHub Enterprise Server).
 *   HUB_SCHEDULER     0 to run no scheduled jobs in this process (they are claimed in the database, so any
 *                     number of processes may run them; see scheduler.ts).
 *   HUB_DB_STATEMENT_TIMEOUT_MS  The longest one database statement may run, and a transaction may sit idle, in
 *                     milliseconds (default 60000; 0: no limit). Past it Postgres cancels the statement and the
 *                     request is answered 503.
 *   HUB_DB_POOL_MAX   Database connections this process keeps at most (default 10, 1 to 200). Every process has its
 *                     own pool: keep processes x HUB_DB_POOL_MAX under the database's max_connections.
 */
import type { WorkosConfig } from './enterprise.js';
import type { OidcClient } from './oidc.js';
import { DEFAULT_CI_ISSUERS, parseCiIssuers, type CiIssuer } from './ci-identity.js';
import { parseKeyring, type Keyring } from './secrets.js';
import { parseRateLimits, type RateLimits } from './ratelimit.js';
import { DB_POOL_MAX, DB_STATEMENT_TIMEOUT_MS } from './db.js';

/** Who can reach the hub: this machine only, other machines (remote), or a container's published port. */
export type Exposure = 'local' | 'remote' | 'container';

/** A loopback address or name: listening on it, or a base URL on it, reaches this machine only. */
export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h) || h === '::ffff:127.0.0.1';
}

export interface HubEnvConfig {
  baseUrl: string;
  /** The base URL is https: Secure cookies and HSTS, and a real database, mailer and encryption key are required. */
  https: boolean;
  /** HUB_DEV_EMAIL_TO_LOG=1. */
  emailToLog: boolean;
  port: number;
  /** The address to listen on (HUB_HOST, default 127.0.0.1). */
  host: string;
  /** local: loopback only; remote: HUB_REMOTE_ACCESS=1; container: all interfaces inside a container, published on loopback. */
  exposure: Exposure;
  databaseUrl?: string;
  dataDir: string;
  resend?: { apiKey: string; from: string };
  encryptionKey?: Keyring;
  trustProxy: boolean;
  hostedScan: boolean;
  stripeApp?: { clientId: string; appKey: string; authorizeUrl?: string };
  google?: OidcClient;
  microsoft?: OidcClient;
  workos?: WorkosConfig;
  /** HUB_SSO_REDIRECT_ORIGINS: further origins the single sign-on page may refresh to (https, origins only). */
  ssoRedirectOrigins: string[];
  ssoEveryPlan: boolean;
  /** CI providers whose ID tokens may be exchanged for a project token (ci-identity.ts). */
  ciIssuers: CiIssuer[];
  scheduler: boolean;
  rateLimits: RateLimits;
  /** Database limits (db.ts): HUB_DB_STATEMENT_TIMEOUT_MS and HUB_DB_POOL_MAX. */
  db: { statementTimeoutMs: number; poolMax: number };
  /** Each one is a reason not to start. */
  errors: string[];
  warnings: string[];
}

export function readConfig(env: Record<string, string | undefined>): HubEnvConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  const baseUrl = (env.HUB_BASE_URL ?? 'http://localhost:8787').replace(/\/$/, '');
  let hostname = '';
  try { hostname = new URL(baseUrl).hostname; } catch { errors.push('HUB_BASE_URL is not a URL'); }
  const https = baseUrl.startsWith('https://');
  const emailToLog = env.HUB_DEV_EMAIL_TO_LOG === '1';

  // NODE_ENV=production (the container image sets it) is a deployment: sign-in links must never reach a log (anyone
  // who reads the log could sign in as anyone), and a public address must be https (Secure cookies, HSTS).
  if (env.NODE_ENV === 'production') {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    if (emailToLog) errors.push('HUB_DEV_EMAIL_TO_LOG=1 writes sign-in links to the log, which is not allowed with NODE_ENV=production');
    if (!https && !local) errors.push('with NODE_ENV=production, HUB_BASE_URL must be https (session cookies are marked Secure, and HSTS sent, only on https)');
  }
  if (https && !emailToLog && (!env.DATABASE_URL || !env.RESEND_API_KEY || !env.HUB_EMAIL_FROM)) {
    errors.push('an https HUB_BASE_URL needs DATABASE_URL, RESEND_API_KEY and HUB_EMAIL_FROM (or HUB_DEV_EMAIL_TO_LOG=1 for a demo)');
  }

  let encryptionKey: Keyring | undefined;
  let keyUnreadable = false;
  try {
    encryptionKey = parseKeyring(env.HUB_ENCRYPTION_KEY, env.HUB_ENCRYPTION_KEYS_PREVIOUS);
  } catch (err) {
    keyUnreadable = true;
    errors.push((err as Error).message);
  }
  if (https && !emailToLog && !encryptionKey && !keyUnreadable) errors.push('an https HUB_BASE_URL needs HUB_ENCRYPTION_KEY');
  if (!encryptionKey) warnings.push('no HUB_ENCRYPTION_KEY: Slack alerts are unavailable');
  if (emailToLog) warnings.push('demo mode: emails, including sign-in links, are printed to this output instead of sent');

  const resend = !emailToLog && env.RESEND_API_KEY && env.HUB_EMAIL_FROM ? { apiKey: env.RESEND_API_KEY, from: env.HUB_EMAIL_FROM } : undefined;
  if (!resend) warnings.push('sign-in links are written to this process\'s output: anyone who can read it can sign in as anyone. For local development and private demos only.');

  const hostedScan = env.HUB_HOSTED_SCAN === '1';
  if (hostedScan && !encryptionKey) warnings.push('HUB_HOSTED_SCAN=1 needs HUB_ENCRYPTION_KEY: hosted scans are unavailable');
  const stripeApp = env.HUB_STRIPE_APP_CLIENT_ID && env.HUB_STRIPE_APP_KEY
    ? { clientId: env.HUB_STRIPE_APP_CLIENT_ID, appKey: env.HUB_STRIPE_APP_KEY, ...(env.HUB_STRIPE_APP_AUTHORIZE_URL ? { authorizeUrl: env.HUB_STRIPE_APP_AUTHORIZE_URL } : {}) }
    : undefined;
  if (stripeApp && !/^(sk|rk)_(live|test)_[A-Za-z0-9]+$/.test(stripeApp.appKey)) errors.push('HUB_STRIPE_APP_KEY must be a Stripe secret or restricted key');

  // Optional sign-in methods: each needs both of its values, or it is off (and a half-set pair is an error).
  const pair = (name: string, id: string | undefined, secret: string | undefined) => {
    if (Boolean(id) !== Boolean(secret)) errors.push(`${name}: set both the client id and the secret, or neither`);
    return id && secret ? { clientId: id, clientSecret: secret } : undefined;
  };
  const google = pair('Google sign-in', env.HUB_GOOGLE_CLIENT_ID, env.HUB_GOOGLE_CLIENT_SECRET);
  const microsoft = pair('Microsoft sign-in', env.HUB_MICROSOFT_CLIENT_ID, env.HUB_MICROSOFT_CLIENT_SECRET);
  const workosPair = pair('WorkOS single sign-on', env.HUB_WORKOS_CLIENT_ID, env.HUB_WORKOS_API_KEY);
  const workos = workosPair ? { clientId: workosPair.clientId, apiKey: workosPair.clientSecret, ...(env.HUB_WORKOS_WEBHOOK_SECRET ? { webhookSecret: env.HUB_WORKOS_WEBHOOK_SECRET } : {}) } : undefined;

  // A meta refresh may leave the hub only for these origins (and the WorkOS API): each must be a bare https origin.
  const ssoRedirectOrigins: string[] = [];
  for (const entry of (env.HUB_SSO_REDIRECT_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    let u: URL | undefined;
    try { u = new URL(entry); } catch { /* reported below */ }
    const bare = u?.protocol === 'https:' && u.origin === entry.replace(/\/$/, '') && !u.username && !u.password && /^[a-z0-9.-]+$/.test(u.hostname);
    if (u && bare) ssoRedirectOrigins.push(u.origin);
    else errors.push(`HUB_SSO_REDIRECT_ORIGINS: ${entry} is not an https origin (https://host, no path, no wildcard)`);
  }

  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) errors.push('PORT must be a port number');

  // Who can reach the hub. Local by default: listening on 127.0.0.1 and serving an address on this machine. Anything
  // else is said out loud (HUB_REMOTE_ACCESS=1) and must come with TLS and real sign-in, never by falling back.
  const host = (env.HUB_HOST ?? '127.0.0.1').trim();
  const remote = env.HUB_REMOTE_ACCESS === '1';
  const inContainer = env.HUB_IN_CONTAINER === '1';
  if (!host || /\s/.test(host)) errors.push('HUB_HOST must be an address, such as 127.0.0.1');
  const exposure: Exposure = remote ? 'remote' : isLoopback(host) ? 'local' : 'container';
  if (!remote) {
    if (!isLoopback(host) && !inContainer) {
      errors.push(`HUB_HOST=${host} would serve the hub to other machines: set HUB_REMOTE_ACCESS=1 (with an https HUB_BASE_URL behind a TLS proxy) to do that on purpose, or remove HUB_HOST to listen on 127.0.0.1`);
    }
    if (hostname && !isLoopback(hostname)) {
      errors.push(`HUB_BASE_URL ${baseUrl} is not on this machine: serving the hub to others needs HUB_REMOTE_ACCESS=1 (docs/deploy.md, "Remote access")`);
    }
    const published = env.HUB_PUBLISH_ADDRESS?.trim();
    if (inContainer && published && !isLoopback(published)) {
      errors.push(`the container's port is published on ${published}, beyond this machine: set HUB_REMOTE_ACCESS=1 to do that on purpose, or publish it on 127.0.0.1`);
    }
    // The container cannot see where its port is published: `docker run -p 8787:8787` publishes it on every
    // interface, over plain http. So it starts only when told the address (compose.yaml always passes it).
    if (inContainer && !isLoopback(host) && !published) {
      errors.push(`listening on ${host} inside the container, and HUB_PUBLISH_ADDRESS is not set: publish the port on this machine only and say so (docker run -p 127.0.0.1:8787:8787 -e HUB_PUBLISH_ADDRESS=127.0.0.1), or set HUB_REMOTE_ACCESS=1 to serve other machines on purpose`);
    }
  } else {
    if (!https) errors.push('HUB_REMOTE_ACCESS=1 needs an https HUB_BASE_URL: put a TLS-terminating reverse proxy in front of the hub (docs/deploy.md, "Remote access")');
    warnings.push(`remote access is on: the hub listens on ${host}:${port} and serves ${baseUrl} to other machines. Every page and API call needs a session or a token; keep it behind TLS.`);
    if (emailToLog) warnings.push('remote access with HUB_DEV_EMAIL_TO_LOG=1: sign-in links go to this output, so only whoever reads it can sign in. For a private demo only.');
  }

  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) { errors.push(`${name} must be a whole number from ${min} to ${max}`); return fallback; }
    return n;
  };
  const db = { statementTimeoutMs: whole('HUB_DB_STATEMENT_TIMEOUT_MS', DB_STATEMENT_TIMEOUT_MS, 0, 3_600_000), poolMax: whole('HUB_DB_POOL_MAX', DB_POOL_MAX, 1, 200) };

  let ciIssuers = DEFAULT_CI_ISSUERS;
  try { ciIssuers = parseCiIssuers(env.HUB_CI_ISSUERS); } catch (err) { errors.push((err as Error).message); }
  let rateLimits: RateLimits = parseRateLimits({});
  try { rateLimits = parseRateLimits(env); } catch (err) { errors.push((err as Error).message); }

  return {
    baseUrl, https, emailToLog, port, host, exposure, rateLimits, db,
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    dataDir: env.HUB_DATA_DIR ?? './.hub-data',
    ...(resend ? { resend } : {}),
    ...(encryptionKey ? { encryptionKey } : {}),
    trustProxy: env.HUB_TRUST_PROXY === '1',
    hostedScan,
    ...(stripeApp ? { stripeApp } : {}),
    ...(google ? { google } : {}), ...(microsoft ? { microsoft } : {}), ...(workos ? { workos } : {}),
    ssoRedirectOrigins,
    ssoEveryPlan: env.HUB_SSO_EVERY_PLAN === '1',
    ciIssuers,
    scheduler: env.HUB_SCHEDULER !== '0',
    errors, warnings,
  };
}
