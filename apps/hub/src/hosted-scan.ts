/**
 * Hosted Stripe scan: the hub runs `kirbege scan` itself for a project, on a schedule or on request, and ingests
 * the findings like an upload. Off unless the server sets HUB_HOSTED_SCAN=1 and an admin saves a key.
 *
 * What is different from everything else in the hub: the hub then holds a Stripe credential. Two ways in:
 *   - Connect Stripe (OAuth, a Stripe App; needs HUB_STRIPE_APP_* on the server). The customer approves read-only
 *     permissions in Stripe, so Stripe itself refuses any write, and can revoke access from their own dashboard.
 *     The hub stores the refresh token only; an access token (1 hour) exists in memory during a scan. This is the
 *     only way to scan a LIVE account.
 *   - A pasted restricted TEST key (rk_test_), to try it out. Live keys are refused: a pasted key's permissions
 *     cannot be checked, it never expires, and the customer cannot see or revoke it from Stripe's app list.
 *   Either way:
 *   - Credentials are encrypted with HUB_ENCRYPTION_KEY (AES-256-GCM), bound to their project (a ciphertext moved to
 *     another row will not decrypt), never shown (a key shows as a hint), never logged: errors are redacted.
 *   - The scan sends GET requests only. Connecting, saving and removing are admin actions in the audit log.
 *   - A scan reads Stripe only. It cannot see your own records, so the report says what it could not check.
 */
import { exchangeStripeOAuth, scanStripe, scanToReports, StripeApiError, StripeClient, StripeOAuthError, StripeReconcileError, StripeSafetyError, stripeAuthorizeUrl, redact, type FetchLike } from '@kirbege/stripe';
import { newSecret, sha256 } from './crypto.js';
import type { Db } from './db.js';
import { audit, HubError } from './orgs.js';
import { decrypt, encrypt, type EncryptionKey } from './secrets.js';
import { ingestReport, type IngestResult } from './reports.js';
import { alertAfterIngest } from './alerts.js';
import type { Notifier } from './notify.js';
import { globalFetch, HttpAbortError, HttpResponseTooLargeError, HttpTimeoutError } from '@kirbege/core';
import { errorText, type Logger } from './log.js';

const KEY = /^rk_test_[A-Za-z0-9]{20,}$/;
export const keyAad = (projectId: string) => `project:${projectId}:stripe-key`;
export const refreshAad = (projectId: string) => `project:${projectId}:stripe-refresh`;

/** The hub's Stripe App (HUB_STRIPE_APP_CLIENT_ID, HUB_STRIPE_APP_KEY). Without it, "Connect Stripe" is not offered. */
export interface StripeAppConfig {
  clientId: string;
  /** The app developer's own key, for the token exchange: a restricted key with Write on Connect OAuth is enough. */
  appKey: string;
  /** Where Stripe sends the user back: <HUB_BASE_URL>/stripe/connected, listed in the app's allowed_redirect_uris. */
  redirectUri: string;
  /** Default: Stripe's marketplace authorize URL. A test install link can point elsewhere. */
  authorizeUrl?: string;
}

export function keyHint(key: string): string {
  return `${key.slice(0, 8)}…${key.slice(-4)}`;
}

/** Saves (or with an empty key, removes) the project's restricted Stripe key, encrypted. */
export async function saveStripeKey(db: Db, orgId: string, projectId: string, userId: string, key: string, encryptionKey: EncryptionKey | undefined): Promise<void> {
  const k = key.trim();
  if (k !== '' && !KEY.test(k)) {
    throw new HubError(/^(sk|rk)_live_/.test(k)
      ? 'Live accounts connect through Stripe ("Connect Stripe"), with read-only permissions you approve in Stripe and can revoke there. A pasted key is for test mode only.'
      : /^sk_/.test(k)
        ? 'That is a secret key: it can change anything in the account. Create a restricted test key (rk_test_...) with Read access to Billing Meters, Invoices and Prices, and paste that.'
        : 'Paste a restricted Stripe test key: rk_test_...');
  }
  if (k !== '' && !encryptionKey) throw new HubError('This hub has no HUB_ENCRYPTION_KEY, so it cannot store a key', 400);
  await db.tenant(orgId, async (tx) => {
    const rows = await tx.query<{ id: string }>(
      'update projects set stripe_key_encrypted = $2, stripe_key_hint = $3, last_scan_error = null where id = $1 returning id',
      [projectId, k ? encrypt(encryptionKey!, k, keyAad(projectId)) : null, k ? keyHint(k) : null],
    );
    if (!rows[0]) throw new HubError('No such project', 404);
    await audit(tx, orgId, { type: 'user', id: userId }, k ? 'project.stripe_key_saved' : 'project.stripe_key_removed', projectId, k ? { hint: keyHint(k), mode: 'test' } : {});
  }, userId);
}

