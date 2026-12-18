/** The alerts the hub sends, built as notices for the Notifier (email and Slack). */
import { PROVIDER_NAMES as PROVIDER } from '@kirbege/core';
import type { Db } from './db.js';
import { uuid } from './crypto.js';
import { money } from './money.js';
import type { AlertConfidence, AlertSink, AlertWeight, Notifier } from './notify.js';
import { audit } from './orgs.js';
import { redactSecrets } from './log.js';
import type { IngestResult } from './reports.js';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const abs = (n: number | null) => BigInt(n === null ? 0 : Math.abs(n));
/** The largest single amount and the most certain confidence: what a rule's thresholds compare with. */
function weightOf(items: { amountMinor: number | null; confidence: string }[], digits: number): AlertWeight {
  const best = (['confirmed', 'potential', 'investigate'] as AlertConfidence[]).find((c) => items.some((i) => i.confidence === c)) ?? 'investigate';
  // biome-ignore lint/complexity/useMathMinMax: these are bigints, which Math.max does not take
  return { amountMinor: items.reduce((m, i) => (abs(i.amountMinor) > m ? abs(i.amountMinor) : m), 0n), digits, confidence: best };
}

/** New confirmed discrepancies in an upload. */
export async function alertNewConfirmed(
  notifier: AlertSink,
  ctx: { orgId: string; projectName: string; url: string; currency: string; digits: number; projectBase?: string },
  result: IngestResult,
): Promise<boolean> {
  if (result.duplicate || result.newConfirmed.length === 0) return false;
  // One-click links for the largest few: acknowledge, or take it on.
  const top = [...result.newConfirmed].sort((a, b) => Math.abs(b.impactMinor ?? 0) - Math.abs(a.impactMinor ?? 0)).slice(0, 3);
  const actions = ctx.projectBase ? top.flatMap((d) => [
    { label: `Acknowledge: ${d.customer}, ${d.title}`.slice(0, 140), url: `${ctx.projectBase}/discrepancies/${d.id}?do=acknowledge` },
    { label: `Assign to me: ${d.customer}`.slice(0, 140), url: `${ctx.projectBase}/discrepancies/${d.id}?do=assign-me` },
  ]) : [];
  const n = result.newConfirmed.length;
  const under = result.newConfirmed.reduce((s, d) => s + BigInt(d.impactMinor !== null && d.impactMinor > 0 ? d.impactMinor : 0), 0n);
  const over = result.newConfirmed.reduce((s, d) => s + BigInt(d.impactMinor !== null && d.impactMinor < 0 ? -d.impactMinor : 0), 0n);
  const lines = result.newConfirmed.slice(0, 20).map((d) => `- ${d.customer}: ${d.title}${d.impactMinor === null ? '' : ` (${d.impactMinor > 0 ? '+' : ''}${money(d.impactMinor, ctx.digits, ctx.currency)})`}`);
  await notifier.send(ctx.orgId, {
    subject: `${plural(n, 'new confirmed billing issue', 'new confirmed billing issues')} in ${ctx.projectName}`,
    text: [
      `Kirbege found ${plural(n, 'new confirmed billing issue', 'new confirmed billing issues')} in ${ctx.projectName}.`,
      '',
      `Not billed: ${money(under, ctx.digits, ctx.currency)}. Over-billed: ${money(over, ctx.digits, ctx.currency)}.`,
      '',
      ...lines,
      ...(n > 20 ? [`...and ${n - 20} more.`] : []),
    ].join('\n'),
    url: ctx.url,
    ...(actions.length ? { actions } : {}),
    weight: weightOf(result.newConfirmed.map((d) => ({ amountMinor: d.impactMinor, confidence: 'confirmed' })), ctx.digits),
  });
  return true;
}

/** Fixes that did not take: findings marked resolved (usage corrected) that the provider still bills wrongly. */
export async function alertReopened(
  notifier: AlertSink,
  ctx: { orgId: string; projectName: string; url: string; currency: string; digits: number },
  result: IngestResult,
): Promise<boolean> {
  if (result.duplicate || result.reopened.length === 0) return false;
  const n = result.reopened.length;
  await notifier.send(ctx.orgId, {
    subject: `${plural(n, 'billing fix', 'billing fixes')} did not take in ${ctx.projectName}`,
    text: [
      `${plural(n, 'issue was', 'issues were')} marked resolved by correcting the usage, but the provider still counts another amount than the records hold. ${n === 1 ? 'It is' : 'They are'} open again.`,
      '',
      ...result.reopened.slice(0, 20).map((d) => `- ${d.customer}${d.impactMinor === null ? '' : ` (${money(Math.abs(d.impactMinor), ctx.digits, ctx.currency)}${d.impactMinor === 0 ? '' : d.impactMinor > 0 ? ' not billed' : ' over-billed'}${d.confidence === 'confirmed' ? '' : d.confidence === 'potential' ? ', potential' : ', to investigate'})`}: ${d.reason}`),
      ...(n > 20 ? [`...and ${n - 20} more.`] : []),
    ].join('\n'),
    url: ctx.url,
    weight: weightOf(result.reopened.map((d) => ({ amountMinor: d.impactMinor, confidence: d.confidence })), ctx.digits),
  });
  return true;
}

