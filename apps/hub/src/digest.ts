/**
 * The weekly digest, for finance: on Mondays after 08:00 UTC, one email per organization to members with the digest
 * on. Per project: new confirmed findings this week, what is still open, revenue recovered this week, deadlines in
 * the coming week, and unusual usage. Sent once per week (organizations.last_digest_at).
 *
 * Organizations are claimed one at a time. One whose digest cannot be put together (a query that fails) is handed back,
 * to be tried again at the next hourly check, and the others still get theirs; a hub that stops part-way loses at most
 * the digest it was writing, not every one still to go.
 */
import { exactMinor } from '@kirbege/core';
import type { Db } from './db.js';
import { errorText, type Logger } from './log.js';
import type { Mailer } from './mail.js';
import { money } from './money.js';
import { noticeHtml } from './notify.js';
import { ACTIVE_SQL as ACTIVE, FOUND_SQL, mainCurrency, RECOVERED_SQL, sumFindings, withDigits } from './totals.js';
import { tiny, tinyWords } from './views/parts.js';

/** The Monday 08:00 UTC that starts the week `now` is in. */
export function digestWeekStart(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8));
  const back = (d.getUTCDay() + 6) % 7; // days since Monday
  d.setUTCDate(d.getUTCDate() - back);
  if (d > now) d.setUTCDate(d.getUTCDate() - 7);
  return d;
}

export async function sendWeeklyDigests(db: Db, mailer: Mailer, log: Logger, baseUrl: string, now: Date): Promise<number> {
  const weekStart = digestWeekStart(now);
  const failed: string[] = [];
  let sent = 0;
  for (;;) {
    const [org] = await db.system((tx) => tx.query<{ id: string; name: string; before: Date | null }>(
      `update organizations o set last_digest_at = $1
         from (select id, last_digest_at from organizations
                where (last_digest_at is null or last_digest_at < $2) and not (id = any($3::uuid[]))
                order by id limit 1 for update skip locked) d
        where o.id = d.id
        returning o.id, o.name, d.last_digest_at as before`, [now, weekStart, failed],
    ));
    if (!org) break;
    try {
      sent += await digestFor(db, mailer, log, baseUrl, now, org);
    } catch (err) {
      // Nothing was sent: each email's own failure is caught where it is sent. Handed back, so the next check tries again.
      failed.push(org.id);
      log.error('digest failed', { org: org.id, error: errorText(err) });
      await db.system((tx) => tx.query('update organizations set last_digest_at = $2 where id = $1 and last_digest_at = $3', [org.id, org.before, now]));
    }
  }
  return sent;
}

