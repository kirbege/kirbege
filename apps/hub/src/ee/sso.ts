/**
 * Kirbege Enterprise Edition, under the Business Source License 1.1 (./LICENSE), not MIT.
 *
 * Single sign-on (SAML or OIDC at the customer's identity provider) and directory sync (SCIM), through WorkOS
 * (./workos.ts), for organizations whose plan includes them (./plans.ts). The OAuth flow plumbing (auth_flows, the
 * flow cookie) is shared with Google and Microsoft sign-in in routes/account.ts, which calls registerSsoRoutes.
 */
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { endAllSessions, endSsoSessions, normalizeEmail, userForEmail } from '../auth.js';
import { identityOwner, IdentityTakenError, linkIdentity, securityEvent } from '../account.js';
import { audit, HubError, limitsFor } from '../orgs.js';
import type { FlowKit } from '../enterprise.js';
import { localRedirect, safeNext, type Env, type HubContext } from '../routes/shared.js';
import { signInAs } from '../routes/signin.js';
import { html } from '../views/html.js';
import { ssoAllowed, ssoUpsell } from './plans.js';
import { directoryUser, organizationDomains, portalLink, saveOrganization, ssoAuthorizeUrl, ssoProfile, verifyWebhook, WorkosError, type PortalIntent } from './workos.js';
import { boundedFetch } from '@kirbege/core';

interface OrgRow { id: string; workos_org_id: string; plan: string; sso_addon: boolean }

