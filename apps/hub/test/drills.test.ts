/**
 * Reporting drills kept in the hub: `kirbege drill --upload` sends a scorecard, the hub stores verdicts and
 * totals only, shows them to the project's people, and to nobody else.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DrillScorecard } from '@kirbege/core';
import { purgeExpired } from '../src/orgs.js';
import { main } from '../../../packages/cli/src/cli.js';
import { BASE, startHub } from './helpers.js';

const APP = join(__dirname, '../../../examples/drill/reporter.mjs');

let hub: Awaited<ReturnType<typeof startHub>>;
type B = InstanceType<typeof hub.Browser>;
let owner: B;
let outsider: B;
let A: { orgId: string; base: string; token: string };
let Bo: { orgId: string; base: string; token: string };
let drillId: string;
let uploadErr = '';

const card = (over: Partial<DrillScorecard> = {}): DrillScorecard => ({
  schema: 1, generatedAt: '2026-02-03T10:00:00.000Z', periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-02-01T00:00:00Z', provider: 'stripe',
  commit: '0123456789abcdef0123456789abcdef01234567', ref: 'main',
  runs: [
    { scenario: 'baseline', title: 'Nothing fails', status: 'baseline', requests: 142, units: '8520', customers: 2 },
    { scenario: 'request-faults', title: 'Single requests fail', status: 'same', requests: 147 },
    { scenario: 'job-down-across-period-end', title: 'The job is down', status: 'not_run', requests: 0, note: 'the command exited 2' },
  ],
  ...over,
});
const post = (token: string | null, body: unknown, raw?: string) => hub.app.request(`${BASE}/api/v1/drills`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kirbege-CLI': '0.2.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: raw ?? JSON.stringify(body),
});
const rows = (orgId: string) => hub.db.system((tx) => tx.query<{ id: string; scorecard: DrillScorecard; scenarios: number; differing: number; not_run: number; ledger_differs: boolean | null; commit_sha: string | null; cli_version: string | null }>(
  'select id, scorecard, scenarios, differing, not_run, ledger_differs, commit_sha, cli_version from drill_runs where org_id = $1 order by generated_at', [orgId]));

beforeAll(async () => {
  hub = await startHub();
  owner = await new hub.Browser().signIn('owner@drills-a.test');
  A = await owner.setUp('Drills A');
  outsider = await new hub.Browser().signIn('owner@drills-b.test');
  Bo = await outsider.setUp('Drills B');
  // The real command, against the test reporter that loses a report's growth, uploading to this hub.
  const code = await main(['drill', '--period-start', '2026-01-01T00:00:00Z', '--period-end', '2026-02-01T00:00:00Z', '--out', mkdtempSync(join(tmpdir(), 'hub-drill-')),
    '--scenario', 'unanswered-run', '--upload', '--hub-url', 'http://localhost', '--', process.execPath, APP], {
    stdout: () => undefined, stderr: (s) => { uploadErr += s; }, color: false,
    env: { ...process.env, APP: 'growing', KIRBEGE_HUB_TOKEN: A.token, GITHUB_SHA: 'abcdef0123456789abcdef0123456789abcdef01', GITHUB_REF_NAME: 'release/4.2', CI_COMMIT_SHA: undefined },
    hubFetch: async (url, init) => {
      const res = await hub.app.request(url.replace('http://localhost', BASE), { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
      return { status: res.status, text: () => res.text() };
    },
  });
  expect(code).toBe(1);
  drillId = (await rows(A.orgId))[0]!.id;
}, 120_000);

describe('kirbege drill --upload', () => {
  it('stores the scorecard and says where it is', async () => {
    expect(uploadErr).toContain(`Scorecard uploaded: ${BASE}${A.base}/drills/${drillId} (verdicts and totals only)`);
    const [row] = await rows(A.orgId);
    expect(row).toMatchObject({ scenarios: 1, differing: 1, not_run: 0, ledger_differs: true, commit_sha: 'abcdef0123456789abcdef0123456789abcdef01' });
    expect(row!.scorecard.runs.map((r) => [r.scenario, r.status])).toEqual([['baseline', 'baseline'], ['unanswered-run', 'differs']]);
    expect(row!.scorecard.runs[1]!.differences).toEqual({ lost: '120', lostLate: '0', extra: '0', moved: '0', movedBack: '0', customers: 2 });
  });

  it('keeps no customer, path or recording: the row holds verdicts and totals', async () => {
    const text = JSON.stringify(await hub.db.system((tx) => tx.query('select * from drill_runs where id = $1', [drillId])));
    expect(text).not.toMatch(/cus_a|cus_b|jsonl|ledger\.csv|hub-drill-/);
  });

  it('is in the audit log, by the token that sent it', async () => {
    const log = await hub.db.system((tx) => tx.query<{ actor_type: string; detail: Record<string, unknown> }>("select actor_type, detail from audit_log where org_id = $1 and action = 'drill.uploaded' and target = $2", [A.orgId, drillId]));
    expect(log).toEqual([{ actor_type: 'token', detail: { period: '2026-01-01T00:00:00Z/2026-02-01T00:00:00Z', scenarios: 1, differing: 1, not_run: 0, commit: 'abcdef0123456789abcdef0123456789abcdef01' } }]);
  });
});

describe('POST /api/v1/drills', () => {
  it('stores a scorecard once: the same one sent again is the same drill', async () => {
    const first = await post(A.token, card());
    expect(first.status).toBe(201);
    const created = await first.json() as { id: string; url: string; duplicate: boolean };
    expect(created).toEqual({ id: created.id, url: `${BASE}${A.base}/drills/${created.id}`, duplicate: false, regressions: [], alerted: false });
    const again = await post(A.token, card());
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ...created, duplicate: true });
    // The same result an hour later is another drill.
    expect((await post(A.token, card({ generatedAt: '2026-02-03T11:00:00.000Z' }))).status).toBe(201);
    expect((await rows(A.orgId)).length).toBe(3);
    expect((await rows(A.orgId)).find((r) => r.id === created.id)).toMatchObject({ scenarios: 2, differing: 0, not_run: 1, ledger_differs: null, cli_version: '0.2.0' });
  });

  it('drops every field a scorecard does not have, wherever it is put', async () => {
    const sent = { ...card({ generatedAt: '2026-02-04T10:00:00.000Z' }), customers: ['cus_smuggled'], events: [{ id: 'evt_smuggled' }] } as unknown as { runs: Record<string, unknown>[] };
    sent.runs[0]!.byCustomer = { cus_smuggled: '1' };
    sent.runs[1]!.note = 'cus_smuggled';
    const res = await post(A.token, sent);
    expect(res.status).toBe(201);
    const { id } = await res.json() as { id: string };
    expect(JSON.stringify(await hub.db.system((tx) => tx.query('select * from drill_runs where id = $1', [id])))).not.toContain('smuggled');
  });

  it('refuses what is not a scorecard, a body that is too large, and a drill dated in the future', async () => {
    const refused = async (body: unknown, raw?: string) => { const r = await post(A.token, body, raw); return [r.status, (await r.json() as { error: string }).error]; };
    expect(await refused(null, 'not json')).toEqual([400, 'Send JSON']);
    expect(await refused({ ...card(), schema: 2 })).toEqual([400, 'Not a drill scorecard: schema must be 1']);
    expect(await refused({ ...card(), runs: [] })).toEqual([400, 'Not a drill scorecard: runs: 1 to 32 scenarios']);
    expect(await refused(card({ generatedAt: '2099-01-01T00:00:00Z' }))).toEqual([400, 'Not a drill scorecard: generatedAt is in the future']);
    expect((await post(A.token, null, JSON.stringify({ ...card(), pad: 'x'.repeat(300 * 1024) }))).status).toBe(413);
    expect((await rows(A.orgId)).length).toBe(4);
  });

  it('needs a token that may upload', async () => {
    expect((await post(null, card())).status).toBe(401);
    expect((await post(`kbk_${'x'.repeat(43)}`, card())).status).toBe(401);
    const [{ id: projectId }] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const made = await owner.post(`/o/${A.orgId}/settings/tokens`, { name: 'Dashboard', project: projectId, scope: 'read' });
    const readOnly = /(kbk_[0-9A-Za-z]{43})/.exec(made.text)![1]!;
    const res = await post(readOnly, card({ generatedAt: '2026-02-05T10:00:00.000Z' }));
    expect(res.status).toBe(403);
    // It can read them.
    expect((await hub.api(readOnly, '/api/v1/drills')).status).toBe(200);
  });
});

describe('reading drills', () => {
  it('the API lists a project\'s drills, newest first, and gives one with its scorecard', async () => {
    const list = await (await hub.api(A.token, '/api/v1/drills')).json() as { data: { id: string; verdict: string; commit: string | null; scenarios: number }[] };
    expect(list.data.length).toBe(4);
    // The drill the command ran just now is the newest; the others are dated February 2026.
    expect(list.data[0]).toMatchObject({ id: drillId, verdict: '1 of 1 scenario differs from the baseline', commit: 'abcdef0123456789abcdef0123456789abcdef01', scenarios: 1 });
    const one = await (await hub.api(A.token, `/api/v1/drills/${drillId}`)).json() as { scorecard: DrillScorecard; ledgerDiffers: boolean; provider: string; ref: string };
    expect(one).toMatchObject({ ledgerDiffers: true, provider: 'stripe', ref: 'release/4.2' });
    expect(one.scorecard.runs[1]!.problems).toEqual([{ check: 'resend_grew', title: '2 sends repeated an identifier Stripe already held, carrying more units than the first: 120 units were not counted' }]);
    expect((await hub.api(A.token, '/api/v1/drills/not-an-id')).status).toBe(404);
  });

  it('the pages show each drill, what it is, and what it is not', async () => {
    const list = await owner.get(`${A.base}/drills`);
    expect(list.res.status).toBe(200);
    expect(list.text).toContain('Reporting drills');
    expect(list.text).toContain('abcdef0123');
    expect(list.text).toContain('1 of 1 scenario differs from the baseline');
    expect(list.text).toContain('The baseline does not match the usage record');
    expect(list.text).toContain('It is not a finding about a real invoice, and a difference is not a measured loss.');
    const one = await owner.get(`${A.base}/drills/${drillId}`);
    expect(one.res.status).toBe(200);
    expect(one.text).toContain('120 units not billed, for 2 customers');
    expect(one.text).toContain('2 sends repeated an identifier Stripe already held');
    expect(one.text).toContain('110 units billed in the next period instead, for 2 customers');
    expect(one.text).toContain('release/4.2');
    expect(one.text).not.toMatch(/guarantee|100%|confirmed/i);
    expect((await owner.get(`${A.base}/runs`)).text).toContain(`href="${A.base}/drills"`);
    expect((await owner.get(`${A.base}/drills/00000000-0000-4000-8000-000000000000`)).res.status).toBe(404);
  });

  it('a project with none says how to send one', async () => {
    expect((await outsider.get(`${Bo.base}/drills`)).text).toContain('No drills yet.');
  });

  it('another organization sees none of it: not the pages, not the API, not through its own token', async () => {
    for (const path of [`${A.base}/drills`, `${A.base}/drills/${drillId}`]) expect((await outsider.get(path)).res.status, path).toBe(404);
    expect((await hub.api(Bo.token, `/api/v1/drills/${drillId}`)).status).toBe(404);
    expect(((await (await hub.api(Bo.token, '/api/v1/drills')).json()) as { data: unknown[] }).data).toEqual([]);
    // Even a query with no project filter, as organization B, finds nothing of A's.
    expect(await hub.db.tenant(Bo.orgId, (tx) => tx.query('select id from drill_runs'))).toEqual([]);
  });

  it('the organization\'s export carries them', async () => {
    const data = JSON.parse((await owner.get(`/o/${A.orgId}/settings/export`)).text) as { drillRuns: { id: string }[] };
    expect(data.drillRuns.map((d) => d.id)).toContain(drillId);
  });
});

describe('a drill that got worse', () => {
  const run = (scenario: string, status: 'same' | 'differs' | 'not_run') => ({
    scenario, title: `Title of ${scenario}`, status, requests: 10,
    ...(status === 'differs' ? { differences: { lost: '60', lostLate: '0', extra: '0', moved: '0', movedBack: '0', customers: 2 } } : {}),
  });
  const on = (ref: string, at: string, runs: ReturnType<typeof run>[]) => card({ ref, generatedAt: at, runs: [card().runs[0]!, ...runs] });

  it('alerts the organization once a scenario that came through no longer does, and says so on the drill\'s page', async () => {
    const mailsBefore = hub.mailer.sent.length;
    const first = await (await post(A.token, on('release/5', '2026-03-01T10:00:00.000Z', [run('outage', 'same'), run('unanswered-run', 'same'), run('rate-limited', 'differs')]))).json() as { id: string; regressions: string[]; alerted: boolean };
    expect(first).toMatchObject({ regressions: [], alerted: false });
    // Another branch's drill is not what the next one is compared with.
    expect(await (await post(A.token, on('main', '2026-03-02T10:00:00.000Z', [run('outage', 'differs'), run('unanswered-run', 'same'), run('rate-limited', 'same')]))).json()).toMatchObject({ regressions: [], alerted: false });
    expect(hub.mailer.sent.length).toBe(mailsBefore);

    const worse = await (await post(A.token, on('release/5', '2026-03-03T10:00:00.000Z', [run('outage', 'same'), run('unanswered-run', 'differs'), run('rate-limited', 'differs')]))).json() as { id: string; url: string; regressions: string[]; alerted: boolean };
    expect(worse.regressions).toEqual(['unanswered-run: billed the same as the baseline before; now 60 units not billed, for 2 customers']);
    expect(worse.alerted).toBe(true);
    const mail = hub.mailer.sent.at(-1)!;
    expect(mail.to).toBe('owner@drills-a.test');
    expect(mail.subject).toBe('Usage reporting drill got worse in Production billing');
    expect(mail.text).toContain('(release/5) bills a scenario differently from the drill before it');
    expect(mail.text).toContain('- unanswered-run: billed the same as the baseline before; now 60 units not billed, for 2 customers');
    expect(mail.text).toContain('This is a test result, not a finding about a real invoice.');
    expect(mail.text).toContain(worse.url);

    const page = (await owner.get(`${A.base}/drills/${worse.id}`)).text;
    expect(page).toContain(`Worse than <a href="${A.base}/drills/${first.id}">the drill before it</a> on release/5`);
    expect(page).toContain('unanswered-run: billed the same as the baseline before; now 60 units not billed, for 2 customers');
    // The same again is not worse than the one before it, and sends nothing.
    const again = await (await post(A.token, on('release/5', '2026-03-04T10:00:00.000Z', [run('outage', 'same'), run('unanswered-run', 'differs'), run('rate-limited', 'differs')]))).json() as { id: string; alerted: boolean };
    expect(again.alerted).toBe(false);
    expect((await owner.get(`${A.base}/drills/${again.id}`)).text).toContain('No scenario got worse since');
    // A retried upload of the one that got worse does not alert twice.
    const mails = hub.mailer.sent.length;
    expect(await (await post(A.token, on('release/5', '2026-03-03T10:00:00.000Z', [run('outage', 'same'), run('unanswered-run', 'differs'), run('rate-limited', 'differs')]))).json()).toMatchObject({ duplicate: true, alerted: false });
    expect(hub.mailer.sent.length).toBe(mails);
  });
});

describe('keeping and removing drills', () => {
  it('a stored drill cannot be changed or deleted by the application', async () => {
    await expect(hub.db.tenant(A.orgId, (tx) => tx.query('update drill_runs set differing = 0'))).rejects.toThrow(/permission denied/);
    await expect(hub.db.tenant(A.orgId, (tx) => tx.query('delete from drill_runs'))).rejects.toThrow(/permission denied/);
  });

  it('retention removes them with the organization\'s other history, and deleting the organization removes the rest', async () => {
    expect((await post(Bo.token, card())).status).toBe(201);
    expect((await rows(A.orgId)).length).toBe(8);
    await purgeExpired(hub.db, new Date(Date.now() + 401 * 86_400_000));
    expect(await rows(A.orgId)).toEqual([]);
    expect((await post(Bo.token, card({ generatedAt: '2026-02-06T10:00:00.000Z' }))).status).toBe(201);
    expect((await rows(Bo.orgId)).length).toBe(1);
    // The purge above, 401 days on, also ended every session: sign in again.
    outsider = await new hub.Browser().signIn('owner@drills-b.test');
    expect((await outsider.post(`/o/${Bo.orgId}/settings/delete`, { confirm: 'Drills B' })).res.status).toBe(303);
    expect(await hub.db.system((tx) => tx.query('select id from drill_runs where org_id = $1', [Bo.orgId]))).toEqual([]);
  });
});
