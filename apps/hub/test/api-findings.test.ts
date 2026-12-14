/** The findings API as the MCP server reads it: recovery advice, customer names, the currency's digits, one finding by ID. */
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

describe('GET /api/v1/discrepancies', () => {
  it('carries recovery advice and the minor-unit digits; one finding reads by ID, only in its own project', async () => {
    const owner = await new hub.Browser().signIn('owner@api.test');
    const org = await owner.setUp('API Co');
    await hub.assure(org.token);
    const list = (await (await hub.api(org.token, '/api/v1/discrepancies')).json()) as { data: { id: string; recovery: { action: string; text: string; deadline: string | null } | null; customerName: string | null }[]; minorUnitDigits: number };
    expect(list.minorUnitDigits).toBe(2);
    const rows = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; recovery_action: string | null; recovery_text: string | null; recovery_deadline: Date | null }>('select id, recovery_action, recovery_text, recovery_deadline from discrepancies'));
    for (const r of rows) {
      const f = list.data.find((x) => x.id === r.id)!;
      expect(f.recovery, r.id).toEqual(r.recovery_text ? { action: r.recovery_action, text: r.recovery_text, deadline: r.recovery_deadline ? new Date(r.recovery_deadline).toISOString() : null } : null);
    }
    const one = await hub.api(org.token, `/api/v1/discrepancies/${list.data[0]!.id}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ data: list.data[0], minorUnitDigits: 2 });
    expect((await hub.api(org.token, '/api/v1/discrepancies/disc_0000000000000000')).status).toBe(404);
    const other = await (await new hub.Browser().signIn('other@api.test')).setUp('Other API Co');
    expect((await hub.api(other.token, `/api/v1/discrepancies/${list.data[0]!.id}`)).status).toBe(404);
  });
});

describe('read-only tokens', () => {
  it('read everything a token reads, and every upload is refused', async () => {
    const owner = await new hub.Browser().signIn('owner@scope.test');
    const org = await owner.setUp('Scope Co');
    await hub.assure(org.token);
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const created = await owner.post(`/o/${org.orgId}/settings/tokens`, { name: 'MCP', project: projectId, scope: 'read' });
    const reader = /(kbk_[0-9A-Za-z]{43})/.exec(created.text)![1]!;
    expect(created.text).toContain('Read only');
    for (const path of ['/api/v1/runs', '/api/v1/discrepancies', '/api/v1/causes', '/api/v1/exposure']) expect((await hub.api(reader, path)).status, path).toBe(200);
    const post = (path: string, body: string) => hub.app.request(`http://hub.test${path}`, { method: 'POST', headers: { Authorization: `Bearer ${reader}`, 'Content-Type': 'application/json' }, body });
    for (const path of ['/api/v1/reports', '/api/v1/failures', '/api/v1/runs/00000000-0000-0000-0000-000000000000/evidence']) {
      const r = await post(path, '{}');
      expect(r.status, path).toBe(403);
      expect(((await r.json()) as { error: string }).error).toContain('This token is read-only');
    }
    const r = await hub.assure(reader).catch((e: Error) => ({ err: e.message, code: -1, out: '' }));
    expect(`${r.err}`).toContain('read-only');
    const [entry] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ detail: { scope: string } }>("select detail from audit_log where action = 'token.created' and detail->>'name' = 'MCP'"));
    expect(entry!.detail.scope).toBe('read');
  });
});

describe('links to the Stripe Dashboard in evidence', () => {
  it('keeps and shows a Stripe Dashboard link; refuses a report linking anywhere else', async () => {
    const { main } = await import('../../../packages/cli/src/cli.js');
    const { EX } = await import('./helpers.js');
    const { join } = await import('node:path');
    let out = '';
    await main(['assure', '-c', join(EX, 'kirbege.yml'), '--json', '--fail-on', 'never'], { stdout: (s) => { out += s; }, stderr: () => {}, color: false, env: {} });
    const report = JSON.parse(out) as { discrepancies: { id: string; evidence: Record<string, string>[] }[] };
    const d = report.discrepancies[0]!;
    d.evidence.push({ kind: 'invoice', ref: 'in_1Link', detail: 'billed 5', url: 'https://dashboard.stripe.com/test/invoices/in_1Link' });
    const owner = await new hub.Browser().signIn('owner@links.test');
    const org = await owner.setUp('Links Co');
    const post = (body: unknown) => hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const bad = structuredClone(report);
    bad.discrepancies[0]!.evidence.at(-1)!.url = 'https://evil.example/invoices/in_1Link';
    const refused = await post(bad);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('must be a Stripe Dashboard link');
    expect((await post(report)).status).toBe(201);
    const one = (await (await hub.api(org.token, `/api/v1/discrepancies/${d.id}`)).json()) as { data: { evidence: { url?: string }[] } };
    expect(one.data.evidence.at(-1)!.url).toBe('https://dashboard.stripe.com/test/invoices/in_1Link');
    const page = await owner.get(`${org.base}/discrepancies/${d.id}`);
    expect(page.text).toContain('<a href="https://dashboard.stripe.com/test/invoices/in_1Link" rel="noopener noreferrer" target="_blank">Open in Stripe</a>');
    // Kept as a PDF, the link's address is printed with it.
    expect(page.text).toContain('save it as a PDF');
    const css = await (await hub.app.request('http://hub.test/static/hub.css')).text();
    expect(css).toContain('a[href^="https://dashboard.stripe.com/"]::after { content: " (" attr(href) ")"');
  });
});
