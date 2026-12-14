/**
 * The seam between the hub (MIT) and its Enterprise Edition (src/ee/, Business Source License 1.1).
 *
 * Nothing under MIT imports from src/ee/. This file names what the hub needs from it (the Enterprise interface) and
 * what the hub does without it (NO_ENTERPRISE: single sign-on and directory sync are off). The entry point loads
 * src/ee/ only when WorkOS is configured (server.ts), and hands it to createHubApp as `enterprise`. A hub that does
 * not set HUB_WORKOS_* never loads or runs a line of src/ee/, and still builds and runs with that folder deleted.
 * test/licence-boundary.test.ts keeps it that way.
 */
import type { Context } from 'hono';
import type { SignInPolicy } from './auth.js';
import type { OidcProviderName } from './oidc.js';
import type { Env, HubContext } from './routes/shared.js';

/** WorkOS credentials (HUB_WORKOS_*). Only the shape lives here; the client is in src/ee/workos.ts. */
export interface WorkosConfig { apiKey: string; clientId: string; webhookSecret?: string; apiBase?: string }
/** WorkOS's API, where single sign-on starts unless apiBase says otherwise (the same as WORKOS_API in ee/workos.ts). */
export const WORKOS_API_DEFAULT = 'https://api.workos.com';
export type WorkosFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export type FlowKind = OidcProviderName | 'sso';
export interface FlowRow { kind: string; purpose: 'signin' | 'link'; user_id: string | null; org_id: string | null; data: Record<string, string>; next: string | null }
/** The OAuth flow helpers of routes/account.ts (auth_flows and the flow cookie), shared with single sign-on. */
export interface FlowKit {
  startFlow(c: Context<Env>, kind: FlowKind, o: { purpose: 'signin' | 'link'; userId?: string; orgId?: string; data?: Record<string, string>; next: string | null }): Promise<string>;
  takeFlow(c: Context<Env>, kind: FlowKind): Promise<FlowRow | null>;
  fail(c: Context<Env>, code: string, next?: string | null): Response;
  limited(c: Context<Env>): Promise<void>;
}

export interface SsoEntitlement { plan: string; ssoAddon: boolean }

/** What the hub asks of the Enterprise Edition. */
export interface Enterprise {
  /** Whether this organization may use single sign-on and directory sync. */
  ssoAllowed(o: SsoEntitlement, everyPlan?: boolean): boolean;
  /** What to tell an owner whose organization may not. */
  ssoUpsell(plan: string): string;
  /** /sso/*, the organization's single sign-on settings and the directory-sync webhook. */
  registerSsoRoutes(h: HubContext, kit: FlowKit): void;
}

/** Without the Enterprise Edition: no organization has single sign-on, and none of its routes exist. */
export const NO_ENTERPRISE: Enterprise = {
  ssoAllowed: () => false,
  ssoUpsell: () => 'Single sign-on and directory sync are part of the Enterprise Edition, which this hub does not run.',
  registerSsoRoutes: () => undefined,
};

/**
 * The policy enforced: "sso" falls back to "passkey" while the organization may not use single sign-on (its plan
 * changed, or this hub runs without the Enterprise Edition), so a rule nobody can meet never locks people out.
 */
export function effectivePolicy(policy: SignInPolicy, allowed: boolean): SignInPolicy {
  return policy === 'sso' && !allowed ? 'passkey' : policy;
}
