/**
 * Sign-in by email link, browser sessions and API tokens (other sign-in methods: account.ts, oidc.ts, passkeys.ts,
 * ee/sso.ts). These are system queries (db.system), because a token or session must be resolved before anyone knows
 * which organization it belongs to.
 * Secrets are returned to the caller once and stored only as hashes.
 */
import type { Db, Tx } from './db.js';
import { hashSecret, newSecret, uuid } from './crypto.js';

export const LOGIN_TTL_MS = 15 * 60_000;
export const SESSION_TTL_MS = 30 * 86_400_000;
/** A session not used for this long ends, even before SESSION_TTL_MS. */
export const SESSION_IDLE_MS = 7 * 86_400_000;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export function normalizeEmail(email: string): string | null {
  const e = email.trim().toLowerCase();
  return EMAIL.test(e) && e.length <= 254 ? e : null;
}

/** Creates a single-use sign-in link token. Returns the secret to put in the emailed link. */
export async function createLoginToken(db: Db, email: string, now = new Date()): Promise<string> {
  const secret = newSecret('kbl_');
  await db.system(async (tx) => {
    await tx.query('delete from login_tokens where expires_at < $1', [now]);
    await tx.query('insert into login_tokens (token_hash, email, expires_at) values ($1, $2, $3)', [hashSecret(secret), email, new Date(now.getTime() + LOGIN_TTL_MS)]);
  });
  return secret;
}

export type SignInMethod = 'email' | 'google' | 'microsoft' | 'passkey' | 'sso';
/** Sensitive actions (API tokens, members, credentials, security settings) need a confirmation this recent. */
export const CONFIRM_WINDOW_MS = 10 * 60_000;

/** passkeyId: the passkey that signed in (method passkey). */
export interface NewSession { method: SignInMethod; deviceHash?: string | null; userAgent?: string | null; ssoOrgId?: string | null; passkeyId?: string | null }

/** Opens a session for a user who has just proved who they are. Returns the secret for the cookie. */
export async function openSession(tx: Tx, userId: string, s: NewSession, now: Date): Promise<string> {
  const session = newSecret('kbs_');
  const passkeyId = s.method === 'passkey' ? s.passkeyId ?? null : null;
  await tx.query('insert into sessions (token_hash, user_id, expires_at, last_seen_at, created_at, confirmed_at, method, device_hash, user_agent, sso_org_id, passkey_at, passkey_id) values ($1, $2, $3, $4, $4, $4, $5, $6, $7, $8, $9, $10)', [
    hashSecret(session), userId, new Date(now.getTime() + SESSION_TTL_MS), now, s.method, s.deviceHash ?? null, s.userAgent ? s.userAgent.slice(0, 200) : null, s.ssoOrgId ?? null,
    passkeyId ? now : null, passkeyId,
  ]);
  return session;
}

/** The user with this email, created on first sign-in. */
export async function userForEmail(tx: Tx, email: string): Promise<{ userId: string; created: boolean }> {
  const existing = await tx.query<{ id: string }>('select id from users where email = $1', [email]);
  if (existing[0]) return { userId: existing[0].id, created: false };
  const userId = uuid();
  await tx.query('insert into users (id, email) values ($1, $2) on conflict (email) do nothing', [userId, email]);
  const [row] = await tx.query<{ id: string }>('select id from users where email = $1', [email]);
  return { userId: row!.id, created: row!.id === userId };
}

/**
 * Uses an emailed link. There are two kinds, and neither does the other's job:
 *   - a sign-in link (createLoginToken) creates the user on first sign-in and opens a new session;
 *   - a confirmation link (createConfirmToken) confirms the one session it was sent for, in the browser that holds
 *     that session, and never opens a session. Anywhere else it does nothing and is not used up (`other_browser`),
 *     so it still works where it was asked for. Signing in on another device is what a sign-in link is for.
 * A link is used once: the statement that finds it also marks it used, so of two requests at the same moment one
 * gets nothing.
 */
