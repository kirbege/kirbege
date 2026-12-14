/**
 * Notifications: every alert goes by email to members with alerts on, and to the organization's Slack channels.
 * One failing channel never stops the others; its error is kept on the channel for Settings to show.
 * Webhook URLs are decrypted only here, only to send, and never logged.
 */
import type { Db } from './db.js';
import { errorText, type Logger } from './log.js';
import type { Mailer } from './mail.js';
import { Decimal } from 'decimal.js';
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

export type FetchImpl = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number }>;

export class Notifier {
  constructor(
    private readonly db: Db,
    private readonly mailer: Mailer,
    private readonly log: Logger,
    private readonly key: EncryptionKey | undefined,
    // Ten seconds for Slack to take a message: a webhook that never answers must not hold the upload that alerts.
    private readonly fetchImpl: FetchImpl = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
  ) {}

  /** Sends a notice; returns how many emails and Slack messages went out. */
  async send(orgId: string, notice: Notice): Promise<{ emails: number; slack: number }> {
    const { recipients, channels } = await this.db.tenant(orgId, async (tx) => ({
      recipients: (await tx.query<{ email: string } & AlertRule>('select u.email, m.alert_min_amount as min_amount, m.alert_min_confidence as min_confidence from memberships m join users u on u.id = m.user_id where m.alerts and (m.access_until is null or m.access_until > now())'))
        .filter((r) => passesRule(notice.weight, r)),
      channels: (await tx.query<{ id: string; target_encrypted: string } & AlertRule>("select id, target_encrypted, min_amount, min_confidence from notification_channels where kind = 'slack'"))
        .filter((c) => passesRule(notice.weight, c)),
    }));
    let emails = 0;
    for (const r of recipients) {
      try {
        const footer = 'You get this because alerts are on for you in this organization. Turn them off in Settings → Alerts.';
        await this.mailer.send({ to: r.email, subject: notice.subject, text: `${notice.text}\n\n${notice.url}\n\n${footer}`, html: noticeHtml(notice, footer) });
        emails++;
      } catch (err) {
        this.log.error('alert email failed', { org: orgId, error: errorText(err) });
      }
    }
    let slack = 0;
    for (const ch of channels) {
      let error: string | null = null;
      try {
        if (!this.key) throw new Error('HUB_ENCRYPTION_KEY is not set');
        // v2, bound to this channel; a v1 webhook from before that still decrypts (the associated data is ignored).
        const res = await this.fetchImpl(decrypt(this.key, ch.target_encrypted, channelAad(ch.id)), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: `*${slackEscape(notice.subject)}*\n${slackEscape(notice.text)}\n${(notice.actions ?? []).map((a) => `<${a.url}|${slackEscape(a.label).replace(/\|/g, '/')}>\n`).join('')}<${notice.url}|Open in Kirbege>` }),
        });
        if (res.status >= 300) throw new Error(`Slack answered HTTP ${res.status}`);
        slack++;
      } catch (err) {
        // Never log the URL: an error message from fetch can contain it.
        error = (err as Error).message.includes('hooks.slack.com') ? 'could not reach Slack' : (err as Error).message.slice(0, 200);
        this.log.error('slack notification failed', { org: orgId, channel: ch.id, error });
      }
      await this.db.tenant(orgId, (tx) => tx.query(
        error ? 'update notification_channels set last_error = $2 where id = $1' : 'update notification_channels set last_error = null, last_sent_at = now() where id = $1',
        error ? [ch.id, error] : [ch.id],
      ));
    }
    return { emails, slack };
  }
}

export const SLACK_WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/;
