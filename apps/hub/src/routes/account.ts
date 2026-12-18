/**
 * Account security routes: the Account page; passkeys; Google and Microsoft; confirming it is you before sensitive
 * actions; and each organization's Security settings. Single sign-on and directory sync (WorkOS) are in ee/sso.ts,
 * which shares the OAuth flow helpers below.
 *
 * Every sign-in ends in signInAs (routes/signin.ts): one session, one device check, one record of it.
 * OAuth flows (Google, Microsoft, single sign-on) keep their state in auth_flows, hashed, used once, 10 minutes, and
 * the browser that started one holds a cookie with its state: a callback in any other browser is refused, so nobody
 * can sign a visitor in to an account the visitor did not choose.
 */
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { createConfirmToken, normalizeEmail, recentlyConfirmed, SESSION_IDLE_MS, userForEmail, type SessionInfo, type SignInPolicy } from '../auth.js';
import { AccountGoneError, deleteAccount, endSessionById, identityOwner, SoleOwnerError, IdentityTakenError, linkIdentity, listIdentities, listSessions, securityEvent, securityHistory, unlinkIdentity } from '../account.js';
import { hashSecret, sha256 } from '../crypto.js';
import { audit, HubError } from '../orgs.js';
import { errorText } from '../log.js';
import { approvalRequested, approvePasskey, memberPasskey, requestPasskeyApproval, authenticationOptions, finishAuthentication, finishRegistration, listPasskeys, registrationOptions, removePasskey } from '../passkeys.js';
import { authorizeUrl, finishOidc, OidcError, pkcePair, randomToken, type OidcProviderName } from '../oidc.js';
import { accountPage, confirmPage } from '../views/account.js';
import { clientAddress, localRedirect, meetsPolicy, safeNext, SESSION_COOKIE, SignInRequired, type Env, type HubContext } from './shared.js';
import { signInAs } from './signin.js';
import { boundedFetch } from '@kirbege/core';

const FLOW_COOKIE = 'kb_flow';
const FLOW_MS = 10 * 60_000;

