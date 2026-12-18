/** The project pages: overview, findings and decisions, customers, evidence packs, runs, and connecting a project. */
import { type Context } from 'hono';
import { membershipsOf, ROLE_RANK } from '../auth.js';
import { createOrganization, createToken, HubError, listMembers, listProjects, redactComment } from '../orgs.js';
import { ingestReport } from '../reports.js';
import { reviewAnomaly } from '../anomalies.js';
import { evidenceFor, evidenceForPeriod, readEvidence } from '../evidence.js';
import { getDrill, listDrills, previousDrill } from '../drills.js';
import { type CustomerSort, assign, bulkSetStatus, customerDetail, removeSample, trend, causes, customers, discrepanciesCsv, chargesToBillCsv, creditedAlready, facets, getDiscrepancy, listComments, addComment, getRun, listDiscrepancies, listDiscrepanciesForExport, listRuns, overview, exposure, setStatus, approveDecision, rejectDecision, pendingCount } from '../queries.js';
import { parseMajorToMinor } from '../money.js';
import { sampleReport } from '../sample.js';
import { ANOMALY_COLUMNS, type AnomalyRow, type FailureRow, connectPage, isConnectProvider, customerPage, customersPage, evidencePage, discrepanciesPage, discrepancyPage, onboardingPage, homePage, reportsPage, runPage, runsPage, drillPage, drillsPage } from '../views/pages.js';
import { type HubContext, type Env, PAGE_SIZE } from './shared.js';
import { errorText } from '../log.js';
import { csvWithPreamble } from '../exports.js';
import { issueEvents, priorityIssues, recentActivity, sinceLastRun } from '../workspace.js';
import { closeSummary } from '../close.js';