export async function redeemLoginToken(db: Db, secret: string, now = new Date(), opts: { currentSession?: string | null } & Omit<NewSession, 'method'> = {}): Promise<
  { kind: 'session'; session: string; userId: string; created: boolean } | { kind: 'confirmed'; userId: string } | { kind: 'other_browser' } | null> {
  return db.system(async (tx) => {
    const tokenHash = hashSecret(secret);
    const currentHash = opts.currentSession ? hashSecret(opts.currentSession) : null;
    const rows = await tx.query<{ email: string; session_hash: string | null }>(
      'update login_tokens set used_at = $2 where token_hash = $1 and used_at is null and expires_at > $2 and (session_hash is null or session_hash = $3) returning email, session_hash',
      [tokenHash, now, currentHash],
    );
    if (rows.length === 0) {
      const waiting = await tx.query('select 1 from login_tokens where token_hash = $1 and used_at is null and expires_at > $2 and session_hash is not null', [tokenHash, now]);
      return waiting.length > 0 ? { kind: 'other_browser' as const } : null;
    }
    const { email, session_hash: sessionHash } = rows[0]!;
    if (sessionHash) {
      // The session must still be open, and still be the session of the person the link was mailed to.
      const confirmed = await tx.query<{ user_id: string }>(
        'update sessions s set confirmed_at = $2 from users u where s.token_hash = $1 and u.id = s.user_id and u.email = $4 and s.expires_at > $2 and s.last_seen_at > $3 returning s.user_id',
        [sessionHash, now, new Date(now.getTime() - SESSION_IDLE_MS), email]);
      return confirmed[0] ? { kind: 'confirmed' as const, userId: confirmed[0].user_id } : null;
    }
    const { userId, created } = await userForEmail(tx, email);
    const session = await openSession(tx, userId, { ...opts, method: 'email' }, now);
    return { kind: 'session' as const, session, userId, created };
  });
}

/** A link that confirms the open session `session` and does nothing else (sent from the confirmation page). */
export async function createConfirmToken(db: Db, email: string, session: string, now = new Date()): Promise<string> {
  const secret = newSecret('kbl_');
  await db.system(async (tx) => {
    await tx.query('delete from login_tokens where expires_at < $1', [now]);
    await tx.query('insert into login_tokens (token_hash, email, expires_at, session_hash) values ($1, $2, $3, $4)', [hashSecret(secret), email, new Date(now.getTime() + LOGIN_TTL_MS), hashSecret(session)]);
  });
  return secret;
}

export interface SessionUser { userId: string; email: string }
/**
 * The session itself: how and when it proved who it is, and when it last used a passkey (migration 032) and which
 * (migration 038), and the organizations that approved that passkey.
 */
export interface SessionInfo { id: string; method: SignInMethod; createdAt: Date; confirmedAt: Date; ssoOrgId: string | null; passkeyAt: Date | null; passkey: UsedPasskey | null }
export interface UsedPasskey { id: string; approvedFor: string[] }

export async function sessionUser(db: Db, secret: string, now = new Date()): Promise<(SessionUser & { session: SessionInfo }) | null> {
  const rows = await db.system(async (tx) => {
    const hash = hashSecret(secret);
    const found = await tx.query<{ user_id: string; email: string; last_seen_at: Date; id: string; method: SignInMethod; created_at: Date; confirmed_at: Date; sso_org_id: string | null; passkey_at: Date | null; passkey_id: string | null; approved_for: string[] }>(
      `select s.user_id, u.email, s.last_seen_at, s.id, s.method, s.created_at, s.confirmed_at, s.sso_org_id, s.passkey_at, p.id as passkey_id,
         coalesce((select array_agg(a.org_id::text) from passkey_approvals a where a.passkey_id = p.id), '{}') as approved_for
       from sessions s join users u on u.id = s.user_id left join passkeys p on p.id = s.passkey_id and p.user_id = s.user_id
       where s.token_hash = $1 and s.expires_at > $2 and s.last_seen_at > $3`,
      [hash, now, new Date(now.getTime() - SESSION_IDLE_MS)],
    );
    // Seen: written at most once an hour, not on every request.
    if (found[0] && now.getTime() - new Date(found[0].last_seen_at).getTime() >= 3_600_000) await tx.query('update sessions set last_seen_at = $2 where token_hash = $1', [hash, now]);
    return found;
  });
  const r = rows[0];
  return r ? { userId: r.user_id, email: r.email, session: { id: r.id, method: r.method, createdAt: new Date(r.created_at), confirmedAt: new Date(r.confirmed_at), ssoOrgId: r.sso_org_id, passkeyAt: r.passkey_at ? new Date(r.passkey_at) : null,
    passkey: r.passkey_id ? { id: r.passkey_id, approvedFor: r.approved_for } : null } } : null;
}