export function registerAccountRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, page, requireUser, requireConfirmed, csrfFor, perIpAuth, limiters, rp, orgAccess } = h;
  const methods = { google: Boolean(cfg.google), microsoft: Boolean(cfg.microsoft), sso: h.ssoAvailable };
  const oidcFetch = cfg.oidcFetch ?? boundedFetch(15_000);
  const origin = new URL(cfg.baseUrl).origin;
  const limited = async (c: Context<Env>) => {
    if (!(await perIpAuth.allow(clientAddress(c, Boolean(cfg.trustProxy)), now()))) throw new HubError('Too many sign-in attempts from your network. Wait a few minutes.', 429);
  };
  const fail = (c: Context<Env>, code: string, next?: string | null) => c.redirect(`/login?failed=${code}${next ? `&next=${encodeURIComponent(next)}` : ''}`, 303);

  // ---------------------------------------------------------------- the Account page

  const renderAccount = async (c: Context<Env>, extra: { notice?: string; error?: string } = {}) => {
    const user = requireUser(c);
    const session = c.get('session')!;
    const info = c.get('sessionInfo')!;
    const [sessions, passkeys, identities, history] = await Promise.all([
      listSessions(db, user.userId, session, now(), SESSION_IDLE_MS), listPasskeys(db, user.userId), listIdentities(db, user.userId), securityHistory(db, user.userId),
    ]);
    c.set('scripts', true);
    return page(c, { title: 'Your account', scripts: true, trail: [{ href: '/', label: 'Workspace' }, { label: 'Your account' }] }, accountPage({
      email: user.email, csrf: csrfFor(session), methods, sessions, passkeys, identities, history, canAddPasskey: recentlyConfirmed(info, now()), ...extra,
    }));
  };
  const ACCOUNT_NOTICES: Record<string, string> = { added: 'Passkey added. You can sign in with it from now on.', linked: 'Account linked. You can sign in with it from now on.' };
  app.get('/account', (c) => {
    const notice = ACCOUNT_NOTICES[c.req.query('done') ?? ''];
    const failed = c.req.query('failed') === 'linked_elsewhere' ? 'That account is already linked to another Kirbege user.' : undefined;
    return renderAccount(c, { ...(notice ? { notice } : {}), ...(failed ? { error: failed } : {}) });
  });

  // Ending a session protects the account, so it needs no confirmation.
  app.post('/account/sessions/:id/end', async (c) => {
    const user = requireUser(c);
    if (await endSessionById(db, user.userId, c.req.param('id'))) await securityEvent(db, user.userId, 'session_ended', {}, now());
    return c.redirect('/account', 303);
  });

  app.post('/account/passkeys/:id/remove', async (c) => {
    const user = requireUser(c);
    requireConfirmed(c, '/account');
    const name = await removePasskey(db, user.userId, c.req.param('id'));
    if (name) {
      await securityEvent(db, user.userId, 'passkey_removed', { name }, now());
      await passkeyMail(user.email, 'A passkey was removed from your Kirbege account', `The passkey "${name}" was removed from your Kirbege account.`);
    }
    return c.redirect('/account', 303);
  });

  app.post('/account/identities/:provider/unlink', async (c) => {
    const user = requireUser(c);
    requireConfirmed(c, '/account');
    const provider = c.req.param('provider');
    if (provider !== 'google' && provider !== 'microsoft') throw new HubError('Unknown sign-in method', 404);
    const subject = String((await c.req.parseBody()).subject ?? '');
    if (await unlinkIdentity(db, user.userId, provider, subject)) await securityEvent(db, user.userId, 'identity_unlinked', { provider }, now());
    return c.redirect('/account', 303);
  });

  // Deleting your own account (erasure on request, without writing to anyone). Needs a confirmation in the last
  // 10 minutes and the email typed out, like deleting an organization needs its name.
  app.post('/account/delete', async (c) => {
    const user = requireUser(c);
    requireConfirmed(c, '/account');
    const body = await c.req.parseBody();
    const typed = String(body.confirm ?? '').trim().toLowerCase();
    if (typed !== user.email) return renderAccount(c, { error: 'Type your email address exactly to delete your account.' });
    try {
      await deleteAccount(db, user.userId, { removeComments: body.remove_comments === '1' });
    } catch (err) {
      if (err instanceof SoleOwnerError) return renderAccount(c, { error: err.message });
      if (err instanceof AccountGoneError) { deleteCookie(c, SESSION_COOKIE, { path: '/' }); return c.redirect('/login?deleted=1', 303); }
      throw err;
    }
    // The account's random id (no email), so the erasure can be applied again after restoring an older backup.
    log.info('account deleted', { id: c.get('requestId'), user: user.userId });
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login?deleted=1', 303);
  });

  // ---------------------------------------------------------------- confirming it is you

  const confirmView = async (c: Context<Env>, o: { sent?: boolean; error?: string } = {}) => {
    const user = requireUser(c);
    const next = safeNext(c.req.query('next') ?? (await bodyNext(c)));
    const hasPasskey = (await listPasskeys(db, user.userId)).length > 0;
    c.set('scripts', true);
    return page(c, { title: 'Confirm it is you', scripts: true }, confirmPage({ email: user.email, csrf: csrfFor(c.get('session')!), next, hasPasskey, ...o }));
  };
  const bodyNext = async (c: Context<Env>) => (c.req.method === 'POST' ? String((await c.req.parseBody()).next ?? '') : undefined);
  app.get('/confirm', (c) => confirmView(c));
  app.post('/confirm/email', async (c) => {
    const user = requireUser(c);
    const next = safeNext(await bodyNext(c));
    if (!(await limiters.perConfirmEmail.allow(user.email, now()))) return confirmView(c, { error: 'Too many links asked for. Wait a few minutes, or use your passkey.' });
    const secret = await createConfirmToken(db, user.email, c.get('session')!, now());
    await cfg.mailer.send({
      to: user.email,
      subject: 'Confirm it is you on Kirbege',
      text: `Confirm it is you, to continue what you were doing on Kirbege:\n\n${cfg.baseUrl}/auth/verify?token=${secret}${next ? `&next=${encodeURIComponent(next)}` : ''}\n\nOpen it in the browser you were using. The link works once, for 15 minutes. If you did not ask for it, someone may be using your session: sign out everywhere from ${cfg.baseUrl}/account`,
    });
    return confirmView(c, { sent: true });
  });

  // ---------------------------------------------------------------- passkeys

  /** JSON in, JSON out (the passkey script); errors as {error} so the page can show them. */
  const passkeyJson = (fn: (c: Context<Env>, body: Record<string, string>) => Promise<Record<string, unknown>>) => async (c: Context<Env>) => {
    try {
      const raw = await c.req.parseBody();
      const body: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') body[k] = v;
      return c.json(await fn(c, body));
    } catch (err) {
      if (err instanceof HubError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  };
  const purposeOf = (body: Record<string, string>) => {
    const p = body.purpose;
    if (p !== 'signin' && p !== 'register' && p !== 'confirm') throw new HubError('Unknown passkey request');
    return p;
  };
  const signedInFor = (c: Context<Env>, purpose: string) => {
    const user = c.get('user');
    const session = c.get('session');
    if (!user || !session) throw new HubError('Your session ended. Sign in again.', 401);
    if (purpose === 'register' && !recentlyConfirmed(c.get('sessionInfo')!, now())) throw new HubError('Confirm it is you first, then add the passkey.', 403);
    return { user, session };
  };
  /** A passkey used in an open session confirms it, and counts as a passkey sign-in (single sign-on stays single sign-on). */
  // Using a passkey confirms the session and records which passkey (passkey_at, passkey_id): it counts for a "passkey"
  // rule when that organization approved that passkey (shared.ts, passkeyCounts). Adding one only confirms it.
  const usedPasskey = (session: string, passkeyId: string) => db.system((tx) => tx.query("update sessions set confirmed_at = $2, passkey_at = $2, passkey_id = $3, method = case when method = 'sso' then method else 'passkey' end where token_hash = $1", [hashSecret(session), now(), passkeyId]));
  /**
   * The organizations a passkey added now is approved by. Adding one needs only a confirmed session, so on its own it
   * proves nothing more than the mailbox or the session cookie. It is approved by the organization whose single sign-on
   * signed this session in, and keeps the approvals of a passkey used for this very addition (`vouch`: an assertion
   * made in the same step, so a stolen session cookie without the device gets nothing). A passkey used earlier in the
   * session does not count.
   */
  const inheritedApprovals = async (info: SessionInfo, vouchedBy: string | null): Promise<string[]> => {
    const orgs = new Set<string>();
    if (vouchedBy) {
      const rows = await db.system((tx) => tx.query<{ org_id: string }>('select org_id from passkey_approvals where passkey_id = $1', [vouchedBy]));
      for (const r of rows) orgs.add(r.org_id);
    }
    if (info.method === 'sso' && info.ssoOrgId) orgs.add(info.ssoOrgId);
    return [...orgs];
  };
  /** The person hears of every passkey added or removed: if it was not them, someone holds their mailbox or session. */
  // The passkey is already added or removed when this is sent: a mail provider that is down must not turn that into
  // an error page (the retry would then be told the passkey is already registered). Logged, and the change stays in
  // the person's security history either way.
  const passkeyMail = (to: string, subject: string, what: string) => cfg.mailer.send({
    to, subject,
    text: `${what}\n\nIf this was not you, someone may be able to read your email or use your session. Remove the passkey and sign out everywhere at ${cfg.baseUrl}/account, then secure your email account.`,
  }).catch((err: Error) => log.error('passkey email failed', { error: errorText(err) }));
  const confirmedSession = (session: string) => db.system((tx) => tx.query('update sessions set confirmed_at = $2 where token_hash = $1', [hashSecret(session), now()]));

  app.post('/auth/passkey/options', passkeyJson(async (c, body) => {
    const purpose = purposeOf(body);
    await limited(c);
    if (purpose === 'signin') return { ...(await authenticationOptions(db, rp, 'signin', now(), undefined, safeNext(body.next))) };
    const { user, session } = signedInFor(c, purpose);
    if (purpose === 'register') return { ...(await registrationOptions(db, rp, user, session, now())) };
    return { ...(await authenticationOptions(db, rp, 'confirm', now(), { userId: user.userId, session }, safeNext(body.next))) };
  }));

  app.post('/auth/passkey/verify', passkeyJson(async (c, body) => {
    const purpose = purposeOf(body);
    let response: unknown;
    try { response = JSON.parse(body.response ?? ''); } catch { throw new HubError('That passkey response is not complete'); }
    if (!response || typeof response !== 'object') throw new HubError('That passkey response is not complete');
    if (purpose === 'signin') {
      const { userId, passkeyId, next } = await finishAuthentication(db, rp, 'signin', response as AuthenticationResponseJSON, now());
      await signInAs(h, c, userId, 'passkey', { passkeyId });
      return { redirect: localRedirect(next) };
    }
    const { user, session } = signedInFor(c, purpose);
    if (purpose === 'register') {
      // An existing passkey, used in this step, carries its approvals over. Checked before the new one is saved.
      let vouchedBy: string | null = null;
      if (body.vouch) {
        let vouch: unknown;
        try { vouch = JSON.parse(body.vouch); } catch { throw new HubError('That passkey response is not complete'); }
        if (!vouch || typeof vouch !== 'object') throw new HubError('That passkey response is not complete');
        vouchedBy = (await finishAuthentication(db, rp, 'confirm', vouch as AuthenticationResponseJSON, now(), { userId: user.userId, session })).passkeyId;
      }
      const approvals = await inheritedApprovals(c.get('sessionInfo')!, vouchedBy);
      const added = await finishRegistration(db, rp, user.userId, session, response as RegistrationResponseJSON, body.name ?? '', now());
      for (const orgId of approvals) {
        if (!(await memberPasskey(db, orgId, added.id))) continue;
        await db.tenant(orgId, async (tx) => {
          if (await approvePasskey(tx, orgId, user.userId, added.id, now())) await audit(tx, orgId, { type: 'user', id: user.userId }, 'organization.passkey_approved', user.userId, { passkey: added.id, how: 'inherited' });
        }, user.userId);
      }
      await confirmedSession(session);
      await securityEvent(db, user.userId, 'passkey_added', { name: added.name }, now());
      await passkeyMail(user.email, 'A passkey was added to your Kirbege account', `The passkey "${added.name}" was added to your Kirbege account. It can sign you in from now on.`);
      return { redirect: '/account?done=added' };
    }
    const { passkeyId, next } = await finishAuthentication(db, rp, 'confirm', response as AuthenticationResponseJSON, now(), { userId: user.userId, session });
    await usedPasskey(session, passkeyId);
    await securityEvent(db, user.userId, 'confirmed', { method: 'passkey' }, now());
    return { redirect: localRedirect(next) };
  }));

  // ---------------------------------------------------------------- OAuth flows (Google, Microsoft, single sign-on)

  const startFlow = async (c: Context<Env>, kind: OidcProviderName | 'sso', o: { purpose: 'signin' | 'link'; userId?: string; orgId?: string; data?: Record<string, string>; next: string | null }) => {
    const state = randomToken();
    await db.system(async (tx) => {
      await tx.query('delete from auth_flows where expires_at < $1', [now()]);
      await tx.query('insert into auth_flows (key_hash, kind, purpose, user_id, org_id, data, next, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8)',
        [sha256(state), kind, o.purpose, o.userId ?? null, o.orgId ?? null, JSON.stringify(o.data ?? {}), o.next, new Date(now().getTime() + FLOW_MS)]);
    });
    // Path "/" because the callbacks live under /auth/callback and /sso; SameSite=Lax still sends it on the redirect back.
    setCookie(c, FLOW_COOKIE, state, { httpOnly: true, secure: cfg.secure, sameSite: 'Lax', path: '/', maxAge: FLOW_MS / 1000 });
    return state;
  };
  /** Takes (uses up) the flow named by the callback's state; null unless this browser started it, in time. */
  const takeFlow = async (c: Context<Env>, kind: OidcProviderName | 'sso') => {
    const state = c.req.query('state') ?? '';
    const cookie = getCookie(c, FLOW_COOKIE);
    deleteCookie(c, FLOW_COOKIE, { path: '/' });
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
    const [row] = await db.system((tx) => tx.query<{ kind: string; purpose: 'signin' | 'link'; user_id: string | null; org_id: string | null; data: Record<string, string>; next: string | null; expires_at: Date }>(
      'delete from auth_flows where key_hash = $1 returning kind, purpose, user_id, org_id, data, next, expires_at', [sha256(state)]));
    if (!row || row.kind !== kind || new Date(row.expires_at) < now() || cookie !== state) return null;
    return row;
  };

  // Google and Microsoft. ?link=1 from the Account page links the account to the signed-in user instead.
  for (const provider of ['google', 'microsoft'] as const) {
    const client = cfg[provider];
    const redirectUri = `${origin}/auth/callback/${provider}`;
    app.get(`/auth/${provider}`, async (c) => {
      if (!client) throw new HubError('This sign-in method is not set up on this hub', 404);
      await limited(c);
      const link = c.req.query('link') === '1';
      if (link) { requireUser(c); requireConfirmed(c, '/account'); }
      const nonce = randomToken();
      const pkce = pkcePair();
      const state = await startFlow(c, provider, { purpose: link ? 'link' : 'signin', ...(link ? { userId: c.get('user')!.userId } : {}), data: { nonce, verifier: pkce.verifier }, next: link ? '/account' : safeNext(c.req.query('next')) });
      return c.redirect(authorizeUrl(provider, client, { redirectUri, state, nonce, codeChallenge: pkce.challenge }), 303);
    });

    app.get(`/auth/callback/${provider}`, async (c) => {
      if (!client) throw new HubError('This sign-in method is not set up on this hub', 404);
      const flow = await takeFlow(c, provider);
      if (!flow) return fail(c, 'expired');
      if (c.req.query('error')) return fail(c, 'declined', flow.next);
      let id;
      try {
        id = await finishOidc(provider, client, { code: c.req.query('code') ?? '', redirectUri, codeVerifier: flow.data.verifier ?? '', nonce: flow.data.nonce ?? '' }, oidcFetch, now());
      } catch (err) {
        if (!(err instanceof OidcError)) throw err;
        log.warn('oidc sign-in refused', { id: c.get('requestId'), provider, reason: err.message });
        return fail(c, 'provider', flow.next);
      }
      if (flow.purpose === 'link') {
        const user = c.get('user');
        if (!user || user.userId !== flow.user_id) return fail(c, 'expired');
        try {
          await linkIdentity(db, user.userId, provider, id.subject, id.email, now());
        } catch (err) {
          if (err instanceof IdentityTakenError) return c.redirect('/account?failed=linked_elsewhere', 303);
          throw err;
        }
        await securityEvent(db, user.userId, 'identity_linked', { provider }, now());
        return c.redirect('/account?done=linked', 303);
      }
      let userId = await identityOwner(db, provider, id.subject, now());
      let created = false;
      if (!userId) {
        const email = id.emailTrusted && id.email ? normalizeEmail(id.email) : null;
        if (!email) return fail(c, 'unverified', flow.next);
        ({ userId, created } = await db.system((tx) => userForEmail(tx, email)));
        try { await linkIdentity(db, userId, provider, id.subject, email, now()); } catch (err) { if (!(err instanceof IdentityTakenError)) throw err; }
      }
      await signInAs(h, c, userId, provider, { created });
      return c.redirect(localRedirect(flow.next), 303);
    });
  }

  h.enterprise.registerSsoRoutes(h, { startFlow, takeFlow, fail, limited });

  // ---------------------------------------------------------------- organization Security settings

  const securityBase = (orgId: string) => `/o/${orgId}/settings#security`;
  app.post('/o/:org/settings/security/policy', async (c) => {
    const a = await orgAccess(c, 'admin');
    requireConfirmed(c, `/o/${a.m.orgId}/settings`);
    const policy = String((await c.req.parseBody()).policy ?? '') as SignInPolicy;
    if (!['any', 'passkey', 'sso'].includes(policy)) throw new HubError('Unknown sign-in rule');
    // Never a rule the person setting it does not meet: they would lock themselves out of this page. A passkey they used
    // in this session counts, and is approved here with the rule: until now the organization accepted an email link,
    // so approving it gives nobody more than they had.
    const info = c.get('sessionInfo')!;
    const own = a.m.signInPolicy === 'any' && policy !== 'any' && info.passkeyAt && info.passkey ? info.passkey : null;
    const asApproved: SessionInfo = own ? { ...info, passkey: { ...own, approvedFor: [...own.approvedFor, a.m.orgId] } } : info;
    if (!meetsPolicy({ ...a.m, signInPolicy: policy }, asApproved)) {
      throw new HubError(policy === 'sso' ? 'Sign in with single sign-on (or, as the owner, a passkey) first, so this rule does not lock you out' : 'Use your passkey in this session first (add one on your Account page, then "Confirm it is you" with it), so this rule does not lock you out', 409);
    }
    await db.tenant(a.m.orgId, async (tx) => {
      const [o] = await tx.query<{ workos_org_id: string | null; sso_addon: boolean }>('select workos_org_id, sso_addon from organizations');
      if (policy === 'sso' && !h.ssoAllowed({ plan: a.m.plan, ssoAddon: Boolean(o?.sso_addon) })) throw new HubError(h.enterprise.ssoUpsell(a.m.plan), 403);
      if (policy === 'sso' && !o?.workos_org_id) throw new HubError('Set up single sign-on first');
      await tx.query('update organizations set sign_in_policy = $1', [policy]);
      if (own && await approvePasskey(tx, a.m.orgId, a.user.userId, own.id, now())) {
        await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.passkey_approved', a.user.userId, { passkey: own.id, how: 'with the sign-in rule' });
      }
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.sign_in_policy_changed', a.m.orgId, { policy });
    }, a.user.userId);
    return c.redirect(securityBase(a.m.orgId), 303);
  });

  // Asking an organization to approve the passkey this session used. The person is refused by its rule (that is why they
  // ask), so orgAccess stops here with SignInRequired; every other refusal (not a member, session too old) stands.
  app.post('/o/:org/passkey-request', async (c) => {
    const user = h.requireUser(c);
    const orgId = c.req.param('org');
    const refused = await orgAccess(c).then(() => null, (err: unknown) => { if (err instanceof SignInRequired) return err; throw err; });
    const passkeyId = refused?.approval?.passkeyId;
    if (refused && !passkeyId) throw refused;
    if (passkeyId) {
      await db.tenant(orgId, async (tx) => {
        if (await requestPasskeyApproval(tx, orgId, user.userId, passkeyId, now())) await audit(tx, orgId, { type: 'user', id: user.userId }, 'organization.passkey_approval_requested', user.userId, { passkey: passkeyId });
      }, user.userId);
    }
    return c.redirect(`/o/${orgId}`, 303);
  });

  // Approving a member's passkey for this organization's rule, once they asked. Only while the organization requires passkeys or single
  // sign-on: then the admin approving has met that rule themselves (orgAccess), so an approval is never weaker than it.
  app.post('/o/:org/settings/security/passkeys/:id/approve', async (c) => {
    const a = await orgAccess(c, 'admin');
    requireConfirmed(c, `/o/${a.m.orgId}/settings`);
    if (a.m.signInPolicy === 'any') throw new HubError('Passkeys need approving only while this organization requires passkeys or single sign-on', 409);
    const id = c.req.param('id');
    const p = await memberPasskey(db, a.m.orgId, id);
    // Not asked for: the same answer as for a passkey that does not exist.
    if (!p || !(await db.tenant(a.m.orgId, (tx) => approvalRequested(tx, id), a.user.userId))) throw new HubError('No such passkey', 404);
    const approved = await db.tenant(a.m.orgId, async (tx) => {
      const added = await approvePasskey(tx, a.m.orgId, p.user_id, id, now());
      if (added) await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.passkey_approved', p.user_id, { passkey: id, how: 'by an admin' });
      return added;
    }, a.user.userId);
    if (approved) await securityEvent(db, p.user_id, 'passkey_approved', { name: p.name, organization: a.m.orgName }, now());
    return c.redirect(securityBase(a.m.orgId), 303);
  });

  app.post('/o/:org/settings/security/session', async (c) => {
    const a = await orgAccess(c, 'admin');
    requireConfirmed(c, `/o/${a.m.orgId}/settings`);
    const raw = String((await c.req.parseBody()).hours ?? '').trim();
    const hours = raw === '' ? null : Number(raw);
    if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 720)) throw new HubError('Enter whole hours from 1 to 720, or leave it empty for the default');
    await db.tenant(a.m.orgId, async (tx) => {
      await tx.query('update organizations set session_max_hours = $1', [hours]);
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.session_lifetime_changed', a.m.orgId, { hours });
    }, a.user.userId);
    return c.redirect(securityBase(a.m.orgId), 303);
  });

}
