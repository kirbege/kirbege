/**
 * Passkeys (WebAuthn), verified with @simplewebauthn/server. The relying party is the hub's own host name, so a
 * passkey only works on this hub: a look-alike site cannot use it (that is what makes passkeys phishing-resistant).
 * User verification (the device's PIN, fingerprint or face) is required, so a passkey alone is two factors.
 * Challenges are single-use and live 5 minutes (auth_flows, keyed by a hash of the challenge).
 */
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Db, Tx } from './db.js';
import { hashSecret, sha256, uuid } from './crypto.js';
import { HubError } from './orgs.js';

export const PASSKEY_FLOW_MS = 5 * 60_000;
export interface RelyingParty { id: string; origin: string; name: string }
export function relyingParty(baseUrl: string): RelyingParty {
  const u = new URL(baseUrl);
  return { id: u.hostname, origin: u.origin, name: 'Kirbege' };
}

export type PasskeyPurpose = 'signin' | 'register' | 'confirm';
/** approved_for: the organizations that approved it for their passkey rule (migrations 038 and 045). */
export interface PasskeyRow { id: string; name: string; created_at: Date; last_used_at: Date | null; backed_up: boolean; approved_for: string[] }

export async function listPasskeys(db: Db, userId: string): Promise<PasskeyRow[]> {
  return db.system((tx) => tx.query<PasskeyRow>(
    `select id, name, created_at, last_used_at, backed_up,
       coalesce((select array_agg(a.org_id::text) from passkey_approvals a where a.passkey_id = passkeys.id), '{}') as approved_for
     from passkeys where user_id = $1 order by created_at`, [userId]));
}

async function saveChallenge(tx: Tx, challenge: string, purpose: PasskeyPurpose, now: Date, userId: string | null, session: string | null, next: string | null): Promise<void> {
  await tx.query('delete from auth_flows where expires_at < $1', [now]);
  await tx.query("insert into auth_flows (key_hash, kind, purpose, user_id, session_hash, next, expires_at) values ($1, 'passkey', $2, $3, $4, $5, $6)",
    [sha256(challenge), purpose, userId, session ? hashSecret(session) : null, next, new Date(now.getTime() + PASSKEY_FLOW_MS)]);
}

/** The challenge in a browser's response, read only to find our stored flow; the library then verifies everything. */
function challengeOf(clientDataJSON: unknown): string {
  if (typeof clientDataJSON !== 'string' || clientDataJSON.length > 4000) throw new HubError('That passkey response is not complete');
  try {
    const c = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown };
    if (typeof c.challenge === 'string' && /^[A-Za-z0-9_-]{16,200}$/.test(c.challenge)) return c.challenge;
  } catch { /* falls through */ }
  throw new HubError('That passkey response is not complete');
}

/** Takes (uses up) the flow for this challenge, checking it was started for this purpose, user and session. */
async function takeChallenge(db: Db, challenge: string, purpose: PasskeyPurpose, now: Date, userId: string | null, session: string | null): Promise<{ next: string | null }> {
  const [row] = await db.system((tx) => tx.query<{ purpose: string; user_id: string | null; session_hash: string | null; next: string | null; expires_at: Date }>(
    "delete from auth_flows where key_hash = $1 and kind = 'passkey' returning purpose, user_id, session_hash, next, expires_at", [sha256(challenge)]));
  const sameSession = (row?.session_hash ?? null) === (session ? hashSecret(session) : null);
  if (!row || row.purpose !== purpose || new Date(row.expires_at) < now || (row.user_id ?? null) !== userId || !sameSession) {
    throw new HubError('That passkey request expired. Try again.');
  }
  return { next: row.next };
}

/** Options for creating a passkey on this device (the user is signed in and recently confirmed). */
export async function registrationOptions(db: Db, rp: RelyingParty, user: { userId: string; email: string }, session: string, now: Date) {
  const existing = await db.system((tx) => tx.query<{ credential_id: string; transports: string[] }>('select credential_id, transports from passkeys where user_id = $1', [user.userId]));
  const options = await generateRegistrationOptions({
    rpName: rp.name, rpID: rp.id, userName: user.email, userDisplayName: user.email,
    userID: Buffer.from(user.userId.replace(/-/g, ''), 'hex'),
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.credential_id, transports: c.transports as AuthenticatorTransportFuture[] })),
    // Discoverable, so the sign-in page needs no email: the device offers the passkey for this site.
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    timeout: PASSKEY_FLOW_MS,
  });
  await db.system((tx) => saveChallenge(tx, options.challenge, 'register', now, user.userId, session, null));
  return options;
}

