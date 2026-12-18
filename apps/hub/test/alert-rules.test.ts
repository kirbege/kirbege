import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { alertAnomalies, alertNewConfirmed, alertReopened } from '../src/alerts.js';
import { compareSubmitted } from '../src/anomalies.js';
import { silentLogger } from '../src/log.js';
import { Notifier, passesRule, type FetchImpl } from '../src/notify.js';
import { addSlackChannel } from '../src/orgs.js';
import type { IngestResult } from '../src/reports.js';
import { startHub } from './helpers.js';

const KEY = randomBytes(32);
const HOOK = (n: string) => `https://hooks.slack.com/services/T000/B${n}/abcdefghijklmnopqrstuvwx`;
let hub: Awaited<ReturnType<typeof startHub>>;
let org: { orgId: string; base: string; token: string };
let owner: InstanceType<typeof hub.Browser>;
let slack: { url: string; body: string }[] = [];
const fakeSlack: FetchImpl = async (url, init) => { slack.push({ url, body: init.body }); return { status: 200 }; };

const result = (items: { impactMinor: number }[]) => ({ duplicate: false, newConfirmed: items.map((d, i) => ({ id: `disc_${i}`, customer: `cus_${i}`, title: 'finding', impactMinor: d.impactMinor })), reopened: [] }) as unknown as IngestResult;

