/**
 * A redirect from the hub's address is refused, by the CLI and by the MCP server: followed, a 307 carried the report
 * and the CI's ID token to an address nobody configured. Two real servers and the platform's own fetch, because
 * following is what fetch does unless it is told not to.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hubSource } from '../../mcp/src/index.js';
import { hubRequest, hubTarget } from '../src/hub-client.js';
import type { Io } from '../src/io.js';

const TOKEN = `kbk_${'a'.repeat(43)}`;
const io = { stdout: () => undefined, stderr: () => undefined, color: false } as unknown as Io;
let status = 307;
let elsewhere: string[] = [];
let hub: Server;
let other: Server;
let url: string;

const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
beforeAll(async () => {
  other = createServer((req, res) => {
    elsewhere.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ token: TOKEN, data: [] }));
  });
  const to = await listen(other);
  hub = createServer((req, res) => { res.writeHead(status, { Location: `${to}${req.url}` }); res.end('{}'); });
  url = await listen(hub);
});
afterAll(() => { hub.close(); other.close(); });
beforeEach(() => { elsewhere = []; });

describe('a hub address that redirects', () => {
  it.each([301, 302, 303, 307, 308])('HTTP %i: a report sent with a stored token goes nowhere else', async (code) => {
    status = code;
    const t = hubTarget(url, { KIRBEGE_HUB_TOKEN: TOKEN });
    await expect(hubRequest(io, t, 'POST', '/api/v1/reports', '{"customer":"cus_a"}')).rejects.toThrow(`answered with a redirect (HTTP ${code})`);
    await expect(hubRequest(io, t, 'GET', '/api/v1/runs')).rejects.toThrow(/Set --hub-url or KIRBEGE_HUB_URL/);
    expect(elsewhere).toEqual([]);
  });

  it('the CI\'s ID token is not handed on', async () => {
    status = 307;
    const t = hubTarget(url, { KIRBEGE_ID_TOKEN: 'made-up-id-token', KIRBEGE_HUB_PROJECT: '0b5c1c7e-3d0a-4c5e-9a39-6f2a4f1d2b11' });
    await expect(hubRequest(io, t, 'POST', '/api/v1/reports', '{}')).rejects.toThrow(/answered with a redirect/);
    expect(elsewhere).toEqual([]);
  });

  it('the MCP server does not follow it either', async () => {
    status = 307;
    await expect(hubSource(url, TOKEN).findings({ customer: 'cus_a' })).rejects.toThrow(/answered with a redirect \(HTTP 307\), which is not followed/);
    expect(elsewhere).toEqual([]);
  });
});
