/**
 * The weekly digest, for finance: on Mondays after 08:00 UTC, one email per organization to members with the digest
 * on. Per project: new confirmed findings this week, what is still open, revenue recovered this week, deadlines in
 * the coming week, and unusual usage. Sent once per week (organizations.last_digest_at).
 */
import type { Db } from './db.js';
import { errorText, type Logger } from './log.js';
import type { Mailer } from './mail.js';
import { money } from './money.js';
import { noticeHtml } from './notify.js';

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
  const due = await db.system((tx) => tx.query<{ id: string; name: string }>(
    'update organizations set last_digest_at = $1 where last_digest_at is null or last_digest_at < $2 returning id, name', [now, weekStart],
  ));
  let sent = 0;
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const weekAhead = new Date(now.getTime() + 7 * 86_400_000);
  for (const org of due) {
    const data = await db.tenant(org.id, async (tx) => {
      const projects = await tx.query<{ id: string; name: string; slug: string; currency: string | null; digits: number | null }>(
        `select p.id, p.name, p.slug, r.currency, r.minor_unit_digits as digits from projects p
         left join lateral (select currency, minor_unit_digits from runs where project_id = p.id order by uploaded_at desc limit 1) r on true order by p.created_at`,
      );
      const out = [];
      for (const p of projects) {
        if (!p.currency) continue;
        const [s] = await tx.query<Record<string, string | number>>(
          `select
             count(*) filter (where confidence = 'confirmed' and first_detected_at >= $2)::int as new_n,
             coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and first_detected_at >= $2 and impact_minor > 0), 0)::bigint as new_minor,
             coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0 and status in ('open', 'acknowledged', 'investigating', 'correction_prepared') and still_detected), 0)::bigint as open_under,
             coalesce(-sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor < 0 and status in ('open', 'acknowledged', 'investigating', 'correction_prepared') and still_detected), 0)::bigint as open_over,
             coalesce(sum(recovered_minor) filter (where (resolution = 'usage_corrected' or (resolution = 'invoiced' and recovered_ref is not null)) and status_at >= $2), 0)::bigint as recovered
           from discrepancies where project_id = $1`, [p.id, weekAgo]);
        const deadlines = await tx.query<{ customer: string; customer_name: string | null; recovery_action: string; recovery_deadline: Date; impact_minor: string | number | null }>(
          `select customer, customer_name, recovery_action, recovery_deadline, impact_minor from discrepancies
           where project_id = $1 and status in ('open', 'acknowledged', 'investigating', 'correction_prepared') and still_detected and recovery_deadline between $2 and $3 order by recovery_deadline limit 5`, [p.id, now, weekAhead]);
        const [{ n: unusual }] = await tx.query<{ n: number }>('select count(*)::int as n from usage_anomalies where project_id = $1 and detected_at >= $2', [p.id, weekAgo]) as [{ n: number }];
        out.push({ p, s: s!, deadlines, unusual });
      }
      const recipients = await tx.query<{ email: string }>('select u.email from memberships m join users u on u.id = m.user_id where m.digest and (m.access_until is null or m.access_until > now())');
      return { projects: out, recipients };
    });
    if (data.projects.length === 0 || data.recipients.length === 0) continue;
    const blocks: string[] = [];
    for (const { p, s, deadlines, unusual } of data.projects) {
      const m = (minor: string | number | undefined) => money(minor ?? 0, p.digits ?? 2, p.currency);
      const lines = [
        `- New confirmed issues this week: ${s.new_n} (${m(s.new_minor)} not billed)`,
        `- Still open, confirmed: ${m(s.open_under)} not billed, ${m(s.open_over)} over-billed`,
        `- Recovered this week: ${m(s.recovered)}`,
        ...(unusual ? [`- Unusual usage: ${unusual} customer${unusual === 1 ? '' : 's'} changed sharply`] : []),
      ];
      blocks.push(`${p.name}\n\n${lines.join('\n')}`);
      if (deadlines.length) {
        blocks.push(`Act this week:\n\n${deadlines.map((d) => `- ${new Date(d.recovery_deadline).toISOString().slice(0, 10)}: ${d.customer_name ? `${d.customer_name} (${d.customer})` : d.customer}, ${d.recovery_action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}${d.impact_minor ? ` (${m(Math.abs(Number(d.impact_minor)))})` : ''}`).join('\n')}`);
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
  }
  return sent;
}
