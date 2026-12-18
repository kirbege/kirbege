/** The API for project tokens: uploads (write tokens only) and reads. */
import { type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { authenticateApiToken } from '../auth.js';
import { HubError, type Project } from '../orgs.js';
import { ingestReport, MAX_REPORT_BYTES, statusesForPeriod } from '../reports.js';
import { MAX_EVIDENCE_BYTES, parseEvidenceUpload, storeEvidence } from '../evidence.js';
import { drillRowVerdict, getDrill, listDrills, MAX_DRILL_BYTES, storeDrill, type DrillRow } from '../drills.js';
import { alertAfterIngest, recordFailure } from '../alerts.js';
import type { QueuedAlerts } from '../notify.js';
import { type DiscrepancyRow, type RunRow, causes, countedRecovered, getDiscrepancy, getRun, listDiscrepancies, listRuns, overview, exposure, workflowOf } from '../queries.js';
import { causeInfo } from '@kirbege/core';
import { causeTitle } from '../views/pages.js';
import { clientAddress, TooManyRequests, type HubContext, type Env } from './shared.js';
import { addMinor, exactMinor } from '@kirbege/core';
import { errorText } from '../log.js';

export function registerApiRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, notifier, filtersFrom, limiters } = h;
  // ---------------------------------------------------------------- API (project tokens)

  /**
   * The token's project, within its limits (ratelimit.ts): a client address that keeps sending wrong tokens gets
   * 429 for its wrong tokens for a while, and every call counts against the token's project, so more tokens for one
   * project are no way around its limit. Nothing about the token itself is kept.
   *
   * A valid token is let through even from such an address. Many clients can share one (an office, a CI provider, a
   * proxy the hub does not read through), so refusing every call from it would let one broken job, or anyone on
   * purpose, lock every other project out. Guessing gains nothing from this: a token is 43 random characters, and a
   * wrong one is refused either way.
   */
  const tokenAuth = async (c: Context<Env>) => {
    const address = `ip:${clientAddress(c, Boolean(cfg.trustProxy))}`;
    const header = c.req.header('Authorization') ?? '';
    const m = /^Bearer (\S+)$/.exec(header);
    const auth = m ? await authenticateApiToken(db, m[1]!, now()) : null;
    // 401: who is asking is not known (no token, a wrong or a revoked one). 403 is for a known token that may not do this.
    if (!auth) {
      // Refused hits count too: an address that keeps failing stays refused.
      const r = await limiters.apiAuthFailures.hit(address, now());
      if (!r.allowed) throw new TooManyRequests(r.retryAfterS, 'Too many requests with a missing or invalid API token from this address. Wait and try again.');
      throw new HubError('Missing or invalid API token (Authorization: Bearer kbk_...)', 401);
    }
    const r = await limiters.apiRead.hit(`project:${auth.projectId}`, now());
    if (!r.allowed) throw new TooManyRequests(r.retryAfterS, 'Too many API requests for this project. Wait and try again.');
    return auth;
  };
  /** Uploads need a token that may write; read-only tokens (dashboards, the MCP server) are refused. */
  const writeAuth = async (c: Context<Env>) => {
    const auth = await tokenAuth(c);
    if (auth.scope !== 'write') throw new HubError('This token is read-only: uploads need a token that can upload (Settings → API access)', 403);
    const r = await limiters.apiUpload.hit(`project:${auth.projectId}`, now());
    if (!r.allowed) throw new TooManyRequests(r.retryAfterS, 'Too many uploads for this project this hour. Wait and try again.');
    return auth;
  };

  app.get('/api/v1/health', (c) => c.json({ ok: true }));

  app.post('/api/v1/reports', bodyLimit({ maxSize: MAX_REPORT_BYTES, onError: (c) => c.json({ error: 'Report is larger than 10 MB' }, 413) }), async (c) => {
    const auth = await writeAuth(c);
    const body = await c.req.text();
    // The alerts are queued in the ingest's transaction and sent once it has committed: stored with the run, or not at all.
    const after = { slug: '', alerted: false, alerts: [] as QueuedAlerts[] };
    const result = await ingestReport(db, auth, body, {
      now: now(), ...(c.req.header('X-Kirbege-CLI') ? { cliVersion: c.req.header('X-Kirbege-CLI')! } : {}),
      within: async (tx, r) => {
        const project = (await tx.query<Project & { currency: string; minor_unit_digits: number }>(
          'select p.id, p.name, p.slug, r.currency, r.minor_unit_digits from projects p join runs r on r.project_id = p.id where p.id = $1 and r.id = $2', [auth.projectId, r.runId],
        ))[0]!;
        const alerts = notifier.within(tx, auth.orgId);
        after.slug = project.slug;
        after.alerted = await alertAfterIngest(alerts, cfg.baseUrl, auth.orgId, project, r, r.period);
        after.alerts.push(alerts);
      },
    });
    for (const alerts of after.alerts) await alerts.deliver();
    const { alerted } = after;
    const runUrl = `${cfg.baseUrl}/o/${auth.orgId}/p/${after.slug}/runs/${result.runId}`;
    log.info('report ingested', { id: c.get('requestId'), org: auth.orgId, run: result.runId, duplicate: result.duplicate, new: result.newIds.length, alerted });
    return c.json({ runId: result.runId, url: runUrl, duplicate: result.duplicate, new: result.newIds.length, newConfirmed: result.newConfirmed.length, reopened: result.reopened.length, noLongerDetected: result.noLongerDetected, unusualUsage: result.anomalies.length, awaitingApproval: result.awaitingApproval }, result.duplicate ? 200 : 201);
  });

  // An evidence pack for a run, sent only with --upload-evidence (it holds that customer's usage events).
  app.post('/api/v1/runs/:id/evidence', bodyLimit({ maxSize: MAX_EVIDENCE_BYTES + 64 * 1024, onError: (c) => c.json({ error: 'Evidence pack is larger than 8 MB' }, 413) }), async (c) => {
    const auth = await writeAuth(c);
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new HubError('Send JSON'); }
    const pack = parseEvidenceUpload(body);
    const r = await db.tenant(auth.orgId, (tx) => storeEvidence(tx, auth.orgId, auth.projectId, c.req.param('id'), { type: 'token', id: auth.tokenId }, pack));
    log.info('evidence stored', { id: c.get('requestId'), org: auth.orgId, run: c.req.param('id'), duplicate: r.duplicate });
    return c.json(r, r.duplicate ? 200 : 201);
  });

  // A drill's scorecard (`kirbege drill --upload`): verdicts and totals only; any other field sent is dropped.
  app.post('/api/v1/drills', bodyLimit({ maxSize: MAX_DRILL_BYTES, onError: (c) => c.json({ error: 'A drill scorecard is at most 256 KB' }, 413) }), async (c) => {
    const auth = await writeAuth(c);
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new HubError('Send JSON'); }
    const cli = c.req.header('X-Kirbege-CLI');
    const { r, project } = await db.tenant(auth.orgId, async (tx) => ({
      r: await storeDrill(tx, auth.orgId, auth.projectId, { type: 'token', id: auth.tokenId }, body, { now: now(), ...(cli ? { cliVersion: cli } : {}) }),
      project: (await tx.query<{ slug: string; name: string }>('select slug, name from projects where id = $1', [auth.projectId]))[0]!,
    }));
    const url = `${cfg.baseUrl}/o/${auth.orgId}/p/${project.slug}/drills/${r.id}`;
    // A scenario that came through before and no longer does: the team hears about it. A test result, said as one.
    let alerted = false;
    if (r.regressions.length) {
      try {
        await notifier.send(auth.orgId, {
          subject: `Usage reporting drill got worse in ${project.name}`,
          text: [
            `The latest drill of ${project.name}'s usage reporting${r.ref ? ` (${r.ref})` : ''} bills ${r.regressions.length === 1 ? 'a scenario' : `${r.regressions.length} scenarios`} differently from the drill before it:`,
            '',
            ...r.regressions.slice(0, 20).map((line) => `- ${line}`),
            '',
            'A drill tests your reporting code against a stand-in for the billing provider. This is a test result, not a finding about a real invoice.',
          ].join('\n'),
          url,
        });
        alerted = true;
      } catch (err) {
        log.warn('drill alert not sent', { id: c.get('requestId'), org: auth.orgId, error: errorText(err) });
      }
    }
    log.info('drill stored', { id: c.get('requestId'), org: auth.orgId, entry: r.id, duplicate: r.duplicate });
    return c.json({ id: r.id, url, duplicate: r.duplicate, regressions: r.regressions, alerted }, r.duplicate ? 200 : 201);
  });

  // A run that failed before it could upload: the CLI reports it so the team hears about it.
  app.post('/api/v1/failures', bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: 'too large' }, 413) }), async (c) => {
    const auth = await writeAuth(c);
    let body: { message?: unknown; start?: unknown; end?: unknown };
    try { body = await c.req.json(); } catch { throw new HubError('Body must be JSON'); }
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) throw new HubError('message is required');
    const period = typeof body.start === 'string' && typeof body.end === 'string' && !Number.isNaN(Date.parse(body.start)) && !Number.isNaN(Date.parse(body.end))
      ? { start: body.start, end: body.end } : undefined;
    const cli = c.req.header('X-Kirbege-CLI');
    const r = await recordFailure(db, notifier, auth, { message, ...(period ? { period } : {}), ...(cli ? { cliVersion: cli } : {}) }, cfg.baseUrl, now());
    log.info('run failure recorded', { id: c.get('requestId'), org: auth.orgId, alerted: r.alerted });
    return c.json({ id: r.id, alerted: r.alerted }, 201);
  });

  // Read API: a project token reads its own project's runs, findings and causes (and nothing else).
  const apiRun = (r: RunRow) => ({
    id: r.id, periodStart: new Date(r.period_start).toISOString(), periodEnd: new Date(r.period_end).toISOString(), plan: r.plan,
    currency: r.currency, minorUnitDigits: r.minor_unit_digits, generatedAt: new Date(r.generated_at).toISOString(),
    uploadedAt: new Date(r.uploaded_at).toISOString(), newFindings: r.new_count, summary: r.summary, sources: r.sources,
  });
  const apiFinding = (d: DiscrepancyRow) => ({
    id: d.id, periodStart: new Date(d.period_start).toISOString(), periodEnd: new Date(d.period_end).toISOString(),
    customer: d.customer, dimension: d.dimension, category: d.category, cause: d.cause, group: d.group_id, confidence: d.confidence,
    severity: d.severity, title: d.title, expected: d.expected, actual: d.actual, measure: d.measure, units: d.units,
    impactMinor: d.impact_minor === null ? null : exactMinor(d.impact_minor), currency: d.currency, minorUnitDigits: d.digits, direction: d.direction, method: d.method,
    evidence: d.evidence, firstDetectedAt: new Date(d.first_detected_at).toISOString(), lastSeenAt: new Date(d.last_seen_at).toISOString(),
    stillDetected: d.still_detected, status: d.status, workflow: workflowOf(d.status, d.resolution), note: d.status_note, resolution: d.resolution,
    recoveredMinor: d.recovered_minor === null ? null : exactMinor(d.recovered_minor),
    recoveredRef: d.recovered_ref ?? null,
    // What to add up: nothing where another finding carries the amount, or the provider's document is missing.
    countedRecoveredMinor: ((m) => (m === null ? null : exactMinor(m.toString())))(countedRecovered(d)),
    // The finding that carries this one's amount (the same invoice lines, found by a scan and a reconciliation): leave
    // this one out when adding amounts up. partCountedIn: that one carries part of this one's amount. countedMinor: what
    // to add up, impactMinor less what is counted there.
    countedIn: d.counted_in, partCountedIn: d.part_counted_in, countedMinor: d.amount_minor === null ? null : d.counted_in ? 0 : exactMinor(d.amount_minor),
    // A finding about the same invoice line that says the opposite: settle which is right before billing either.
    conflictsWith: d.conflicts_with,
    // A settling decision proposed and waiting for a second person; status and workflow are unchanged until then.
    awaitingApproval: d.pending ? workflowOf(d.pending.status, d.pending.resolution) : null,
    customerName: d.customer_name ?? null,
    recovery: d.recovery_text ? { action: d.recovery_action, text: d.recovery_text, deadline: d.recovery_deadline ? new Date(d.recovery_deadline).toISOString() : null } : null,
  });

  const apiDrill = (d: DrillRow) => ({
    id: d.id, generatedAt: new Date(d.generated_at).toISOString(), uploadedAt: new Date(d.uploaded_at).toISOString(),
    periodStart: new Date(d.period_start).toISOString(), periodEnd: new Date(d.period_end).toISOString(), provider: d.provider, commit: d.commit_sha, ref: d.ref_name,
    scenarios: d.scenarios, differing: d.differing, notRun: d.not_run, ledgerDiffers: d.ledger_differs, verdict: drillRowVerdict(d),
  });

  // Reporting drills: a project token reads its own project's scorecards.
  app.get('/api/v1/drills', async (c) => {
    const auth = await tokenAuth(c);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 500);
    const drills = await db.tenant(auth.orgId, (tx) => listDrills(tx, auth.projectId, limit));
    return c.json({ data: drills.map(apiDrill) });
  });

  app.get('/api/v1/drills/:id', async (c) => {
    const auth = await tokenAuth(c);
    const drill = await db.tenant(auth.orgId, (tx) => getDrill(tx, auth.projectId, c.req.param('id')));
    if (!drill) throw new HubError('No such drill', 404);
    return c.json({ ...apiDrill(drill), scorecard: drill.scorecard });
  });

  app.get('/api/v1/runs', async (c) => {
    const auth = await tokenAuth(c);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 500);
    const runs = await db.tenant(auth.orgId, (tx) => listRuns(tx, auth.projectId, limit));
    return c.json({ data: runs.map(apiRun) });
  });

  app.get('/api/v1/runs/:id', async (c) => {
    const auth = await tokenAuth(c);
    const run = await db.tenant(auth.orgId, (tx) => getRun(tx, auth.projectId, c.req.param('id')));
    if (!run) throw new HubError('No such run', 404);
    const full = run as RunRow & { warnings: string[]; not_checked: string[]; customers?: unknown };
    return c.json({ ...apiRun(run), warnings: full.warnings, notChecked: full.not_checked, customers: full.customers });
  });

  app.get('/api/v1/discrepancies', async (c) => {
    const auth = await tokenAuth(c);
    const f = filtersFrom(c);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 500) || 500, 1), 5000);
    const { rows, digits } = await db.tenant(auth.orgId, async (tx) => ({ rows: await listDiscrepancies(tx, auth.projectId, f, limit), digits: (await overview(tx, auth.projectId)).minorUnitDigits }));
    // minorUnitDigits: impactMinor and recoveredMinor are in minor units of the currency (2 for USD, 0 for JPY). Each
    // finding carries its own; the one beside the list is the project's currency's.
    return c.json({ data: rows.map(apiFinding), minorUnitDigits: digits });
  });

  // Revenue at risk, as the dashboard shows it: confirmed and potential kept apart, and each recovery path.
  app.get('/api/v1/discrepancies/:id', async (c) => {
    const auth = await tokenAuth(c);
    const found = await db.tenant(auth.orgId, async (tx) => ({ x: await getDiscrepancy(tx, auth.projectId, c.req.param('id')), }));
    if (!found.x) throw new HubError('No such discrepancy', 404);
    return c.json({ data: apiFinding(found.x.d), minorUnitDigits: found.x.d.digits });
  });

  app.get('/api/v1/exposure', async (c) => {
    const auth = await tokenAuth(c);
    const e = await db.tenant(auth.orgId, async (tx) => exposure(tx, auth.projectId, (await overview(tx, auth.projectId)).currency, now()));
    return c.json({ data: e });
  });

  app.get('/api/v1/causes', async (c) => {
    const auth = await tokenAuth(c);
    const rows = await db.tenant(auth.orgId, (tx) => causes(tx, auth.projectId, filtersFrom(c)));
    // One entry for each currency a cause has findings in: its amounts are in that currency alone.
    return c.json({ data: rows.flatMap((g) => g.amounts.map((a) => ({
      group: g.group_id, cause: g.cause, title: causeTitle(g), advice: causeInfo(g.cause).advice, findings: a.findings, customers: g.customers, currency: a.currency, minorUnitDigits: a.digits,
      confirmedMinor: addMinor(a.confirmed_under, -a.confirmed_over), potentialMinor: addMinor(a.potential_under, -a.potential_over), investigateMinor: a.investigate,
      confirmedUnderMinor: a.confirmed_under, confirmedOverMinor: a.confirmed_over, potentialUnderMinor: a.potential_under, potentialOverMinor: a.potential_over,
    }))) });
  });

  app.get('/api/v1/statuses', async (c) => {
    const auth = await tokenAuth(c);
    const start = c.req.query('start') ?? '';
    const end = c.req.query('end') ?? '';
    return c.json(await statusesForPeriod(db, auth, { start, end }));
  });

}