const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/** Findings that can still be fixed the normal way, before the provider closes the period's invoice. */
export async function alertClosing(
  notifier: AlertSink,
  ctx: { orgId: string; projectName: string; url: string; currency: string; digits: number },
  result: IngestResult,
): Promise<boolean> {
  const c = result.closing;
  if (result.duplicate || !c || c.fixable.length === 0) return false;
  const n = c.fixable.length;
  const P = PROVIDER[c.provider ?? ''] ?? 'the provider';
  const under = c.fixable.reduce((s, f) => s + BigInt(f.confidence === 'confirmed' && f.amountMinor !== null && f.amountMinor > 0 ? f.amountMinor : 0), 0n);
  const over = c.fixable.reduce((s, f) => s + BigInt(f.confidence === 'confirmed' && f.amountMinor !== null && f.amountMinor < 0 ? -f.amountMinor : 0), 0n);
  const worth = [under > 0n ? `${money(under, ctx.digits, ctx.currency)} not billed` : '', over > 0n ? `${money(over, ctx.digits, ctx.currency)} over-billed` : ''].filter(Boolean).join(' and ');
  await notifier.send(ctx.orgId, {
    subject: `Fix before ${utc(c.closesAt)}: ${plural(n, 'billing issue', 'billing issues')} in ${ctx.projectName}`,
    text: [
      `${P} closes this period's invoice at ${utc(c.closesAt)}. Until then, ${n === 1 ? 'this issue' : `these ${n} issues`} can be fixed the normal way${worth ? ` (${worth}, confirmed)` : ''}; after it, only by hand.`,
      '',
      ...c.fixable.slice(0, 20).map((f) => `- by ${utc(f.deadline)}: ${f.customer}, ${f.action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}${!f.amountMinor ? '' : ` (${f.amountMinor > 0 ? '' : '-'}${money(Math.abs(f.amountMinor), ctx.digits, ctx.currency)}${f.confidence === 'potential' ? ', potential' : ''})`}`),
      ...(n > 20 ? [`...and ${n - 20} more.`] : []),
      '',
      'The CLI\'s --corrections <dir> writes these as files to send. Kirbege sends nothing itself.',
    ].join('\n'),
    url: ctx.url,
    weight: weightOf(c.fixable, ctx.digits),
  });
  return true;
}

/** Customers whose recorded usage changed sharply from the previous period. */
export async function alertAnomalies(notifier: AlertSink, ctx: { orgId: string; projectName: string; url: string; period: { start: string; end: string } }, anomalies: { customer: string; kind: string; previous: string; current: string; changePct: number | null }[]): Promise<boolean> {
  if (anomalies.length === 0) return false;
  const what = { stopped: 'stopped', dropped: 'fell', spiked: 'jumped' } as Record<string, string>;
  const recorded = anomalies.filter((a) => !a.kind.startsWith('submitted_'));
  const submitted = anomalies.filter((a) => a.kind.startsWith('submitted_'));
  const line = (a: typeof anomalies[number]) => `- ${a.customer}: ${what[a.kind.replace('submitted_', '')] ?? a.kind}${a.changePct === null || a.kind.endsWith('stopped') ? '' : ` by ${Math.abs(a.changePct)}%`} (${a.previous} → ${a.current})`;
  const span = `${ctx.period.start.slice(0, 10)} to ${ctx.period.end.slice(0, 10)}`;
  await notifier.send(ctx.orgId, {
    subject: submitted.length
      ? `Usage stopped reaching the provider in ${ctx.projectName}: ${plural(submitted.length, 'customer', 'customers')}`
      : `Unusual usage in ${ctx.projectName}: ${plural(anomalies.length, 'customer', 'customers')}`,
    text: [
      ...(submitted.length ? [
        `Usage that reached the provider for ${span} fell sharply from the previous period, while your own records did not:`,
        '',
        ...submitted.slice(0, 20).map(line),
        ...(submitted.length > 20 ? [`...and ${submitted.length - 20} more.`] : []),
        '',
        'That is the signature of a broken integration: a reporter that stopped, a queue that is stuck, a key that was rotated. Check the issues for this period.',
        ...(recorded.length ? [''] : []),
      ] : []),
      ...(recorded.length ? [
        `Recorded usage for ${span} changed sharply from the previous period:`,
        '',
        ...recorded.slice(0, 20).map(line),
        ...(recorded.length > 20 ? [`...and ${recorded.length - 20} more.`] : []),
        '',
        'A real change in how customers use the product, or usage that is no longer recorded (or recorded twice). Your records and the provider can agree while both are wrong, so the reconciliation alone cannot tell.',
      ] : []),
    ].join('\n'),
    url: ctx.url,
  });
  return true;
}

/** Failures are announced at most once an hour per project, so a crash loop does not flood anyone. */
export const FAILURE_ALERT_GAP_MS = 3_600_000;