export function registerDashboardRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, csrfFor, page, requireUser, projectAccess, materialityOf, filtersFrom, requireConfirmed } = h;

  app.get('/', async (c) => {
    const user = c.get('user');
    if (!user) return c.redirect('/login', 303);
    const memberships = await membershipsOf(db, user.userId);
    if (memberships.length === 0) return c.redirect('/onboarding', 303);
    const first = memberships[0]!;
    const projects = await db.tenant(first.orgId, (tx) => listProjects(tx), user.userId);
    return c.redirect(`/o/${first.orgId}/p/${projects[0]!.slug}`, 303);
  });

  // An organization's front door (single sign-on lands here): its first project, after its sign-in rules.
  app.get('/o/:org', async (c) => {
    const a = await h.orgAccess(c);
    const projects = await db.tenant(a.m.orgId, (tx) => listProjects(tx), a.user.userId);
    return c.redirect(`/o/${a.m.orgId}/p/${projects[0]!.slug}`, 303);
  });

  app.get('/onboarding', (c) => {
    requireUser(c);
    return page(c, { title: 'Set up' }, onboardingPage(csrfFor(c.get('session')!)));
  });

  app.post('/onboarding', async (c) => {
    const user = requireUser(c);
    const body = await c.req.parseBody();
    try {
      const { orgId, projectSlug } = await createOrganization(db, user.userId, String(body.org ?? ''), String(body.project ?? ''));
      return c.redirect(`/o/${orgId}/p/${projectSlug}`, 303);
    } catch (err) {
      // On the form, with the refusal's own status (a name that will not do is a 400; the limit on organizations a 403).
      if (err instanceof HubError) return page(c, { title: 'Set up' }, onboardingPage(csrfFor(c.get('session')!), err.message), err.status === 403 ? 403 : 400);
      throw err;
    }
  });

  app.get('/o/:org/p/:project', async (c) => {
    const a = await projectAccess(c);
    const at = now();
    const data = await db.tenant(a.m.orgId, async (tx) => {
      const ov = await overview(tx, a.project.id);
      // The latest period as the close page counts it, so the overview's share of invoiced is the close page's.
      const latest = ov.lastRun ? await closeSummary(tx, a.project.id, { start: ov.lastRun.period_start, end: ov.lastRun.period_end }, at, materialityOf(a.project)) : null;
      return {
        latestPeriod: latest ? { foundUnderMinor: latest.found.underMinor, invoicedMinor: latest.invoicedMinor, foundBp: latest.rates.foundBp } : null,
        since: ov.lastRun ? await sinceLastRun(tx, a.project.id, ov.lastRun) : null, trend: ov.lastRun ? await trend(tx, a.project.id) : [],
        o: ov, exposure: await exposure(tx, a.project.id, ov.currency, at), causes: await causes(tx, a.project.id), pending: await pendingCount(tx, a.project.id),
        priority: await priorityIssues(tx, a.project.id, at), activity: await recentActivity(tx, a.project.id),
        sample: (await tx.query('select 1 from runs where project_id = $1 and sample limit 1', [a.project.id])).length > 0,
        alertChannels: ((await tx.query<{ n: number }>('select count(*)::int as n from notification_channels'))[0]?.n) ?? 0,
        anomalies: await tx.query<AnomalyRow>(
          `select ${ANOMALY_COLUMNS} from usage_anomalies
           where project_id = $1 and period_end = (select max(period_end) from usage_anomalies where project_id = $1) order by customer limit 50`, [a.project.id]),
      };
    }, a.user.userId);
    return page(c, a.ctx('Overview', 'overview'), homePage(a.base, {
      ...data, health: a.health, counts: a.counts, csrf: csrfFor(c.get('session')!), now: at,
      canUpload: ROLE_RANK[a.m.role] >= ROLE_RANK.admin, canReview: ROLE_RANK[a.m.role] >= ROLE_RANK.member,
      materiality: materialityOf(a.project), settingsHref: `/o/${a.m.orgId}/settings/alerts`,
    }));
  });

  app.get('/o/:org/p/:project/reports', async (c) => {
    const a = await projectAccess(c);
    const at = now();
    const x = await db.tenant(a.m.orgId, async (tx) => {
      const o = await overview(tx, a.project.id);
      return { o, exposure: await exposure(tx, a.project.id, o.currency, at), trend: await trend(tx, a.project.id), runs: await listRuns(tx, a.project.id, 10) };
    }, a.user.userId);
    return page(c, a.ctx('Reports', 'reports'), reportsPage(a.base, x.o, { exposure: x.exposure, trend: x.trend, now: at, runs: x.runs, orgCoverageHref: `/o/${a.m.orgId}/coverage`, auditHref: ['owner', 'admin', 'auditor'].includes(a.m.role) ? `/o/${a.m.orgId}/audit` : null }));
  });

  // Sample data: the repository's example, so a new project shows causes, recovery advice and alerts at once.
  app.post('/o/:org/p/:project/sample', async (c) => {
    const a = await projectAccess(c, 'admin');
    await ingestReport(db, { orgId: a.m.orgId, projectId: a.project.id, actor: { type: 'user', id: a.user.userId } }, JSON.stringify(sampleReport(now())), { now: now(), sample: true });
    return c.redirect(a.base, 303);
  });

  app.post('/o/:org/p/:project/sample/remove', async (c) => {
    const a = await projectAccess(c, 'admin');
    await db.tenant(a.m.orgId, (tx) => removeSample(tx, a.m.orgId, a.project.id, a.user.userId), a.user.userId);
    return c.redirect(a.base, 303);
  });

  app.get('/o/:org/p/:project/customers/:customer', async (c) => {
    const a = await projectAccess(c);
    // As Hono gives it: decoded once already. Decoded a second time, an id with a percent sign ("50%off") was a 500.
    const customer = c.req.param('customer');
    const x = await db.tenant(a.m.orgId, (tx) => customerDetail(tx, a.project.id, customer), a.user.userId);
    if (x.periods.length === 0 && x.findings.length === 0) throw new HubError('No such customer in this project', 404);
    const evidence = await db.tenant(a.m.orgId, (tx) => evidenceFor(tx, a.project.id, customer), a.user.userId);
    return page(c, a.ctx(x.name ?? customer, 'customers', [{ href: `${a.base}/customers`, label: 'Customers' }, { label: x.name ?? customer }]), customerPage(a.base, customer, x, { materiality: materialityOf(a.project), showSmall: c.req.query('small') === '1', evidence }));
  });

  app.get('/o/:org/p/:project/discrepancies', async (c) => {
    const a = await projectAccess(c);
    const f = filtersFrom(c);
    const causesView = c.req.query('view') === 'causes';
    const pageNo = f.offset ? f.offset / PAGE_SIZE + 1 : 1;
    const { rows, fac, groups, pending } = await db.tenant(a.m.orgId, async (tx) => ({
      // One more than a page: whether there is a next page, without counting every row.
      rows: causesView ? [] : await listDiscrepancies(tx, a.project.id, f, PAGE_SIZE + 1), fac: await facets(tx, a.project.id),
      groups: await causes(tx, a.project.id, f), pending: await pendingCount(tx, a.project.id),
    }), a.user.userId);
    const query = new URL(c.req.url).search.slice(1);
    return page(c, a.ctx('Issues', 'discrepancies'), discrepanciesPage(a.base, rows.slice(0, PAGE_SIZE), f, fac, query, {
      // Causes group open findings; the waiting-for-approval view is a list of decisions, so it shows none.
      causes: f.pending ? [] : f.group ? groups.filter((g) => g.group_id === f.group) : groups, csrf: csrfFor(c.get('session')!), canEdit: ROLE_RANK[a.m.role] >= ROLE_RANK.member,
      materiality: materialityOf(a.project), showSmall: c.req.query('small') === '1',
      counts: { ...a.counts, pending }, now: now(), hasMore: rows.length > PAGE_SIZE, page: pageNo, causesView,
    }));
  });

  app.get('/o/:org/p/:project/discrepancies.csv', async (c) => {
    const a = await projectAccess(c);
    // Every match, whatever page the list was on.
    const { offset: _page, ...f } = filtersFrom(c);
    const csv = await db.tenant(a.m.orgId, async (tx) => discrepanciesCsv(await listDiscrepanciesForExport(tx, a.project.id, f, 50_000)), a.user.userId);
    const filters = Object.entries(f).filter(([, v]) => v !== undefined && v !== '' && v !== false).map(([k, v]) => `${k}=${String(v)}`);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="discrepancies-${a.project.slug}.csv"`);
    return c.body(csvWithPreamble(c, csv, { orgId: a.m.orgId, project: a.project, generatedAt: now(), scope: [
      `Filters: ${filters.length ? filters.join(', ') : 'none (every finding)'}`,
      'Confidence: confirmed = the records disagree; potential = depends on a provider rule (an estimate); investigate = unexplained, no amount claimed',
    ] }));
  });

  // Confirmed findings to bill or credit by hand, for finance (the period filter applies; the rest is fixed).
  app.get('/o/:org/p/:project/charges.csv', async (c) => {
    const a = await projectAccess(c);
    const f = filtersFrom(c);
    const { csv, creditsLeftOut: left, waiting, partDecided, contradicted } = await db.tenant(a.m.orgId, async (tx) => chargesToBillCsv(
      await listDiscrepanciesForExport(tx, a.project.id, { confidence: 'confirmed', active: true, ...(f.period ? { period: f.period } : {}) }, 50_000),
      await creditedAlready(tx, a.project.id),
    ), a.user.userId);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="charges-${a.project.slug}.csv"`);
    return c.body(csvWithPreamble(c, csv, { orgId: a.m.orgId, project: a.project, generatedAt: now(), scope: [
      `Open, confirmed findings still detected${f.period ? `, period ${String(f.period)}` : ''}; potential and unexplained differences are left out`,
      'A proposed charge or credit, not an invoice: check each against the customer\'s contract before billing or crediting anyone',
      ...(waiting.length ? [`Left out for ${waiting.length} customer${waiting.length === 1 ? '' : 's'} (${waiting.slice(0, 20).join(', ')}${waiting.length > 20 ? ', ...' : ''}): a decision on the issue is waiting for a second approval, so it may be billed or credited already. Approve or reject it first`] : []),
      ...(left.length ? [`Credits left out for ${left.length} customer${left.length === 1 ? '' : 's'} (${left.slice(0, 20).join(', ')}${left.length > 20 ? ', ...' : ''}): credit notes were already issued on their invoices. Decide the credit note issue first; what it does not cover is then listed here`] : []),
      ...(partDecided.length ? [`Left out for ${partDecided.length} customer${partDecided.length === 1 ? '' : 's'} (${partDecided.slice(0, 20).join(', ')}${partDecided.length > 20 ? ', ...' : ''}): part of the amount was already decided on another issue about the same invoice lines. Open the issue, and bill or credit only what is left`] : []),
      ...(contradicted.length ? [`Left out for ${contradicted.length} customer${contradicted.length === 1 ? '' : 's'} (${contradicted.slice(0, 20).join(', ')}${contradicted.length > 20 ? ', ...' : ''}): another issue about the same invoice line says the opposite. Find out which count is right first`] : []),
    ] }));
  });

  // Evidence packs: a page, and the two files as stored. Every read is audited.
  app.get('/o/:org/p/:project/evidence/:id', async (c) => {
    const a = await projectAccess(c);
    const e = await db.tenant(a.m.orgId, (tx) => readEvidence(tx, a.m.orgId, a.project.id, c.req.param('id'), { type: 'user', id: a.user.userId }, 'page'), a.user.userId);
    return page(c, a.ctx('Evidence pack', 'customers', [{ href: `${a.base}/customers`, label: 'Customers' }, { href: `${a.base}/customers/${encodeURIComponent(e.customer)}`, label: e.customer }, { label: 'Evidence pack' }]), evidencePage(a.base, e));
  });

  app.get('/o/:org/p/:project/evidence/:id/:file{pack\\.md|events\\.csv}', async (c) => {
    const a = await projectAccess(c);
    const csv = c.req.param('file') === 'events.csv';
    const e = await db.tenant(a.m.orgId, (tx) => readEvidence(tx, a.m.orgId, a.project.id, c.req.param('id'), { type: 'user', id: a.user.userId }, csv ? 'csv' : 'markdown'), a.user.userId);
    const name = `${e.customer.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)}-${new Date(e.period_start).toISOString().slice(0, 10)}`;
    c.header('Content-Type', csv ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${name}${csv ? '-events.csv' : '.md'}"`);
    return c.body(csv ? e.events_csv : e.markdown);
  });

  app.get('/o/:org/p/:project/discrepancies/:id', async (c) => {
    const a = await projectAccess(c);
    const found = await db.tenant(a.m.orgId, async (tx) => ({ x: await getDiscrepancy(tx, a.project.id, c.req.param('id')), comments: await listComments(tx, a.project.id, c.req.param('id')), members: await listMembers(tx),
      requireSecond: (await tx.query<{ r: boolean }>('select require_second_approval as r from organizations'))[0]?.r ?? false }), a.user.userId);
    const pack = found.x ? await db.tenant(a.m.orgId, (tx) => evidenceForPeriod(tx, a.project.id, found.x!.d.customer, found.x!.d.count_start ?? found.x!.d.period_start, found.x!.d.count_end ?? found.x!.d.period_end), a.user.userId) : null;
    if (!found.x) throw new HubError('No such issue', 404);
    const events = await db.tenant(a.m.orgId, (tx) => issueEvents(tx, found.x!.d.id), a.user.userId);
    const d = found.x.d;
    const trail = [{ href: `${a.base}/discrepancies?active=1`, label: 'Issues' }, { href: `${a.base}/customers/${encodeURIComponent(d.customer)}`, label: d.customer_name ?? d.customer }, { label: d.title }];
    return page(c, a.ctx(d.title, 'discrepancies', trail), discrepancyPage(a.base, found.x.d, found.x.history, found.x.sameLines, found.x.d.digits, csrfFor(c.get('session')!), ROLE_RANK[a.m.role] >= ROLE_RANK.member,
      found.members.filter((m) => m.role !== 'viewer' && m.role !== 'auditor').map((m) => ({ id: m.user_id, email: m.email })), found.comments,
      // From an alert's link: one click to confirm, never a change on GET.
      { action: c.req.query('do') === 'acknowledge' || c.req.query('do') === 'assign-me' ? c.req.query('do') as 'acknowledge' | 'assign-me' : null, userId: a.user.userId, canRedact: ROLE_RANK[a.m.role] >= ROLE_RANK.admin, requireSecond: found.requireSecond, ...(pack ? { evidenceId: pack.id } : {}), now: now(), events, pageUrl: `${cfg.baseUrl}${a.base}/discrepancies/${d.id}` }));
  });

  app.post('/o/:org/p/:project/discrepancies/:id/comments', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const id = c.req.param('id');
    const followers = await db.tenant(a.m.orgId, (tx) => addComment(tx, a.m.orgId, a.project.id, a.user.userId, id, String(body.body ?? '')), a.user.userId);
    const url = `${cfg.baseUrl}${a.base}/discrepancies/${id}`;
    // Followers hear that there is a new comment and where; the comment itself stays in the hub.
    for (const to of followers) {
      await cfg.mailer.send({ to, subject: `${a.user.email} commented on a billing issue in ${a.project.name}`, text: `${a.user.email} added a comment to an issue you follow in ${a.project.name}:\n\n${url}` })
        .catch((err: Error) => log.error('comment email failed', { error: errorText(err) }));
    }
    return c.redirect(`${a.base}/discrepancies/${id}#comments`, 303);
  });

  // An admin takes a comment's text out (personal information included by mistake). The comment stays, marked.
  app.post('/o/:org/p/:project/discrepancies/:id/comments/:comment/redact', async (c) => {
    const a = await projectAccess(c, 'admin');
    await redactComment(db, a.m.orgId, a.user.userId, a.project.id, c.req.param('id'), c.req.param('comment'));
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}#comments`, 303);
  });

  app.post('/o/:org/p/:project/discrepancies/:id/assign', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const target = String(body.assignee ?? '');
    const notify = await db.tenant(a.m.orgId, (tx) => assign(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), target ? target : null), a.user.userId);
    if (notify && notify !== a.user.email) {
      const url = `${cfg.baseUrl}${a.base}/discrepancies/${c.req.param('id')}`;
      await cfg.mailer.send({ to: notify, subject: `${a.user.email} assigned you a billing issue in ${a.project.name}`, text: `${a.user.email} asked you to look into an issue in ${a.project.name}:\n\n${url}` })
        .catch((err: Error) => log.error('assignment email failed', { error: errorText(err) }));
    }
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  app.post('/o/:org/p/:project/discrepancies/:id/status', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    await db.tenant(a.m.orgId, async (tx) => {
      // Typed in the finding's own currency.
      const digits = (await getDiscrepancy(tx, a.project.id, c.req.param('id')))?.d.digits ?? 2;
      const raw = String(body.recovered ?? '').trim();
      const recovered = raw === '' ? undefined : parseMajorToMinor(raw, digits);
      if (recovered === null) throw new HubError(`Enter the amount recovered as a number like 1234.50: a point for the decimals, at most ${digits} of them`);
      await setStatus(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), {
        status: String(body.status ?? ''), note: String(body.note ?? ''),
        ...(body.resolution ? { resolution: String(body.resolution) } : {}),
        ...(recovered !== undefined ? { recovered } : {}),
        ...(body.reference ? { reference: String(body.reference) } : {}),
      });
    }, a.user.userId);
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  // Second approval of a decision on a finding: a different member approves (or rejects); the proposer may withdraw.
  app.post('/o/:org/p/:project/discrepancies/:id/approve', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    await db.tenant(a.m.orgId, (tx) => approveDecision(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), String(body.note ?? '')), a.user.userId);
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  app.post('/o/:org/p/:project/discrepancies/:id/reject', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    await db.tenant(a.m.orgId, (tx) => rejectDecision(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), String(body.note ?? '')), a.user.userId);
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  // One decision for a whole cause, or for the findings ticked in the list.
  app.post('/o/:org/p/:project/discrepancies/bulk', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody({ all: true });
    const ids = ([] as unknown[]).concat(body.id ?? []).map(String);
    const group = typeof body.group === 'string' && /^grp_[0-9a-f]{16}$/.test(body.group) ? body.group : undefined;
    const n = await db.tenant(a.m.orgId, (tx) => bulkSetStatus(tx, a.m.orgId, a.project.id, a.user.userId, { ...(group ? { group } : {}), ...(ids.length ? { ids } : {}) }, {
      status: String(body.status ?? ''), note: String(body.note ?? ''), ...(body.resolution ? { resolution: String(body.resolution) } : {}),
      ...(typeof body.reference === 'string' && body.reference ? { reference: body.reference } : {}),
    }), a.user.userId);
    log.info('bulk status change', { id: c.get('requestId'), applied: n.applied, proposed: n.proposed });
    return c.redirect(`${a.base}/discrepancies?active=1`, 303);
  });

  const renderConnect = async (c: Context<Env>, token?: string, providerChoice?: string) => {
    const a = await projectAccess(c);
    const chosen = providerChoice ?? c.req.query('provider');
    const provider = isConnectProvider(chosen) ? chosen : 'stripe';
    const failures = await db.tenant(a.m.orgId, (tx) => tx.query<{ reported_at: Date; message: string; cli_version: string | null }>(
      'select reported_at, message, cli_version from run_failures where project_id = $1 order by reported_at desc limit 10', [a.project.id]), a.user.userId);
    return page(c, a.ctx('Integrations', 'connect'), connectPage({
      base: a.base, baseUrl: cfg.baseUrl, projectName: a.project.name, canCreateToken: ROLE_RANK[a.m.role] >= ROLE_RANK.admin,
      csrf: csrfFor(c.get('session')!), settingsUrl: `/o/${a.m.orgId}/settings`, ...(token ? { token } : {}), health: a.health, failures, now: now(), provider,
    }));
  };

  app.get('/o/:org/p/:project/connect', (c) => renderConnect(c));

  app.post('/o/:org/p/:project/connect/token', async (c) => {
    const a = await projectAccess(c, 'admin');
    requireConfirmed(c, `${a.base}/connect`);
    const body = await c.req.parseBody();
    const secret = await createToken(db, a.m.orgId, a.user.userId, a.project.id, String(body.name ?? 'GitHub Actions'));
    return renderConnect(c, secret, String(body.provider ?? ''));
  });

  app.get('/o/:org/p/:project/customers', async (c) => {
    const a = await projectAccess(c);
    const sortParam = c.req.query('sort');
    const sort: CustomerSort | undefined = sortParam === 'customer' || sortParam === 'difference' || sortParam === 'exposure' ? sortParam : undefined;
    const dirParam = c.req.query('dir');
    const dir: 'asc' | 'desc' | undefined = dirParam === 'asc' || dirParam === 'desc' ? dirParam : undefined;
    const q = (c.req.query('q') ?? '').slice(0, 100) || undefined;
    const view = { ...(sort ? { sort } : {}), ...(dir ? { dir } : {}), ...(q ? { q } : {}) };
    const r = await db.tenant(a.m.orgId, (tx) => customers(tx, a.project.id, view), a.user.userId);
    return page(c, a.ctx('Customers', 'customers'), customersPage(a.base, r.run, r.rows, { ...view, others: r.others }));
  });

  app.get('/o/:org/p/:project/runs', async (c) => {
    const a = await projectAccess(c);
    const { runs, failures } = await db.tenant(a.m.orgId, async (tx) => ({
      runs: await listRuns(tx, a.project.id, 200),
      failures: await tx.query<FailureRow>('select id, reported_at, period_start, period_end, message, cli_version from run_failures where project_id = $1 order by reported_at desc limit 50', [a.project.id]),
    }), a.user.userId);
    return page(c, a.ctx('Reconciliations', 'runs'), runsPage(a.base, runs, failures));
  });

  app.get('/o/:org/p/:project/runs/:run', async (c) => {
    const a = await projectAccess(c);
    const { run, anomalies } = await db.tenant(a.m.orgId, async (tx) => {
      const run = await getRun(tx, a.project.id, c.req.param('run'));
      return { run, anomalies: run ? await tx.query<AnomalyRow>(`select ${ANOMALY_COLUMNS} from usage_anomalies where project_id = $1 and period_start = $2 and period_end = $3 order by customer`, [a.project.id, run.period_start, run.period_end]) : [] };
    }, a.user.userId);
    if (!run) throw new HubError('No such reconciliation', 404);
    return page(c, a.ctx('Reconciliation', 'runs', [{ href: `${a.base}/runs`, label: 'Reconciliations' }, { label: new Date(run.uploaded_at).toISOString().slice(0, 16).replace('T', ' ') }]), runPage(a.base, run, anomalies, ROLE_RANK[a.m.role] >= ROLE_RANK.member ? { csrf: csrfFor(c.get('session')!) } : undefined));
  });

  // Reporting drills: the scorecards `kirbege drill --upload` sent for this project. Read-only pages.
  app.get('/o/:org/p/:project/drills', async (c) => {
    const a = await projectAccess(c);
    const drills = await db.tenant(a.m.orgId, (tx) => listDrills(tx, a.project.id, 200), a.user.userId);
    return page(c, a.ctx('Reporting drills', 'runs', [{ href: `${a.base}/runs`, label: 'Reconciliations' }, { label: 'Reporting drills' }]), drillsPage(a.base, drills));
  });

  app.get('/o/:org/p/:project/drills/:drill', async (c) => {
    const a = await projectAccess(c);
    const { drill, before } = await db.tenant(a.m.orgId, async (tx) => {
      const drill = await getDrill(tx, a.project.id, c.req.param('drill'));
      return { drill, before: drill ? await previousDrill(tx, a.project.id, drill) : null };
    }, a.user.userId);
    if (!drill) throw new HubError('No such drill', 404);
    return page(c, a.ctx('Reporting drill', 'runs', [{ href: `${a.base}/drills`, label: 'Reporting drills' }, { label: new Date(drill.generated_at).toISOString().slice(0, 16).replace('T', ' ') }]), drillPage(a.base, drill, before));
  });

  // A person's review of one unusual-usage flag: a problem, or an expected change. Once, audited.
  app.post('/o/:org/p/:project/anomalies/review', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const review = String(body.review ?? '');
    if (review !== 'problem' && review !== 'expected') throw new HubError('Choose a problem or expected');
    const key = { customer: String(body.customer ?? ''), kind: String(body.kind ?? ''), periodStart: String(body.period_start ?? ''), periodEnd: String(body.period_end ?? '') };
    if (!key.customer || Number.isNaN(Date.parse(key.periodStart)) || Number.isNaN(Date.parse(key.periodEnd))) throw new HubError('Unknown unusual usage', 404);
    await db.tenant(a.m.orgId, (tx) => reviewAnomaly(tx, a.m.orgId, a.project.id, a.user.userId, key, review, String(body.note ?? ''), now()), a.user.userId);
    // Back to the page the review was made on (the overview or a run), never outside this project.
    const back = String(body.back ?? '');
    return c.redirect(/^runs\/[0-9a-f-]{36}$/.test(back) ? `${a.base}/${back}` : a.base, 303);
  });

}
