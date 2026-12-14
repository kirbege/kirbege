/**
 * Kirbege Enterprise Edition, under the Business Source License 1.1 (./LICENSE), not MIT.
 *
 * Who may use single sign-on and directory sync. Included in Business and Enterprise; an add-on on Starter and
 * Growth (organizations.sso_addon, migration 031); not on the trial. A self-hosted hub with an enterprise licence
 * sets HUB_SSO_EVERY_PLAN=1, since its organizations are not on hosted plans.
 *
 * When an organization stops qualifying, nothing is deleted: single sign-on stops signing people in and setup is
 * refused, directory sync stops adding people but still removes them (taking access away is never paywalled), and a
 * "single sign-on only" rule is read as "passkey or single sign-on", so nobody is locked out.
 */
import type { SsoEntitlement } from '../enterprise.js';

export { effectivePolicy } from '../enterprise.js';

export const SSO_PLANS: readonly string[] = ['business', 'enterprise'];
export const SSO_ADDON_PLANS: readonly string[] = ['starter', 'growth'];
/** The add-on's list price in USD a month. */
export const SSO_ADDON_USD = 150;

export function ssoAllowed(o: SsoEntitlement, everyPlan = false): boolean {
  return everyPlan || SSO_PLANS.includes(o.plan) || (o.ssoAddon && SSO_ADDON_PLANS.includes(o.plan));
}

/** What to tell an owner whose organization does not qualify. */
export function ssoUpsell(plan: string): string {
  return SSO_ADDON_PLANS.includes(plan)
    ? `Single sign-on and directory sync are an add-on on your plan, $${SSO_ADDON_USD} a month, and included in Business and Enterprise. Contact us to add it.`
    : 'Single sign-on and directory sync are included in Business and Enterprise, and an add-on on Starter and Growth.';
}