/** One organization's digest, to each member who has it on; how many emails went out. */
async function digestFor(db: Db, mailer: Mailer, log: Logger, baseUrl: string, now: Date, org: { id: string; name: string }): Promise<number> {
  let sent = 0;
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const weekAhead = new Date(now.getTime() + 7 * 86_400_000);
  const data = await db.tenant(org.id, async (tx) => {
    const projects = await tx.query<{ id: string; name: string; slug: string }>('select id, name, slug from projects order by created_at');
    const out = [];
    for (const p of projects) {
      const main = await mainCurrency(tx, p.id);
      if (!main) continue;
      // Not what was found not to be an issue since, nor what a later report no longer finds.
      const NEW = `confidence = 'confirmed' and first_detected_at >= $2 and ${FOUND_SQL}`;
      // One row for each currency, the project's own first.
      const s = (await sumFindings(tx, p.id, {
        params: [weekAgo], counts: { new_n: NEW },
        sums: {
          new_under: ['under', NEW], new_over: ['over', NEW], open_under: ['under', `confidence = 'confirmed' and ${ACTIVE}`], open_over: ['over', `confidence = 'confirmed' and ${ACTIVE}`],
          recovered: ['recovered', `${RECOVERED_SQL} and status_at >= $2`],
        },
      })).sort((a, b) => Number(b.currency === main.currency) - Number(a.currency === main.currency));
      const deadlines = await withDigits(tx, p.id, await tx.query<{ customer: string; customer_name: string | null; recovery_action: string; recovery_deadline: Date; amount_minor: string | number | null; below_minor_unit: boolean; confidence: string; currency: string }>(
        `select customer, customer_name, recovery_action, recovery_deadline, amount_minor, below_minor_unit, confidence, currency from discrepancies
         where project_id = $1 and ${ACTIVE} and recovery_deadline between $2 and $3 order by recovery_deadline limit 5`, [p.id, now, weekAhead]));
      const [{ n: unusual }] = await tx.query<{ n: number }>('select count(*)::int as n from usage_anomalies where project_id = $1 and detected_at >= $2', [p.id, weekAgo]) as [{ n: number }];
      out.push({ p, main, s, deadlines, unusual });
    }
    const recipients = await tx.query<{ email: string }>('select u.email from memberships m join users u on u.id = m.user_id where m.digest and (m.access_until is null or m.access_until > now())');
    return { projects: out, recipients };
  });
  if (data.projects.length === 0 || data.recipients.length === 0) return 0;
  const blocks: string[] = [];
  for (const { p, main, s, deadlines, unusual } of data.projects) {
    // Each currency's amounts apart, and only those with money in them (the project's own always).
    type Row = (typeof s)[number];
    const each = (say: (r: Row, m: (minor: number) => string) => string, has: (r: Row) => boolean) => {
      const rows = s.filter(has);
      const none = `${money(0, main.digits, main.currency)}`;
      return rows.length ? rows.map((r) => say(r, (minor) => money(minor, r.digits, r.currency))).join('; ') : none;
    };
    const ways = (under: 'new_under' | 'open_under', over: 'new_over' | 'open_over') => each(
      (r, m) => [r[under] ? `${m(r[under])} not billed` : '', r[over] ? `${m(r[over])} over-billed` : ''].filter(Boolean).join(', '), (r) => r[under] !== 0 || r[over] !== 0);
    const lines = [
      `- New confirmed issues this week: ${s.reduce((n, r) => n + r.new_n, 0)} (${ways('new_under', 'new_over')})`,
      `- Still open, confirmed: ${ways('open_under', 'open_over')}`,
      `- Recovered this week: ${each((r, m) => m(r.recovered), (r) => r.recovered !== 0)}`,
      ...(unusual ? [`- Unusual usage: ${unusual} customer${unusual === 1 ? '' : 's'} changed sharply`] : []),
    ];
    blocks.push(`${p.name}\n\n${lines.join('\n')}`);
    if (deadlines.length) {
      // (Postgres gives a bigint as text, and "0" is true.)
      const worth = (d: (typeof deadlines)[number]): string => {
        const n = exactMinor(d.amount_minor ?? 0);
        if (n === 0) return tiny(d) ? ` (${tinyWords(d.digits, d.currency)})` : '';
        return ` (${money(Math.abs(n), d.digits, d.currency)}${n > 0 ? ' not billed' : ' over-billed'}${d.confidence === 'confirmed' ? '' : d.confidence === 'potential' ? ', potential' : ', to investigate'})`;
      };
      blocks.push(`Act this week:\n\n${deadlines.map((d) => `- ${new Date(d.recovery_deadline).toISOString().slice(0, 10)}: ${d.customer_name ? `${d.customer_name} (${d.customer})` : d.customer}, ${d.recovery_action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}${worth(d)}`).join('\n')}`);
    }
  }
  const first = data.projects[0]!.p;
  const notice = { subject: `Kirbege weekly: ${org.name}`, text: blocks.join('\n\n'), url: `${baseUrl}/o/${org.id}/p/${first.slug}` };
  const footer = 'The weekly digest is on for you in this organization. Turn it off in Settings → Alerts.';
  for (const r of data.recipients) {
    try {
      await mailer.send({ to: r.email, subject: notice.subject, text: `${notice.text}\n\n${notice.url}\n\n${footer}`, html: noticeHtml(notice, footer) });
      sent++;
    } catch (err) {
      log.error('digest email failed', { org: org.id, error: errorText(err) });
    }
  }
  return sent;
}
