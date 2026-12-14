/**
 * Local by default, checked on the real container image: the hub refuses to start when it would be served beyond
 * this machine without HUB_REMOTE_ACCESS=1 (and https), it answers only to its own host names (DNS rebinding), every
 * port the stack publishes is on 127.0.0.1, and the hub container cannot reach the internet at all.
 */
import { describe, expect, it } from 'vitest';
import { env } from '../../lib/env.js';
import { compose } from '../../lib/hub.js';

/** Starts a one-off hub container with these settings and returns how it ended (it should refuse to start). */
async function startWith(vars: Record<string, string>) {
  const args = ['run', '--rm', '--no-deps', '-T'];
  for (const [k, v] of Object.entries(vars)) args.push('-e', `${k}=${v}`);
  return compose([...args, 'hub']);
}

describe('remote-access guard (config.ts), in the container', () => {
  it.each([
    ['a port published beyond this machine', { HUB_PUBLISH_ADDRESS: '0.0.0.0' }, /published on 0\.0\.0\.0, beyond this machine/],
    ['a base URL that is not on this machine', { HUB_BASE_URL: 'http://billing.example.com' }, /is not on this machine/],
    ['remote access over plain http', { HUB_REMOTE_ACCESS: '1', HUB_BASE_URL: 'http://billing.example.com' }, /HUB_REMOTE_ACCESS=1 needs an https HUB_BASE_URL/],
    ['an https address without a mail provider', { HUB_REMOTE_ACCESS: '1', HUB_BASE_URL: 'https://billing.example.com', RESEND_API_KEY: '' }, /needs DATABASE_URL, RESEND_API_KEY and HUB_EMAIL_FROM/],
    ['sign-in links to the log in production', { HUB_DEV_EMAIL_TO_LOG: '1' }, /HUB_DEV_EMAIL_TO_LOG=1 writes sign-in links to the log/],
  ])('refuses to start with %s', async (_what, vars, said) => {
    const r = await startWith(vars);
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/refusing to start/);
    expect(r.stdout + r.stderr).toMatch(said);
  });
});

describe('the running stack', () => {
  it('answers only to its own names: another Host is refused (421), health checks excepted', async () => {
    const port = new URL(env.main).port;
    const { request } = await import('node:http');
    const status = (path: string, host: string) => new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject).end();
    });
    expect(await status('/login', `rebind.example:${port}`)).toBe(421);
    expect(await status('/login', `localhost:${port}`)).toBe(200);
    expect(await status('/login', `127.0.0.1:${port}`)).toBe(200);
    expect(await status('/healthz', `rebind.example:${port}`)).toBe(200);
  });

  it('every published port is on 127.0.0.1', async () => {
    const ps = await compose(['ps', '--format', 'json']);
    const rows = ps.stdout.trim().split('\n').filter(Boolean).flatMap((l) => [JSON.parse(l)].flat()) as { Service: string; Publishers: { URL: string; PublishedPort: number }[] | null }[];
    const published = rows.flatMap((r) => (r.Publishers ?? []).filter((p) => p.PublishedPort > 0).map((p) => [r.Service, p.URL]));
    expect(published.length).toBe(5);
    expect(published.every(([service, url]) => service === 'gateway' && url === '127.0.0.1')).toBe(true);
  });

  it('the hub container cannot reach the internet (the internal network has no route out)', async () => {
    const r = await compose(['exec', '-T', 'hub', 'node', '-e',
      "fetch('https://1.1.1.1', { signal: AbortSignal.timeout(4000) }).then(() => { console.log('REACHED'); process.exit(0) }, (e) => { console.log('BLOCKED', e.cause?.code ?? e.name); process.exit(0) })"]);
    expect(r.stdout).toContain('BLOCKED');
    expect(r.stdout).not.toContain('REACHED');
  });

  it('the hub resolves api.stripe.com, api.resend.com and hooks.slack.com to the stubs, never to the real services', async () => {
    const r = await compose(['exec', '-T', 'hub', 'node', '-e',
      "const dns = require('node:dns'); Promise.all(['api.stripe.com','api.resend.com','hooks.slack.com','stubs'].map((h) => dns.promises.lookup(h).then((a) => a.address))).then((a) => console.log(JSON.stringify(a)))"]);
    const [stripe, resend, slack, stubs] = JSON.parse(r.stdout) as string[];
    expect([stripe, resend, slack]).toEqual([stubs, stubs, stubs]);
  });
});