export async function setScanSchedule(db: Db, orgId: string, projectId: string, userId: string, hours: number | null): Promise<void> {
  if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 168)) throw new HubError('Scan every 1 to 168 hours, or never');
  await db.tenant(orgId, async (tx) => {
    await tx.query('update projects set scan_every_hours = $2 where id = $1', [projectId, hours]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'project.scan_schedule', projectId, { hours });
  }, userId);
}

/** "Connect Stripe": a single-use state (stored hashed, 10 minutes), then Stripe's authorize page. */
export async function startStripeConnect(db: Db, app: StripeAppConfig, orgId: string, projectId: string, userId: string, now: Date): Promise<string> {
  const state = newSecret('mtst_');
  await db.tenant(orgId, async (tx) => {
    const [p] = await tx.query<{ id: string }>('select id from projects where id = $1', [projectId]);
    if (!p) throw new HubError('No such project', 404);
    await tx.query('delete from stripe_oauth_states where expires_at < $1', [now]);
    await tx.query('insert into stripe_oauth_states (state_hash, org_id, project_id, user_id, expires_at) values ($1, $2, $3, $4, $5)',
      [sha256(state), orgId, projectId, userId, new Date(now.getTime() + 10 * 60_000)]);
  }, userId);
  return stripeAuthorizeUrl({ clientId: app.clientId, redirectUri: app.redirectUri, state, ...(app.authorizeUrl ? { authorizeUrl: app.authorizeUrl } : {}) });
}

/**
 * Stripe sent the user back. The state must be one this user started in the last 10 minutes (used once); the caller
 * then checks they are still an admin there. The code is exchanged at once (Stripe: valid 5 minutes).
 */
export async function takeStripeConnectState(db: Db, state: string, userId: string, now: Date): Promise<{ orgId: string; projectId: string }> {
  const [row] = await db.system((tx) => tx.query<{ org_id: string; project_id: string; user_id: string; expires_at: Date }>(
    'delete from stripe_oauth_states where state_hash = $1 returning org_id, project_id, user_id, expires_at', [sha256(state)]));
  if (!row || row.user_id !== userId || new Date(row.expires_at) < now) throw new HubError('This Stripe connection link has expired or was started by someone else. Start again from Settings → Stripe scan.', 400);
  return { orgId: row.org_id, projectId: row.project_id };
}

export async function finishStripeConnect(deps: ScanDeps, at: { orgId: string; projectId: string }, userId: string, code: string): Promise<{ livemode: boolean }> {
  if (!deps.stripeApp) throw new HubError('This hub has no Stripe app configured', 404);
  if (!deps.encryptionKey) throw new HubError('This hub has no HUB_ENCRYPTION_KEY, so it cannot keep a Stripe connection', 400);
  let token;
  try {
    token = await exchangeStripeOAuth(deps.stripeFetch ?? globalFetch, deps.stripeApp.appKey, { code });
  } catch (err) {
    // Stripe's refusal (it answered: status set) is shown; a network failure, or anything else, is a fixed sentence,
    // with the detail (host names, errno) in the log only.
    if (err instanceof StripeOAuthError && err.status > 0) throw new HubError(`${err.message}. Start again from Settings → Stripe scan.`, 409);
    deps.log?.warn('stripe connect failed', { org: at.orgId, project: at.projectId, error: (err as Error)?.name ?? 'unknown', message: errorText(err) });
    throw new HubError(STRIPE_UNREACHABLE, 409);
  }
  await deps.db.tenant(at.orgId, async (tx) => {
    const rows = await tx.query('update projects set stripe_refresh_encrypted = $2, stripe_account = $3, stripe_livemode = $4, stripe_connected_at = $5, last_scan_error = null where id = $1 returning id',
      [at.projectId, encrypt(deps.encryptionKey!, token.refreshToken, refreshAad(at.projectId)), token.account ?? null, token.livemode, deps.now()]);
    if (!rows[0]) throw new HubError('No such project', 404);
    await audit(tx, at.orgId, { type: 'user', id: userId }, 'project.stripe_connected', at.projectId, { account: token.account ?? null, mode: token.livemode ? 'live' : 'test' });
  }, userId);
  return { livemode: token.livemode };
}