/** Records a run that failed before uploading, and alerts unless one went out in the last hour. */
export async function recordFailure(
  db: Db, notifier: Notifier,
  auth: { orgId: string; projectId: string; tokenId: string },
  failure: { message: string; period?: { start: string; end: string }; cliVersion?: string },
  baseUrl: string, now: Date,
): Promise<{ id: string; alerted: boolean }> {
  const id = uuid();
  const { project, alert } = await db.tenant(auth.orgId, async (tx) => {
    await tx.query('insert into run_failures (id, org_id, project_id, period_start, period_end, message, cli_version, reported_at) values ($1,$2,$3,$4,$5,$6,$7,$8)', [
      id, auth.orgId, auth.projectId, failure.period?.start ?? null, failure.period?.end ?? null, redactSecrets(failure.message).slice(0, 1000), failure.cliVersion?.slice(0, 40) ?? null, now,
    ]);
    const [p] = await tx.query<{ name: string; slug: string; failure_alerted_at: Date | null }>(
      'update projects set last_failure_at = $2 where id = $1 returning name, slug, failure_alerted_at', [auth.projectId, now],
    );
    const due = !p!.failure_alerted_at || now.getTime() - new Date(p!.failure_alerted_at).getTime() >= FAILURE_ALERT_GAP_MS;
    if (due) await tx.query('update projects set failure_alerted_at = $2 where id = $1', [auth.projectId, now]);
    await audit(tx, auth.orgId, { type: 'token', id: auth.tokenId }, 'run.failed', id);
    return { project: p!, alert: due };
  });
  if (alert) {
    await notifier.send(auth.orgId, {
      subject: `Reconciliation failed in ${project.name}`,
      text: [
        `A kirbege assure run for ${project.name} failed before it could upload a report${failure.period ? ` (period ${failure.period.start} to ${failure.period.end})` : ''}.`,
        '',
        redactSecrets(failure.message).slice(0, 500),
        '',
        'Until it runs again, new issues in this project are not being detected.',
      ].join('\n'),
      url: `${baseUrl}/o/${auth.orgId}/p/${project.slug}/runs`,
    });
  }
  return { id, alerted: alert };
}

/**
 * Projects that expect an upload every N hours and have not had one for longer: one alert per gap. Runs on a
 * timer in the server process; a system query, because it looks across organizations.
 */
export async function checkMissedRuns(db: Db, notifier: Notifier, baseUrl: string, now: Date): Promise<number> {
  const due = await db.system((tx) => tx.query<{ id: string; org_id: string; name: string; slug: string; expected_every_hours: number; last: Date }>(
    `update projects set missed_alerted_at = $1
     where expected_every_hours is not null
       and greatest(coalesce(last_upload_at, created_at), coalesce(schedule_set_at, created_at)) < $1::timestamptz - make_interval(hours => expected_every_hours)
       and (missed_alerted_at is null or missed_alerted_at < greatest(coalesce(last_upload_at, created_at), coalesce(schedule_set_at, created_at)))
     returning id, org_id, name, slug, expected_every_hours, greatest(coalesce(last_upload_at, created_at), coalesce(schedule_set_at, created_at)) as last`,
    [now],
  ));
  for (const p of due) {
    const hours = Math.floor((now.getTime() - new Date(p.last).getTime()) / 3_600_000);
    await db.tenant(p.org_id, (tx) => audit(tx, p.org_id, { type: 'system' }, 'run.missing', p.id, { hours }));
    await notifier.send(p.org_id, {
      subject: `No reconciliation for ${p.name} in ${hours} hours`,
      text: [
        `${p.name} expects a report every ${plural(p.expected_every_hours, 'hour', 'hours')}, and none has arrived for ${hours} hours.`,
        '',
        'Check that the scheduled job still runs and that its KIRBEGE_HUB_TOKEN is valid (or, without a stored token, that the repository is still trusted in Settings → API access). Until it runs, new issues are not being detected.',
      ].join('\n'),
      url: `${baseUrl}/o/${p.org_id}/p/${p.slug}/runs`,
    });
  }
  return due.length;
}

/**
 * Every alert a new report can raise (an upload, or a hosted scan): new confirmed, reopened, closing, unusual usage.
 * Given the alerts of the ingest's own transaction (`Notifier.within`), so they are stored with the run.
 */
export async function alertAfterIngest(
  notifier: AlertSink, baseUrl: string, orgId: string,
  project: { name: string; slug: string; currency: string; minor_unit_digits: number },
  result: IngestResult, period: { start: string; end: string },
): Promise<boolean> {
  const projectBase = `${baseUrl}/o/${orgId}/p/${project.slug}`;
  const common = { orgId, projectName: project.name, currency: project.currency, digits: project.minor_unit_digits };
  const alerted = await alertNewConfirmed(notifier, { ...common, url: `${projectBase}/discrepancies?active=1&confidence=confirmed`, projectBase }, result);
  await alertReopened(notifier, { ...common, url: `${projectBase}/discrepancies?active=1` }, result);
  await alertClosing(notifier, { ...common, url: `${projectBase}/discrepancies?active=1` }, result);
  await alertAnomalies(notifier, { orgId, projectName: project.name, url: `${projectBase}/runs/${result.runId}`, period }, result.anomalies);
  return alerted;
}
