/**
 * Kirbege Enterprise Edition, under the Business Source License 1.1 (./LICENSE), not MIT.
 *
 * The one entry into this folder: the hub's entry point imports it only when WorkOS is configured, and passes it to
 * createHubApp (see ../enterprise.ts).
 */
import type { Enterprise } from '../enterprise.js';
import { ssoAllowed, ssoUpsell } from './plans.js';
import { registerSsoRoutes } from './sso.js';

export const enterprise: Enterprise = { ssoAllowed, ssoUpsell, registerSsoRoutes };