/** Forgets the connection here. Revoking it in Stripe (uninstalling the app) is the customer's step: we say so. */
export async function disconnectStripe(db: Db, orgId: string, projectId: string, userId: string): Promise<void> {
  await db.tenant(orgId, async (tx) => {
    await tx.query('update projects set stripe_refresh_encrypted = null, stripe_account = null, stripe_livemode = null, stripe_connected_at = null where id = $1', [projectId]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'project.stripe_disconnected', projectId, {});
  }, userId);
}

export interface ScanDeps {
  db: Db;
  encryptionKey: EncryptionKey | undefined;
  stripeApp?: StripeAppConfig;
  /** Stripe HTTP (tests inject a fake). */
  stripeFetch?: FetchLike;
  now: () => Date;
  /** Where a scan's internal failure is logged (the project shows only a fixed sentence). */
  log?: Logger;
  /** Alerts after each ingested report, as an upload would raise them. */
  afterIngest: (orgId: string, projectId: string, result: IngestResult, period: { start: string; end: string }) => Promise<unknown>;
}

/** Runs one project's scan now; returns the runs it created. Errors are stored on the project, redacted. */
export async function runHostedScan(deps: ScanDeps, orgId: string, projectId: string, actor: { type: 'user' | 'system'; id: string }): Promise<{ runs: string[]; findings: number }> {
  const [p] = await deps.db.tenant(orgId, (tx) => tx.query<{ stripe_key_encrypted: string | null; stripe_refresh_encrypted: string | null }>(
    'select stripe_key_encrypted, stripe_refresh_encrypted from projects where id = $1', [projectId]));
  if (!p?.stripe_key_encrypted && !p?.stripe_refresh_encrypted) throw new HubError('Connect Stripe (or save a test key) for this project first');
  if (!deps.encryptionKey) throw new HubError('This hub has no HUB_ENCRYPTION_KEY, so it cannot read the saved credential');
  const now = deps.now();
  let callingStripe = false;
  try {
    const client = p.stripe_refresh_encrypted ? await connectedClient(deps, orgId, projectId) : pastedKeyClient(deps, projectId, p.stripe_key_encrypted!);
    callingStripe = true;
    const result = await scanStripe(client, { now, days: 95 });
    callingStripe = false;
    const runs: string[] = [];
    for (const report of scanToReports(result, now.toISOString())) {
      const body = JSON.stringify(report);
      const ingested = await ingestReport(deps.db, { orgId, projectId, actor: actor.type === 'user' ? { type: 'user', id: actor.id } : { type: 'system', id: 'hosted-scan' } }, body, { now, cliVersion: 'hosted-scan' });
      runs.push(ingested.runId);
      await deps.afterIngest(orgId, projectId, ingested, report.period as { start: string; end: string });
    }
    await deps.db.tenant(orgId, (tx) => tx.query('update projects set last_scan_at = $2, last_scan_error = null where id = $1', [projectId, now]));
    return { runs, findings: result.findings.length };
  } catch (err) {
    // Stripe's answer (or the hub's own HubError) is shown and stored, redacted: it says what to fix. Anything else is
    // the hub's own fault (a database error, a decryption failure, a bug): its text can carry SQL or internals, so the
    // project stores a fixed sentence and the error goes on to the 500 handler, which logs it and shows a reference.
    // A network failure reaching Stripe (DNS, a refused connection, a timeout) is Stripe's side too, but its text names
    // hosts and error codes of the hub's network: a fixed sentence instead, the detail in the log.
    const kind = err instanceof HubError ? 'hub' : stripeAnswered(err) ? 'stripe' : unreachable(err, callingStripe) ? 'network' : 'internal';
    const message = kind === 'hub' || kind === 'stripe' ? redact((err as Error).message).slice(0, 500) : kind === 'network' ? STRIPE_UNREACHABLE : SCAN_INTERNAL_ERROR;
    await deps.db.tenant(orgId, (tx) => tx.query('update projects set last_scan_at = $2, last_scan_error = $3 where id = $1', [projectId, now, message]));
    if (err instanceof HubError) throw err;
    if (kind !== 'stripe') deps.log?.[kind === 'network' ? 'warn' : 'error']('hosted scan failed', { org: orgId, project: projectId, error: (err as Error)?.name ?? 'unknown', message: errorText(err) });
    if (kind === 'internal') throw err;
    throw new HubError(kind === 'stripe' ? `The scan failed: ${message}` : message, 409);
  }
}