beforeAll(async () => {
  hub = await startHub({ encryptionKey: KEY, fetch: fakeSlack });
  owner = await new hub.Browser().signIn('cfo@rules.test');
  org = await owner.setUp('Rules Co');
  await addSlackChannel(hub.db, org.orgId, (await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'cfo@rules.test'")))[0]!.id, '#finance', HOOK('1'), KEY);
  await addSlackChannel(hub.db, org.orgId, (await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'cfo@rules.test'")))[0]!.id, '#eng', HOOK('2'), KEY);
}, 60_000);

describe('alert rules', () => {
  it('compare exactly, in decimal: amount at or above the minimum, confidence at least as certain', () => {
    const w = { amountMinor: 5_000n, digits: 2, confidence: 'potential' as const };
    expect(passesRule(w, { min_amount: '0', min_confidence: 'investigate' })).toBe(true);
    expect(passesRule(w, { min_amount: '50.000000', min_confidence: 'potential' })).toBe(true);
    expect(passesRule(w, { min_amount: '50.01', min_confidence: 'investigate' })).toBe(false);
    expect(passesRule(w, { min_amount: '0', min_confidence: 'confirmed' })).toBe(false);
    expect(passesRule({ amountMinor: 1n, digits: 0, confidence: 'confirmed' }, { min_amount: '1', min_confidence: 'confirmed' })).toBe(true);
    expect(passesRule(undefined, { min_amount: '1000000', min_confidence: 'confirmed' })).toBe(true);
  });

  it('each channel and each member gets only the money alerts above their rule', async () => {
    const [finance] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from notification_channels where name = '#finance'"));
    expect((await owner.post(`/o/${org.orgId}/settings/channels/${finance!.id}/rule`, { min_amount: '500', min_confidence: 'confirmed' })).res.status).toBe(303);
    expect((await owner.post(`/o/${org.orgId}/settings/alert-rule`, { min_amount: '100', min_confidence: 'investigate' })).res.status).toBe(303);
    const settings = (await owner.get(`/o/${org.orgId}/settings/alerts`)).text;
    expect(settings).toContain('value="500"');
    expect(settings).toContain('Money alerts from');

    const notifier = new Notifier(hub.db, hub.mailer, silentLogger, KEY, fakeSlack);
    const ctx = { orgId: org.orgId, projectName: 'Prod', url: 'http://hub.test/x', currency: 'usd', digits: 2 };
    slack = []; hub.mailer.sent.length = 0;
    await alertNewConfirmed(notifier, ctx, result([{ impactMinor: 2_000 }, { impactMinor: -3_000 }]));
    expect(slack.map((s) => s.url)).toEqual([HOOK('2')]); // #eng takes everything; #finance wants 500+
    expect(hub.mailer.sent.filter((m) => m.to === 'cfo@rules.test')).toHaveLength(0); // largest is 30.00 < 100

    slack = []; hub.mailer.sent.length = 0;
    await alertNewConfirmed(notifier, ctx, result([{ impactMinor: 60_000 }]));
    expect(slack.map((s) => s.url).sort()).toEqual([HOOK('1'), HOOK('2')]);
    expect(hub.mailer.sent.filter((m) => m.to === 'cfo@rules.test')).toHaveLength(1);

    // A fix that did not take, on a finding that is potential: not for a channel that asked for confirmed ones only.
    const reopened = (confidence: string) => ({ duplicate: false, newConfirmed: [], reopened: [{ id: 'disc_1', customer: 'cus_1', reason: 'r', impactMinor: 60_000, confidence }] }) as unknown as IngestResult;
    slack = [];
    await alertReopened(notifier, ctx, reopened('potential'));
    expect(slack.map((s) => s.url)).toEqual([HOOK('2')]);
    slack = [];
    await alertReopened(notifier, ctx, reopened('confirmed'));
    expect(slack.map((s) => s.url).sort()).toEqual([HOOK('1'), HOOK('2')]);

    // Operational alerts ignore money rules.
    slack = []; hub.mailer.sent.length = 0;
    await alertAnomalies(notifier, { orgId: org.orgId, projectName: 'Prod', url: ctx.url, period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' } },
      [{ customer: 'cus_a', kind: 'submitted_stopped', previous: '1000', current: '0', changePct: -100 }]);
    expect(slack).toHaveLength(2);
    expect(hub.mailer.sent.find((m) => m.to === 'cfo@rules.test')!.subject).toBe('Usage stopped reaching the provider in Prod: 1 customer');
    expect(hub.mailer.sent.find((m) => m.to === 'cfo@rules.test')!.text).toContain('broken integration');
  });

  it('refuses nonsense rules, and only admins set a channel rule', async () => {
    expect((await owner.post(`/o/${org.orgId}/settings/alert-rule`, { min_amount: '-5', min_confidence: 'confirmed' })).res.status).toBe(400);
    expect((await owner.post(`/o/${org.orgId}/settings/alert-rule`, { min_amount: '5', min_confidence: 'sure' })).res.status).toBe(400);
    const [ch] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from notification_channels where name = '#eng'"));
    const viewer = await new hub.Browser().signIn('viewer@rules.test');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@rules.test', role: 'viewer' });
    expect((await viewer.post(`/o/${org.orgId}/settings/channels/${ch!.id}/rule`, { min_amount: '1', min_confidence: 'confirmed' })).res.status).toBe(403);
    expect((await viewer.post(`/o/${org.orgId}/settings/alert-rule`, { min_amount: '1', min_confidence: 'confirmed' })).res.status).toBe(303);
  });
});

describe('submitted usage drop', () => {
  const row = (customer: string, ledger: string, billed: string | null, source: string | null = 'provider') => ({ customer, ledgerUsage: ledger, billedUsage: billed, billedSource: source });

  it('alerts when what reached the provider fell while the app\'s own records held', () => {
    const prev = [row('cus_a', '1000', '1000'), row('cus_b', '1000', '1000'), row('cus_c', '1000', '1000')];
    const cur = [row('cus_a', '1100', '0'), row('cus_b', '950', '300'), row('cus_c', '900', '880')];
    expect(compareSubmitted(prev, cur)).toEqual([
      { customer: 'cus_a', kind: 'submitted_stopped', previous: '1000', current: '0', changePct: -100 },
      { customer: 'cus_b', kind: 'submitted_dropped', previous: '1000', current: '300', changePct: -70 },
    ]);
  });

  it('stays quiet when the records fell too (the recorded-usage alert covers it), or without the provider\'s own counts', () => {
    const prev = [row('cus_a', '1000', '1000')];
    expect(compareSubmitted(prev, [row('cus_a', '100', '100')])).toEqual([]);
    expect(compareSubmitted(prev, [row('cus_a', '1000', '0', 'model')])).toEqual([]);
    expect(compareSubmitted([row('cus_a', '1000', null, null)], [row('cus_a', '1000', '0')])).toEqual([]);
  });
});

describe('one-click actions from an alert', () => {
  it('Slack gets escaped text and links to acknowledge or take the largest findings; the hub asks to confirm, after sign-in', async () => {
    slack = [];
    const r = { duplicate: false, reopened: [], newConfirmed: [{ id: 'disc_00000000000000aa', customer: 'cus_<x>', category: 'missing_usage', title: 'Event <https://evil.test|click> lost', impactMinor: 900_00 }] } as unknown as IngestResult;
    await alertNewConfirmed(new Notifier(hub.db, hub.mailer, silentLogger, KEY, fakeSlack), { orgId: org.orgId, projectName: 'P', url: 'http://hub.test/o/x/p/y/discrepancies', currency: 'usd', digits: 2, projectBase: 'http://hub.test/o/x/p/y' }, r);
    const body = (JSON.parse(slack[0]!.body) as { text: string }).text;
    expect(body).toContain('Event &lt;https://evil.test|click&gt; lost');
    expect(body).toContain('<http://hub.test/o/x/p/y/discrepancies/disc_00000000000000aa?do=acknowledge|Acknowledge: cus_&lt;x&gt;, Event &lt;https://evil.test/click&gt; lost>');
    expect(body).toContain('?do=assign-me|Assign to me: cus_&lt;x&gt;>');
  });

  it('signing in returns to the finding, and only to this hub\'s own pages', async () => {
    const { safeNext } = await import('../src/app.js');
    expect(safeNext('/o/abc-1/p/prod/discrepancies/disc_00000000000000aa?do=acknowledge')).toBe('/o/abc-1/p/prod/discrepancies/disc_00000000000000aa?do=acknowledge');
    for (const bad of ['//evil.test', '/o//evil.test', 'https://evil.test/o/x', '/login', '/o/x/../../etc', '/o/x?next=https://evil.test']) expect(safeNext(bad)).toBeNull();
    const anon = new hub.Browser();
    const target = `${org.base}/discrepancies/disc_00000000000000aa?do=acknowledge`;
    const res = await anon.get(target);
    expect(res.res.status).toBe(303);
    expect(res.res.headers.get('location')).toBe(`/login?next=${encodeURIComponent(target)}`);
    const form = await anon.get(res.res.headers.get('location')!);
    expect(form.text).toContain(`name="next" value="${target}"`);
    hub.mailer.sent.length = 0;
    await anon.post('/login', { email: 'cfo@rules.test', next: target });
    expect(hub.mailer.sent.at(-1)!.text).toContain(`&next=${encodeURIComponent(target)}`);
  });
});
