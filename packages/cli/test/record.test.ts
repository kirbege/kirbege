import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'kirbege-rec-cli-')), 'usage.jsonl');
function io(extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), color: false, ...extra } };
}
const node = (code: string) => ['--', process.execPath, '-e', code];

describe('kirbege record', () => {
  it('without a command, records until stopped and prints the URL on stdout', async () => {
    const file = tmp();
    const stop = new AbortController();
    const t = io({
      record: {
        signal: stop.signal,
        onListening: async (url: string) => {
          await fetch(`${url}/v1/billing/meter_events`, { method: 'POST', body: new URLSearchParams({ event_name: 'e', identifier: 'i', 'payload[stripe_customer_id]': 'c', 'payload[value]': '1' }) });
          stop.abort();
        },
      },
    });
    expect(await main(['record', '-o', file, '--port', '0'], t.io)).toBe(0);
    expect(t.out.join('')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\n$/);
    expect(t.err.join('')).toContain('Recorded 1 of 1 usage request to');
    expect(readFileSync(file, 'utf8')).toContain('"identifier":"i"');
  });

  it('runs a command with KIRBEGE_RECORDER_URL set and returns its exit code', async () => {
    const file = tmp();
    const script = `fetch(process.env.KIRBEGE_RECORDER_URL + '/v1/ingest', { method: 'POST', body: '[]' }).then(() => process.exit(7))`;
    const t = io();
    expect(await main(['record', '-o', file, '--port', '0', ...node(script)], t.io)).toBe(7);
    expect(readFileSync(file, 'utf8')).toContain('"provider":"metronome"');
  });

  it('fails the run when the app sent a request that is not a usage request, naming the route it likely meant', async () => {
    const script = `fetch(process.env.KIRBEGE_RECORDER_URL + '/v1/billing/meter_event', { method: 'POST', body: 'x=1' }).then(() => process.exit(0))`;
    const t = io();
    expect(await main(['record', '-o', tmp(), '--port', '0', ...node(script)], t.io)).toBe(1);
    expect(t.err.join('')).toContain('POST /v1/billing/meter_event  (did you mean POST /v1/billing/meter_events?)');
    const allowed = io();
    expect(await main(['record', '-o', tmp(), '--port', '0', '--allow-unexpected', ...node(script)], allowed.io)).toBe(0);
  });

  it('keeps the command\'s own failing exit code when there are unexpected requests too', async () => {
    const script = `fetch(process.env.KIRBEGE_RECORDER_URL + '/v1/customers', { method: 'GET' }).then(() => process.exit(3))`;
    expect(await main(['record', '-o', tmp(), '--port', '0', ...node(script)], io().io)).toBe(3);
  });

  it('rejects bad options with exit code 2', async () => {
    for (const args of [['--lose-responses', '2,x'], ['--fail-requests', 'first'], ['--port', '70000']]) {
      const t = io();
      expect(await main(['record', '-o', tmp(), ...args], t.io)).toBe(2);
      expect(t.err.join('')).toMatch(/expects comma-separated|--port must be/);
    }
  });

  it('needs no -o: `kirbege record -- <command>` writes recordings/usage.jsonl', async () => {
    const t = io();
    expect(await main(['record', '--help'], t.io)).toBe(0);
    expect(t.out.join('')).toMatch(/-o, --output <file>[\s\S]*\(default:\s+"recordings\/usage\.jsonl"\)/);
  });

  it('forwards other requests only to a server on this machine', async () => {
    for (const target of ['https://api.stripe.com', 'http://10.0.0.5:8080', 'not a url']) {
      const t = io();
      expect(await main(['record', '-o', tmp(), '--port', '0', '--forward', target, ...node('0')], t.io)).toBe(2);
      expect(t.err.join('')).toMatch(/only to a server on this machine|forward must be a URL/);
    }
  });

  it('refuses a host beyond this machine unless a control token is set or the exposure is accepted', async () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.20']) {
      const t = io({ env: {} });
      expect(await main(['record', '-o', tmp(), '--port', '0', '--host', host, ...node('0')], t.io)).toBe(2);
      expect(t.err.join('')).toContain(`--host ${host} makes the recording server reachable from other machines`);
      expect(t.err.join('')).toContain('--control-token');
      expect(t.out.join('')).toBe(''); // it never listened
    }
    const short = io({ env: {} });
    expect(await main(['record', '-o', tmp(), '--port', '0', '--host', '0.0.0.0', '--control-token', 'short', ...node('0')], short.io)).toBe(2);
    expect(short.err.join('')).toContain('at least 16 characters');
  });

  it('with --control-token the command gets the token, and control requests without it are refused', async () => {
    const script = `(async () => {
      const u = process.env.KIRBEGE_RECORDER_URL.replace('0.0.0.0', '127.0.0.1');
      const reset = (h) => fetch(u + '/__kirbege/reset', { method: 'POST', headers: h }).then((r) => r.status);
      const got = [await reset({}), await reset({ Authorization: 'Bearer ' + process.env.KIRBEGE_RECORDER_TOKEN })];
      process.exit(got[0] === 401 && got[1] === 200 ? 0 : 9);
    })()`;
    const flag = io({ env: { PATH: process.env.PATH } });
    expect(await main(['record', '-o', tmp(), '--port', '0', '--host', '0.0.0.0', '--control-token', 'control-token-for-tests', ...node(script)], flag.io)).toBe(0);
    expect(flag.err.join('')).toContain('control endpoints need the token');
    expect(flag.err.join('') + flag.out.join('')).not.toContain('control-token-for-tests');
    // The same from the environment.
    const fromEnv = io({ env: { PATH: process.env.PATH, KIRBEGE_RECORDER_TOKEN: 'another-control-token-for-tests' } });
    expect(await main(['record', '-o', tmp(), '--port', '0', '--host', '0.0.0.0', ...node(script)], fromEnv.io)).toBe(0);
    // On this machine only, no token is needed and none is invented.
    const local = io({ env: { PATH: process.env.PATH } });
    expect(await main(['record', '-o', tmp(), '--port', '0', ...node("process.exit(process.env.KIRBEGE_RECORDER_TOKEN === undefined ? 0 : 9)")], local.io)).toBe(0);
    expect(local.err.join('')).not.toContain('warning');
  });

  it('--allow-remote-control starts with the control endpoints open, and says so', async () => {
    const script = `fetch(process.env.KIRBEGE_RECORDER_URL.replace('0.0.0.0', '127.0.0.1') + '/__kirbege/reset', { method: 'POST' }).then((r) => process.exit(r.status === 200 ? 0 : 9))`;
    const t = io({ env: { PATH: process.env.PATH } });
    expect(await main(['record', '-o', tmp(), '--port', '0', '--host', '0.0.0.0', '--allow-remote-control', ...node(script)], t.io)).toBe(0);
    expect(t.err.join('')).toContain('with the control endpoints open (--allow-remote-control)');
  });

  it('explains a port that is already in use', async () => {
    const busy = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => busy.once('listening', r));
    const port = (busy.address() as { port: number }).port;
    const t = io();
    expect(await main(['record', '-o', tmp(), '--port', String(port), ...node('0')], t.io)).toBe(2);
    expect(t.err.join('')).toMatch(/port \d+ is in use/);
    busy.close();
  });

  it('reports a command that cannot be started', async () => {
    const t = io();
    expect(await main(['record', '-o', tmp(), '--port', '0', '--', 'definitely-not-a-command-xyz'], t.io)).toBe(2);
    expect(t.err.join('')).toMatch(/cannot run definitely-not-a-command-xyz/);
  });
});
