/**
 * Alerts and invitations that could not be delivered wait in the database and are sent again (notify.ts): a mail
 * service's bad minute no longer loses an alert, and a notice is never sent to someone who has since left.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../../../packages/cli/src/cli.js';
import { alertAfterIngest } from '../src/alerts.js';
import { silentLogger } from '../src/log.js';
import type { Mail, Mailer } from '../src/mail.js';
import { Notifier, OUTBOX_BACKOFF_MS, OUTBOX_LEASE_MS, OUTBOX_TTL_MS, type FetchImpl } from '../src/notify.js';
import { addSlackChannel } from '../src/orgs.js';
import { ingestReport } from '../src/reports.js';
import { BASE, EX, startHub } from './helpers.js';

const KEY = randomBytes(32);
const HOOK = 'https://hooks.slack.com/services/T000/B001/abcdefghijklmnopqrstuvwx';
const NOTICE = { subject: '1 new confirmed billing issue in Prod', text: 'cus_a was billed 12.00 USD less than its usage.', url: 'http://hub.test/o/x/p/y' };

/** A mail service that can be switched off, and one hub with an owner, a member and a Slack channel. */
async function world() {
  const hub = await startHub({ encryptionKey: KEY });
  const sent: Mail[] = [];
  const state = { mailDown: false, slackStatus: 200, slack: [] as string[] };
  const mailer: Mailer = { send: async (m) => { if (state.mailDown) throw new Error('503 from the mail service for re_abcdefghijklmnop'); sent.push(m); } };
  const slack: FetchImpl = async (url, init) => { if (state.slackStatus < 300) state.slack.push(`${url} ${init.body}`); return { status: state.slackStatus }; };
  let at = new Date('2026-12-01T00:00:00Z');
  const notifier = new Notifier(hub.db, mailer, silentLogger, KEY, slack, () => at);
  const owner = await new hub.Browser().signIn('owner@outbox.test');
  const org = await owner.setUp('Outbox Co');
  await owner.post(`/o/${org.orgId}/settings/members`, { email: 'member@outbox.test', role: 'member' });
  const userId = async (email: string) => (await hub.db.system((tx) => tx.query<{ id: string }>('select id from users where email = $1', [email])))[0]!.id;
  await addSlackChannel(hub.db, org.orgId, await userId('owner@outbox.test'), '#billing', HOOK, KEY);
  const outbox = () => hub.db.system((tx) => tx.query<{ kind: string; attempts: number; last_error: string | null; next_attempt_at: Date; locked_until: Date | null; notice: unknown }>(
    'select kind, attempts, last_error, next_attempt_at, locked_until, notice from notification_outbox order by kind, created_at'));
  return { hub, org, owner, notifier, sent, state, outbox, userId, advance: (ms: number) => { at = new Date(at.getTime() + ms); }, now: () => at };
}

