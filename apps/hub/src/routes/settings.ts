/** Organization settings: projects, tokens, members, alerts, materiality, approvals, the audit log, hosted scans, export and deletion. */
import { CONFIDENCE_MEANING, DIAGNOSTIC_NOTICE } from '@kirbege/core';
import { type Context } from 'hono';
import { membershipsOf, normalizeEmail, ROLE_RANK, type Role } from '../auth.js';
import { addMember, addSlackChannel, audit, deleteOrganization, transferOwnership, listChannels, listProjectMonitoring, removeChannel, setExpectedInterval, createProject, createToken, HubError, listMembers, listProjects, listTokens, revokeToken, parseAccessUntil, setMateriality, setRetention, updateMember, checkAuditChain, parseAlertRule, setChannelRule, setMemberAlertRule } from '../orgs.js';
import { coverageByProject, COVERAGE_DAYS } from '../coverage.js';
import { disconnectStripe, finishStripeConnect, saveStripeKey, setScanSchedule, runHostedScan, startStripeConnect, takeStripeConnectState } from '../hosted-scan.js';
import { auditLog, auditLogAfter, applyMaterialityRule } from '../queries.js';
import { parseMajorToMinor } from '../money.js';
import { usageRevenueWatched } from '../usage-revenue.js';
import { AUDIT_CSV_HEADER, auditCsvRows, auditPage, coveragePage, errorPage, settingsPage, SETTINGS_SECTIONS, type SettingsSection } from '../views/pages.js';
import { orgSecuritySection } from '../views/account.js';
import { pendingPasskeys } from '../passkeys.js';
import { listCiRules } from './ci.js';
import { DEFAULT_CI_ISSUERS } from '../ci-identity.js';
import { type HubContext, type Env } from './shared.js';

