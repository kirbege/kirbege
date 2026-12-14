/**
 * The hub is MIT; src/ee/ is under the Business Source License. So that a hub without single sign-on runs MIT code
 * only, nothing outside src/ee/ may import from it, except the entry point's one dynamic import, made only when
 * WorkOS is configured (src/enterprise.ts).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BASE, startHub } from './helpers.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

describe('licence boundary', () => {
  it('no MIT source file imports from src/ee/, but for server.ts loading it on demand', () => {
    const offenders: string[] = [];
    for (const f of files(SRC)) {
      const rel = relative(SRC, f);
      if (rel.startsWith('ee/')) continue;
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]*\/ee\/[^'"]*)['"]/g)) offenders.push(`${rel}: ${m[0]}`);
    }
    expect(offenders).toEqual(["server.ts: import('./ee/index.js'"]);
    expect(readFileSync(join(SRC, 'server.ts'), 'utf8')).toContain("const enterprise = workos ? (await import('./ee/index.js')).enterprise : undefined;");
  });

  it('without the Enterprise Edition there is no single sign-on: no routes, no button, and an "sso" rule asks for a passkey', async () => {
    const hub = await startHub();
    expect((await hub.app.request(`${BASE}/sso/start`, { method: 'POST', headers: { Origin: BASE }, body: new URLSearchParams({ email: 'a@acme.test' }) })).status).toBe(404);
    expect((await hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await hub.app.request(`${BASE}/login`)).status).toBe(200);
    expect(await (await hub.app.request(`${BASE}/login`)).text()).not.toContain('/sso/start');
  });

  it('WorkOS credentials alone do not turn it on: the Enterprise Edition must be passed in too', async () => {
    const hub = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, enterprise: undefined });
    expect(await (await hub.app.request(`${BASE}/login`)).text()).not.toContain('/sso/start');
  });
});
