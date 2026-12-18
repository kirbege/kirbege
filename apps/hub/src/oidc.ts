/**
 * Sign in with Google or Microsoft: OpenID Connect, authorization code flow with PKCE, state and nonce. Endpoints and
 * claims from Google's discovery document and Microsoft's identity platform v2.0 reference (read 2026-12-06).
 *
 * The ID token comes straight from the provider's token endpoint over TLS, and its signature is still checked
 * against the provider's published keys (RS256 only), along with issuer, audience, expiry and nonce.
 *
 * Whose email is trusted:
 *   - Google: only with email_verified true.
 *   - Microsoft: the email claim can be set by any tenant's admin to any address (it is "mutable" in Microsoft's
 *     words), so it is trusted only when xms_edov is true (the domain owner is verified; an optional claim the
 *     app registration must ask for) or the account is a personal Microsoft account. Otherwise the person signs in
 *     by email link once and links Microsoft on their Account page, which matches on the stable tid + oid instead.
 * The identity is always keyed by the provider's stable subject, never by email.
 */
import { createPublicKey, createHash, randomBytes, verify } from 'node:crypto';

export type OidcProviderName = 'google' | 'microsoft';
export interface OidcClient { clientId: string; clientSecret: string }
export type OidcFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export const MSA_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

interface ProviderInfo { authorize: string; token: string; jwks: string; label: string }
export const OIDC_PROVIDERS: Record<OidcProviderName, ProviderInfo> = {
  google: {
    label: 'Google',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
  },
  microsoft: {
    label: 'Microsoft',
    // "common": work, school and personal accounts. The issuer then names the account's own tenant.
    authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    jwks: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
  },
};

export class OidcError extends Error {}

/** An ID token longer than this is refused unread. */
export const ID_TOKEN_MAX_CHARS = 16_384;
/** An ID token is used within moments of being issued: one older than this (plus the clock skew) is refused. */
export const ID_TOKEN_MAX_AGE_S = 600;

const b64url = (b: Buffer) => b.toString('base64url');
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}
export const randomToken = () => b64url(randomBytes(32));

export function authorizeUrl(p: OidcProviderName, client: OidcClient, o: { redirectUri: string; state: string; nonce: string; codeChallenge: string; loginHint?: string }): string {
  const u = new URL(OIDC_PROVIDERS[p].authorize);
  u.search = new URLSearchParams({
    client_id: client.clientId, redirect_uri: o.redirectUri, response_type: 'code', scope: 'openid email profile',
    state: o.state, nonce: o.nonce, code_challenge: o.codeChallenge, code_challenge_method: 'S256',
    // Let the person pick the account each time: a shared computer must not sign the last person in silently.
    prompt: 'select_account',
    ...(o.loginHint ? { login_hint: o.loginHint } : {}),
  }).toString();
  return u.toString();
}

export interface OidcIdentity {
  provider: OidcProviderName;
  /** Stable id: Google's sub; Microsoft's tid:oid (the same person across apps, unlike sub). */
  subject: string;
  email: string | null;
  /** Whether the email may be used to find or create the account (see the header). */
  emailTrusted: boolean;
}

// JWKS cache: keys change rarely; an unknown kid refetches once.
const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();
export interface Jwk { kid?: string; kty?: string; n?: string; e?: string; alg?: string; use?: string }

/** A published key that may sign an ID token: RSA, and not marked for encryption or for another algorithm. */
export const signingKey = (k: Jwk, kid: string) => k.kid === kid && k.kty === 'RSA' && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === 'RS256');

async function keysFor(fetchImpl: OidcFetch, url: string, kid: string, now: number): Promise<Jwk | undefined> {
  const cached = jwksCache.get(url);
  const fresh = cached && now - cached.at < 3_600_000;
  const key = fresh ? cached.keys.find((k) => signingKey(k, kid)) : undefined;
  if (key) return key;
  // An answer that is not the document expected (no connection, not JSON, no list of keys) is a refused sign-in,
  // never a fault: the caller turns an OidcError into the sign-in page's own words.
  let listed: unknown;
  try {
    const res = await fetchImpl(url);
    if (res.status !== 200) throw new Error('status');
    listed = ((await res.json()) as { keys?: unknown } | null)?.keys;
  } catch {
    throw new OidcError('could not read the provider\'s signing keys');
  }
  if (!Array.isArray(listed)) throw new OidcError('could not read the provider\'s signing keys');
  const keys = listed.filter((k): k is Jwk => Boolean(k) && typeof k === 'object' && !Array.isArray(k));
  jwksCache.set(url, { at: now, keys });
  return keys.find((k) => signingKey(k, kid));
}