describe('the alert outbox', () => {
  it('delivered at once: nothing is left waiting', async () => {
    const w = await world();
    expect(await w.notifier.send(w.org.orgId, NOTICE)).toEqual({ emails: 2, slack: 1 });
    expect(w.sent.map((m) => m.to).sort()).toEqual(['member@outbox.test', 'owner@outbox.test']);
    expect(w.state.slack).toHaveLength(1);
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('the mail service is down: the alert waits, is not sent again too soon, and goes out when the service is back', async () => {
    const w = await world();
    w.state.mailDown = true;
    expect(await w.notifier.send(w.org.orgId, NOTICE)).toEqual({ emails: 0, slack: 1 });
    let rows = await w.outbox();
    expect(rows.map((r) => r.kind)).toEqual(['email', 'email']);
    for (const r of rows) {
      expect(r.attempts).toBe(1);
      expect(r.locked_until).toBeNull();
      expect(new Date(r.next_attempt_at).getTime()).toBe(w.now().getTime() + OUTBOX_BACKOFF_MS[0]!);
      // What went wrong is kept for the operator, without the credential the error named.
      expect(r.last_error).toContain('503 from the mail service');
      expect(r.last_error).not.toContain('re_abcdefghijklmnop');
    }
    // Before the wait is over, nothing is due.
    expect(await w.notifier.retryDue()).toEqual({ sent: 0, failed: 0, dropped: 0 });
    // Due, and still down: a second attempt, with a longer wait.
    w.advance(OUTBOX_BACKOFF_MS[0]!);
    expect(await w.notifier.retryDue()).toEqual({ sent: 0, failed: 2, dropped: 0 });
    rows = await w.outbox();
    expect(rows.map((r) => r.attempts)).toEqual([2, 2]);
    expect(new Date(rows[0]!.next_attempt_at).getTime()).toBe(w.now().getTime() + OUTBOX_BACKOFF_MS[1]!);
    // Back up: both go out, once, with the alert's own words.
    w.state.mailDown = false;
    w.advance(OUTBOX_BACKOFF_MS[1]!);
    expect(await w.notifier.retryDue()).toEqual({ sent: 2, failed: 0, dropped: 0 });
    expect(w.sent.map((m) => m.to).sort()).toEqual(['member@outbox.test', 'owner@outbox.test']);
    expect(w.sent[0]!.subject).toBe(NOTICE.subject);
    expect(w.sent[0]!.text).toContain(NOTICE.text);
    expect(w.sent[0]!.text).toContain(NOTICE.url);
    expect(await w.outbox()).toEqual([]);
    expect(await w.notifier.retryDue()).toEqual({ sent: 0, failed: 0, dropped: 0 });
    // Slack was delivered the first time and is not repeated.
    expect(w.state.slack).toHaveLength(1);
  }, 60_000);

  it('Slack refuses: the message waits and the channel says so; delivered later, the channel is clear again', async () => {
    const w = await world();
    w.state.slackStatus = 500;
    expect(await w.notifier.send(w.org.orgId, NOTICE)).toEqual({ emails: 2, slack: 0 });
    const channel = () => w.hub.db.system((tx) => tx.query<{ last_error: string | null; last_sent_at: Date | null }>('select last_error, last_sent_at from notification_channels'));
    expect((await channel())[0]).toMatchObject({ last_error: 'Slack answered HTTP 500', last_sent_at: null });
    expect((await w.outbox()).map((r) => r.kind)).toEqual(['slack']);
    w.state.slackStatus = 200;
    w.advance(OUTBOX_BACKOFF_MS[0]!);
    expect(await w.notifier.retryDue()).toEqual({ sent: 1, failed: 0, dropped: 0 });
    expect(w.state.slack).toHaveLength(1);
    expect((await channel())[0]!.last_error).toBeNull();
    expect((await channel())[0]!.last_sent_at).not.toBeNull();
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('someone who left since is sent nothing, and a channel that was removed takes its messages with it', async () => {
    const w = await world();
    w.state.mailDown = true;
    w.state.slackStatus = 500;
    await w.notifier.send(w.org.orgId, NOTICE);
    expect(await w.outbox()).toHaveLength(3);
    const member = await w.userId('member@outbox.test');
    expect((await w.owner.post(`/o/${w.org.orgId}/settings/members/${member}`, { remove: '1' })).res.status).toBe(303);
    const [{ id: channel }] = await w.hub.db.system((tx) => tx.query<{ id: string }>('select id from notification_channels')) as [{ id: string }];
    expect((await w.owner.post(`/o/${w.org.orgId}/settings/channels/${channel}/remove`, {})).res.status).toBe(303);
    expect((await w.outbox()).map((r) => r.kind)).toEqual(['email', 'email']); // the channel's row went with it
    w.state.mailDown = false;
    w.state.slackStatus = 200;
    w.advance(OUTBOX_BACKOFF_MS[0]!);
    await w.notifier.retryDue();
    expect(w.sent.map((m) => m.to)).toEqual(['owner@outbox.test']);
    expect(w.state.slack).toEqual([]);
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('an auditor whose access ended while the alert waited is sent nothing; one whose access still runs is', async () => {
    const w = await world();
    await w.hub.db.system((tx) => tx.query("update organizations set plan = 'business' where id = $1", [w.org.orgId]));
    for (const email of ['ended@outbox.test', 'current@outbox.test']) {
      expect((await w.owner.post(`/o/${w.org.orgId}/settings/members`, { email, role: 'auditor' })).res.status).toBe(303);
    }
    // Auditors have alerts off until they turn them on; both have access when the alert is raised.
    await w.hub.db.system((tx) => tx.query("update memberships set alerts = true, access_until = '2100-01-01' where role = 'auditor'"));
    w.state.mailDown = true;
    expect(await w.notifier.send(w.org.orgId, NOTICE)).toEqual({ emails: 0, slack: 1 });
    expect(await w.outbox()).toHaveLength(4);
    w.advance(OUTBOX_BACKOFF_MS[0]!);
    const ended = await w.userId('ended@outbox.test');
    await w.hub.db.system((tx) => tx.query('update memberships set access_until = $2 where user_id = $1', [ended, w.now()]));
    w.state.mailDown = false;
    expect(await w.notifier.retryDue()).toMatchObject({ sent: 3, dropped: 0 });
    expect(w.sent.map((m) => m.to).sort()).toEqual(['current@outbox.test', 'member@outbox.test', 'owner@outbox.test']);
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('gives up after a day, and says how many it dropped', async () => {
    const w = await world();
    w.state.mailDown = true;
    await w.notifier.send(w.org.orgId, NOTICE);
    w.advance(OUTBOX_TTL_MS);
    expect(await w.notifier.retryDue()).toEqual({ sent: 0, failed: 0, dropped: 2 });
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('two processes retrying at once send each message once', async () => {
    const w = await world();
    w.state.mailDown = true;
    await w.notifier.send(w.org.orgId, NOTICE);
    w.state.mailDown = false;
    w.advance(OUTBOX_BACKOFF_MS[0]!);
    const results = await Promise.all([w.notifier.retryDue(), w.notifier.retryDue()]);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(2);
    expect(w.sent).toHaveLength(2);
  }, 60_000);

  it('another organization\'s rows are out of reach of a tenant, and go with their organization', async () => {
    const w = await world();
    w.state.mailDown = true;
    await w.notifier.send(w.org.orgId, NOTICE);
    const other = await new w.hub.Browser().signIn('owner@other-outbox.test');
    const otherOrg = await other.setUp('Other Outbox Co');
    expect(await w.hub.db.tenant(otherOrg.orgId, (tx) => tx.query('select 1 from notification_outbox'))).toEqual([]);
    expect(await w.hub.db.tenant(w.org.orgId, (tx) => tx.query('select 1 from notification_outbox'))).toHaveLength(2);
    await w.hub.db.system((tx) => tx.query('delete from organizations where id = $1', [w.org.orgId]));
    expect(await w.outbox()).toEqual([]);
  }, 60_000);
});

describe('the alerts of a new report', () => {
  /** A report with new confirmed findings, from the CLI and the example. */
  async function exampleReport(): Promise<string> {
    const file = join(mkdtempSync(join(tmpdir(), 'kirbege-outbox-')), 'report.json');
    const code = await main(['assure', '-c', join(EX, 'kirbege.yml'), '-o', file, '--fail-on', 'never'], { stdout: () => {}, stderr: () => {}, color: false, env: {} });
    expect(code).toBe(0);
    return readFileSync(file, 'utf8');
  }
  const projectOf = async (w: Awaited<ReturnType<typeof world>>) => (await w.hub.db.tenant(w.org.orgId, (tx) => tx.query<{ id: string; name: string; slug: string }>('select id, name, slug from projects')))[0]!;
  const runs = (w: Awaited<ReturnType<typeof world>>) => w.hub.db.system((tx) => tx.query('select id from runs'));

  it('are stored with the run: a hub that stops before sending them sends them when it is back', async () => {
    const w = await world();
    const p = await projectOf(w);
    const body = await exampleReport();
    // The ingest commits with its alerts queued; the process then "stops": deliver is never called.
    const result = await ingestReport(w.hub.db, { orgId: w.org.orgId, projectId: p.id, tokenId: '' }, body, {
      now: new Date(),
      within: async (tx, r) => {
        expect(await alertAfterIngest(w.notifier.within(tx, w.org.orgId), BASE, w.org.orgId, { ...p, currency: 'usd', minor_unit_digits: 2 }, r, r.period)).toBe(true);
      },
    });
    expect(result.newConfirmed.length).toBeGreaterThan(0);
    expect(w.sent).toEqual([]);
    expect((await w.outbox()).map((r) => r.kind)).toContain('email');
    // The same report again is a duplicate, and raises nothing new: the alerts above are the only ones it gets.
    expect((await ingestReport(w.hub.db, { orgId: w.org.orgId, projectId: p.id, tokenId: '' }, body, { now: new Date() })).duplicate).toBe(true);
    // Once the dead process's hold runs out, another sends them.
    w.advance(OUTBOX_LEASE_MS);
    const r = await w.notifier.retryDue();
    expect(r.sent).toBeGreaterThan(0);
    expect(w.sent.map((m) => m.to).sort()).toEqual(['member@outbox.test', 'owner@outbox.test']);
    expect(w.sent[0]!.subject).toMatch(/new confirmed billing issues? in Production billing/);
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('a failure while queuing them stores neither the run nor any alert', async () => {
    const w = await world();
    const p = await projectOf(w);
    const err = await ingestReport(w.hub.db, { orgId: w.org.orgId, projectId: p.id, tokenId: '' }, await exampleReport(), {
      now: new Date(),
      within: async (tx, r) => {
        await alertAfterIngest(w.notifier.within(tx, w.org.orgId), BASE, w.org.orgId, { ...p, currency: 'usd', minor_unit_digits: 2 }, r, r.period);
        throw new Error('the database went away');
      },
    }).catch((e: Error) => e);
    expect(String(err)).toContain('the database went away');
    expect(await runs(w)).toEqual([]);
    expect(await w.outbox()).toEqual([]);
  }, 60_000);

  it('an upload through the API sends them at once and leaves nothing waiting', async () => {
    // A hub of its own, with no Slack channel: its notifier would send to Slack for real.
    const hub = await startHub();
    const owner = await new hub.Browser().signIn('owner@api-outbox.test');
    const org = await owner.setUp('API Outbox Co');
    expect((await hub.assure(org.token)).code).toBe(0);
    expect(hub.mailer.sent.filter((m) => /new confirmed billing issue/.test(m.subject)).map((m) => m.to)).toEqual(['owner@api-outbox.test']);
    expect(await hub.db.system((tx) => tx.query('select 1 from notification_outbox'))).toEqual([]);
  }, 60_000);

  it('alerts queued in one organization\'s transaction are for that organization only', async () => {
    const w = await world();
    await expect(w.hub.db.tenant(w.org.orgId, (tx) => w.notifier.within(tx, w.org.orgId).send('another-org', NOTICE))).rejects.toThrow('that transaction\'s organization');
  }, 60_000);
});
