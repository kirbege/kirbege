/**
 * The read-only MCP server, driven by a real MCP client over an in-memory transport: tools listed as read-only,
 * findings from a report file and from the hub (GET requests only, the token never shown), explanations written by
 * Kirbege.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { explainFinding, explainInputOf, parseLedger } from '@kirbege/core';
import { createServer, hubAddress, hubSource, reportSource, type FindingSource, type HubFetch } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';

const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const report = reconcileRevenue({
  period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum',
  usage: parseLedger('customer,quantity,timestamp,id\ncus_a,100,2026-01-05T00:00:00Z,e1\ncus_b,30,2026-01-06T00:00:00Z,e2\ncus_c,10,2026-01-06T00:00:00Z,e3\n'),
  providerTotals: { cus_a: '40', cus_b: '50', cus_c: '10' }, detectedAt: '2026-02-03T00:00:00Z',
});
const dir = mkdtempSync(join(tmpdir(), 'mt-mcp-'));
const reportPath = join(dir, 'report.json');
writeFileSync(reportPath, JSON.stringify(report));

async function connect(source: FindingSource) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(source).connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    return { error: Boolean(r.isError), text: r.content[0]!.text, json: (() => { try { return JSON.parse(r.content[0]!.text) as Record<string, unknown>; } catch { return null; } })() };
  };
  return { client, call };
}

describe('the MCP server over a report file', () => {
  it('lists four tools, every one read-only, with instructions about confidence', async () => {
    const { client } = await connect(reportSource(reportPath));
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['explain_finding', 'findings_summary', 'get_finding', 'list_findings']);
    for (const t of tools) expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(client.getInstructions()).toContain('Potential: it rests on Kirbege\'s model of the provider or on a match, or something a confirmed amount needs is not known');
  });

  it('summarizes: open findings by confidence, and the report\'s own revenue at risk', async () => {
    const { call } = await connect(reportSource(reportPath));
    const s = (await call('findings_summary')).json!;
    const byConfidence = { confirmed: 0, potential: 0, investigate: 0 };
    for (const d of report.discrepancies) byConfidence[d.confidence]++;
    expect(s).toMatchObject({ source: 'report for 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z', currency: 'usd', findings: { total: report.discrepancies.length, open: report.discrepancies.length, byConfidence } });
    expect(s.revenueAtRisk).toEqual(report.exposure ?? null);
    expect(s.rules).toHaveLength(2);
  });

  it('lists findings with amounts as Kirbege priced them, and filters them', async () => {
    const { call } = await connect(reportSource(reportPath));
    const all = (await call('list_findings')).json!.findings as { id: string; customer: string; confidence: string; amount: string | null }[];
    expect(all.map((f) => f.id).sort()).toEqual(report.discrepancies.map((d) => d.id).sort());
    const a = report.discrepancies.find((d) => d.customer === 'cus_a')!;
    expect(all.find((f) => f.id === a.id)).toMatchObject({ customer: 'cus_a', confidence: a.confidence, amount: '6.00 USD' });
    expect(((await call('list_findings', { customer: 'cus_b' })).json!.findings as unknown[]).length).toBe(report.discrepancies.filter((d) => d.customer === 'cus_b').length);
    expect(((await call('list_findings', { confidence: 'potential' })).json!.findings as unknown[]).length).toBe(report.discrepancies.filter((d) => d.confidence === 'potential').length);
    expect(((await call('list_findings', { limit: 1 })).json!.findings as unknown[]).length).toBe(1);
    expect(((await call('list_findings', { status: 'recovered' })).json!.findings as unknown[]).length).toBe(0);
    expect((await call('list_findings', { limit: 9999 })).error).toBe(true);
  });

  it('explains a finding with Kirbege\'s own sentences, and returns it whole', async () => {
    const { call } = await connect(reportSource(reportPath));
    const d = report.discrepancies[0]!;
    expect((await call('explain_finding', { id: d.id })).json).toEqual(explainFinding(explainInputOf(d, report.minorUnitDigits)));
    expect((await call('get_finding', { id: d.id })).json).toEqual({ finding: d, rules: expect.any(Array) });
    const missing = await call('explain_finding', { id: 'disc_0000000000000000' });
    expect([missing.error, missing.text]).toEqual([true, 'No finding disc_0000000000000000 in this source. List findings to see their IDs.']);
  });

  it('refuses a file that is not a report', () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"hello": 1}');
    expect(() => reportSource(bad)).toThrow('bad.json is not a Kirbege report');
    expect(() => reportSource(join(dir, 'missing.json'))).toThrow(/Could not read the report/);
  });
});

describe('the MCP server over the hub', () => {
  const token = `kbk_${'A'.repeat(43)}`;
  const d = report.discrepancies.find((x) => x.customer === 'cus_a')!;
  const api = { id: d.id, periodStart: d.period.start, periodEnd: d.period.end, customer: d.customer, customerName: 'Acme', category: d.category, confidence: d.confidence, title: d.title,
    impactMinor: d.impact.amountMinor, currency: 'usd', evidence: d.evidence, workflow: 'investigating', recovery: { action: 'resend', text: 'Send it.', deadline: '2026-02-01T00:00:00.000Z' } };
  function fakeHub() {
    const requests: { url: string; method: string; auth: string }[] = [];
    const fetchImpl: HubFetch = async (url, init) => {
      requests.push({ url, method: init.method, auth: init.headers.Authorization! });
      const path = new URL(url).pathname;
      const body = path === '/api/v1/exposure' ? { currency: 'usd', confirmedUnderMinor: 600 }
        : path === `/api/v1/discrepancies/${d.id}` ? { data: api, minorUnitDigits: 2 }
          : path.startsWith('/api/v1/discrepancies/') ? { error: 'No such discrepancy' }
            : { data: [api, { ...api, id: 'disc_00000000000000ff', workflow: 'recovered' }], minorUnitDigits: 2 };
      return { status: path.startsWith('/api/v1/discrepancies/') && path !== `/api/v1/discrepancies/${d.id}` ? 404 : 200, text: async () => JSON.stringify(body) };
    };
    return { requests, fetchImpl };
  }

  it('reads with GET requests only, sends the token as a bearer, and explains hub findings', async () => {
    const hub = fakeHub();
    const { call } = await connect(hubSource('https://hub.example.com/', token, hub.fetchImpl));
    const s = (await call('findings_summary')).json!;
    expect(s).toMatchObject({ source: 'hub hub.example.com', currency: 'usd', findings: { total: 2, open: 1 }, revenueAtRisk: { confirmedUnderMinor: 600 } });
    const listed = (await call('list_findings', { confidence: d.confidence, customer: 'cus_a' })).json!.findings as { id: string; status: string; amount: string }[];
    expect(listed).toEqual([expect.objectContaining({ id: d.id, status: 'investigating', amount: '6.00 USD', customerName: 'Acme' })]);
    const e = (await call('explain_finding', { id: d.id })).json!;
    expect(e).toMatchObject({ next: 'Send it. Deadline: 2026-02-01T00:00:00.000Z.', certainty: expect.stringContaining('It is being investigated.') });
    expect((await call('get_finding', { id: 'disc_0000000000000001' })).error).toBe(true);
    expect((await call('get_finding', { id: 'not-an-id' })).error).toBe(true);
    expect(new Set(hub.requests.map((r) => r.method))).toEqual(new Set(['GET']));
    expect(hub.requests.every((r) => r.auth === `Bearer ${token}` && r.url.startsWith('https://hub.example.com/api/v1/'))).toBe(true);
    expect(hub.requests.find((r) => r.url.includes('confidence='))!.url).toContain('customer=cus_a');
  });

  it('writes each amount in its own currency\'s digits, and names no one currency for findings in several', async () => {
    const mixed = [['usd', 2], ['jpy', 0], ['kwd', 3]].map(([currency, minorUnitDigits], i) => ({ ...api, id: `disc_00000000000000a${i}`, currency, minorUnitDigits, impactMinor: 12_345 }));
    const serve = (data: unknown[]): HubFetch => async (url) => {
      const path = new URL(url).pathname;
      const one = mixed.find((x) => path.endsWith(x.id));
      return { status: 200, text: async () => JSON.stringify(path === '/api/v1/exposure' ? { data: {} } : one ? { data: one, minorUnitDigits: 2 } : { data, minorUnitDigits: 2 }) };
    };
    const { call } = await connect(hubSource('https://hub.example.com', token, serve(mixed)));
    const listed = (await call('list_findings')).json!.findings as { amount: string }[];
    expect(listed.map((f) => f.amount)).toEqual(['123.45 USD', '12,345 JPY', '12.345 KWD']);
    expect((await call('findings_summary')).json).toMatchObject({ currency: null, findings: { total: 3 } });
    expect((await call('explain_finding', { id: mixed[1]!.id })).text).toContain('12,345 JPY');
    expect((await call('explain_finding', { id: mixed[1]!.id })).text).not.toContain('123.45');
    const yen = await connect(hubSource('https://hub.example.com', token, serve([mixed[1]!])));
    expect((await yen.call('findings_summary')).json).toMatchObject({ currency: 'jpy' });
  });

  it('never shows the token, and requires https except on localhost', async () => {
    const failing: HubFetch = async () => { throw new Error(`connect failed for ${token}`); };
    const { call } = await connect(hubSource('https://hub.example.com', token, failing));
    const r = await call('findings_summary');
    expect(r.error).toBe(true);
    expect(r.text).not.toContain(token);
    expect(r.text).toContain('[REDACTED]');
    expect(hubAddress('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(() => hubAddress('http://hub.example.com')).toThrow('must use https');
    expect(() => hubAddress(undefined)).toThrow('KIRBEGE_HUB_URL');
    expect(() => hubAddress('not a url')).toThrow('is not a URL');
    expect(() => hubSource('https://hub.example.com', 'sk_test_nope')).toThrow('must be a hub API token');
  });

  it('says when the hub returned as many findings as it can: the counts are then lower bounds', async () => {
    const many: HubFetch = async (url) => {
      const path = new URL(url).pathname;
      const body = path === '/api/v1/exposure' ? {} : { data: Array.from({ length: 5000 }, (_, i) => ({ ...api, id: `disc_${String(i).padStart(16, '0')}` })), minorUnitDigits: 2 };
      return { status: 200, text: async () => JSON.stringify(body) };
    };
    const s = (await (await connect(hubSource('https://hub.example.com', token, many))).call('findings_summary')).json!;
    expect(s.findings).toMatchObject({ total: 5000, truncated: true });
    const few = (await (await connect(hubSource('https://hub.example.com', token, fakeHub().fetchImpl))).call('findings_summary')).json!;
    expect(few.findings).not.toHaveProperty('truncated');
  });

  it('passes on what the hub refused, briefly', async () => {
    const refusing: HubFetch = async () => ({ status: 403, text: async () => JSON.stringify({ error: 'Missing or invalid API token' }) });
    const { call } = await connect(hubSource('https://hub.example.com', token, refusing));
    expect((await call('list_findings')).text).toContain('The hub refused the request (HTTP 403): Missing or invalid API token');
    const html: HubFetch = async () => ({ status: 502, text: async () => '<html>bad gateway</html>' });
    expect((await (await connect(hubSource('https://hub.example.com', token, html))).call('list_findings')).text).toContain('The hub answered HTTP 502 without JSON');
  });
});

describe('the tools for usage reporting code, over a folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'mt-mcp-files-'));
  const line = (n: number, identifier: string, value: string, status = 200) => JSON.stringify({
    provider: 'stripe', n, at: `2026-01-10T0${n}:00:00.000Z`, session: 's', method: 'POST', path: '/v1/billing/meter_events', status,
    body: { event_name: 'units', identifier, timestamp: '1768003200', 'payload[stripe_customer_id]': 'cus_a', 'payload[value]': value },
  });
  // The second send repeats the first's identifier with more units: the provider keeps the first.
  writeFileSync(join(root, 'usage.jsonl'), `${line(1, 'a:1', '10')}\n${line(2, 'a:1', '25', 400).replace('"body"', '"error":"already exists","body"')}\n`);
  mkdirSync(join(root, 'drill'));
  writeFileSync(join(root, 'drill', 'drill.json'), JSON.stringify({
    periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z', provider: 'stripe',
    runs: [
      { scenario: 'baseline', title: 'Nothing fails', passes: '', status: 'baseline', requests: 12, units: [], recording: 'x' },
      { scenario: 'unanswered-run', title: 'No answer arrives', passes: 'Send the same again.', status: 'differs', requests: 14,
        differences: [{ customer: 'cus_a', eventName: 'units', lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0' }] },
    ],
    ledger: { source: 'ledger.csv', differences: [] },
  }));
  const outside = mkdtempSync(join(tmpdir(), 'mt-mcp-outside-'));
  writeFileSync(join(outside, 'secret.jsonl'), line(1, 'x', '1'));
  symlinkSync(join(outside, 'secret.jsonl'), join(root, 'link.jsonl'));
  const server = async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(null, undefined, { files: root }).connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
      return { error: Boolean(r.isError), text: r.content[0]!.text };
    };
    return { client, call };
  };

  it('offers three more tools, read-only, and none without --files', async () => {
    const { client } = await server();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['check_send_log', 'drill_result', 'drill_scenarios']);
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(client.getInstructions()).toContain('Never call one a measured loss');
    const { client: plain } = await connect(reportSource(reportPath));
    expect((await plain.listTools()).tools.map((t) => t.name)).not.toContain('check_send_log');
  });

  it('checks a recording and says what it is', async () => {
    const { call } = await server();
    const r = await call('check_send_log', { file: 'usage.jsonl' });
    expect(r.error).toBe(false);
    const body = JSON.parse(r.text) as { requests: number; findings: { check: string }[]; rules: string[] };
    expect(body.requests).toBe(2);
    expect(body.findings.map((f) => f.check)).toContain('identifier_reused');
    expect(body.rules.join(' ')).toContain('test results');
  });

  it('reads a drill result from its folder or its file, and lists the scenarios of a period', async () => {
    const { call } = await server();
    for (const dir of ['drill', 'drill/drill.json']) {
      const body = JSON.parse((await call('drill_result', { dir })).text) as { verdict: string; scenarios: { scenario: string; status: string; difference?: string; toPass?: string }[] };
      expect(body.verdict).toContain('1 of 1');
      expect(body.scenarios[1]).toMatchObject({ scenario: 'unanswered-run', status: 'differs', difference: '60 units not billed', toPass: 'Send the same again.' });
    }
    const plan = JSON.parse((await call('drill_scenarios', { periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z' })).text) as { scenarios: { scenario: string }[] };
    expect(plan.scenarios.map((s) => s.scenario)).toEqual(['baseline', 'request-faults', 'outage-across-period-end', 'long-outage-across-period-end', 'unanswered-run', 'unanswered-at-period-end', 'rate-limited-at-period-end', 'job-down-across-period-end']);
  });

  it('reads nothing outside its folder: no absolute path, no "..", no link that leads out', async () => {
    const { call } = await server();
    for (const file of [join(outside, 'secret.jsonl'), `../${outside.split('/').pop()}/secret.jsonl`, 'link.jsonl', '/etc/passwd']) {
      const r = await call('check_send_log', { file });
      expect(r.error, file).toBe(true);
      expect(r.text).toMatch(/relative to the folder|outside the folder/);
      expect(r.text).not.toContain('cus_a');
    }
    expect((await call('drill_result', { dir: '..' })).error).toBe(true);
    expect((await call('check_send_log', { file: 'missing.jsonl' })).text).toContain('No file missing.jsonl');
  });

  it('a config in its folder cannot name a recording outside it, whether that file exists or not', async () => {
    const { call } = await server();
    const cfg = (eventsFile: string) => `version: 1
meter: { eventName: units }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }
scenarios:
  - name: s
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: ${JSON.stringify(eventsFile)}
    expect: { usage: 0 }
`;
    const outsideName = outside.split('/').pop()!;
    for (const [i, path] of [join(outside, 'secret.jsonl'), `../${outsideName}/secret.jsonl`, 'link.jsonl', `../${outsideName}/no-such.jsonl`, '/no/such/file.jsonl'].entries()) {
      writeFileSync(join(root, `out-${i}.yml`), cfg(path));
      const r = await call('check_send_log', { file: 'usage.jsonl', config: `out-${i}.yml` });
      expect(r.error, path).toBe(true);
      expect(r.text, path).toContain('is outside the folder this reader may read');
    }
    // A recording inside the folder is read as before.
    writeFileSync(join(root, 'in.yml'), cfg('usage.jsonl'));
    expect((await call('check_send_log', { file: 'usage.jsonl', config: 'in.yml' })).error).toBe(false);
  });
});
