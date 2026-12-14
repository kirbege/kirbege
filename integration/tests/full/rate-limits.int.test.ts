/**
 * Request limits on a hub with low limits (hub-strict in integration/compose.yaml: the same code, limits set through
 * HUB_RATE_LIMIT_*). Each limit answers 429 with Retry-After once reached, counted per person, project or address as
 * documented; sign-in links are throttled silently (the same page, no email). The API-failure limit refuses wrong
 * tokens from this runner's address on that hub, so it is checked last.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { env, uid } from '../../lib/env.js';
import { api, assureUpload, HubBrowser, type Org } from '../../lib/hub.js';
import { emailsTo } from '../../lib/stubs.js';

const id = uid();
const owner = new HubBrowser(env.strict);
let org: Org;

beforeAll(async () => {
  await owner.signIn(`owner-${id}@limits.it.test`);
  org = await owner.setUp(`Limits ${id}`);
});

describe('rate limits (429)', () => {
  it('uploads per project: 2 an hour here', async () => {
    expect((await assureUpload(org.token, [], env.strict)).code).toBe(0);
    expect((await assureUpload(org.token, [], env.strict)).code).toBe(0);
    const third = await assureUpload(org.token, [], env.strict);
    expect(third.code).not.toBe(0);
    expect(third.stderr).toContain('HTTP 429');
  });

  it('API reads per project: 20 a minute here, with Retry-After', async () => {
    // The uploads above counted too: every API call counts against the project.
    let last = 0;
    let retry: string | null = null;
    for (let i = 0; i < 25 && last !== 429; i++) {
      const r = await api(org.token, '/api/v1/runs', { base: env.strict });
      last = r.status;
      retry = r.headers.get('retry-after');
    }
    expect(last).toBe(429);
    expect(Number(retry)).toBeGreaterThan(0);
  });

  it('exports per person: 3 in ten minutes here', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await owner.get(`${org.projectPath}/discrepancies.csv`)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    // Counted per person: someone else in the organization still can.
    await owner.post(`${org.settings}/members`, { email: `member-${id}@limits.it.test`, role: 'member' });
    const m = await new HubBrowser(env.strict).signIn(`member-${id}@limits.it.test`);
    expect((await m.get(`${org.projectPath}/discrepancies.csv`)).status).toBe(200);
  });

  it('other changes per person: 5 in ten minutes here', async () => {
    const b = await new HubBrowser(env.strict).signIn(`writer-${id}@limits.it.test`);
    const statuses: number[] = [];
    statuses.push((await b.post('/onboarding', { org: `Writer ${id}`, project: 'P' })).status);
    for (let i = 0; i < 5; i++) statuses.push((await b.post('/onboarding', { org: `Writer ${id} ${i}`, project: 'P' })).status);
    expect(statuses.slice(0, 5)).toEqual([303, 303, 303, 303, 303]);
    expect(statuses[5]).toBe(429);
  });

  it('sign-in links per email: 3 in fifteen minutes here, silently', async () => {
    const email = `flood-${id}@limits.it.test`;
    const b = new HubBrowser(env.strict);
    for (let i = 0; i < 5; i++) expect((await b.post('/login', { email })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect((await emailsTo(email)).length).toBe(3);
  });

  it('wrong API tokens per address: 3 here, then wrong tokens from that address wait; a valid token still works', async () => {
    // A project of its own: the one above has used up its reads.
    const other = await (await new HubBrowser(env.strict).signIn(`other-${id}@limits.it.test`)).setUp(`Other ${id}`);
    const wrong = `kbk_${'B'.repeat(43)}`;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await api(wrong, '/api/v1/runs', { base: env.strict })).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
    // Every test here reaches the hub from one address, as clients behind a shared address do.
    expect((await api(other.token, '/api/v1/runs', { base: env.strict })).status).toBe(200);
    expect((await api(wrong, '/api/v1/runs', { base: env.strict })).status).toBe(429);
  });
});