/** For tests: forget cached signing keys. */
export function clearJwksCache(): void { jwksCache.clear(); }

function decodePart(part: string | undefined): Record<string, unknown> {
  if (!part) throw new OidcError('malformed ID token');
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new OidcError('malformed ID token');
  }
}

/** Checks the ID token's signature and claims; returns the claims. */
export async function verifyIdToken(p: OidcProviderName, client: OidcClient, idToken: string, nonce: string, fetchImpl: OidcFetch, now: Date): Promise<Record<string, unknown>> {
  // Google's and Microsoft's ID tokens are one to two kilobytes: anything far larger is not one.
  if (idToken.length > ID_TOKEN_MAX_CHARS) throw new OidcError('ID token is too long');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new OidcError('malformed ID token');
  const header = decodePart(parts[0]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new OidcError('unexpected ID token algorithm');
  const jwk = await keysFor(fetchImpl, OIDC_PROVIDERS[p].jwks, header.kid, now.getTime());
  if (!jwk || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') throw new OidcError('unknown ID token signing key');
  // A key that cannot be read, or a signature of the wrong shape, is a token that does not verify, not a fault here.
  let ok = false;
  try {
    const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, 'base64url'));
  } catch { ok = false; }
  if (!ok) throw new OidcError('ID token signature does not verify');
  const claims = decodePart(parts[1]);

  const t = now.getTime() / 1000;
  const skew = 120;
  if (typeof claims.exp !== 'number' || claims.exp < t - skew) throw new OidcError('ID token expired');
  // iat is required by OpenID Connect, and this token was fetched from the provider moments ago: one issued long
  // before is an old token played back, whatever its expiry says.
  if (typeof claims.iat !== 'number') throw new OidcError('ID token without its issue time');
  if (claims.iat > t + skew) throw new OidcError('ID token issued in the future');
  if (claims.iat < t - ID_TOKEN_MAX_AGE_S - skew) throw new OidcError('ID token is too old');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > t + skew)) throw new OidcError('ID token not valid yet');
  const aud = claims.aud;
  if (!(aud === client.clientId || (Array.isArray(aud) && aud.includes(client.clientId)))) throw new OidcError('ID token is for another application');
  if (Array.isArray(aud) && aud.length > 1 && claims.azp !== client.clientId) throw new OidcError('ID token is for another application');
  if (claims.nonce !== nonce) throw new OidcError('ID token nonce does not match');
  if (p === 'google') {
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw new OidcError('ID token from an unexpected issuer');
  } else {
    const tid = claims.tid;
    if (typeof tid !== 'string' || !/^[0-9a-f-]{36}$/.test(tid) || claims.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) throw new OidcError('ID token from an unexpected issuer');
  }
  if (typeof claims.sub !== 'string' || !claims.sub) throw new OidcError('ID token without a subject');
  return claims;
}

export function identityFromClaims(p: OidcProviderName, claims: Record<string, unknown>): OidcIdentity {
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
  if (p === 'google') {
    // Google's examples show the claim as a string "true" too.
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    return { provider: p, subject: String(claims.sub), email, emailTrusted: Boolean(email && verified) };
  }
  const tid = String(claims.tid);
  const oid = typeof claims.oid === 'string' ? claims.oid : null;
  const edov = claims.xms_edov === true || claims.xms_edov === 'true' || claims.xms_edov === 1;
  return { provider: p, subject: oid ? `${tid}:${oid}` : `${tid}:sub:${String(claims.sub)}`, email, emailTrusted: Boolean(email && (edov || tid === MSA_CONSUMER_TENANT)) };
}

/** Exchanges the code (with the PKCE verifier) and returns the checked identity. */
export async function finishOidc(p: OidcProviderName, client: OidcClient, o: { code: string; redirectUri: string; codeVerifier: string; nonce: string }, fetchImpl: OidcFetch, now: Date): Promise<OidcIdentity> {
  const res = await fetchImpl(OIDC_PROVIDERS[p].token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: o.code, redirect_uri: o.redirectUri, client_id: client.clientId, client_secret: client.clientSecret, code_verifier: o.codeVerifier }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
  // The provider's error code only (e.g. invalid_grant): never the body, which could echo the client secret's name.
  if (res.status !== 200 || typeof body.id_token !== 'string') throw new OidcError(`${OIDC_PROVIDERS[p].label} refused the sign-in${typeof body.error === 'string' ? ` (${body.error.slice(0, 40)})` : ''}`);
  return identityFromClaims(p, await verifyIdToken(p, client, body.id_token, o.nonce, fetchImpl, now));
}
