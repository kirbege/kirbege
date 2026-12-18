/**
 * Sign in with Google or Microsoft: what an ID token must be before anyone is signed in. Each case here is a token or a
 * provider answer an attacker (or a broken provider) could produce; none needs a database.
 */
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearJwksCache, ID_TOKEN_MAX_AGE_S, ID_TOKEN_MAX_CHARS, OidcError, verifyIdToken, type OidcFetch } from '../src/oidc.js';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = rsa.publicKey.export({ format: 'jwk' });
const jwk = (over: Record<string, unknown> = {}) => ({ ...publicJwk, kid: 'k1', alg: 'RS256', use: 'sig', ...over });
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims: Record<string, unknown>, o: { key?: KeyObject; header?: Record<string, unknown> } = {}): string {
  const head = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...o.header })}.${enc(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), o.key ?? rsa.privateKey).toString('base64url')}`;
}
const NOW = new Date('2026-12-14T12:00:00Z');
const t = NOW.getTime() / 1000;
const client = { clientId: 'google-client', clientSecret: 'never-sent-here' };
const claims = (over: Record<string, unknown> = {}) => ({ iss: 'https://accounts.google.com', aud: 'google-client', sub: 'g-1', email: 'ana@acme.test', email_verified: true, nonce: 'n-1', iat: t, exp: t + 600, ...over });
/** The provider's keys endpoint: what it answers, and how often it was asked. */
function keys(answer: () => Promise<{ status: number; json(): Promise<unknown> }> = async () => ({ status: 200, json: async () => ({ keys: [jwk()] }) })) {
  const calls: string[] = [];
  const fetch: OidcFetch = async (url) => { calls.push(url); return answer(); };
  return { fetch, calls };
}
const verifyWith = (token: string, k = keys(), provider: 'google' | 'microsoft' = 'google', c = client) => verifyIdToken(provider, c, token, 'n-1', k.fetch, NOW);
const refused = async (token: string, message: RegExp, k = keys()) => {
  await expect(verifyWith(token, k)).rejects.toThrow(OidcError);
  await expect(verifyWith(token, k)).rejects.toThrow(message);
};

beforeEach(() => clearJwksCache());

describe('an ID token is accepted only when everything about it checks', () => {
  it('accepts a token signed by the provider, for this app, this sign-in and this moment', async () => {
    expect(await verifyWith(jwt(claims()))).toMatchObject({ sub: 'g-1', email: 'ana@acme.test' });
    expect(await verifyWith(jwt(claims({ aud: ['google-client'], nbf: t - 5 })))).toMatchObject({ sub: 'g-1' });
  });

  it('refuses another algorithm: none, a shared-secret one keyed with the public key, or RS256 claimed over an unsigned token', async () => {
    const body = enc(claims());
    await refused(`${enc({ alg: 'none', kid: 'k1' })}.${body}.`, /malformed ID token|unexpected ID token algorithm/);
    // Algorithm confusion: HS256 with the published public key as the secret.
    const head = `${enc({ alg: 'HS256', kid: 'k1' })}.${body}`;
    const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    await refused(`${head}.${createHmac('sha256', pem).update(head).digest('base64url')}`, /unexpected ID token algorithm/);
    await refused(`${enc({ alg: 'RS256', kid: 'k1' })}.${body}.AAAA`, /signature does not verify/);
    await refused(`${enc({ alg: 'RS256' })}.${body}.AAAA`, /unexpected ID token algorithm/);
  });

  it('refuses a token signed by a key the provider does not publish, or one it publishes for something else', async () => {
    const forger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    await refused(jwt(claims(), { key: forger }), /signature does not verify/);
    await refused(jwt(claims(), { header: { kid: 'unknown' } }), /unknown ID token signing key/);
    // Each provider below publishes one key under the token's key id; the keys read so far are forgotten first.
    const publishing = (over: Record<string, unknown>) => { clearJwksCache(); return keys(async () => ({ status: 200, json: async () => ({ keys: [jwk(over)] }) })); };
    await refused(jwt(claims()), /unknown ID token signing key/, publishing({ use: 'enc' }));
    await refused(jwt(claims()), /unknown ID token signing key/, publishing({ alg: 'RSA-OAEP' }));
    await refused(jwt(claims()), /unknown ID token signing key/, publishing({ kty: 'EC' }));
    await refused(jwt(claims()), /unknown ID token signing key/, publishing({ n: 7 }));
    // A key whose numbers are not a key: the token does not verify; nothing is thrown that is not a refusal.
    await refused(jwt(claims()), /signature does not verify/, publishing({ n: '!!', e: 'AQAB' }));
  });

  it('refuses when the provider\'s keys cannot be read, whatever it answered instead', async () => {
    for (const answer of [
      async () => ({ status: 500, json: async () => ({}) }),
      async () => ({ status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }),
      async () => ({ status: 200, json: async () => null }),
      async () => ({ status: 200, json: async () => ({ keys: 'none' }) }),
      async () => ({ status: 200, json: async () => ({ keys: { kid: 'k1' } }) }),
      async () => { throw new Error('connect ECONNREFUSED 10.0.0.1:443'); },
    ]) { clearJwksCache(); await refused(jwt(claims()), /could not read the provider's signing keys/, keys(answer)); }
    clearJwksCache();
    // Entries that are not keys are passed over, and the real one is still found.
    expect(await verifyWith(jwt(claims()), keys(async () => ({ status: 200, json: async () => ({ keys: [null, 'x', 7, [], jwk()] }) })))).toMatchObject({ sub: 'g-1' });
  });

  it('refuses a token outside its time: expired, not valid yet, issued in the future, with no issue time, or issued long ago', async () => {
    await refused(jwt(claims({ exp: t - 121 })), /expired/);
    await refused(jwt(claims({ exp: 'never' })), /expired/);
    await refused(jwt(claims({ nbf: t + 121 })), /not valid yet/);
    await refused(jwt(claims({ nbf: 'soon' })), /not valid yet/);
    await refused(jwt(claims({ iat: t + 121 })), /issued in the future/);
    await refused(jwt(claims({ iat: undefined })), /without its issue time/);
    // A token played back later: still inside a long expiry, issued more than ten minutes (and the skew) ago.
    await refused(jwt(claims({ iat: t - ID_TOKEN_MAX_AGE_S - 121, exp: t + 86_400 })), /too old/);
    expect(await verifyWith(jwt(claims({ iat: t - ID_TOKEN_MAX_AGE_S, exp: t - 119, nbf: t + 119 })))).toMatchObject({ sub: 'g-1' });
  });

  it('refuses a token for another app, another sign-in or from another issuer', async () => {
    await refused(jwt(claims({ aud: 'someone-else' })), /another application/);
    await refused(jwt(claims({ aud: ['google-client', 'someone-else'] })), /another application/);
    expect(await verifyWith(jwt(claims({ aud: ['google-client', 'someone-else'], azp: 'google-client' })))).toMatchObject({ sub: 'g-1' });
    await refused(jwt(claims({ nonce: 'n-2' })), /nonce/);
    await refused(jwt(claims({ nonce: undefined })), /nonce/);
    await refused(jwt(claims({ iss: 'https://accounts.google.com.evil.example' })), /unexpected issuer/);
    await refused(jwt(claims({ sub: '' })), /without a subject/);
    // Microsoft: the issuer must be the tenant the token itself names, in Microsoft's own form.
    const ms = { clientId: 'ms-client', clientSecret: 'x' };
    const tid = '11111111-2222-3333-4444-555555555555';
    const msClaims = (over: Record<string, unknown> = {}) => claims({ aud: 'ms-client', tid, iss: `https://login.microsoftonline.com/${tid}/v2.0`, ...over });
    expect(await verifyWith(jwt(msClaims()), keys(), 'microsoft', ms)).toMatchObject({ tid });
    await expect(verifyWith(jwt(msClaims({ iss: 'https://login.microsoftonline.com/common/v2.0' })), keys(), 'microsoft', ms)).rejects.toThrow(/unexpected issuer/);
    await expect(verifyWith(jwt(msClaims({ tid: '../../evil', iss: 'https://login.microsoftonline.com/../../evil/v2.0' })), keys(), 'microsoft', ms)).rejects.toThrow(/unexpected issuer/);
    await expect(verifyWith(jwt(msClaims({ iss: `https://evil.example/${tid}/v2.0` })), keys(), 'microsoft', ms)).rejects.toThrow(/unexpected issuer/);
  });

  it('refuses a token too long to be one, or not in three parts, before asking the provider for anything', async () => {
    const k = keys();
    await refused(`${'a'.repeat(ID_TOKEN_MAX_CHARS)}.b.c`, /too long/, k);
    await refused('only.two', /malformed/, k);
    await refused('a.b.c.d', /malformed/, k);
    await refused(`${Buffer.from('[1]').toString('base64url')}.e30.sig`, /malformed/, k);
    await refused('!!!.e30.sig', /malformed/, k);
    expect(k.calls).toEqual([]);
  });

  it('keeps the provider\'s keys for an hour, and asks again when a token names a key it has not seen (rotation)', async () => {
    let published = [jwk()];
    const k = keys(async () => ({ status: 200, json: async () => ({ keys: published }) }));
    await verifyWith(jwt(claims()), k);
    await verifyWith(jwt(claims()), k);
    expect(k.calls).toHaveLength(1);
    const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
    published = [{ ...next.publicKey.export({ format: 'jwk' }), kid: 'k2', alg: 'RS256', use: 'sig' }];
    expect(await verifyWith(jwt(claims(), { key: next.privateKey, header: { kid: 'k2' } }), k)).toMatchObject({ sub: 'g-1' });
    expect(k.calls).toHaveLength(2);
    // The key that was rotated out no longer signs anything.
    await refused(jwt(claims()), /unknown ID token signing key/, k);
  });
});