/** Stored on a project, and shown, when a scan stopped on the hub's own fault rather than Stripe's answer. */
export const SCAN_INTERNAL_ERROR = 'The scan stopped on an internal error in the hub. Run it again; if it keeps failing, ask the hub\'s operator.';

/** Stored and shown when Stripe could not be reached: the network's own words (hosts, errno) go to the log only. */
export const STRIPE_UNREACHABLE = 'Stripe could not be reached (a network error or a timeout). Run the scan again later; if it keeps failing, ask the hub\'s operator.';

/**
 * Stripe answered, or the client refused on its own rule: the Stripe client's errors, whose messages it writes and
 * redacts (an HTTP status and Stripe's own message, or a sentence of ours). Shown, so the admin knows what to fix.
 */
function stripeAnswered(err: unknown): boolean {
  if (err instanceof StripeOAuthError) return err.status > 0;
  return err instanceof StripeApiError || err instanceof StripeSafetyError || err instanceof StripeReconcileError || err instanceof HttpResponseTooLargeError;
}

/**
 * Stripe could not be reached: a timeout or cancel, a token exchange that got no answer, or (while scanStripe runs)
 * the client's plain Error for a network failure. A TypeError or RangeError there is a bug, not the network.
 */
function unreachable(err: unknown, callingStripe: boolean): boolean {
  if (err instanceof HttpTimeoutError || err instanceof HttpAbortError || err instanceof StripeOAuthError) return true;
  return callingStripe && err instanceof Error && Object.getPrototypeOf(err) === Error.prototype;
}

/** A pasted key: test mode only (a live one saved before this rule is refused too). */
function pastedKeyClient(deps: ScanDeps, projectId: string, stored: string): StripeClient {
  const key = decrypt(deps.encryptionKey!, stored, stored.startsWith('v2:') ? keyAad(projectId) : undefined);
  if (!key.startsWith('rk_test_')) throw new HubError('Pasted live keys are no longer used. Remove it, and connect Stripe instead.', 409);
  return new StripeClient(key, deps.stripeFetch ? { fetch: deps.stripeFetch } : {});
}

/**
 * A fresh access token from the stored refresh token. Stripe replaces the refresh token on every exchange, so one
 * exchange at a time per project: a short lease (not a row lock: the exchange is an HTTP call and must not hold a
 * database transaction open). The new refresh token is stored the moment Stripe returns it. If Stripe says the grant
 * is gone, the connection is cleared; when a lease was left behind by an interrupted exchange, that is the reason given.
 */