/** Saves a new passkey. It counts for an organization's passkey rule only where approved (approvals: the caller). */
export async function finishRegistration(db: Db, rp: RelyingParty, userId: string, session: string, response: RegistrationResponseJSON, name: string, now: Date): Promise<{ id: string; name: string }> {
  const challenge = challengeOf(response?.response?.clientDataJSON);
  await takeChallenge(db, challenge, 'register', now, userId, session);
  let v;
  try {
    v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true });
  } catch {
    throw new HubError('That passkey could not be verified. Try again.');
  }
  if (!v.verified) throw new HubError('That passkey could not be verified. Try again.');
  const cred = v.registrationInfo.credential;
  const id = uuid();
  const label = name.trim().slice(0, 60) || 'Passkey';
  await db.system(async (tx) => {
    const [n] = await tx.query<{ n: number }>('select count(*)::int as n from passkeys where user_id = $1', [userId]);
    if ((n?.n ?? 0) >= 20) throw new HubError('You have 20 passkeys already: remove one first');
    const added = await tx.query('insert into passkeys (id, user_id, credential_id, public_key, counter, transports, name, backed_up) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (credential_id) do nothing returning id',
      [id, userId, cred.id, Buffer.from(cred.publicKey), cred.counter, cred.transports ?? [], label, v.registrationInfo.credentialBackedUp]);
    if (!added.length) throw new HubError('That passkey is already registered');
  });
  return { id, name: label };
}

/** Options for using a passkey: to sign in (any of this site's passkeys) or to confirm (this user's only). */
export async function authenticationOptions(db: Db, rp: RelyingParty, purpose: 'signin' | 'confirm', now: Date, who?: { userId: string; session: string }, next: string | null = null) {
  const allow = who ? await db.system((tx) => tx.query<{ credential_id: string; transports: string[] }>('select credential_id, transports from passkeys where user_id = $1', [who.userId])) : [];
  if (purpose === 'confirm' && allow.length === 0) throw new HubError('You have no passkey yet');
  const options = await generateAuthenticationOptions({
    rpID: rp.id, userVerification: 'required', timeout: PASSKEY_FLOW_MS,
    ...(purpose === 'confirm' ? { allowCredentials: allow.map((c) => ({ id: c.credential_id, transports: c.transports as AuthenticatorTransportFuture[] })) } : {}),
  });
  await db.system((tx) => saveChallenge(tx, options.challenge, purpose, now, who?.userId ?? null, who?.session ?? null, next));
  return options;
}

/** Verifies a passkey assertion. Returns the passkey's owner. The counter must go up when the device keeps one. */
export async function finishAuthentication(db: Db, rp: RelyingParty, purpose: 'signin' | 'confirm', response: AuthenticationResponseJSON, now: Date, who?: { userId: string; session: string }): Promise<{ userId: string; passkeyId: string; next: string | null }> {
  const challenge = challengeOf(response?.response?.clientDataJSON);
  const { next } = await takeChallenge(db, challenge, purpose, now, who?.userId ?? null, who?.session ?? null);
  if (typeof response.id !== 'string' || !/^[A-Za-z0-9_-]{1,1400}$/.test(response.id)) throw new HubError('That passkey is not registered here');
  const [row] = await db.system((tx) => tx.query<{ id: string; user_id: string; public_key: Uint8Array; counter: string | number; transports: string[] }>(
    'select id, user_id, public_key, counter, transports from passkeys where credential_id = $1', [response.id]));
  if (!row || (who && row.user_id !== who.userId)) throw new HubError('That passkey is not registered here. Sign in another way, then add it on your Account page.');
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
      credential: { id: response.id, publicKey: new Uint8Array(row.public_key), counter: Number(row.counter), transports: row.transports as AuthenticatorTransportFuture[] },
    });
  } catch {
    throw new HubError('That passkey could not be verified. Try again.');
  }
  if (!v.verified) throw new HubError('That passkey could not be verified. Try again.');
  // Two sign-ins with one passkey can be verified at once, each against the counter it read: the one that writes last
  // may hold the older count. The counter only ever goes up (one statement, so Postgres orders the writes), and the
  // later of the two times is kept. Neither is refused for the other: each answered its own single-use challenge.
  // The row must still be there and still be this user's: a passkey removed meanwhile signs nobody in.
  const [used] = await db.system((tx) => tx.query<{ user_id: string }>(
    `update passkeys set counter = greatest(counter, $2::bigint), last_used_at = greatest(coalesce(last_used_at, $3::timestamptz), $3::timestamptz)
     where id = $1 and user_id = $4 and credential_id = $5 returning user_id`,
    [row.id, v.authenticationInfo.newCounter, now, row.user_id, response.id]));
  if (!used) throw new HubError('That passkey is not registered here. Sign in another way, then add it on your Account page.');
  return { userId: used.user_id, passkeyId: row.id, next };
}

