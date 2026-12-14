/** The hub's configuration from the environment: what it refuses to start with, and what it warns about. */
import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';

// A random-looking key: 32 copies of one byte is refused as not random (secrets.ts).
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)).toString('base64');
// A deployment others reach says so (HUB_REMOTE_ACCESS=1, network-binding.test.ts).
const deployed = { NODE_ENV: 'production', HUB_REMOTE_ACCESS: '1', HUB_BASE_URL: 'https://hub.example.com', DATABASE_URL: 'postgres://x', RESEND_API_KEY: 're_x', HUB_EMAIL_FROM: 'hub@example.com', HUB_ENCRYPTION_KEY: KEY };

describe('readConfig', () => {
  it('starts locally with nothing set, and says where sign-in links go', () => {
    const c = readConfig({});
    expect(c.errors).toEqual([]);
    expect(c).toMatchObject({ baseUrl: 'http://localhost:8787', https: false, port: 8787, dataDir: './.hub-data', scheduler: true, hostedScan: false, trustProxy: false });
    expect(c.warnings.join('\n')).toMatch(/sign-in links are written to this process's output/);
    expect(c.workos).toBeUndefined();
  });

  it('accepts a full deployment, warning only that it is reachable from other machines', () => {
    const c = readConfig(deployed);
    expect(c.errors).toEqual([]);
    expect(c.warnings).toEqual(['remote access is on: the hub listens on 127.0.0.1:8787 and serves https://hub.example.com to other machines. Every page and API call needs a session or a token; keep it behind TLS.']);
    expect(c.https).toBe(true);
    expect(c.resend).toEqual({ apiKey: 're_x', from: 'hub@example.com' });
  });

  it('refuses a deployment that would write sign-in links to the log', () => {
    expect(readConfig({ ...deployed, HUB_DEV_EMAIL_TO_LOG: '1' }).errors.join('\n')).toMatch(/HUB_DEV_EMAIL_TO_LOG=1 writes sign-in links to the log/);
  });

  it('refuses a public http address in production, but not localhost', () => {
    expect(readConfig({ NODE_ENV: 'production', HUB_BASE_URL: 'http://hub.example.com' }).errors.join('\n')).toMatch(/must be https/);
    expect(readConfig({ NODE_ENV: 'production', HUB_BASE_URL: 'http://localhost:8787' }).errors).toEqual([]);
  });

  it('refuses https without a database, a mailer or an encryption key', () => {
    expect(readConfig({ HUB_BASE_URL: 'https://hub.example.com', HUB_ENCRYPTION_KEY: KEY }).errors.join('\n')).toMatch(/needs DATABASE_URL, RESEND_API_KEY and HUB_EMAIL_FROM/);
    const { HUB_ENCRYPTION_KEY: _k, ...noKey } = deployed;
    expect(readConfig(noKey).errors).toEqual(['an https HUB_BASE_URL needs HUB_ENCRYPTION_KEY']);
  });

  it('reports a malformed encryption key once', () => {
    expect(readConfig({ ...deployed, HUB_ENCRYPTION_KEY: 'short' }).errors).toEqual(['HUB_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)']);
  });

  it('refuses half of a sign-in pair and a Stripe App key that is not a Stripe key', () => {
    expect(readConfig({ HUB_GOOGLE_CLIENT_ID: 'id' }).errors).toEqual(['Google sign-in: set both the client id and the secret, or neither']);
    expect(readConfig({ HUB_WORKOS_API_KEY: 'sk' }).errors).toEqual(['WorkOS single sign-on: set both the client id and the secret, or neither']);
    expect(readConfig({ HUB_STRIPE_APP_CLIENT_ID: 'ca_x', HUB_STRIPE_APP_KEY: 'nope' }).errors).toEqual(['HUB_STRIPE_APP_KEY must be a Stripe secret or restricted key']);
  });

  it('reads the optional switches', () => {
    const c = readConfig({ HUB_WORKOS_CLIENT_ID: 'client_x', HUB_WORKOS_API_KEY: 'sk_x', HUB_WORKOS_WEBHOOK_SECRET: 'whs', HUB_SSO_EVERY_PLAN: '1', HUB_SCHEDULER: '0', HUB_TRUST_PROXY: '1', PORT: '9000', HUB_BASE_URL: 'http://localhost:9000/' });
    expect(c).toMatchObject({ workos: { clientId: 'client_x', apiKey: 'sk_x', webhookSecret: 'whs' }, ssoEveryPlan: true, scheduler: false, trustProxy: true, port: 9000, baseUrl: 'http://localhost:9000' });
    expect(readConfig({ PORT: 'eighty' }).errors).toEqual(['PORT must be a port number']);
  });
});
