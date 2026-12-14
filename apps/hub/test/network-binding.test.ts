/**
 * Who can reach the hub (docs/deploy.md, "Remote access"): a local hub listens on 127.0.0.1 only,
 * compose publishes it on 127.0.0.1 only, and serving other machines needs HUB_REMOTE_ACCESS=1 with https and real
 * sign-in. These tests start real servers through the same adapter server.ts uses, not a model of it.
 */
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate } from '../src/db.js';
import { listen, localHosts } from '../src/listen.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';

const ROOT = join(__dirname, '../../..');
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 3)).toString('base64');
const remoteDeployment = {
  NODE_ENV: 'production', HUB_REMOTE_ACCESS: '1', HUB_BASE_URL: 'https://hub.example.com', DATABASE_URL: 'postgres://x',
  RESEND_API_KEY: 're_x', HUB_EMAIL_FROM: 'hub@example.com', HUB_ENCRYPTION_KEY: KEY,
};

const servers: { close: (cb: () => void) => void }[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))); });

const started = (fetch: (r: Request) => Response | Promise<Response>, host: string) => new Promise<{ address: string; port: number }>((resolve) => {
  servers.push(listen(fetch, { host, port: 0 }, resolve));
});

/** Whether a TCP connection to address:port is accepted. */
const reachable = (address: string, port: number) => new Promise<boolean>((resolve) => {
  const s = connect({ host: address, port, timeout: 1500 });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
  s.once('timeout', () => { s.destroy(); resolve(false); });
});

const lanAddress = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === 'IPv4')?.address;

describe('native: the server adapter and the default address', () => {
  it('the adapter itself listens on every interface when no address is given (why server.ts always passes one)', async () => {
    const info = await new Promise<{ address: string }>((resolve) => { servers.push(serve({ fetch: () => new Response('ok'), port: 0 }, resolve)); });
    expect(['::', '0.0.0.0']).toContain(info.address);
  });

  it('with nothing configured the hub listens on 127.0.0.1, in local-only mode', async () => {
    const config = readConfig({});
    expect(config.errors).toEqual([]);
    expect(config).toMatchObject({ host: '127.0.0.1', exposure: 'local' });
    const a = await started(() => new Response('ok'), config.host);
    expect(a.address).toBe('127.0.0.1');
    expect(await reachable('127.0.0.1', a.port)).toBe(true);
  });

  it.skipIf(!lanAddress)('is not reachable on this machine\'s network address by default', async () => {
    const a = await started(() => new Response('ok'), readConfig({}).host);
    expect(await reachable(lanAddress!, a.port)).toBe(false);
  });

  it('refuses to listen without an address rather than fall back to every interface', () => {
    expect(() => listen(() => new Response('ok'), { host: '', port: 0 })).toThrow(/needs an address/);
  });

  it('the existing local workflow still works: localhost base URL, another port, IPv6 loopback', () => {
    expect(readConfig({ HUB_BASE_URL: 'http://localhost:8788', PORT: '8788' }).errors).toEqual([]);
    expect(readConfig({ HUB_HOST: '::1', HUB_BASE_URL: 'http://[::1]:8787' }).errors).toEqual([]);
    expect(readConfig({ NODE_ENV: 'production', HUB_BASE_URL: 'http://127.0.0.1:8787' }).errors).toEqual([]);
  });
});

