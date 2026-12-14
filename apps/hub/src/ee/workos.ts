/**
 * Kirbege Enterprise Edition, under the Business Source License 1.1 (./LICENSE), not MIT.
 *
 * Single sign-on (SAML or OIDC at the customer's identity provider) and directory sync (SCIM), through WorkOS.
 * Plain HTTPS, no SDK. From WorkOS's API reference (read 2026-12-06):
 *   - GET  /sso/authorize?client_id&redirect_uri&response_type=code&state&organization=org_…
 *   - POST /sso/token {client_id, client_secret, grant_type: authorization_code, code} → {profile: {id, email,
 *     organization_id, connection_id, …}}. WorkOS does NOT verify that the person controls the profile's email:
 *     the identity provider asserts it. So the hub trusts it only for a domain WorkOS shows as verified for that
 *     organization (domains[].state = "verified"), checked on every sign-in.
 *   - GET  /organizations/:id → {domains: [{domain, state: pending | verified | failed}]}
 *   - POST /organizations {name, domain_data: [{domain, state: "pending"}]}; PUT /organizations/:id the same.
 *   - POST /portal/generate_link {organization, intent: sso | dsync | domain_verification, return_url} → {link},
 *     valid 5 minutes: the customer's IT admin sets up their side there.
 *   - Webhooks: header WorkOS-Signature "t=<ms>, v1=<hex>", HMAC-SHA256 of "<t>.<raw body>" with the endpoint's
 *     secret. Events dsync.user.created | updated | deleted; most providers deactivate (state "inactive" or
 *     "suspended") rather than delete.
 */
import { createHmac } from 'node:crypto';
import { safeEqual } from '../crypto.js';
import type { WorkosConfig, WorkosFetch } from '../enterprise.js';

export const WORKOS_API = 'https://api.workos.com';

export type { WorkosConfig, WorkosFetch } from '../enterprise.js';

export class WorkosError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface WorkosProfile { id: string; email: string; organizationId: string | null; connectionId: string | null }
export interface WorkosDomain { domain: string; state: string }

export function ssoAuthorizeUrl(cfg: WorkosConfig, o: { organization: string; redirectUri: string; state: string; loginHint?: string }): string {
  const u = new URL(`${cfg.apiBase ?? WORKOS_API}/sso/authorize`);
  u.search = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: o.redirectUri, response_type: 'code', state: o.state, organization: o.organization, ...(o.loginHint ? { login_hint: o.loginHint } : {}) }).toString();
  return u.toString();
}

async function call(cfg: WorkosConfig, f: WorkosFetch, method: string, path: string, body?: unknown, bearer = true): Promise<Record<string, unknown>> {
  const res = await f(`${cfg.apiBase ?? WORKOS_API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(bearer ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status >= 300) {
    // WorkOS's error code or message, never the request: the request carries the API key.
    const why = typeof json.error === 'string' ? json.error : typeof json.message === 'string' ? json.message : `HTTP ${res.status}`;
    throw new WorkosError(`WorkOS: ${why.slice(0, 120)}`, res.status);
  }
  return json;
}

export async function ssoProfile(cfg: WorkosConfig, f: WorkosFetch, code: string): Promise<WorkosProfile> {
  const out = await call(cfg, f, 'POST', '/sso/token', { client_id: cfg.clientId, client_secret: cfg.apiKey, grant_type: 'authorization_code', code }, false);
  const p = out.profile as Record<string, unknown> | undefined;
  if (!p || typeof p.id !== 'string' || typeof p.email !== 'string') throw new WorkosError('WorkOS returned no profile', 502);
  return { id: p.id, email: p.email.trim().toLowerCase(), organizationId: typeof p.organization_id === 'string' ? p.organization_id : null, connectionId: typeof p.connection_id === 'string' ? p.connection_id : null };
}

export async function organizationDomains(cfg: WorkosConfig, f: WorkosFetch, orgId: string): Promise<WorkosDomain[]> {
  const out = await call(cfg, f, 'GET', `/organizations/${encodeURIComponent(orgId)}`);
  return Array.isArray(out.domains) ? (out.domains as Record<string, unknown>[]).filter((d) => typeof d.domain === 'string').map((d) => ({ domain: String(d.domain).toLowerCase(), state: String(d.state ?? '') })) : [];
}

/** Creates the WorkOS organization for a hub organization, or updates its domains. Domains start unverified. */
export async function saveOrganization(cfg: WorkosConfig, f: WorkosFetch, o: { workosOrgId: string | null; name: string; domains: string[] }): Promise<string> {
  const body = { name: o.name, domain_data: o.domains.map((domain) => ({ domain, state: 'pending' })) };
  const out = o.workosOrgId ? await call(cfg, f, 'PUT', `/organizations/${encodeURIComponent(o.workosOrgId)}`, body) : await call(cfg, f, 'POST', '/organizations', body);
  if (typeof out.id !== 'string' || !/^org_[0-9A-Za-z]{1,60}$/.test(out.id)) throw new WorkosError('WorkOS returned no organization', 502);
  return out.id;
}

export type PortalIntent = 'sso' | 'dsync' | 'domain_verification';
export async function portalLink(cfg: WorkosConfig, f: WorkosFetch, organization: string, intent: PortalIntent, returnUrl: string): Promise<string> {
  const out = await call(cfg, f, 'POST', '/portal/generate_link', { organization, intent, return_url: returnUrl });
  if (typeof out.link !== 'string' || !out.link.startsWith('https://')) throw new WorkosError('WorkOS returned no link', 502);
  return out.link;
}

/** Checks a webhook's WorkOS-Signature: the right secret, and sent within 5 minutes of `now`. */
export function verifyWebhook(secret: string, header: string | undefined, rawBody: string, now: Date, toleranceMs = 5 * 60_000): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=', 2) as [string, string]).filter((kv) => kv.length === 2));
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !/^\d{10,16}$/.test(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(now.getTime() - Number(t)) > toleranceMs) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return safeEqual(expected, v1);
}

/** A directory user from a dsync.user.* event: the fields the hub needs. */
export interface DirectoryUser { organizationId: string | null; email: string | null; active: boolean }
export function directoryUser(data: Record<string, unknown>): DirectoryUser {
  // Email: the top-level field, else the primary of `emails` (top-level or, in older events, in custom_attributes).
  const emails = (Array.isArray(data.emails) ? data.emails : Array.isArray((data.custom_attributes as Record<string, unknown> | undefined)?.emails) ? (data.custom_attributes as { emails: unknown[] }).emails : []) as { primary?: boolean; value?: string }[];
  const fromList = emails.find((e) => e?.primary && typeof e.value === 'string')?.value ?? emails.find((e) => e && typeof e.value === 'string')?.value;
  const email = typeof data.email === 'string' && data.email ? data.email : fromList ?? null;
  return { organizationId: typeof data.organization_id === 'string' ? data.organization_id : null, email: email ? email.trim().toLowerCase() : null, active: data.state === undefined || data.state === 'active' };
}
