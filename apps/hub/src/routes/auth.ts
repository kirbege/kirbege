/** Sign-in by emailed link, and sign-out. Other sign-in methods and the Account page: routes/account.ts. */
import type { Context } from 'hono';
import { deleteCookie } from 'hono/cookie';
import { createLoginToken, endAllSessions, endSession, normalizeEmail, redeemLoginToken } from '../auth.js';
import { auditEveryOrg, securityEvent } from '../account.js';
import { confirmSignInPage, loginPage } from '../views/pages.js';
import { type Env, type HubContext, SESSION_COOKIE, safeNext, localRedirect, clientAddress } from './shared.js';
import { deviceHashOf, startSession, userAgentOf } from './signin.js';

export const SIGNIN_FAILURES: Record<string, string> = {
  expired: 'That sign-in took too long or was started in another browser. Try again.',
  provider: 'The sign-in provider did not confirm who you are. Try again, or use an email link.',
  declined: 'The sign-in was cancelled.',
  unverified: 'That account does not show a verified email address. Sign in with an email link, then link the account on your Account page.',
  sso_domain: 'Single sign-on cannot sign in that address: its domain is not verified for your organization. Ask your IT admin.',
  sso_none: 'There is no single sign-on for that email address. Use an email link.',
  sso_org: 'Your identity provider answered for another organization. Ask your IT admin.',
  sso_plan: 'Single sign-on is not included in your organization\'s plan. Use an email link, or ask its owner.',
  linked_elsewhere: 'That account is already linked to another Kirbege user.',
};

export function registerAuthRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, page, perEmail, perEmailDay, perIp, csrfFor } = h;
  const methods = { google: Boolean(cfg.google), microsoft: Boolean(cfg.microsoft), sso: h.ssoAvailable };
  const login = (c: Context<Env>, o: Parameters<typeof loginPage>[0], status: 200 | 400 = 200) => {
    c.set('scripts', true);
    const session = c.get('session');
    return page(c, { title: 'Sign in', scripts: true }, loginPage({ ...o, methods, ...(session ? { csrf: csrfFor(session) } : {}) }), status);
  };

  // ?failed=<code>: why a Google, Microsoft or single sign-on attempt did not sign in. Codes only, so a link cannot
  // put words of its own on this page.
  app.get('/login', (c) => {
    const failed = SIGNIN_FAILURES[c.req.query('failed') ?? ''];
    const deleted = c.req.query('deleted') === '1' ? 'Your account was deleted.' : undefined;
    return login(c, { next: safeNext(c.req.query('next')), ...(failed ? { error: failed } : {}), ...(deleted ? { notice: deleted } : {}) });
  });

  app.post('/login', async (c) => {
    const body = await c.req.parseBody();
    const typed = typeof body.email === 'string' ? body.email : '';
    const email = normalizeEmail(typed);
    const next = safeNext(typeof body.next === 'string' ? body.next : undefined);
    // The address goes back in the field (escaped by html``), so a typo is corrected, not typed again.
    if (!email) return login(c, { error: 'Enter a valid email address.', next, email: typed.trim() }, 400);
    const ip = clientAddress(c, Boolean(cfg.trustProxy));
    const t = now();
    // Same answer whether or not the address exists or was throttled: no account enumeration. The client's own limit
    // first: a limiter counts each request it lets through, so a client already over its limit must not go on using up
    // the links of whichever address it names (and lock its owner out of signing in by email for the day).
    if (await perIp.allow(ip, t) && await perEmail.allow(email, t) && await perEmailDay.allow(email, t)) {
      const secret = await createLoginToken(db, email, now());
      await cfg.mailer.send({
        to: email,
        subject: 'Your Kirbege sign-in link',
        text: `Sign in to Kirbege:\n\n${cfg.baseUrl}/auth/verify?token=${secret}${next ? `&next=${encodeURIComponent(next)}` : ''}\n\nThe link works once, for 15 minutes. If you did not ask for it, ignore this email.`,
      });
    } else {
      log.warn('sign-in throttled', { id: c.get('requestId') });
    }
    return login(c, { sent: true });
  });

  // Opening the link only shows a button; the POST signs in. Mail security scanners (Microsoft Safe Links, Mimecast,
  // Proofpoint) open every link in an email before the person does, and must not use up the one-time token.
  app.get('/auth/verify', (c) => {
    const token = c.req.query('token') ?? '';
    if (!/^kbl_[0-9A-Za-z]{43}$/.test(token)) return login(c, { error: 'That link is not complete. Copy the whole link from the email, or ask for a new one.' }, 400);
    return page(c, { title: 'Sign in' }, confirmSignInPage(token, safeNext(c.req.query('next')), c.get('session') ? csrfFor(c.get('session')!) : undefined));
  });

  app.post('/auth/verify', async (c) => {
    const body = await c.req.parseBody();
    const token = String(body.token ?? '');
    const next = safeNext(typeof body.next === 'string' ? body.next : undefined);
    const deviceHash = deviceHashOf(h, c);
    const result = /^kbl_[0-9A-Za-z]{43}$/.test(token) ? await redeemLoginToken(db, token, now(), { currentSession: c.get('session'), deviceHash, userAgent: userAgentOf(c) }) : null;
    if (!result) return login(c, { error: 'That link has expired or was already used. Ask for a new one.' }, 400);
    // A confirmation link opened where its session is not: nothing happens and the link still works where it was
    // asked for. It never signs anyone in; that is what a sign-in link is for.
    if (result.kind === 'other_browser') return login(c, { error: 'That link confirms a session in the browser it was asked for from. Open it there. To sign in here, ask for a sign-in link below.' }, 400);
    if (result.kind === 'confirmed') {
      // A confirmation link opened in the browser it was sent from: this session is confirmed, nothing else changes.
      await securityEvent(db, result.userId, 'confirmed', { method: 'email' }, now());
      return c.redirect(localRedirect(next), 303);
    }
    await startSession(h, c, { userId: result.userId, session: result.session, method: 'email', deviceHash, created: result.created });
    return c.redirect(localRedirect(next), 303);
  });

  app.post('/logout', async (c) => {
    const session = c.get('session');
    const user = c.get('user');
    if (session) await endSession(db, session);
    if (user) {
      await securityEvent(db, user.userId, 'signed_out', {}, now());
      await auditEveryOrg(db, user.userId, 'member.signed_out');
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login', 303);
  });

  // Every session of this user, on every device. The CSRF check (app.ts) applies: it is a form post with a session.
  app.post('/logout-all', async (c) => {
    const user = c.get('user');
    if (user) {
      const sessions = await endAllSessions(db, user.userId);
      log.info('signed out everywhere', { id: c.get('requestId'), sessions });
      await securityEvent(db, user.userId, 'signed_out_everywhere', { sessions }, now());
      await auditEveryOrg(db, user.userId, 'member.signed_out_everywhere', { sessions });
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login', 303);
  });
}