export function registerSsoRoutes(h: HubContext, { startFlow, takeFlow, fail, limited }: FlowKit): void {
  const { app, cfg, db, log, now, page, requireConfirmed, orgAccess } = h;
  const workosFetch = cfg.workosFetch ?? boundedFetch(15_000);
  const origin = new URL(cfg.baseUrl).origin;
  const securityBase = (orgId: string) => `/o/${orgId}/settings#security`;
  const allowed = (o: { plan: string; sso_addon: boolean }) => ssoAllowed({ plan: o.plan, ssoAddon: o.sso_addon }, Boolean(cfg.ssoEveryPlan));
  const requireAllowed = async (orgId: string, plan: string, userId: string) => {
    const [o] = await db.tenant(orgId, (tx) => tx.query<{ sso_addon: boolean }>('select sso_addon from organizations'), userId);
    if (!allowed({ plan, sso_addon: Boolean(o?.sso_addon) })) throw new HubError(ssoUpsell(plan), 403);
  };

  // Single sign-on: by work email (the sign-in page) or by organization (its "needs single sign-on" page).
  app.post('/sso/start', async (c) => {
    const workos = cfg.workos;
    if (!workos) throw new HubError('Single sign-on is not set up on this hub', 404);
    await limited(c);
    const body = await c.req.parseBody();
    const next = safeNext(typeof body.next === 'string' ? body.next : undefined);
    const email = normalizeEmail(String(body.email ?? ''));
    const orgParam = String(body.org ?? '');
    let org: OrgRow | undefined;
    if (email) {
      // sso_domains is what an owner typed, so any organization can list any domain. Only one whose WorkOS
      // organization has that domain verified (its DNS proved) receives sign-ins by email address.
      const domain = email.split('@')[1]!;
      const candidates = await db.system((tx) => tx.query<OrgRow>('select id, workos_org_id, plan, sso_addon from organizations where workos_org_id is not null and $1 = any(sso_domains) order by created_at limit 5', [domain]));
      try {
        for (const o of candidates) {
          if ((await organizationDomains(workos, workosFetch, o.workos_org_id)).some((d) => d.domain === domain && d.state === 'verified')) { org = o; break; }
        }
      } catch (err) {
        if (!(err instanceof WorkosError)) throw err;
        log.warn('sso start: domains not checked', { id: c.get('requestId'), reason: err.message });
        return fail(c, 'provider', next);
      }
    } else if (/^[0-9a-f-]{36}$/.test(orgParam)) {
      [org] = await db.system((tx) => tx.query<OrgRow>('select id, workos_org_id, plan, sso_addon from organizations where id = $1 and workos_org_id is not null', [orgParam]));
    }
    if (!org) return fail(c, 'sso_none', next);
    if (!allowed(org)) return fail(c, 'sso_plan', next);
    const state = await startFlow(c, 'sso', { purpose: 'signin', orgId: org.id, next: next ?? `/o/${org.id}` });
    const to = ssoAuthorizeUrl(workos, { organization: org.workos_org_id, redirectUri: `${origin}/sso/callback`, state, ...(email ? { loginHint: email } : {}) });
    // Not a redirect: WorkOS sends the browser on to the customer's identity provider, and browsers apply the CSP's
    // form-action to every redirect after a form post. A meta refresh is a fresh navigation, outside form-action.
    return page(c, { title: 'Single sign-on', refresh: to }, html`<section class="narrow"><h1>Single sign-on</h1><p>Taking you to your company's sign-in. <a href="${to}">Continue</a> if nothing happens.</p></section>`);
  });

  app.get('/sso/callback', async (c) => {
    const workos = cfg.workos;
    if (!workos) throw new HubError('Single sign-on is not set up on this hub', 404);
    const flow = await takeFlow(c, 'sso');
    if (!flow?.org_id) return fail(c, 'expired');
    if (c.req.query('error')) return fail(c, 'declined', flow.next);
    const [org] = await db.system((tx) => tx.query<{ workos_org_id: string | null; sso_domains: string[]; sso_default_role: 'member' | 'viewer' | null; name: string; plan: string; sso_addon: boolean }>(
      'select workos_org_id, sso_domains, sso_default_role, name, plan, sso_addon from organizations where id = $1', [flow.org_id]));
    if (!org?.workos_org_id) return fail(c, 'sso_none');
    // Checked again here: the plan may have changed in the minutes since /sso/start.
    if (!allowed(org)) return fail(c, 'sso_plan', flow.next);
    let profile;
    let verified: string[];
    try {
      profile = await ssoProfile(workos, workosFetch, c.req.query('code') ?? '');
      verified = (await organizationDomains(workos, workosFetch, org.workos_org_id)).filter((d) => d.state === 'verified').map((d) => d.domain);
    } catch (err) {
      if (!(err instanceof WorkosError)) throw err;
      log.warn('sso sign-in refused', { id: c.get('requestId'), reason: err.message });
      return fail(c, 'provider', flow.next);
    }
    // The identity provider answered for this organization, about an address at one of its verified domains.
    if (profile.organizationId !== org.workos_org_id) return fail(c, 'sso_org');
    const email = normalizeEmail(profile.email);
    const domain = email?.split('@')[1];
    if (!email || !domain || !org.sso_domains.includes(domain) || !verified.includes(domain)) return fail(c, 'sso_domain');
    let userId = await identityOwner(db, 'sso', profile.id, now());
    let created = false;
    // Only a person's first arrival by this organization's single sign-on adds them. Later sign-ins never do, so a
    // member an admin removed is not let back in by signing in again (the directory, if any, decides from then on).
    let firstArrival = false;
    if (!userId) {
      ({ userId, created } = await db.system((tx) => userForEmail(tx, email)));
      try { await linkIdentity(db, userId, 'sso', profile.id, email, now()); firstArrival = true; } catch (err) { if (!(err instanceof IdentityTakenError)) throw err; }
    }
    if (firstArrival && org.sso_default_role) await provisionMember(flow.org_id, userId, org.sso_default_role, 'sso', org.plan);
    await signInAs(h, c, userId, 'sso', { ssoOrgId: flow.org_id, created });
    // next was checked at /sso/start; checked again here, since it waited in auth_flows meanwhile.
    return c.redirect(localRedirect(flow.next, `/o/${flow.org_id}`), 303);
  });

  /** Adds a member on single sign-on or directory sync (never changes an existing membership). True when added. */
  const provisionMember = async (orgId: string, userId: string, role: 'member' | 'viewer', via: 'sso' | 'directory', plan: string): Promise<boolean> => {
    return db.tenant(orgId, async (tx) => {
      const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from memberships') as [{ n: number }];
      if (n >= limitsFor(plan).members) { log.warn('member not provisioned: plan limit', { via }); return false; }
      const added = await tx.query('insert into memberships (org_id, user_id, role, alerts, digest) values ($1, $2, $3, true, true) on conflict do nothing returning user_id', [orgId, userId, role]);
      if (added.length) await audit(tx, orgId, { type: 'system', id: via }, 'member.added', userId, { role, via });
      return added.length > 0;
    });
  };

  // ---------------------------------------------------------------- directory sync (SCIM through WorkOS)

  // Under /api: no session and no form CSRF check; the WorkOS signature is the authentication.
  app.post('/api/webhooks/workos', bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: 'too large' }, 413) }), async (c) => {
    const secret = cfg.workos?.webhookSecret;
    if (!secret) return c.json({ error: 'not set up' }, 404);
    const raw = await c.req.text();
    if (!verifyWebhook(secret, c.req.header('WorkOS-Signature'), raw, now())) return c.json({ error: 'bad signature' }, 401);
    let event: { id?: unknown; event?: unknown; data?: unknown };
    try { event = JSON.parse(raw) as typeof event; } catch { return c.json({ error: 'not JSON' }, 400); }
    if (typeof event.id !== 'string' || typeof event.event !== 'string' || !event.data || typeof event.data !== 'object') return c.json({ error: 'not an event' }, 400);
    const id = event.id;
    const fresh = await db.system((tx) => tx.query('insert into webhook_events (id) values ($1) on conflict do nothing returning id', [id]));
    if (!fresh.length) return c.json({ ok: true, duplicate: true });
    try {
      return await directoryEvent(c, event as { event: string; data: object });
    } catch (err) {
      // Not done: forget the delivery, so WorkOS's retry does the work instead of being taken for a duplicate.
      await db.system((tx) => tx.query('delete from webhook_events where id = $1', [id]));
      throw err;
    }
  });

  const directoryEvent = async (c: Context<Env>, event: { event: string; data: object }) => {
    if (!/^dsync\.user\.(created|updated|deleted)$/.test(event.event)) return c.json({ ok: true, ignored: true });
    const u = directoryUser(event.data as Record<string, unknown>);
    const email = u.email ? normalizeEmail(u.email) : null;
    if (!u.organizationId || !email) return c.json({ ok: true, ignored: true });
    const [org] = await db.system((tx) => tx.query<{ id: string; workos_org_id: string; sso_domains: string[]; sso_default_role: 'member' | 'viewer' | null; plan: string; sso_addon: boolean }>(
      'select id, workos_org_id, sso_domains, sso_default_role, plan, sso_addon from organizations where workos_org_id = $1', [u.organizationId]));
    if (!org) return c.json({ ok: true, ignored: true });
    const gone = event.event === 'dsync.user.deleted' || !u.active;
    if (gone) {
      const [user] = await db.system((tx) => tx.query<{ id: string }>('select id from users where email = $1', [email]));
      if (!user) return c.json({ ok: true });
      // Leaving the directory always ends the membership here, at once. Whether it also signs the person out
      // everywhere depends on whose address it is: if WorkOS cannot say right now, only this organization is touched.
      let owned = false;
      try { owned = await ownsAddress(org, email); } catch (err) { if (!(err instanceof WorkosError)) throw err; }
      await deprovision(org.id, user.id, owned);
    } else if (org.sso_default_role && allowed(org)) {
      // Removals above work on every plan; adding people is part of the paid feature. Only addresses at the
      // organization's own verified domains are added (a WorkOS failure here is thrown: the delivery is retried).
      if (!(await ownsAddress(org, email))) {
        log.warn('directory sync: address outside the organization\'s verified domains, not added', { org: org.id });
        return c.json({ ok: true, ignored: true });
      }
      const { userId } = await db.system((tx) => userForEmail(tx, email));
      await provisionMember(org.id, userId, org.sso_default_role, 'directory', org.plan);
    }
    return c.json({ ok: true });
  };

  /**
   * Whether the address is at a domain the organization listed and WorkOS has verified (its DNS proved): the rule
   * single sign-on applies before it signs anyone in. A directory is the customer's own list, and a list can name
   * anyone: without this, an organization could add an address of another company to its directory and take it out
   * again, and so act on the account of someone who has nothing to do with it.
   */
  const ownsAddress = async (org: { workos_org_id: string; sso_domains: string[] }, email: string): Promise<boolean> => {
    const domain = email.split('@')[1];
    if (!domain || !org.sso_domains.includes(domain) || !cfg.workos) return false;
    return (await organizationDomains(cfg.workos, workosFetch, org.workos_org_id)).some((d) => d.domain === domain && d.state === 'verified');
  };

  /**
   * Someone left the customer's directory: their membership goes. Their sessions end at once: all of them when the
   * address is the organization's own (`owned`: the company has taken the account away), otherwise only those opened
   * through this organization's single sign-on. One organization's directory does not sign people out of others.
   */
  const deprovision = async (orgId: string, userId: string, owned: boolean) => {
    const removed = await db.tenant(orgId, async (tx) => {
      // Locked, as in updateMember: an ownership transfer to this member cannot slip between the check and the removal.
      const [m] = await tx.query<{ role: string }>('select role from memberships where user_id = $1 for update', [userId]);
      if (!m) return false;
      if (m.role === 'owner') {
        // The organization must keep an owner: kept, and said so in the audit log for the owner to resolve.
        await audit(tx, orgId, { type: 'system', id: 'directory' }, 'member.deprovision_skipped', userId, { reason: 'owner' });
        return false;
      }
      await tx.query('delete from memberships where user_id = $1', [userId]);
      await audit(tx, orgId, { type: 'system', id: 'directory' }, 'member.removed', userId, { via: 'directory' });
      return true;
    });
    if (!removed) return;
    if (owned) {
      const sessions = await endAllSessions(db, userId);
      await securityEvent(db, userId, 'signed_out_everywhere', { sessions, via: 'directory' }, now());
    } else {
      const sessions = await endSsoSessions(db, userId, orgId);
      if (sessions) await securityEvent(db, userId, 'session_ended', { sessions, via: 'directory' }, now());
    }
  };

  // ---------------------------------------------------------------- setup (owners)

  app.post('/o/:org/settings/security/sso', async (c) => {
    const workos = cfg.workos;
    if (!workos) throw new HubError('Single sign-on is not set up on this hub', 404);
    const a = await orgAccess(c, 'owner');
    requireConfirmed(c, `/o/${a.m.orgId}/settings`);
    await requireAllowed(a.m.orgId, a.m.plan, a.user.userId);
    const body = await c.req.parseBody();
    const domains = [...new Set(String(body.domains ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean))];
    if (domains.length === 0 || domains.length > 10 || !domains.every((d) => /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))) throw new HubError('Enter up to 10 email domains, like example.com');
    const role = body.role === 'member' || body.role === 'viewer' ? body.role : null;
    const [cur] = await db.tenant(a.m.orgId, (tx) => tx.query<{ workos_org_id: string | null }>('select workos_org_id from organizations'), a.user.userId);
    let workosOrgId: string;
    try {
      workosOrgId = await saveOrganization(workos, workosFetch, { workosOrgId: cur?.workos_org_id ?? null, name: a.m.orgName, domains });
    } catch (err) {
      if (err instanceof WorkosError) throw new HubError(`Single sign-on could not be saved: ${err.message}`, 409);
      throw err;
    }
    await db.tenant(a.m.orgId, async (tx) => {
      await tx.query('update organizations set workos_org_id = $1, sso_domains = $2, sso_default_role = $3', [workosOrgId, domains, role]);
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.sso_changed', a.m.orgId, { domains, defaultRole: role });
    }, a.user.userId);
    return c.redirect(securityBase(a.m.orgId), 303);
  });

  // A link, not a form: the WorkOS page is another origin, and the CSP's form-action would stop a form's redirect.
  app.get('/o/:org/settings/security/portal', async (c) => {
    const workos = cfg.workos;
    if (!workos) throw new HubError('Single sign-on is not set up on this hub', 404);
    const a = await orgAccess(c, 'owner');
    requireConfirmed(c, `/o/${a.m.orgId}/settings`);
    await requireAllowed(a.m.orgId, a.m.plan, a.user.userId);
    const intent = c.req.query('intent') as PortalIntent;
    if (!['sso', 'dsync', 'domain_verification'].includes(intent)) throw new HubError('Unknown setup page');
    const [o] = await db.tenant(a.m.orgId, (tx) => tx.query<{ workos_org_id: string | null }>('select workos_org_id from organizations'), a.user.userId);
    if (!o?.workos_org_id) throw new HubError('Set up single sign-on first');
    try {
      return c.redirect(await portalLink(workos, workosFetch, o.workos_org_id, intent, `${cfg.baseUrl}/o/${a.m.orgId}/settings`), 303);
    } catch (err) {
      if (err instanceof WorkosError) throw new HubError(`WorkOS could not open the setup page: ${err.message}`, 409);
      throw err;
    }
  });
}
