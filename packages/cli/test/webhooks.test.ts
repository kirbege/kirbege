import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isPrivateTarget, runWebhookChecks, signPayload } from '../../stripe/src/index.js';
import { main } from '../src/cli.js';

const APP = join(__dirname, '../../../examples/webhook-handler/app.mjs');
const SECRET = 'whsec_kirbege_example';

async function startApp(port: number, naive: boolean): Promise<ChildProcess> {
  const child = spawn(process.execPath, [APP], { env: { ...process.env, STRIPE_WEBHOOK_SECRET: SECRET, PORT: String(port), NAIVE: naive ? '1' : '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (d: Buffer) => { if (d.toString().includes('listening')) resolve(); });
    child.on('exit', (c) => reject(new Error(`app exited ${c}`)));
  });
  return child;
}

let good: ChildProcess;
let naive: ChildProcess;
beforeAll(async () => { good = await startApp(47421, false); naive = await startApp(47422, true); }, 20_000);
afterAll(() => { good?.kill(); naive?.kill(); });

const target = (port: number) => ({ url: `http://127.0.0.1:${port}/webhooks`, stateUrl: `http://127.0.0.1:${port}/test/state`, resetUrl: `http://127.0.0.1:${port}/test/reset`, secret: SECRET, abortAfterMs: 50 });

describe('kirbege stripe webhooks', () => {
  it('a careful handler passes every check', async () => {
    const r = await runWebhookChecks(target(47421));
    expect(r.checks.map((c) => [c.name, c.status])).toEqual([
      ['accepts a signed event', 'pass'],
      ['answers quickly', 'pass'],
      ['refuses a forged signature', 'pass'],
      ['refuses a tampered body', 'pass'],
      ['refuses a replayed (stale) signature', 'pass'],
      ['acknowledges events it does not handle', 'pass'],
      ['the same event twice changes nothing', 'pass'],
      ['a redelivery after a timeout changes nothing', 'pass'],
      ['an older event arriving late does not win', 'pass'],
    ]);
    expect(r.ok).toBe(true);
  }, 30_000);

  it('a naive handler fails exactly where it is naive, with the fix', async () => {
    const r = await runWebhookChecks(target(47422));
    const failed = r.checks.filter((c) => c.status === 'fail').map((c) => c.name);
    expect(failed).toEqual([
      'refuses a forged signature', 'refuses a tampered body', 'refuses a replayed (stale) signature',
      'acknowledges events it does not handle', 'the same event twice changes nothing',
      'a redelivery after a timeout changes nothing', 'an older event arriving late does not win',
    ]);
    const dup = r.checks.find((c) => c.name === 'the same event twice changes nothing')!;
    expect(dup.detail).toMatch(/"paidInvoices":1.*"paidInvoices":2/);
    expect(dup.fix).toMatch(/at least once/);
    expect(r.ok).toBe(false);
  }, 30_000);

  it('through the CLI: exit codes, not-run checks without state, and the secret is never printed', async () => {
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, env: { STRIPE_WEBHOOK_SECRET: SECRET } };
    expect(await main(['stripe', 'webhooks', '--url', 'http://127.0.0.1:47421/webhooks'], io)).toBe(0);
    expect(out).toContain('· the same event twice changes nothing: needs --state-url and --reset-url');
    expect(out).toContain('All 6 checks passed (3 not run).');
    expect(out).not.toContain(SECRET);
    out = '';
    expect(await main(['stripe', 'webhooks', '--url', 'http://127.0.0.1:47422/webhooks', '--state-url', 'http://127.0.0.1:47422/test/state', '--reset-url', 'http://127.0.0.1:47422/test/reset'], io)).toBe(1);
    expect(out).toContain('✗ refuses a forged signature');
    expect(out).toContain('→ Verify Stripe-Signature');
  }, 30_000);

  it('refuses public addresses unless told it is a test environment, and needs a whsec_ secret', async () => {
    let err = '';
    const io = { stdout: () => undefined, stderr: (s: string) => { err += s; }, color: false, env: { STRIPE_WEBHOOK_SECRET: SECRET } };
    expect(await main(['stripe', 'webhooks', '--url', 'https://shop.example.com/webhooks'], io)).toBe(2);
    expect(err).toMatch(/not a local or private address/);
    expect(await main(['stripe', 'webhooks', '--url', 'http://127.0.0.1:1/x'], { ...io, env: {} })).toBe(2);
    expect(isPrivateTarget('http://10.1.2.3/x')).toBe(true);
    expect(isPrivateTarget('http://192.168.0.4/x')).toBe(true);
    expect(isPrivateTarget('http://webhooks:3000/x')).toBe(true);
    expect(isPrivateTarget('https://api.example.com/x')).toBe(false);
    expect(isPrivateTarget('http://8.8.8.8/x')).toBe(false);
  });

  it('signs exactly as Stripe documents', () => {
    // HMAC-SHA256 of "timestamp.payload" with the endpoint secret, hex.
    expect(signPayload('{"a":1}', 'whsec_x', 1700000000)).toBe('t=1700000000,v1=' + require('node:crypto').createHmac('sha256', 'whsec_x').update('1700000000.{"a":1}').digest('hex'));
  });
});