const LEASE_MS = 60_000;
async function connectedClient(deps: ScanDeps, orgId: string, projectId: string): Promise<StripeClient> {
  if (!deps.stripeApp) throw new HubError('This project is connected to Stripe, but this hub has no Stripe app configured (HUB_STRIPE_APP_*)', 409);
  const fetch = deps.stripeFetch ?? globalFetch;
  const now = deps.now();
  const { refresh, interrupted } = await deps.db.tenant(orgId, async (tx) => {
    const [row] = await tx.query<{ stripe_refresh_encrypted: string | null; stripe_refresh_lease_until: Date | null }>(
      'select stripe_refresh_encrypted, stripe_refresh_lease_until from projects where id = $1 for update', [projectId]);
    if (!row?.stripe_refresh_encrypted) throw new HubError('This project is no longer connected to Stripe', 409);
    const lease = row.stripe_refresh_lease_until ? new Date(row.stripe_refresh_lease_until) : null;
    if (lease && lease > now) throw new HubError('Another scan of this project is refreshing its Stripe connection. Try again in a minute.', 409);
    await tx.query('update projects set stripe_refresh_lease_until = $2 where id = $1', [projectId, new Date(now.getTime() + LEASE_MS)]);
    return { refresh: decrypt(deps.encryptionKey!, row.stripe_refresh_encrypted, refreshAad(projectId)), interrupted: lease !== null };
  });
  let token;
  try {
    token = await exchangeStripeOAuth(fetch, deps.stripeApp.appKey, { refreshToken: refresh });
  } catch (err) {
    if (err instanceof StripeOAuthError && err.revoked) {
      const reason = interrupted
        ? 'an earlier token refresh was interrupted before the new token was stored, so Stripe no longer accepts the old one'
        : 'Stripe no longer accepts the connection';
      await deps.db.tenant(orgId, async (tx) => {
        await tx.query('update projects set stripe_refresh_encrypted = null, stripe_connected_at = null, stripe_refresh_lease_until = null where id = $1', [projectId]);
        await audit(tx, orgId, { type: 'system', id: 'hosted-scan' }, 'project.stripe_disconnected', projectId, { reason });
      });
      throw new HubError(interrupted
        ? 'The Stripe connection was lost: a token refresh was interrupted (the hub stopped mid-exchange), so Stripe no longer accepts it. This was not a revocation. Connect Stripe again.'
        : 'Stripe no longer accepts this connection (the app was uninstalled, or access was revoked or expired). Connect Stripe again.', 409);
    }
    // Nothing was exchanged (or Stripe answered with an error): the stored token is still the current one.
    await deps.db.tenant(orgId, (tx) => tx.query('update projects set stripe_refresh_lease_until = null where id = $1', [projectId]));
    throw err;
  }
  await deps.db.tenant(orgId, (tx) => tx.query('update projects set stripe_refresh_encrypted = $2, stripe_livemode = $3, stripe_refresh_lease_until = null where id = $1',
    [projectId, encrypt(deps.encryptionKey!, token.refreshToken, refreshAad(projectId)), token.livemode]));
  return new StripeClient(token.accessToken, { oauth: { livemode: token.livemode }, allowLiveRead: true, ...(deps.stripeFetch ? { fetch: deps.stripeFetch } : {}) });
}

/** Scheduled scans that are due (claimed atomically, so two hub processes never scan the same project twice). */
export async function runDueScans(deps: ScanDeps): Promise<number> {
  const now = deps.now();
  const due = await deps.db.system((tx) => tx.query<{ id: string; org_id: string }>(
    `update projects set last_scan_at = $1
      where (stripe_key_encrypted is not null or stripe_refresh_encrypted is not null) and scan_every_hours is not null
        and (last_scan_at is null or last_scan_at <= $1::timestamptz - make_interval(hours => scan_every_hours))
      returning id, org_id`, [now],
  ));
  let n = 0;
  for (const p of due) {
    try { await runHostedScan(deps, p.org_id, p.id, { type: 'system', id: 'schedule' }); n++; } catch { /* stored on the project */ }
  }
  return n;
}

/** The alerts an upload would raise, for a scan's report. */
export function scanAlerts(db: Db, notifier: Notifier, baseUrl: string): ScanDeps['afterIngest'] {
  return async (orgId, projectId, result, period) => {
    const [project] = await db.tenant(orgId, (tx) => tx.query<{ name: string; slug: string; currency: string; minor_unit_digits: number }>(
      'select p.name, p.slug, r.currency, r.minor_unit_digits from projects p join runs r on r.project_id = p.id where p.id = $1 and r.id = $2', [projectId, result.runId]));
    if (project) await alertAfterIngest(notifier, baseUrl, orgId, project, result, period);
  };
}
