/** What every sign-in method does once the person has proved who they are: one place, so none of them skips a step. */
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { endSession, openSession, SESSION_TTL_MS, type SignInMethod } from '../auth.js';
import { afterSignIn } from '../account.js';
import { hashSecret, newSecret } from '../crypto.js';
import { SESSION_COOKIE, type Env, type HubContext } from './shared.js';

/** A long-lived random id for this browser (hashed in the database): a sign-in from an unknown one is emailed. */
export const DEVICE_COOKIE = 'kb_device';

export function deviceHashOf(h: HubContext, c: Context<Env>): string {
  let secret = getCookie(c, DEVICE_COOKIE);
  if (!secret || !/^mtd_[0-9A-Za-z]{43}$/.test(secret)) {
    secret = newSecret('mtd_');
    setCookie(c, DEVICE_COOKIE, secret, { httpOnly: true, secure: h.cfg.secure, sameSite: 'Lax', path: '/', maxAge: 400 * 86_400 });
  }
  return hashSecret(secret);
}

export const userAgentOf = (c: Context<Env>) => (c.req.header('User-Agent') ?? '').slice(0, 200) || null;

/** Sets the session cookie for a session just opened, ends the one this browser had, and records the sign-in. */
export async function startSession(h: HubContext, c: Context<Env>, o: { userId: string; session: string; method: SignInMethod; deviceHash: string; created?: boolean }): Promise<void> {
  const previous = c.get('session');
  if (previous && previous !== o.session) await endSession(h.db, previous);
  setCookie(c, SESSION_COOKIE, o.session, { httpOnly: true, secure: h.cfg.secure, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
  await afterSignIn({ db: h.db, mailer: h.cfg.mailer, log: h.log, baseUrl: h.cfg.baseUrl }, o.userId, { method: o.method, deviceHash: o.deviceHash, userAgent: userAgentOf(c), ...(o.created ? { created: true } : {}) }, h.now());
}

/** Opens a session for a user who proved who they are by `method`, and starts it. */
export async function signInAs(h: HubContext, c: Context<Env>, userId: string, method: SignInMethod, extra: { ssoOrgId?: string; passkeyId?: string; created?: boolean } = {}): Promise<void> {
  const deviceHash = deviceHashOf(h, c);
  const session = await h.db.system((tx) => openSession(tx, userId, { method, deviceHash, userAgent: userAgentOf(c), ssoOrgId: extra.ssoOrgId ?? null, passkeyId: extra.passkeyId ?? null }, h.now()));
  await startSession(h, c, { userId, session, method, deviceHash, ...(extra.created ? { created: true } : {}) });
}