export async function removePasskey(db: Db, userId: string, id: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const [row] = await db.system((tx) => tx.query<{ name: string }>('delete from passkeys where id = $1 and user_id = $2 returning name', [id, userId]));
  return row?.name ?? null;
}

/** A passkey of a member of this organization (a system query, scoped by the membership): its owner and name. */
export async function memberPasskey(db: Db, orgId: string, passkeyId: string): Promise<{ user_id: string; name: string } | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(passkeyId)) return null;
  const [row] = await db.system((tx) => tx.query<{ user_id: string; name: string }>(
    'select p.user_id, p.name from passkeys p join memberships m on m.user_id = p.user_id and m.org_id = $1 where p.id = $2', [orgId, passkeyId]));
  return row ?? null;
}

/**
 * Approves a member's passkey for this organization (inside db.tenant), which answers any request for it. The approval
 * is the membership's and ends with it (migration 045). False when it was approved here already, or they are no member.
 */
export async function approvePasskey(tx: Tx, orgId: string, userId: string, passkeyId: string, now: Date): Promise<boolean> {
  const added = (await tx.query(`insert into passkey_approvals (org_id, user_id, passkey_id, approved_at)
    select org_id, user_id, $3, $4 from memberships where org_id = $1 and user_id = $2 on conflict do nothing returning 1`, [orgId, userId, passkeyId, now])).length > 0;
  await tx.query('delete from passkey_requests where passkey_id = $1', [passkeyId]);
  return added;
}

/** The member asks this organization to approve their passkey (inside db.tenant). False when they had already. */
export async function requestPasskeyApproval(tx: Tx, orgId: string, userId: string, passkeyId: string, now: Date): Promise<boolean> {
  return (await tx.query('insert into passkey_requests (org_id, user_id, passkey_id, requested_at) values ($1, $2, $3, $4) on conflict do nothing returning 1', [orgId, userId, passkeyId, now])).length > 0;
}

/** Whether the member has asked this organization to approve the passkey (inside db.tenant). */
export async function approvalRequested(tx: Tx, passkeyId: string): Promise<boolean> {
  return (await tx.query('select 1 from passkey_requests where passkey_id = $1', [passkeyId])).length > 0;
}

export interface PendingPasskey { id: string; user_id: string; email: string; name: string; created_at: Date; requested_at: Date }
/**
 * Passkeys whose owners asked this organization to approve them, and only those: anyone can be added to an
 * organization by email address without agreeing to it, so a member's other passkeys are not its admins' to see.
 */
export async function pendingPasskeys(db: Db, orgId: string): Promise<PendingPasskey[]> {
  return db.system((tx) => tx.query<PendingPasskey>(
    `select p.id, p.user_id, u.email, p.name, p.created_at, r.requested_at from passkey_requests r
     join passkeys p on p.id = r.passkey_id and p.user_id = r.user_id join users u on u.id = p.user_id
     where r.org_id = $1 and not exists (select 1 from passkey_approvals a where a.passkey_id = p.id and a.org_id = $1)
     order by r.requested_at desc limit 100`, [orgId]));
}