describe('remote exposure must be explicit', () => {
  it('refuses an address beyond this machine without HUB_REMOTE_ACCESS=1', () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.20']) {
      expect(readConfig({ HUB_HOST: host }).errors.join('\n'), host).toMatch(/would serve the hub to other machines: set HUB_REMOTE_ACCESS=1/);
    }
  });

  it('refuses a base URL on another machine (a tunnel, a proxy, a LAN address) without HUB_REMOTE_ACCESS=1', () => {
    expect(readConfig({ HUB_BASE_URL: 'https://hub.example.com', HUB_DEV_EMAIL_TO_LOG: '1' }).errors.join('\n')).toMatch(/not on this machine: serving the hub to others needs HUB_REMOTE_ACCESS=1/);
    expect(readConfig({ HUB_BASE_URL: 'http://192.168.1.20:8787' }).errors.join('\n')).toMatch(/needs HUB_REMOTE_ACCESS=1/);
  });

  it('with HUB_REMOTE_ACCESS=1: needs https, and warns that the hub is reachable from other machines', () => {
    expect(readConfig({ HUB_REMOTE_ACCESS: '1', HUB_HOST: '0.0.0.0', HUB_BASE_URL: 'http://hub.example.com' }).errors.join('\n')).toMatch(/needs an https HUB_BASE_URL/);
    const c = readConfig({ ...remoteDeployment, HUB_HOST: '0.0.0.0' });
    expect(c.errors).toEqual([]);
    expect(c).toMatchObject({ exposure: 'remote', host: '0.0.0.0' });
    expect(c.warnings.join('\n')).toMatch(/remote access is on: the hub listens on 0\.0\.0\.0:8787/);
  });

  it('remote access cannot skip real sign-in: no database, mailer or key is refused, and sign-in links never go to a production log', () => {
    expect(readConfig({ HUB_REMOTE_ACCESS: '1', HUB_BASE_URL: 'https://hub.example.com' }).errors.join('\n')).toMatch(/needs DATABASE_URL, RESEND_API_KEY and HUB_EMAIL_FROM/);
    expect(readConfig({ ...remoteDeployment, HUB_DEV_EMAIL_TO_LOG: '1' }).errors.join('\n')).toMatch(/HUB_DEV_EMAIL_TO_LOG=1 writes sign-in links to the log/);
  });

  it('a remote hub still requires a session or a token for every page and API call', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const app = createHubApp({ db, mailer: new MemoryMailer(), log: silentLogger, baseUrl: 'https://hub.example.com', secure: true });
    const a = await started(app.fetch, '127.0.0.1');
    const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${a.port}${path}`, { redirect: 'manual', headers });
    expect((await get('/')).headers.get('location')).toMatch(/^\/login/);
    expect((await get('/account')).status).toBe(303);
    expect((await get('/api/v1/runs')).status).toBe(401);
    expect((await get('/api/v1/runs', { Authorization: `Bearer kbk_${'A'.repeat(43)}` })).status).toBe(401);
    await db.close();
  }, 60_000);
});

describe('a local hub answers only to its own names (DNS rebinding)', () => {
  it('refuses another Host, keeps the health check and the loopback names', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const app = createHubApp({ db, mailer: new MemoryMailer(), log: silentLogger, baseUrl: 'http://localhost:8787', secure: false, allowedHosts: localHosts('http://localhost:8787') });
    const at = (host: string, path = '/login') => app.request(`http://${host}${path}`, { headers: { Host: host } });
    expect((await at('attacker.example:8787')).status).toBe(421);
    expect((await at('192.168.1.20:8787')).status).toBe(421);
    for (const ok of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787']) expect((await at(ok)).status, ok).toBe(200);
    expect((await at('172.17.0.2:8787', '/healthz')).status).toBe(200);
    await db.close();
  }, 60_000);
});

describe('Docker', () => {
  const compose = parse(readFileSync(join(ROOT, 'compose.yaml'), 'utf8')) as { services: Record<string, { ports?: string[]; environment?: Record<string, string> }> };

  it('compose publishes the hub on 127.0.0.1 by default, and nothing else', () => {
    const ports = compose.services.hub!.ports!;
    expect(ports).toEqual(['${HUB_PUBLISH_ADDRESS:-127.0.0.1}:${HUB_PORT:-8787}:8787']);
    // Every published port in the file names a host address, and Postgres is not published at all.
    for (const [name, svc] of Object.entries(compose.services)) {
      for (const p of svc.ports ?? []) expect(p.split(':').length, `${name}: ${p}`).toBeGreaterThanOrEqual(3);
    }
    expect(compose.services.db!.ports).toBeUndefined();
  });

  it('compose passes the publish address in, so the hub refuses a non-local one without HUB_REMOTE_ACCESS', () => {
    expect(compose.services.hub!.environment).toMatchObject({ HUB_PUBLISH_ADDRESS: '${HUB_PUBLISH_ADDRESS:-127.0.0.1}', HUB_REMOTE_ACCESS: '${HUB_REMOTE_ACCESS:-}' });
    const image = { NODE_ENV: 'production', HUB_HOST: '0.0.0.0', HUB_IN_CONTAINER: '1' };
    const local = readConfig({ ...image, HUB_PUBLISH_ADDRESS: '127.0.0.1' });
    expect(local.errors).toEqual([]);
    expect(local.exposure).toBe('container');
    expect(readConfig({ ...image, HUB_PUBLISH_ADDRESS: '0.0.0.0' }).errors.join('\n')).toMatch(/published on 0\.0\.0\.0, beyond this machine/);
    // docker run without compose, and without saying where the port is published: -p 8787:8787 would publish it on
    // every interface, so the hub refuses to start.
    expect(readConfig(image).errors.join('\n')).toMatch(/HUB_PUBLISH_ADDRESS is not set/);
    expect(readConfig({ ...image, HUB_PUBLISH_ADDRESS: '::1' }).errors).toEqual([]);
  });

  it('the image listens on all of the container\'s own interfaces only together with HUB_IN_CONTAINER=1', () => {
    const dockerfile = readFileSync(join(ROOT, 'apps/hub/Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/ENV [^\n]*HUB_HOST=0\.0\.0\.0 HUB_IN_CONTAINER=1/);
    expect(dockerfile).not.toMatch(/^ENV[^\n]*HUB_REMOTE_ACCESS/m);
  });

  it('the Render blueprint, which serves the internet, says so', () => {
    expect(readFileSync(join(ROOT, 'render.yaml'), 'utf8')).toMatch(/key: HUB_REMOTE_ACCESS[^\n]*\n\s+value: "1"/);
  });
});