export function registerSettingsRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, notifier, stripeApp, scanDeps, csrfFor, page, requireUser, orgAccess, requireConfirmed } = h;
  /** A page of Settings: each form's route returns to the page the form is on. */
  const at = (orgId: string, section: SettingsSection) => `/o/${orgId}/settings${SETTINGS_SECTIONS[section].path}`;
  /** Sensitive: the session confirmed who it is in the last 10 minutes (else /confirm, then back to that page of Settings). */
  const confirmed = (c: Context<Env>, orgId: string, section: SettingsSection) => requireConfirmed(c, at(orgId, section));
  // ---------------------------------------------------------------- settings

  const renderSettings = async (c: Context<Env>, section: SettingsSection, newToken?: string) => {
    const a = await orgAccess(c);
    const data = await db.tenant(a.m.orgId, async (tx) => ({
      org: (await tx.query<{ retention_days: number; plan: string; require_second_approval: boolean; sign_in_policy: 'any' | 'passkey' | 'sso'; session_max_hours: number | null; workos_org_id: string | null; sso_domains: string[]; sso_default_role: 'member' | 'viewer' | null; sso_addon: boolean }>(
        'select retention_days, plan, require_second_approval, sign_in_policy, session_max_hours, workos_org_id, sso_domains, sso_default_role, sso_addon from organizations'))[0]!,
      projects: await listProjects(tx), tokens: await listTokens(tx), members: await listMembers(tx), audit: await auditLog(tx, 100),
      channels: await listChannels(tx), monitoring: await listProjectMonitoring(tx), ciRules: await listCiRules(tx),
      usage: await usageRevenueWatched(tx, (await tx.query<{ plan: string }>('select plan from organizations'))[0]!.plan, now()),
    }), a.user.userId);
    // Members' passkeys are people's rows, not the organization's: read by membership (passkeys.ts), admins only.
    const pending = a.m.signInPolicy !== 'any' && (a.m.role === 'owner' || a.m.role === 'admin') ? await pendingPasskeys(db, a.m.orgId) : [];
    const first = data.projects[0]!;
    return page(c, { title: section === 'organization' ? 'Settings' : `Settings: ${SETTINGS_SECTIONS[section].label}`, nav: 'settings', org: { id: a.m.orgId, name: a.m.orgName, role: a.m.role }, project: first, projects: data.projects }, settingsPage({
      section, orgId: a.m.orgId, orgName: a.m.orgName, plan: data.org.plan, retentionDays: data.org.retention_days, role: a.m.role, csrf: csrfFor(c.get('session')!),
      projects: data.projects, tokens: data.tokens, members: data.members, ciRules: data.ciRules, ciAudience: new URL(cfg.baseUrl).origin, ciIssuers: cfg.ciIssuers ?? DEFAULT_CI_ISSUERS, audit: data.audit, meId: a.user.userId, ...(newToken ? { newToken } : {}), requireSecond: data.org.require_second_approval,
      security: orgSecuritySection({
        base: `/o/${a.m.orgId}/settings`, csrf: csrfFor(c.get('session')!), canEdit: a.m.role === 'owner' || a.m.role === 'admin', owner: a.m.role === 'owner',
        policy: data.org.sign_in_policy, sessionMaxHours: data.org.session_max_hours, ssoAvailable: h.ssoAvailable, ssoIncluded: h.ssoAllowed({ plan: data.org.plan, ssoAddon: data.org.sso_addon }), ssoUpsell: h.enterprise.ssoUpsell(data.org.plan), workosOrgId: data.org.workos_org_id,
        ssoDomains: data.org.sso_domains, ssoDefaultRole: data.org.sso_default_role, pendingPasskeys: pending,
      }),
      usage: data.usage, channels: data.channels, monitoring: data.monitoring, slackAvailable: Boolean(cfg.encryptionKey), hostedScan: Boolean(cfg.hostedScan && cfg.encryptionKey), stripeConnect: Boolean(cfg.hostedScan && cfg.encryptionKey && stripeApp),
      ...(c.req.query('stripe') === 'connected' ? { notice: 'Stripe is connected. Kirbege can read it, and only read it: run a scan now or set a schedule.' } : {}),
    }));
  };

  // One page per subject. Each is spelled out, so /settings/export and /settings/security/* keep their own routes.
  for (const section of Object.keys(SETTINGS_SECTIONS) as SettingsSection[]) app.get(`/o/:org/settings${SETTINGS_SECTIONS[section].path}`, (c) => renderSettings(c, section));

  app.post('/o/:org/settings/tokens', async (c) => {
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'access');
    const body = await c.req.parseBody();
    const secret = await createToken(db, a.m.orgId, a.user.userId, String(body.project ?? ''), String(body.name ?? ''), body.scope === 'read' ? 'read' : 'write');
    return renderSettings(c, 'access', secret);
  });

  app.post('/o/:org/settings/tokens/:id/revoke', async (c) => {
    const a = await orgAccess(c, 'admin');
    await revokeToken(db, a.m.orgId, a.user.userId, c.req.param('id'));
    return c.redirect(at(a.m.orgId, 'access'), 303);
  });

  app.post('/o/:org/settings/projects', async (c) => {
    const a = await orgAccess(c, 'admin');
    const body = await c.req.parseBody();
    const p = await createProject(db, a.m.orgId, a.user.userId, String(body.name ?? ''));
    return c.redirect(`/o/${a.m.orgId}/p/${p.slug}`, 303);
  });

  app.post('/o/:org/settings/members', async (c) => {
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'members');
    const body = await c.req.parseBody();
    const email = normalizeEmail(String(body.email ?? ''));
    if (!email) throw new HubError('Enter a valid email address');
    const role = String(body.role ?? 'member') as Role;
    if (!['admin', 'member', 'viewer', 'auditor'].includes(role)) throw new HubError('Unknown role');
    await addMember(db, a.m.orgId, a.user.userId, email, role, parseAccessUntil(String(body.access_until ?? ''), role, now()));
    await cfg.mailer.send({ to: email, subject: `You were added to ${a.m.orgName} on Kirbege`, text: `${a.user.email} added you to ${a.m.orgName} on Kirbege.\n\nSign in with this email address: ${cfg.baseUrl}/login` });
    return c.redirect(at(a.m.orgId, 'members'), 303);
  });

  app.post('/o/:org/settings/members/:user', async (c) => {
    const body = await c.req.parseBody();
    const self = c.get('user')?.userId === c.req.param('user');
    const onlyAlerts = (body.alerts !== undefined || body.digest !== undefined) && body.role === undefined && body.remove === undefined;
    // Anyone may switch their own alerts; everything else needs an admin.
    const a = await orgAccess(c, self && onlyAlerts ? 'viewer' : 'admin');
    if (!(self && onlyAlerts)) confirmed(c, a.m.orgId, 'members');
    const role = body.role === undefined ? undefined : String(body.role) as Role;
    if (role && !['admin', 'member', 'viewer', 'auditor'].includes(role)) throw new HubError('Unknown role');
    await updateMember(db, a.m.orgId, a.user.userId, c.req.param('user'), {
      ...(role ? { role, accessUntil: parseAccessUntil(String(body.access_until ?? ''), role, now()) } : {}), ...(body.remove === '1' ? { remove: true } : {}),
      ...(onlyAlerts && body.alerts !== undefined ? { alerts: body.alerts === 'on' } : {}),
      ...(onlyAlerts && body.digest !== undefined ? { digest: body.digest === 'on' } : {}),
    });
    return c.redirect(at(a.m.orgId, onlyAlerts ? 'alerts' : 'members'), 303);
  });

  // Ownership moves to another member (the owner becomes an admin): an owner's account can then be deleted, and an
  // organization is never left without one. Confirmed session, and the organization's name typed out.
  app.post('/o/:org/settings/transfer-ownership', async (c) => {
    const a = await orgAccess(c, 'owner');
    confirmed(c, a.m.orgId, 'members');
    const body = await c.req.parseBody();
    if (String(body.confirm ?? '').trim() !== a.m.orgName) throw new HubError('Type the organization\'s name exactly to transfer ownership');
    await transferOwnership(db, a.m.orgId, a.user.userId, String(body.user ?? ''));
    return c.redirect(at(a.m.orgId, 'members'), 303);
  });

  app.post('/o/:org/settings/channels', async (c) => {
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'alerts');
    const body = await c.req.parseBody();
    await addSlackChannel(db, a.m.orgId, a.user.userId, String(body.name ?? ''), String(body.url ?? ''), cfg.encryptionKey);
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  app.post('/o/:org/settings/channels/:id/rule', async (c) => {
    const a = await orgAccess(c, 'admin');
    // Removing a channel or raising its threshold can silence alerts: confirmed, like adding one.
    confirmed(c, a.m.orgId, 'alerts');
    const body = await c.req.parseBody();
    if (!/^[0-9a-f-]{36}$/.test(c.req.param('id'))) throw new HubError('Unknown channel', 404);
    await setChannelRule(db, a.m.orgId, a.user.userId, c.req.param('id'), parseAlertRule(String(body.min_amount ?? ''), String(body.min_confidence ?? '')));
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  // Each member's own email rule.
  app.post('/o/:org/settings/alert-rule', async (c) => {
    const a = await orgAccess(c, 'viewer');
    const body = await c.req.parseBody();
    await setMemberAlertRule(db, a.m.orgId, a.user.userId, parseAlertRule(String(body.min_amount ?? ''), String(body.min_confidence ?? '')));
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  app.post('/o/:org/settings/channels/:id/remove', async (c) => {
    const a = await orgAccess(c, 'admin');
    // Removing a channel or raising its threshold can silence alerts: confirmed, like adding one.
    confirmed(c, a.m.orgId, 'alerts');
    await removeChannel(db, a.m.orgId, a.user.userId, c.req.param('id'));
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  app.post('/o/:org/settings/channels/test', async (c) => {
    const a = await orgAccess(c, 'admin');
    await notifier.send(a.m.orgId, { subject: 'Kirbege test alert', text: `${a.user.email} sent a test alert from Settings. Alerts for ${a.m.orgName} arrive here.`, url: `${cfg.baseUrl}/o/${a.m.orgId}/settings/alerts` });
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  app.post('/o/:org/settings/second-approval', async (c) => {
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'rules');
    const body = await c.req.parseBody();
    const on = body.on === '1';
    await db.tenant(a.m.orgId, async (tx) => {
      await tx.query('update organizations set require_second_approval = $1', [on]);
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.second_approval_changed', a.m.orgId, { on });
    }, a.user.userId);
    return c.redirect(at(a.m.orgId, 'rules'), 303);
  });

  // The full audit log, its hash chain checked: for owners, admins and auditors.
  const auditAccess = async (c: Context<Env>) => {
    const a = await orgAccess(c);
    if (!['owner', 'admin', 'auditor'].includes(a.m.role)) throw new HubError('The audit log is for owners, admins and auditors', 403);
    return a;
  };
  // Chain coverage across the organization's projects (every role may read it).
  app.get('/o/:org/coverage', async (c) => {
    const a = await orgAccess(c);
    const { rows, projects } = await db.tenant(a.m.orgId, async (tx) => ({ rows: await coverageByProject(tx, now()), projects: await listProjects(tx) }), a.user.userId);
    if (!projects[0]) throw new HubError('No projects yet', 404);
    return page(c, { title: 'Chain coverage', nav: 'overview', org: { id: a.m.orgId, name: a.m.orgName, role: a.m.role }, project: projects[0], projects }, coveragePage(a.m.orgId, rows, COVERAGE_DAYS));
  });

  app.get('/o/:org/audit', async (c) => {
    const a = await auditAccess(c);
    const { rows, chain, projects } = await db.tenant(a.m.orgId, async (tx) => ({ rows: await auditLog(tx, 1000), chain: await checkAuditChain(tx, a.m.orgId, c.req.query('full') === '1'), projects: await listProjects(tx) }), a.user.userId);
    return page(c, { title: 'Audit log', nav: 'audit', org: { id: a.m.orgId, name: a.m.orgName, role: a.m.role }, project: projects[0]!, projects }, auditPage(a.m.orgId, rows, chain));
  });
  app.get('/o/:org/audit.csv', async (c) => {
    const a = await auditAccess(c);
    await db.tenant(a.m.orgId, (tx) => audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'audit_log.exported', a.m.orgId), a.user.userId);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="audit-log-${a.m.orgId}.csv"`);
    // Streamed a page at a time: memory stays flat however long the log is. Entries are append-only, so
    // reading by ID in separate transactions cannot skip or repeat one.
    const enc = new TextEncoder();
    let after = '0';
    let started = false;
    return c.body(new ReadableStream<Uint8Array>({
      pull: async (ctrl) => {
        if (!started) { started = true; ctrl.enqueue(enc.encode(AUDIT_CSV_HEADER)); return; }
        const rows = await db.tenant(a.m.orgId, (tx) => auditLogAfter(tx, after, 5000), a.user.userId);
        if (rows.length === 0) { ctrl.close(); return; }
        after = rows.at(-1)!.id;
        ctrl.enqueue(enc.encode(auditCsvRows(rows)));
      },
    }));
  });

  app.post('/o/:org/settings/projects/:id/materiality', async (c) => {
    const a = await orgAccess(c, 'admin');
    const body = await c.req.parseBody();
    const digits = await db.tenant(a.m.orgId, async (tx) => (await tx.query<{ d: number | null }>('select (select minor_unit_digits from runs r where r.project_id = $1 order by uploaded_at desc limit 1) as d', [c.req.param('id')]))[0]?.d ?? 2, a.user.userId);
    const text = String(body.amount ?? '').trim();
    const minor = text === '' ? 0n : parseMajorToMinor(text, digits);
    if (minor === null) throw new HubError(`Enter an amount like 25 or 25.00, with at most ${digits} decimals`);
    await setMateriality(db, a.m.orgId, a.user.userId, c.req.param('id'), minor);
    // A lower threshold reopens findings the rule accepted that are no longer below it; a higher one, with the rule on, accepts more.
    await db.tenant(a.m.orgId, (tx) => applyMaterialityRule(tx, a.m.orgId, c.req.param('id'), { type: 'user', id: a.user.userId }), a.user.userId);
    return c.redirect(at(a.m.orgId, 'rules'), 303);
  });

  // The materiality rule: accept small confirmed findings as risk after each upload; turning it on runs it once now.
  app.post('/o/:org/settings/projects/:id/auto-accept', async (c) => {
    const a = await orgAccess(c, 'admin');
    const body = await c.req.parseBody();
    const on = body.on === '1';
    const projectId = c.req.param('id');
    await db.tenant(a.m.orgId, async (tx) => {
      const [p] = await tx.query<{ materiality_minor: string | number }>('update projects set auto_accept_small = $2 where id = $1 returning materiality_minor', [projectId, on]);
      if (!p) throw new HubError('Unknown project', 404);
      if (on && BigInt(p.materiality_minor) === 0n) throw new HubError('Set a materiality threshold for this project first');
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'project.materiality_rule_changed', projectId, { on });
      if (on) await applyMaterialityRule(tx, a.m.orgId, projectId, { type: 'user', id: a.user.userId });
    }, a.user.userId);
    return c.redirect(at(a.m.orgId, 'rules'), 303);
  });

  // When unusual usage is flagged: below a share, or above a multiple, of each customer's usual.
  app.post('/o/:org/settings/projects/:id/anomaly-thresholds', async (c) => {
    const a = await orgAccess(c, 'admin');
    const body = await c.req.parseBody();
    const dropPct = String(body.drop_pct ?? '').trim();
    const spike = String(body.spike ?? '').trim();
    if (!/^\d{1,2}$/.test(dropPct) || Number(dropPct) < 1) throw new HubError('Enter a whole percent from 1 to 99 for the fall');
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(spike) || Number(spike) <= 1 || Number(spike) > 100) throw new HubError('Enter a multiple above 1 and at most 100 for the rise, like 3 or 2.5');
    const projectId = c.req.param('id');
    await db.tenant(a.m.orgId, async (tx) => {
      const rows = await tx.query('update projects set anomaly_drop_below = $2, anomaly_spike_above = $3 where id = $1 returning id', [projectId, `0.${dropPct.padStart(2, '0')}`, spike]);
      if (!rows.length) throw new HubError('Unknown project', 404);
      await audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'project.anomaly_thresholds_changed', projectId, { dropBelowPercent: Number(dropPct), spikeAbove: spike });
    }, a.user.userId);
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  app.post('/o/:org/settings/projects/:id/schedule', async (c) => {
    const a = await orgAccess(c, 'admin');
    const body = await c.req.parseBody();
    const raw = String(body.hours ?? '').trim();
    await setExpectedInterval(db, a.m.orgId, a.user.userId, c.req.param('id'), raw === '' ? null : Number(raw));
    return c.redirect(at(a.m.orgId, 'alerts'), 303);
  });

  // Hosted Stripe scan (opt-in on the server): a restricted key per project, encrypted; scans read only.
  const hostedOn = () => { if (!cfg.hostedScan) throw new HubError('Hosted scans are not enabled on this hub', 404); };
  app.post('/o/:org/settings/projects/:id/stripe-key', async (c) => {
    hostedOn();
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'scan');
    const body = await c.req.parseBody();
    await saveStripeKey(db, a.m.orgId, c.req.param('id'), a.user.userId, String(body.key ?? ''), cfg.encryptionKey);
    return c.redirect(at(a.m.orgId, 'scan'), 303);
  });
  // Connect Stripe: OAuth through the hub's Stripe App. Stripe shows the read-only permissions; the user approves.
  app.post('/o/:org/settings/projects/:id/stripe-connect', async (c) => {
    hostedOn();
    if (!stripeApp) throw new HubError('This hub has no Stripe app configured', 404);
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'scan');
    return c.redirect(await startStripeConnect(db, stripeApp, a.m.orgId, c.req.param('id'), a.user.userId, now()), 303);
  });
  app.get('/stripe/connected', async (c) => {
    hostedOn();
    const user = requireUser(c);
    const state = c.req.query('state') ?? '';
    const connect = await takeStripeConnectState(db, state, user.userId, now());
    const m = (await membershipsOf(db, user.userId)).find((x) => x.orgId === connect.orgId);
    if (!m || ROLE_RANK[m.role] < ROLE_RANK.admin) throw new HubError('Connecting Stripe needs the admin role', 403);
    const code = c.req.query('code');
    if (!code) throw new HubError(c.req.query('error') === 'access_denied' ? 'Stripe was not connected: the request was declined in Stripe.' : 'Stripe did not send a code back. Start again from Settings → Stripe scan.', 400);
    await finishStripeConnect(scanDeps, connect, user.userId, code);
    return c.redirect(`/o/${connect.orgId}/settings/scan?stripe=connected`, 303);
  });
  app.post('/o/:org/settings/projects/:id/stripe-disconnect', async (c) => {
    hostedOn();
    const a = await orgAccess(c, 'admin');
    await disconnectStripe(db, a.m.orgId, c.req.param('id'), a.user.userId);
    return c.redirect(at(a.m.orgId, 'scan'), 303);
  });
  app.post('/o/:org/settings/projects/:id/scan-schedule', async (c) => {
    hostedOn();
    const a = await orgAccess(c, 'admin');
    const raw = String((await c.req.parseBody()).hours ?? '').trim();
    await setScanSchedule(db, a.m.orgId, c.req.param('id'), a.user.userId, raw === '' ? null : Number(raw));
    return c.redirect(at(a.m.orgId, 'scan'), 303);
  });
  app.post('/o/:org/settings/projects/:id/scan', async (c) => {
    hostedOn();
    const a = await orgAccess(c, 'admin');
    await runHostedScan(scanDeps, a.m.orgId, c.req.param('id'), { type: 'user', id: a.user.userId });
    return c.redirect(at(a.m.orgId, 'scan'), 303);
  });

  // Data protection: an owner can take all of the organization's data with them, or delete all of it.
  app.get('/o/:org/settings/export', async (c) => {
    const a = await orgAccess(c, 'owner');
    // A link, not a form: after confirming, the browser comes straight back here and the download starts.
    requireConfirmed(c, `/o/${a.m.orgId}/settings/export`);
    const data = await db.tenant(a.m.orgId, async (tx) => ({
      exportedAt: now().toISOString(),
      generatedBy: 'Kirbege hub',
      scope: 'Everything this organization holds in the hub, except evidence pack files (listed by hash) and secrets (never exported)',
      notice: DIAGNOSTIC_NOTICE,
      confidenceMeaning: CONFIDENCE_MEANING,
      organization: (await tx.query('select id, name, plan, retention_days, created_at from organizations'))[0],
      members: await tx.query('select u.email, m.role, m.access_until, m.alerts, m.alert_min_amount, m.alert_min_confidence, m.created_at from memberships m join users u on u.id = m.user_id order by u.email'),
      projects: await tx.query('select id, name, slug, expected_every_hours, materiality_minor, auto_accept_small, last_upload_at, created_at from projects order by created_at'),
      apiTokens: await tx.query('select name, prefix, created_at, last_used_at, revoked_at from api_tokens order by created_at'),
      slackChannels: await tx.query('select name, target_hint, min_amount, min_confidence, created_at from notification_channels order by created_at'),
      runs: await tx.query('select * from runs order by uploaded_at'),
      discrepancies: await tx.query('select * from discrepancies order by project_id, id'),
      // Evidence packs by reference and hash; their files download one by one from each pack's page.
      evidencePacks: await tx.query('select id, project_id, run_id, customer, period_start, period_end, events_sha256, markdown_sha256, bytes, uploaded_at from evidence_packs order by project_id, uploaded_at'),
      findingComments: await tx.query('select c.project_id, c.discrepancy_id, u.email, c.body, c.created_at from finding_comments c left join users u on u.id = c.user_id order by c.created_at'),
      runFindings: await tx.query('select run_id, discrepancy_id, confidence, impact_minor, is_new from run_findings'),
      runFailures: await tx.query('select * from run_failures order by reported_at'),
      drillRuns: await tx.query('select id, project_id, period_start, period_end, provider, commit_sha, ref_name, scenarios, differing, not_run, ledger_differs, scorecard, cli_version, generated_at, uploaded_at from drill_runs order by uploaded_at'),
      usageAnomalies: await tx.query('select * from usage_anomalies order by detected_at'),
      periodSignoffs: await tx.query('select s.project_id, s.period_start, s.period_end, s.currency, u.email as signed_by, s.signed_at, s.note, s.snapshot from period_signoffs s left join users u on u.id = s.signed_by order by s.signed_at'),
      auditLog: await tx.query('select id, at, actor_type, actor_id, action, target, detail, prev_hash, hash from audit_log order by id'),
      auditChain: await checkAuditChain(tx, a.m.orgId, true),
    }), a.user.userId);
    await db.tenant(a.m.orgId, (tx) => audit(tx, a.m.orgId, { type: 'user', id: a.user.userId }, 'organization.exported', a.m.orgId), a.user.userId);
    c.header('Content-Type', 'application/json; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="kirbege-${a.m.orgId}.json"`);
    return c.body(JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  });

  app.post('/o/:org/settings/delete', async (c) => {
    const a = await orgAccess(c, 'owner');
    confirmed(c, a.m.orgId, 'data');
    const body = await c.req.parseBody();
    if (String(body.confirm ?? '').trim() !== a.m.orgName) throw new HubError('Type the organization\'s name exactly to delete it');
    await deleteOrganization(db, a.m.orgId);
    // The organization's id (no name), so the deletion can be applied again after restoring an older backup.
    log.info('organization deleted', { id: c.get('requestId'), org: a.m.orgId });
    return c.redirect('/', 303);
  });

  app.post('/o/:org/settings/retention', async (c) => {
    const a = await orgAccess(c, 'admin');
    confirmed(c, a.m.orgId, 'data');
    const body = await c.req.parseBody();
    await setRetention(db, a.m.orgId, a.user.userId, Number(body.days));
    return c.redirect(at(a.m.orgId, 'data'), 303);
  });

  app.notFound((c) => page(c, { title: 'Not found' }, errorPage(404, 'There is nothing here.'), 404));

}