/** Whether the session confirmed who it is recently enough for a sensitive action. */
export function recentlyConfirmed(s: SessionInfo, now: Date): boolean {
  return now.getTime() - s.confirmedAt.getTime() < CONFIRM_WINDOW_MS;
}

export async function endSession(db: Db, secret: string): Promise<void> {
  await db.system((tx) => tx.query('delete from sessions where token_hash = $1', [hashSecret(secret)]));
}

/** Signs the user out on every device (a lost laptop, a shared computer). Returns how many sessions ended. */
export async function endAllSessions(db: Db, userId: string): Promise<number> {
  return (await db.system((tx) => tx.query('delete from sessions where user_id = $1 returning 1', [userId]))).length;
}

/** Ends the person's sessions that were opened through one organization's single sign-on, and only those. */
export async function endSsoSessions(db: Db, userId: string, orgId: string): Promise<number> {
  return (await db.system((tx) => tx.query('delete from sessions where user_id = $1 and sso_org_id = $2 returning 1', [userId, orgId]))).length;
}

/**
 * signInPolicy and sessionMaxHours: the organization's sign-in rules (migration 030; routes/shared.ts enforces them).
 * ssoAddon: single sign-on bought as an add-on (migration 031).
 */
export interface Membership { orgId: string; orgName: string; role: Role; plan: string; ssoAddon: boolean; signInPolicy: SignInPolicy; sessionMaxHours: number | null }
export type SignInPolicy = 'any' | 'passkey' | 'sso';
/** auditor: reads like a viewer, plus the full audit log; may have an end date. */
export type Role = 'owner' | 'admin' | 'member' | 'viewer' | 'auditor';

export async function membershipsOf(db: Db, userId: string): Promise<Membership[]> {
  const rows = await db.system((tx) => tx.query<{ org_id: string; name: string; role: Role; plan: string; sso_addon: boolean; sign_in_policy: SignInPolicy; session_max_hours: number | null }>(
    // Auditor access past its end date no longer opens the organization.
    'select m.org_id, o.name, m.role, o.plan, o.sso_addon, o.sign_in_policy, o.session_max_hours from memberships m join organizations o on o.id = m.org_id where m.user_id = $1 and (m.access_until is null or m.access_until > now()) order by o.created_at',
    [userId],
  ));
  return rows.map((r) => ({ orgId: r.org_id, orgName: r.name, role: r.role, plan: r.plan, ssoAddon: r.sso_addon, signInPolicy: r.sign_in_policy, sessionMaxHours: r.session_max_hours }));
}

export const ROLE_RANK: Record<Role, number> = { viewer: 0, auditor: 0, member: 1, admin: 2, owner: 3 };

export interface TokenAuth { orgId: string; projectId: string; tokenId: string; scope: 'read' | 'write' }

/** Resolves an API token (Authorization: Bearer kbk_...) to its organization and project. */
export async function authenticateApiToken(db: Db, secret: string, now = new Date()): Promise<TokenAuth | null> {
  if (!/^kbk_[0-9A-Za-z]{43}$/.test(secret)) return null;
  // A read per request; "last used" is written at most once a minute per token, not on every call.
  const rows = await db.system(async (tx) => {
    const found = await tx.query<{ id: string; org_id: string; project_id: string; scope: 'read' | 'write'; last_used_at: Date | null }>(
      'select id, org_id, project_id, scope, last_used_at from api_tokens where token_hash = $1 and revoked_at is null and (expires_at is null or expires_at > $2)', [hashSecret(secret), now]);
    const t = found[0];
    if (t && (!t.last_used_at || now.getTime() - new Date(t.last_used_at).getTime() >= 60_000)) await tx.query('update api_tokens set last_used_at = $2 where id = $1', [t.id, now]);
    return found;
  });
  return rows[0] ? { orgId: rows[0].org_id, projectId: rows[0].project_id, tokenId: rows[0].id, scope: rows[0].scope } : null;
}
