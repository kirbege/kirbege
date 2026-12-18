/**
 * Notifications: every alert goes by email to members with alerts on, and to the organization's Slack channels.
 * One failing channel never stops the others; its error is kept on the channel for Settings to show.
 * Webhook URLs are decrypted only here, only to send, and never logged.
 *
 * Delivery is at least once. Each alert is first written to notification_outbox (migration 042), one row per
 * recipient, in the transaction that picks the recipients; it is then sent, several at a time, and its row deleted.
 * A send that fails stays, and retryDue (a scheduled job, server.ts) tries it again after 1, 5, 15 and then every 60
 * minutes, for a day. A hub that stops between storing an alert and sending it sends it when it is back. The price:
 * a hub that stops between sending and deleting sends that one alert twice.
 *
 * An alert about a change (a new report) is queued in the transaction that makes the change (`within`), and sent once
 * it has committed: the run and its alerts are stored together, or neither is. Queued apart, a hub that stopped, or a
 * query that failed, in between kept the run and lost its alerts for good: the same report again is a duplicate, and
 * the next one finds the findings already known.
 */
import type { Db, Tx } from './db.js';
import { uuid } from './crypto.js';
import { errorText, type Logger } from './log.js';
import type { Mailer } from './mail.js';
import { Decimal } from '@kirbege/core';
import { decrypt, type EncryptionKey } from './secrets.js';
import { channelAad } from './orgs.js';

export type AlertConfidence = 'confirmed' | 'potential' | 'investigate';
const RANK: Record<AlertConfidence, number> = { confirmed: 3, potential: 2, investigate: 1 };

/**
 * What a money alert is about, so each channel and member can apply their rule: the largest amount at stake
 * (minor units, either direction) and the most certain confidence among its findings.
 */
export interface AlertWeight { amountMinor: bigint; digits: number; confidence: AlertConfidence }

/** A rule's minimum amount is in major units; zero and "investigate" let everything through. */
export interface AlertRule { min_amount: string | number; min_confidence: string }

/** Whether a notice passes a rule. Notices without a weight (operational alerts) always pass. */
export function passesRule(weight: AlertWeight | undefined, rule: AlertRule): boolean {
  if (!weight) return true;
  if (RANK[weight.confidence] < (RANK[rule.min_confidence as AlertConfidence] ?? 1)) return false;
  const amount = new Decimal(weight.amountMinor.toString()).div(new Decimal(10).pow(weight.digits));
  return amount.greaterThanOrEqualTo(new Decimal(String(rule.min_amount)));
}

export interface Notice {
  subject: string;
  /** Plain text, several lines. */
  text: string;
  /** Where to look in the hub. */
  url: string;
  /** Money alerts carry their weight, so per-channel and per-member rules can filter them. */
  weight?: AlertWeight;
  /** One-click links into the hub (each asks to confirm there, after sign-in). */
  actions?: { label: string; url: string }[];
  /** Why the person gets this email, under it. Default: their alerts are on. */
  footer?: string;
}

/** What is kept of a notice while it waits to be delivered: its words. The rules were applied when it was queued. */
type StoredNotice = Pick<Notice, 'subject' | 'text' | 'url' | 'actions' | 'footer'>;

/** An undelivered alert is tried again for this long, then dropped. */
export const OUTBOX_TTL_MS = 24 * 3_600_000;
/** How long the process sending an alert holds it: past this, another may send it (the sender is taken to be gone). */
export const OUTBOX_LEASE_MS = 2 * 60_000;
/** The wait before each further attempt; after the last, every hour. */
export const OUTBOX_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 3_600_000];
/** Sends in flight at once, per alert. */
const SEND_CONCURRENCY = 5;
/**
 * How long a request waits for its alerts. Sends still under way then carry on behind it; one that fails is retried
 * by the job. An upload is not held for minutes by a mail provider that answers slowly.
 */
const SEND_WAIT_MS = 20_000;
const ALERT_FOOTER = 'You get this because alerts are on for you in this organization. Turn them off in Settings → Alerts.';

/** One row of the outbox, with what is needed to send it. */
interface Pending {
  id: string;
  kind: 'email' | 'slack';
  attempts: number;
  notice: StoredNotice;
  /** The member's address (email), read when the row was loaded. */
  email?: string;
  channel?: { id: string; target_encrypted: string };
}

/** Runs `fn` over the items, at most `limit` at a time. `fn` must not throw. */
async function inParallel<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Slack mrkdwn: &, < and > must be escaped, or a title could become a link. */
export const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The HTML version of a notice: a heading, paragraphs, bullet lists from "- " lines, and a button. Every value is
 * escaped; inline styles only, since mail clients ignore stylesheets.
 */
export function noticeHtml(n: Notice, footer: string): string {
  const blocks = n.text.split(/\n{2,}/).map((block) => {
    const lines = block.split('\n');
    if (lines.every((l) => l.startsWith('- '))) {
      return `<ul style="padding-left:18px;margin:0 0 12px">${lines.map((l) => `<li style="margin:2px 0">${escapeHtml(l.slice(2))}</li>`).join('')}</ul>`;
    }
    return `<p style="margin:0 0 12px">${lines.map(escapeHtml).join('<br>')}</p>`;
  }).join('');
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f6f9;font-family:-apple-system,'Segoe UI',system-ui,sans-serif;color:#131726">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #d9dde6;border-radius:8px;padding:24px">
<p style="margin:0 0 16px;font-weight:700">Kirbege</p>
<h1 style="font-size:18px;line-height:1.3;margin:0 0 16px">${escapeHtml(n.subject)}</h1>
${blocks}
${n.actions?.length ? `<p style="margin:0 0 12px">${n.actions.map((a) => `<a href="${escapeHtml(a.url)}" style="color:#2a3c9c">${escapeHtml(a.label)}</a>`).join('<br>')}</p>` : ''}
<p style="margin:20px 0"><a href="${escapeHtml(n.url)}" style="background:#2a3c9c;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;display:inline-block;font-weight:600">Open in Kirbege</a></p>
<p style="margin:0;color:#565d73;font-size:12px">${escapeHtml(footer)}</p>
</div></body></html>`;
}

/** Where an alert is sent: the Notifier itself, or alerts queued in a transaction (`Notifier.within`). */
export interface AlertSink { send(orgId: string, notice: Notice): Promise<{ emails: number; slack: number }> }

/** Alerts queued in a transaction. `send` only queues them; `deliver`, after the commit, sends them. */
export interface QueuedAlerts extends AlertSink { deliver(): Promise<{ emails: number; slack: number }> }

export type FetchImpl = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number }>;

export class Notifier {
  constructor(
    private readonly db: Db,
    private readonly mailer: Mailer,
    private readonly log: Logger,
    private readonly key: EncryptionKey | undefined,
    // Ten seconds for Slack to take a message: a webhook that never answers must not hold the upload that alerts.
    private readonly fetchImpl: FetchImpl = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
    private readonly now: () => Date = () => new Date(),
    /** How long send() waits for its own sends (tests shorten it). */
    private readonly waitMs: number = SEND_WAIT_MS,
  ) {}

  /** Sends a notice; returns how many emails and Slack messages went out now (the rest are retried). */
  async send(orgId: string, notice: Notice): Promise<{ emails: number; slack: number }> {
    const now = this.now();
    const pending = await this.db.tenant(orgId, (tx) => this.queue(tx, orgId, notice, now));
    return this.deliver(orgId, pending, now, this.waitMs);
  }

  /**
   * Alerts for a change being made in `tx` (inside `orgId`), queued in that transaction: `send` on what this returns
   * stores them with the change, and `deliver`, called once the transaction has committed, sends them. Should the hub
   * stop before `deliver`, they wait in the outbox and go out when their hold runs out (retryDue).
   */
  within(tx: Tx, orgId: string): QueuedAlerts {
    const pending: Pending[] = [];
    return {
      send: async (to, notice) => {
        if (to !== orgId) throw new Error('An alert queued in a transaction is for that transaction\'s organization');
        pending.push(...await this.queue(tx, orgId, notice, this.now()));
        return { emails: 0, slack: 0 };
      },
      deliver: () => this.deliver(orgId, pending.splice(0), this.now(), this.waitMs),
    };
  }

  /** Picks who a notice goes to (members' and channels' rules) and writes it to the outbox for each of them. */
  private async queue(tx: Tx, orgId: string, notice: Notice, now: Date): Promise<Pending[]> {
    const recipients = (await tx.query<{ user_id: string; email: string } & AlertRule>('select m.user_id, u.email, m.alert_min_amount as min_amount, m.alert_min_confidence as min_confidence from memberships m join users u on u.id = m.user_id where m.alerts and (m.access_until is null or m.access_until > now())'))
      .filter((r) => passesRule(notice.weight, r));
    const channels = (await tx.query<{ id: string; target_encrypted: string } & AlertRule>("select id, target_encrypted, min_amount, min_confidence from notification_channels where kind = 'slack'"))
      .filter((c) => passesRule(notice.weight, c));
    return this.enqueue(tx, orgId, notice, now, [
      ...recipients.map((r) => ({ kind: 'email' as const, userId: r.user_id, email: r.email })),
      ...channels.map((c) => ({ kind: 'slack' as const, channel: { id: c.id, target_encrypted: c.target_encrypted } })),
    ]);
  }

  /**
   * One email to one member, whatever their alert settings (an invitation). True when it went out now; otherwise it
   * is retried like any alert. Nothing is sent to someone who is not a member of the organization.
   */
  async sendToMember(orgId: string, userId: string, notice: Notice): Promise<boolean> {
    const now = this.now();
    const pending = await this.db.tenant(orgId, async (tx) => {
      const [member] = await tx.query<{ email: string }>('select u.email from memberships m join users u on u.id = m.user_id where m.user_id = $1', [userId]);
      return member ? this.enqueue(tx, orgId, notice, now, [{ kind: 'email' as const, userId, email: member.email }]) : [];
    });
    return (await this.deliver(orgId, pending, now, this.waitMs)).emails === 1;
  }

  /** Writes one outbox row per target, held by this process for the first attempt. */
  private async enqueue(tx: Tx, orgId: string, notice: Notice, now: Date,
    targets: ({ kind: 'email'; userId: string; email: string } | { kind: 'slack'; channel: { id: string; target_encrypted: string } })[]): Promise<Pending[]> {
    if (targets.length === 0) return [];
    const stored: StoredNotice = {
      subject: notice.subject, text: notice.text, url: notice.url,
      ...(notice.actions?.length ? { actions: notice.actions } : {}), ...(notice.footer ? { footer: notice.footer } : {}),
    };
    const rows = targets.map((t) => ({ id: uuid(), target: t }));
    await tx.query(
      `insert into notification_outbox (id, org_id, kind, user_id, channel_id, notice, next_attempt_at, locked_until, created_at, expires_at)
       select x.id, $1, x.kind, x.user_id, x.channel_id, $2::jsonb, $3, $4, $3, $5
       from jsonb_to_recordset($6::jsonb) as x(id uuid, kind text, user_id uuid, channel_id uuid)`,
      [orgId, JSON.stringify(stored), now, new Date(now.getTime() + OUTBOX_LEASE_MS), new Date(now.getTime() + OUTBOX_TTL_MS),
        JSON.stringify(rows.map((r) => ({ id: r.id, kind: r.target.kind, user_id: r.target.kind === 'email' ? r.target.userId : null, channel_id: r.target.kind === 'slack' ? r.target.channel.id : null })))],
    );
    return rows.map((r) => ({
      id: r.id, kind: r.target.kind, attempts: 0, notice: stored,
      ...(r.target.kind === 'email' ? { email: r.target.email } : { channel: r.target.channel }),
    }));
  }

  /**
   * Sends each pending row and settles it (deleted, or kept with its next attempt). Waits at most `waitMs`; sends
   * still under way then finish on their own and are not counted.
   */
  private async deliver(orgId: string, pending: Pending[], now: Date, waitMs?: number): Promise<{ emails: number; slack: number }> {
    const sent = { emails: 0, slack: 0 };
    if (pending.length === 0) return sent;
    const all = inParallel(pending, SEND_CONCURRENCY, async (p) => {
      const error = await this.attempt(orgId, p);
      try {
        await this.settle(orgId, p, error, now);
      } catch (err) {
        // The row stays as it is: once its hold runs out it is sent again (at least once, not exactly once).
        this.log.error('alert outcome not recorded', { org: orgId, kind: p.kind, error: errorText(err) });
      }
      if (!error) sent[p.kind === 'email' ? 'emails' : 'slack']++;
    });
    if (waitMs === undefined) { await all; return sent; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
    clearTimeout(timer);
    return { ...sent };
  }

  /** One attempt. Null when the mail provider or Slack took it; otherwise what went wrong, safe to store and show. */
  private async attempt(orgId: string, p: Pending): Promise<string | null> {
    const n = p.notice;
    if (p.kind === 'email') {
      try {
        const footer = n.footer ?? ALERT_FOOTER;
        await this.mailer.send({ to: p.email!, subject: n.subject, text: `${n.text}\n\n${n.url}\n\n${footer}`, html: noticeHtml(n, footer) });
        return null;
      } catch (err) {
        const error = errorText(err);
        this.log.error('alert email failed', { org: orgId, error, attempts: p.attempts + 1 });
        return error;
      }
    }
    const ch = p.channel!;
    try {
      if (!this.key) throw new Error('HUB_ENCRYPTION_KEY is not set');
      // Bound to this channel: a ciphertext copied here from another channel's row does not decrypt.
      const res = await this.fetchImpl(decrypt(this.key, ch.target_encrypted, channelAad(ch.id)), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `*${slackEscape(n.subject)}*\n${slackEscape(n.text)}\n${(n.actions ?? []).map((a) => `<${a.url}|${slackEscape(a.label).replace(/\|/g, '/')}>\n`).join('')}<${n.url}|Open in Kirbege>` }),
      });
      if (res.status >= 300) throw new Error(`Slack answered HTTP ${res.status}`);
      return null;
    } catch (err) {
      // Never log the URL: an error message from fetch can contain it.
      const error = (err as Error).message.includes('hooks.slack.com') ? 'could not reach Slack' : (err as Error).message.slice(0, 200);
      this.log.error('slack notification failed', { org: orgId, channel: ch.id, error, attempts: p.attempts + 1 });
      return error;
    }
  }

  /** Records how an attempt ended: the row goes when it was delivered, and otherwise waits for its next attempt. */
  private async settle(orgId: string, p: Pending, error: string | null, now: Date): Promise<void> {
    await this.db.tenant(orgId, async (tx) => {
      if (error === null) {
        await tx.query('delete from notification_outbox where id = $1', [p.id]);
      } else {
        const wait = OUTBOX_BACKOFF_MS[Math.min(p.attempts, OUTBOX_BACKOFF_MS.length - 1)]!;
        await tx.query('update notification_outbox set attempts = attempts + 1, last_error = $2, locked_until = null, next_attempt_at = $3 where id = $1',
          [p.id, error.slice(0, 300), new Date(now.getTime() + wait)]);
      }
      if (p.channel) {
        await tx.query(
          error ? 'update notification_channels set last_error = $2 where id = $1' : 'update notification_channels set last_error = null, last_sent_at = now() where id = $1',
          error ? [p.channel.id, error] : [p.channel.id],
        );
      }
    });
  }

  /**
   * The scheduled job: sends again what is due, and drops what has waited a day. Rows are claimed first (one
   * statement, across organizations, ids only), so two hub processes never send the same row at once; each
   * organization's rows are then read and settled inside that organization.
   */
  async retryDue(limit = 100): Promise<{ sent: number; failed: number; dropped: number }> {
    const now = this.now();
    const { due, dropped } = await this.db.system(async (tx) => ({
      dropped: (await tx.query('delete from notification_outbox where expires_at <= $1 returning 1', [now])).length,
      due: await tx.query<{ id: string; org_id: string }>(
        `update notification_outbox set locked_until = $2
          where id in (select id from notification_outbox
                        where next_attempt_at <= $1 and expires_at > $1 and (locked_until is null or locked_until <= $1)
                        order by next_attempt_at limit $3 for update skip locked)
          returning id, org_id`, [now, new Date(now.getTime() + OUTBOX_LEASE_MS), limit]),
    }));
    if (dropped) this.log.warn('alerts dropped: not delivered within a day', { count: dropped });
    const byOrg = new Map<string, string[]>();
    for (const r of due) byOrg.set(r.org_id, [...(byOrg.get(r.org_id) ?? []), r.id]);
    let sent = 0;
    for (const [orgId, ids] of byOrg) {
      try {
        const pending = await this.db.tenant(orgId, async (tx) => {
          const rows = await tx.query<{ id: string; kind: 'email' | 'slack'; attempts: number; notice: StoredNotice; email: string | null; channel_id: string | null; target_encrypted: string | null }>(
            `select o.id, o.kind, o.attempts, o.notice, u.email, c.id as channel_id, c.target_encrypted
               from notification_outbox o
               left join memberships m on m.user_id = o.user_id and (m.access_until is null or m.access_until > $2)
               left join users u on u.id = m.user_id
               left join notification_channels c on c.id = o.channel_id
              where o.id = any($1::uuid[])`, [ids, now]);
          // Someone who left the organization since the alert was queued, or an auditor whose access has ended, gets
          // nothing: their rows go.
          const gone = rows.filter((r) => r.kind === 'email' && !r.email).map((r) => r.id);
          if (gone.length) await tx.query('delete from notification_outbox where id = any($1::uuid[])', [gone]);
          return rows.filter((r) => !gone.includes(r.id)).map((r): Pending => ({
            id: r.id, kind: r.kind, attempts: r.attempts, notice: r.notice,
            ...(r.kind === 'email' ? { email: r.email! } : { channel: { id: r.channel_id!, target_encrypted: r.target_encrypted! } }),
          }));
        });
        const r = await this.deliver(orgId, pending, now);
        sent += r.emails + r.slack;
      } catch (err) {
        this.log.error('alert retry failed', { org: orgId, error: errorText(err) });
      }
    }
    return { sent, failed: due.length - sent, dropped };
  }
}

export const SLACK_WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/;
