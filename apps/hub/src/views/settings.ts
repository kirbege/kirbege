/** Settings (one page per subject), the audit log, connecting a project, and chain coverage. */
import type { CiRuleRow } from '../routes/ci.js';
import { ciIssuerLabel, DEFAULT_CI_ISSUERS, effectiveScope, type CiIssuer } from '../ci-identity.js';
import { email, html, raw, type Raw } from './html.js';
import type { ProjectHealth } from '../workspace.js';
import { healthSection } from './home.js';
import { formatMinor, money } from '../money.js';
import { limitsFor, type ChainReport, type ChannelRow, type MemberRow, type ProjectMonitorRow, type TokenRow } from '../orgs.js';
import type { UsageRevenue } from '../usage-revenue.js';
import type { AuditRow } from '../queries.js';
import type { Role } from '../auth.js';
import { COVERAGE_KEYS, type ProjectCoverage } from '../coverage.js';
import { COVERAGE_LABEL, csvCell, type CoverageKey } from '@kirbege/core';
import { day, when, ago, csrfField, ruleText, ruleFields, COVERAGE_MARK, PROVIDER } from './parts.js';
import { exactMinor, readerTried } from '@kirbege/core';


/** The pages of Settings, in the order of their tabs. `path` follows /o/:org/settings; the first is Settings itself. */
export const SETTINGS_SECTIONS = {
  organization: { path: '', label: 'Organization' },
  members: { path: '/members', label: 'Members' },
  access: { path: '/access', label: 'API access' },
  alerts: { path: '/alerts', label: 'Alerts' },
  rules: { path: '/rules', label: 'Review rules' },
  scan: { path: '/scan', label: 'Stripe scan' },
  data: { path: '/data', label: 'Data' },
} as const;
export type SettingsSection = keyof typeof SETTINGS_SECTIONS;

/**
 * Settings, one page per subject (organization, members, API access, alerts, review rules, the hosted Stripe scan,
 * data), with tabs between them. Every form posts to the same routes as before the pages were split; each route
 * returns to the page its form is on.
 */
export function settingsPage(ctx: {
  section: SettingsSection;
  orgId: string; orgName: string; plan: string; retentionDays: number; role: Role; csrf: string;
  projects: { id: string; name: string; slug: string }[]; tokens: TokenRow[]; members: MemberRow[];
  /** CI trust rules (routes/ci.ts), and the audience CI jobs ask their ID token for: this hub's origin. */
  ciRules?: CiRuleRow[]; ciAudience?: string;
  /** The CI providers this hub accepts ID tokens from: GitHub Actions and gitlab.com, and any in HUB_CI_ISSUERS. */
  ciIssuers?: CiIssuer[];
  audit: { at: Date; actor_type: string; actor_email: string | null; action: string; target: string | null }[];
  newToken?: string; meId: string;
  channels: ChannelRow[]; monitoring: ProjectMonitorRow[]; slackAvailable: boolean;
  /** HUB_HOSTED_SCAN=1 and an encryption key: the hub may hold a Stripe credential per project. */
  hostedScan?: boolean;
  /** The hub has a Stripe App configured: "Connect Stripe" (OAuth, read-only permissions). */
  stripeConnect?: boolean;
  notice?: string;
  requireSecond?: boolean;
  usage?: UsageRevenue;
  /** Settings → Organization → Security (views/account.ts): sign-in rules, session lifetime, single sign-on. */
  security?: Raw;
}): Raw {
  const admin = ctx.role === 'owner' || ctx.role === 'admin';
  const base = `/o/${ctx.orgId}/settings`;
  const f = (action: string, inner: Raw, cls = '') => html`<form method="post" action="${base}/${action}" class="${cls}">${csrfField(ctx.csrf)}${inner}</form>`;
  /** One subject on a page: a heading, what it is for in a sentence or two, then its table and forms. */
  const card = (id: string, title: string, intro: Raw | string, body: Raw | string) => html`<section class="card" aria-labelledby="${id}"><h2 id="${id}">${title}</h2>${intro ? html`<p class="card-intro">${intro}</p>` : ''}${body}</section>`;
  const save = html`<button class="btn ghost">Save</button>`;
  const me = ctx.members.find((m) => m.user_id === ctx.meId);
  const tabs = (Object.keys(SETTINGS_SECTIONS) as SettingsSection[]).filter((k) => k !== 'scan' || ctx.hostedScan || ctx.section === 'scan');

  const sections: Record<SettingsSection, () => Raw> = {
    organization: () => html`
${card('plan-h', 'Plan', '', planSection(ctx.plan, ctx.usage))}
${card('projects-h', 'Projects', 'Each project is one billing set-up with its own reconciliations, issues and API tokens.', html`
<ul class="plain-list">${ctx.projects.map((p) => html`<li><a href="/o/${ctx.orgId}/p/${p.slug}">${p.name}</a> <span class="muted mono">${p.slug}</span></li>`)}</ul>
${admin ? f('projects', html`<label for="pname">New project</label><input id="pname" name="name" required maxlength="80"><button>Add project</button>`, 'inline') : ''}`)}
${ctx.security ? html`<section class="card" aria-labelledby="security">${ctx.security}</section>` : ''}`,

    members: () => html`
${card('members-h', 'Members', 'Who can open this organization, and what each may do.', html`
<div class="scroll"><table><thead><tr><th>Email</th><th>Role</th><th>Alerts</th><th>Weekly digest</th><th></th></tr></thead>
<tbody>${ctx.members.map((m) => html`<tr><td>${email(m.email)}${m.user_id === ctx.meId ? html` <span class="chip neutral">You</span>` : ''}</td>
<td>${admin && m.role !== 'owner' ? f(`members/${m.user_id}`, html`<select name="role" aria-label="Role">${ROLES.map((r) => html`<option${r === m.role ? raw` selected` : ''}>${r}</option>`)}</select><input name="access_until" type="date" aria-label="Auditor access until" title="Auditors only: access ends after this day (UTC)" value="${m.access_until ? day(m.access_until) : ''}"><button class="btn ghost">Change</button>`, 'inline') : m.role}${m.access_until ? html`<br><span class="muted">until ${day(m.access_until)}</span>` : ''}</td>
<td>${m.alerts ? 'On' : 'Off'}</td>
<td>${m.digest ? 'On' : 'Off'}</td>
<td>${admin && m.role !== 'owner' ? f(`members/${m.user_id}`, html`<input type="hidden" name="remove" value="1"><button class="link danger">Remove</button>`, 'inline') : ''}</td></tr>`)}</tbody></table></div>
${admin ? f('members', html`<label for="memail">Add by email</label><input id="memail" name="email" type="email" autocapitalize="off" spellcheck="false" required maxlength="254">
  <select name="role" aria-label="Role"><option>member</option><option>viewer</option><option>auditor</option><option>admin</option></select>
  <label for="muntil">Auditor access until</label><input id="muntil" name="access_until" type="date"><button>Add member</button>`, 'inline') : ''}
<dl class="roles">
  <div><dt>Owner, admin</dt><dd>Everything a member does, and these settings.</dd></div>
  <div><dt>Member</dt><dd>Works on issues and signs off periods.</dd></div>
  <div><dt>Viewer</dt><dd>Reads.</dd></div>
  <div><dt>Auditor</dt><dd>Reads, and sees the full audit log with its hash check. Gets no emails unless they turn them on. Can be given an end date, after which they can no longer open the organization.</dd></div>
</dl>
<p class="muted small">Each member turns their own email alerts on or off under <a href="${base}/alerts">Alerts</a>.</p>`)}
${ctx.role === 'owner' ? card('owner-h', 'Ownership', 'An organization has one owner. Its owner cannot delete their account until ownership is transferred or the organization is deleted.', html`
<details><summary>Transfer ownership</summary>
<p>Makes another admin or member the owner; you become an admin.</p>
${(() => {
    const candidates = ctx.members.filter((m) => m.user_id !== ctx.meId && (m.role === 'admin' || m.role === 'member'));
    return candidates.length
      ? f('transfer-ownership', html`<label for="new-owner">New owner</label><select id="new-owner" name="user">${candidates.map((m) => html`<option value="${m.user_id}">${m.email} (${m.role})</option>`)}</select><label for="confirm-transfer">Type <b>${ctx.orgName}</b> to confirm</label><input id="confirm-transfer" name="confirm" required autocomplete="off"><button class="danger">Transfer ownership</button>`, 'inline')
      : html`<p class="muted">Add an admin or a member first.</p>`;
  })()}
</details>`) : ''}`,

    access: () => html`
${ctx.newToken ? html`<div class="flash"><p><b>Copy this token now. It will not be shown again.</b></p><pre class="code">${ctx.newToken}</pre>
<p>Use it as <code>KIRBEGE_HUB_TOKEN</code> in the job that runs <code>kirbege assure --upload</code>. Store it as a CI secret.</p></div>` : ''}
${card('tokens', 'API tokens', html`A token belongs to one project and cannot see other projects. <b>Read and upload</b> tokens are for the CLI in CI: they upload reports and read reconciliations, issues and causes. <b>Read only</b> tokens are for dashboards and the Kirbege MCP server: they read, and every upload is refused.`, html`
<div class="scroll"><table><thead><tr><th>Name</th><th>Project</th><th>Access</th><th>Token</th><th>Created</th><th>Last used</th><th></th></tr></thead>
<tbody>${ctx.tokens.map((t) => html`<tr class="${t.revoked_at ? 'gone' : ''}"><td>${t.name}</td><td>${t.project}</td><td>${t.scope === 'read' ? 'Read only' : 'Read and upload'}</td><td class="mono">${t.prefix}…</td><td>${when(t.created_at)}</td><td>${when(t.last_used_at)}</td>
<td>${t.revoked_at ? 'revoked' : admin ? f(`tokens/${t.id}/revoke`, html`<button class="link danger">Revoke</button>`) : ''}</td></tr>`)}</tbody></table></div>
${admin ? f('tokens', html`<label for="tname">Name</label><input id="tname" name="name" required maxlength="80" placeholder="GitHub Actions">
  <label for="tproject">Project</label><select id="tproject" name="project">${ctx.projects.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select>
  <label for="tscope">Access</label><select id="tscope" name="scope"><option value="write">Read and upload</option><option value="read">Read only</option></select><button>Create token</button>`, 'inline') : ''}`)}
${card('ci-rules', 'CI without a stored token', html`A GitHub Actions or GitLab CI job can upload with no token saved in CI: it shows the hub the short-lived ID token its CI gives it, and gets a project token that ends after 30 minutes.`, html`
<details class="how"><summary>How to set it up</summary>
<ul>
  <li>Name the repository and the branch or tag, so a pull request or another branch cannot upload. A rule that names neither gives read-only access. Each ID token is exchanged once. On GitHub only push, schedule, workflow_dispatch, release and merge_group jobs get a token: other events, such as <span class="mono">pull_request_target</span> or <span class="mono">issue_comment</span>, carry the default branch's name while running for someone else.</li>
  <li>A job on any branch can name an environment that is not protected, so an environment alone is accepted only on GitLab, and only when it is a protected environment; on GitHub name the branch too. On GitLab the branch must be protected.</li>
  <li>The repository's id is fixed at its first upload: a repository deleted and created again under the same name is refused.</li>
  <li>In the job, give the CLI an ID token with audience <span class="mono">${ctx.ciAudience ?? ''}</span>: on GitHub add <span class="mono">permissions: id-token: write</span>; on GitLab add <span class="mono">id_tokens: KIRBEGE_ID_TOKEN: aud: ${ctx.ciAudience ?? ''}</span>. Leave KIRBEGE_HUB_TOKEN unset.</li>
  <li>Set <span class="mono">KIRBEGE_HUB_PROJECT</span> in the job to the project's id, shown with the rule below. It is not a secret: it says where the job uploads, and the rule says whether it may.</li>
</ul></details>
${ctx.ciRules?.length ? html`<div class="scroll"><table><thead><tr><th>Repository</th><th>Branch or tag</th><th>Environment</th><th>Project</th><th>Access</th><th>Last used</th><th></th></tr></thead>
<tbody>${ctx.ciRules.map((r) => html`<tr><td>${r.provider === 'github' ? 'GitHub' : 'GitLab'}${DEFAULT_CI_ISSUERS.some((i) => i.issuer === r.issuer) ? '' : html` <span class="muted">(${new URL(r.issuer).host})</span>`} <span class="mono">${r.repository}</span>${r.repository_id ? '' : html` <span class="muted">(id fixed at first upload)</span>`}</td><td class="mono">${r.ref ?? 'any'}</td><td>${r.environment ?? 'any'}</td>
<td>${r.project} <span class="muted mono" title="The project's id: KIRBEGE_HUB_PROJECT in the job">${r.project_id}</span></td><td>${r.scope === 'read' ? 'Read only' : effectiveScope(r) === 'write' ? 'Read and upload' : html`Read only <span class="under">(names no branch, so it may not upload: add a rule with the branch, then remove this one)</span>`}</td><td>${when(r.last_used_at)}</td>
<td>${admin ? f(`ci-rules/${r.id}/delete`, html`<button class="link danger">Remove</button>`) : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty-note">No repositories trusted yet.</p>`}
${admin ? f('ci-rules', html`<label for="ciprov">CI</label><select id="ciprov" name="issuer">${(ctx.ciIssuers ?? DEFAULT_CI_ISSUERS).map((i) => html`<option value="${i.issuer}">${ciIssuerLabel(i)}</option>`)}</select>
  <label for="cirepo">Repository</label><input id="cirepo" name="repository" required maxlength="255" placeholder="acme/billing" autocapitalize="off" spellcheck="false">
  <label for="ciref">Branch or tag (empty: any, read only)</label><input id="ciref" name="ref" maxlength="240" value="main" autocapitalize="off" spellcheck="false">
  <label for="cienv">Environment (optional)</label><input id="cienv" name="environment" maxlength="255" autocapitalize="off" spellcheck="false">
  <label for="ciproject">Project</label><select id="ciproject" name="project">${ctx.projects.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select>
  <label for="ciscope">Access</label><select id="ciscope" name="scope"><option value="write">Read and upload</option><option value="read">Read only</option></select><button>Trust this repository</button>`, 'stack narrow') : ''}`)}`,

    alerts: () => html`
${me ? card('my-alerts-h', 'Your email alerts', 'Money alerts: new confirmed issues in an upload, fixes that did not take, and issues to fix before an invoice closes. Failed and missed reconciliations and unusual usage are always sent while alerts are on.', html`
<dl class="switches">
  <div><dt>Alerts</dt><dd>${f(`members/${me.user_id}`, html`<input type="hidden" name="alerts" value="${me.alerts ? 'off' : 'on'}"><span class="chip ${me.alerts ? 'ok' : 'neutral'}">${me.alerts ? 'On' : 'Off'}</span><button class="btn ghost">${me.alerts ? 'Turn off' : 'Turn on'}</button>`, 'inline')}</dd></div>
  <div><dt>Weekly digest</dt><dd>${f(`members/${me.user_id}`, html`<input type="hidden" name="digest" value="${me.digest ? 'off' : 'on'}"><span class="chip ${me.digest ? 'ok' : 'neutral'}">${me.digest ? 'On' : 'Off'}</span><button class="btn ghost">${me.digest ? 'Turn off' : 'Turn on'}</button>`, 'inline')}</dd></div>
</dl>
${f('alert-rule', ruleFields('me', me.alert_min_amount, me.alert_min_confidence, html`<button>Save my rule</button>`), 'inline')}`) : ''}
${card('slack-h', 'Slack', ctx.slackAvailable ? 'Alerts also go to these Slack channels through incoming webhooks. Webhook URLs are stored encrypted and never shown again.' : html`Slack alerts need an encryption key on this hub (<span class="mono">HUB_ENCRYPTION_KEY</span>) to store webhook URLs safely.`, ctx.slackAvailable ? html`
${ctx.channels.length ? html`<div class="scroll"><table><thead><tr><th>Name</th><th>Webhook</th><th>Sends money alerts</th><th>Last sent</th><th>Status</th><th></th></tr></thead>
<tbody>${ctx.channels.map((ch) => html`<tr><td>${ch.name}</td><td class="mono">${ch.target_hint}</td>
<td>${admin ? f(`channels/${ch.id}/rule`, ruleFields(`c${ch.id.slice(0, 8)}`, ch.min_amount, ch.min_confidence, save), 'inline') : ruleText(ch.min_amount, ch.min_confidence)}</td>
<td>${when(ch.last_sent_at)}</td><td>${ch.last_error ? html`<span class="under">${ch.last_error}</span>` : 'ok'}</td>
<td>${admin ? f(`channels/${ch.id}/remove`, html`<button class="link danger">Remove</button>`) : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty-note">No Slack channels yet.</p>`}
${admin ? html`${f('channels', html`<label for="sname">Name</label><input id="sname" name="name" maxlength="80" placeholder="#billing-alerts">
  <label for="surl">Incoming webhook URL</label><input id="surl" name="url" type="url" required placeholder="https://hooks.slack.com/services/..." size="40"><button>Add channel</button>`, 'inline')}
${f('channels/test', html`<button class="btn ghost">Send a test alert</button>`, 'inline')}` : ''}` : '')}
${card('schedule-h', 'Reconciliation schedule', 'Say how often each project should receive a reconciliation. If none arrives in time, members with alerts on and your Slack channels are told once. Ones that fail before uploading are reported by the CLI and alerted at most once an hour.', html`
<div class="scroll"><table><thead><tr><th>Project</th><th>Last upload</th><th>Last failure</th><th>Expect one every</th></tr></thead>
<tbody>${ctx.monitoring.map((p) => html`<tr><td>${p.name}</td><td>${when(p.last_upload_at)}</td><td>${p.last_failure_at ? html`<span class="under">${when(p.last_failure_at)}</span>` : '—'}</td>
<td>${admin ? f(`projects/${p.id}/schedule`, html`<input name="hours" type="number" min="1" max="744" value="${p.expected_every_hours ?? ''}" placeholder="off" aria-label="Hours, ${p.name}"> hours ${save}`, 'inline') : p.expected_every_hours ? `${p.expected_every_hours} hours` : 'off'}</td></tr>`)}</tbody></table></div>`)}
${card('unusual-h', 'Unusual usage', 'After each upload for a period that has ended, each customer\'s recorded usage is compared with their usual: the median of up to six earlier periods. A flag is raised when it falls below the share, or rises above the multiple, set here. Each flag is reviewed on the overview as a problem or as expected.', html`
<div class="scroll"><table><thead><tr><th>Project</th><th>Flag when usage</th></tr></thead>
<tbody>${ctx.monitoring.map((p) => html`<tr><td>${p.name}</td><td>${admin ? f(`projects/${p.id}/anomaly-thresholds`, html`falls below <input name="drop_pct" inputmode="numeric" size="3" value="${Math.round(Number(p.anomaly_drop_below) * 100)}" aria-label="Percent of usual, ${p.name}">% of usual, or rises above <input name="spike" inputmode="decimal" size="4" value="${Number(p.anomaly_spike_above)}" aria-label="Multiple of usual, ${p.name}">× ${save}`, 'inline') : `falls below ${Math.round(Number(p.anomaly_drop_below) * 100)}% of usual, or rises above ${Number(p.anomaly_spike_above)}×`}</td></tr>`)}</tbody></table></div>`)}`,

    rules: () => html`
${card('second-h', 'Second approval', ctx.requireSecond ? 'A second person must approve each period sign-off, and each decision that settles an issue with an amount (recovered, accepted risk, false positive): one member prepares or proposes it, a different member approves it on the same numbers.' : 'One member signs off a period or settles an issue. Turn on a second approval to have a different member approve each sign-off and each recovery, write-off or false positive (maker-checker).', html`
<p><span class="chip ${ctx.requireSecond ? 'ok' : 'neutral'}">${ctx.requireSecond ? 'On' : 'Off'}</span></p>
${admin ? f('second-approval', html`<input type="hidden" name="on" value="${ctx.requireSecond ? '0' : '1'}"><button class="${ctx.requireSecond ? 'btn ghost' : ''}">${ctx.requireSecond ? 'Turn off second approval' : 'Require a second approval'}</button>`, 'inline') : ''}`)}
${card('materiality-h', 'Materiality', 'Open issues smaller than a project\'s threshold fold into one line on the overview, the issue list, the customer pages and the close page, so the material ones stand out. They stay in every export and alert rule, and nothing is settled for you unless you turn on the rule.', html`
<div class="scroll"><table><thead><tr><th>Project</th><th>Fold issues under</th><th>Accept small issues by rule</th></tr></thead>
<tbody>${ctx.monitoring.map((p) => html`<tr><td>${p.name}</td><td>${admin ? f(`projects/${p.id}/materiality`, html`<input name="amount" inputmode="decimal" size="9" value="${exactMinor(p.materiality_minor) ? formatMinor(p.materiality_minor, p.minor_unit_digits) : ''}" placeholder="nothing folded" aria-label="Amount for ${p.name}"> ${(p.currency ?? '').toUpperCase()} ${save}`, 'inline') : exactMinor(p.materiality_minor) ? money(p.materiality_minor, p.minor_unit_digits, p.currency) : 'nothing folded'}${p.totals_currency ? html`<br><small class="muted">Only issues in ${(p.currency ?? '').toUpperCase()}. To set one in ${p.totals_currency.toUpperCase()}, save it empty first.</small>` : ''}</td>
  <td>${admin ? f(`projects/${p.id}/auto-accept`, html`<input type="hidden" name="on" value="${p.auto_accept_small ? '0' : '1'}"><span class="chip ${p.auto_accept_small ? 'ok' : 'neutral'}">${p.auto_accept_small ? 'On' : 'Off'}</span> <button class="btn ghost"${!p.auto_accept_small && !exactMinor(p.materiality_minor) ? raw` disabled title="Set a threshold first"` : ''}>${p.auto_accept_small ? 'Turn off' : 'Turn on'}</button>`, 'inline') : p.auto_accept_small ? 'On' : 'Off'}</td></tr>`)}</tbody></table></div>
<details class="how"><summary>How accepting by rule works</summary>
<ul>
  <li>Off by default. After each upload, confirmed issues under the threshold that are still New are marked Accepted risk, with a note saying so.</li>
  <li>Left alone: issues someone is working on, any issue a person reopened or whose proposal they rejected, and potential issues, which are never accepted.</li>
  <li>An issue stays open when its cause adds up to the threshold or more across its open issues.</li>
  <li>With second approval on, the rule only proposes and a member approves.</li>
  <li>An issue the rule accepted reopens if a later reconciliation puts it at or above the threshold.</li>
  <li>Written-off amounts are reported as written off, not as recovered.</li>
</ul></details>`)}`,

    scan: () => (ctx.hostedScan ? card('scan-h', 'Hosted Stripe scan', html`The hub reads Stripe for you and finds usage the meters counted but invoices did not bill. It sends GET requests only. It cannot see usage your app never sent: for that, run <code>kirbege assure</code> with your usage export.`, html`
<details class="how"><summary>Connecting, and what Kirbege may read</summary>
${ctx.stripeConnect ? html`<p><b>Connect Stripe</b> installs the Kirbege app in your Stripe account. Stripe shows you what it may read (billing meters and their usage totals, invoices, prices, subscriptions: read only) and you approve it there. Stripe refuses any write from it, and you can revoke it any time under Settings, Installed apps, in Stripe. The hub keeps only an encrypted refresh token. Connect only an account your organization is authorized to give Kirbege read access to; issues found in a live account are diagnostic and need checking before anyone is billed or credited.</p>` : ''}
<p>To try it on test data, you can instead paste a restricted <b>test</b> key (rk_test_...) with Read access to Billing Meters, Invoices and Prices. It is stored encrypted and shown only as a hint. Live keys are not accepted: live accounts connect through Stripe${ctx.stripeConnect ? '' : ', which this hub has not set up'}.</p>
</details>
<div class="scroll"><table><thead><tr><th>Project</th><th>Stripe</th><th>Scan every</th><th>Last scan</th><th></th></tr></thead>
<tbody>${ctx.monitoring.map((p) => { const ready = p.stripe_connected || Boolean(p.stripe_key_hint); return html`<tr><td>${p.name}</td>
<td>${p.stripe_connected ? html`Connected, ${p.stripe_livemode ? 'live' : 'test'} mode${p.stripe_account ? html` <span class="mono">${p.stripe_account}</span>` : ''}
${admin ? f(`projects/${p.id}/stripe-disconnect`, html`<button class="link danger">Disconnect</button>`, 'inline') : ''}
<br><span class="muted">To revoke it in Stripe as well, uninstall the app under Settings, Installed apps.</span>`
  : admin && ctx.stripeConnect ? f(`projects/${p.id}/stripe-connect`, html`<button>Connect Stripe</button>`, 'inline') : ''}
${!p.stripe_connected ? (admin ? f(`projects/${p.id}/stripe-key`, html`<input name="key" type="password" autocomplete="off" placeholder="${p.stripe_key_hint ?? 'rk_test_...'}" aria-label="Restricted Stripe test key"> <button class="btn ghost">${p.stripe_key_hint ? 'Replace test key' : 'Save test key'}</button>`, 'inline') : p.stripe_key_hint ?? '—') : ''}
${admin && p.stripe_key_hint ? f(`projects/${p.id}/stripe-key`, html`<input type="hidden" name="key" value=""><button class="link danger">Remove test key</button>`, 'inline') : ''}</td>
<td>${admin && ready ? f(`projects/${p.id}/scan-schedule`, html`<input name="hours" type="number" min="1" max="168" value="${p.scan_every_hours ?? ''}" placeholder="off" aria-label="Hours, ${p.name}"> hours ${save}`, 'inline') : p.scan_every_hours ? `${p.scan_every_hours} hours` : 'off'}</td>
<td>${when(p.last_scan_at)}${p.last_scan_error ? html`<br><span class="under">${p.last_scan_error}</span>` : p.last_scan_note ? html`<br><span class="muted">${p.last_scan_note}</span>` : ''}</td>
<td>${admin && ready ? f(`projects/${p.id}/scan`, html`<button>Scan now</button>`, 'inline') : ''}</td></tr>`; })}</tbody></table></div>`)
      : html`<p class="empty-note">The hosted Stripe scan is not turned on for this hub. Reconciliations arrive from <code>kirbege assure --upload</code>.</p>`),

    data: () => html`
${card('retention-h', 'Data retention', 'Reconciliations, issues, evidence packs, failed-reconciliation messages and unusual-usage alerts older than this are deleted daily. The hub stores reports, not your usage exports; it holds raw usage events only in evidence packs you upload, and a provider credential only if an admin connects a hosted scan (encrypted).', admin ? f('retention', html`<label for="ret">Keep for</label><input id="ret" name="days" type="number" min="30" max="3650" value="${ctx.retentionDays}"> days <button>Save</button>`, 'inline') : html`<p>${ctx.retentionDays} days</p>`)}
${ctx.role === 'owner' ? html`${card('export-h', 'Export', 'Everything this organization holds, as one JSON file.', html`<p><a class="btn ghost" href="${base}/export">Export everything (JSON)</a></p>`)}
${card('delete-h', 'Delete this organization', 'Deletes every project, token, reconciliation, issue, alert and the audit log, at once and for good. Members keep their sign-in for other organizations.', html`
<details><summary class="danger-text">Delete this organization</summary>
${f('delete', html`<label for="confirm">Type <b>${ctx.orgName}</b> to confirm</label><input id="confirm" name="confirm" required autocomplete="off"><button class="danger">Delete for good</button>`, 'inline')}
</details>`)}` : ''}
${card('audit-h', 'Recent changes', html`The latest entries of the audit log.${['owner', 'admin', 'auditor'].includes(ctx.role) ? html` <a href="/o/${ctx.orgId}/audit">The full audit log, with its hash chain checked</a>` : ''}`, html`
<div class="scroll"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th></tr></thead>
<tbody>${ctx.audit.map((a) => html`<tr><td>${when(a.at)}</td><td>${a.actor_email ? email(a.actor_email) : a.actor_type}</td><td>${a.action}</td><td class="mono">${a.target ?? ''}</td></tr>`)}</tbody></table></div>`)}`,
  };

  return html`<header class="page-head"><h1>Settings</h1><p class="sub">${ctx.orgName}</p></header>
<nav class="tabs" aria-label="Settings"><ul>${tabs.map((k) => html`<li><a href="${base}${SETTINGS_SECTIONS[k].path}"${k === ctx.section ? raw` aria-current="page"` : ''}>${SETTINGS_SECTIONS[k].label}</a></li>`)}</ul></nav>
${ctx.notice ? html`<div class="flash" role="status"><p>${ctx.notice}</p></div>` : ''}
${sections[ctx.section]()}`;
}

const ROLES = ['admin', 'member', 'viewer', 'auditor'] as const;

/** The full audit log and the check of its hash chain. */
export function auditPage(orgId: string, rows: AuditRow[], chain: ChainReport): Raw {
  const short = (h: string | null) => (h ? `${h.slice(0, 12)}…` : '—');
  return html`<h1>Audit log</h1>
${chain.broken ? html`<div class="flash banner warn" role="alert"><span><strong>The hash chain breaks at entry ${chain.broken.id}</strong> (${when(chain.broken.at)}): ${chain.broken.reason}. Entries before it check out; this one and later ones cannot be relied on. Contact support with this page.</span></div>`
    : chain.entries === 0 ? html`<div class="flash banner" role="status"><span>No entries yet. The hash chain starts with the first one.</span></div>`
    : html`<div class="flash banner ok" role="status"><span><strong>All ${chain.entries} chained entries check out:</strong> each one's hash matches its contents and the entry before it.</span></div>`}
${chain.headHash ? html`<dl class="facts"><dt>Latest hash</dt><dd class="mono">${chain.headHash}</dd><dt>As of</dt><dd>${when(chain.headAt)}</dd></dl>
<p class="muted">Write the latest hash down outside Kirbege, for example in your close file. A change to any entry breaks the chain from that entry on; rewriting every later entry to hide it would also change this hash.</p>` : ''}
<p class="muted">${chain.fullCheckAt ? html`The whole chain was last checked from its first entry ${when(chain.fullCheckAt)}; entries written since were checked now. ` : ''}A check from the first entry runs daily. <a href="/o/${orgId}/audit?full=1">Check from the first entry now</a></p>
<p><a class="btn ghost" href="/o/${orgId}/audit.csv">Download the full log (CSV)</a></p>
<p class="muted">Entries are only ever added: the hub's database role cannot change or delete them. ${rows.length >= 1000 ? 'The latest 1,000 are shown; the download has all of them.' : ''}</p>
<div class="scroll"><table><thead><tr><th class="num">#</th><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th><th>Hash</th></tr></thead>
<tbody>${rows.map((a) => html`<tr><td class="num">${a.id}</td><td>${when(a.at)}</td><td>${a.actor_email ? email(a.actor_email) : a.actor_type}</td><td>${a.action}</td><td class="mono">${a.target ?? ''}</td>
<td class="mono">${Object.keys(a.detail ?? {}).length ? JSON.stringify(a.detail) : ''}</td><td class="mono muted" title="${a.hash ?? 'no hash'}">${short(a.hash)}</td></tr>`)}</tbody></table></div>`;
}

/** The audit log as CSV, oldest first, with each entry's hashes so the chain can be checked outside the hub. */
export const AUDIT_CSV_HEADER = 'id,at,actor_type,actor_email,action,target,detail,prev_hash,hash\n';

/** Rows of the audit CSV (no header), so the log can be streamed a page at a time. */
export function auditCsvRows(rows: AuditRow[]): string {
  const esc = csvCell; // formulas neutralized (core)
  return rows.map((a) => [a.id, new Date(a.at).toISOString(), a.actor_type, a.actor_email ?? '', a.action, a.target ?? '', JSON.stringify(a.detail ?? {}), a.prev_hash ?? '', a.hash ?? ''].map(esc).join(',') + '\n').join('');
}


/**
 * What the Integrations page writes for each provider: the config lines, the keys the run needs and where the usage
 * is counted. The same facts `kirbege init` uses (packages/cli/src/providers.ts), kept short for a page.
 */
const CONNECT_PROVIDERS = {
  stripe: { label: 'Stripe', profile: true, link: '', customers: '  customers: { stripeMetadata: account_id }  # your IDs → Stripe\'s, or { file: customers.csv }\n',
    env: [['STRIPE_SECRET_KEY', 'STRIPE_READ_ONLY_KEY', 'rk_live_...']],
    keyNote: html`a restricted key with Read on Billing Meters, Invoices, Prices and Customers`, plans: html`Plans can be imported with <code>${'npx kirbege import --from stripe --plan name=price_...'}</code>.` },
  metronome: { label: 'Metronome', profile: true, link: '', customers: '  customers: { file: customers.csv }       # your IDs → Metronome\'s\n',
    env: [['METRONOME_API_TOKEN', 'METRONOME_API_TOKEN', '...']],
    keyNote: html`an API token, ideally one Metronome support has scoped to read-only access`, plans: html`Plans can be imported with <code>${'npx kirbege import --from metronome --plan name=<rate card>'}</code>.` },
  lago: { label: 'Lago', profile: true, link: '    lago: { billableMetric: your_code }     # where Lago counts this plan\'s usage\n', customers: '',
    env: [['LAGO_API_KEY', 'LAGO_API_KEY', '...'], ['LAGO_API_URL', 'LAGO_API_URL', 'https://lago.example.com']],
    keyNote: html`an API key; <code>${'LAGO_API_URL'}</code> only for self-hosted Lago`, plans: html`Plans can be imported with <code>${'npx kirbege import --from lago --plan name=<plan code>'}</code>.` },
  orb: { label: 'Orb', profile: true, link: '    orb: { billableMetric: your_id }        # where Orb counts this plan\'s usage\n', customers: '',
    env: [['ORB_API_KEY', 'ORB_API_KEY', '...']], keyNote: html`an API key`, plans: html`Copy the price from your Orb plan.` },
  openmeter: { label: 'OpenMeter', profile: true, link: '    openmeter: { meter: your_slug }         # where OpenMeter counts this plan\'s usage\n', customers: '',
    env: [['OPENMETER_API_KEY', 'OPENMETER_API_KEY', '...'], ['OPENMETER_URL', 'OPENMETER_URL', 'https://openmeter.example.com']],
    keyNote: html`an API key; <code>${'OPENMETER_URL'}</code> only for self-hosted OpenMeter`, plans: html`Copy the price from your OpenMeter plan.` },
  polar: { label: 'Polar', profile: true, link: '    polar: { meter: your_id, price: your_id }  # where Polar counts this plan\'s usage\n', customers: '',
    env: [['POLAR_ACCESS_TOKEN', 'POLAR_ACCESS_TOKEN', '...']], keyNote: html`an organization access token`, plans: html`Copy the price from your Polar product.` },
  chargebee: { label: 'Chargebee', profile: false, link: '    chargebee: { itemPrice: your_id }       # where Chargebee counts this plan\'s usage\n', customers: '',
    env: [['CHARGEBEE_API_KEY', 'CHARGEBEE_API_KEY', '...'], ['CHARGEBEE_SITE', 'CHARGEBEE_SITE', 'your-site']], keyNote: html`a read-only API key and your site name`, plans: html`Copy the price from your Chargebee item price.` },
  threescale: { label: '3scale', profile: false, link: '    threescale: { metric: your_system_name } # where 3scale counts this plan\'s usage\n', customers: '',
    env: [['THREESCALE_ACCESS_TOKEN', 'THREESCALE_ACCESS_TOKEN', '...'], ['THREESCALE_ADMIN_URL', 'THREESCALE_ADMIN_URL', 'https://your-admin.3scale.net']],
    keyNote: html`an access token with read-only permission on the Account Management, Analytics and Billing APIs, and your admin portal address`, plans: html`Copy the price from your 3scale application plan.` },
};
export type ConnectProvider = keyof typeof CONNECT_PROVIDERS;
export const isConnectProvider = (p: unknown): p is ConnectProvider => typeof p === 'string' && Object.hasOwn(CONNECT_PROVIDERS, p);

/** Everything to go from nothing to a scheduled, uploading reconciliation, with this hub's values filled in. */
export function connectPage(ctx: { base: string; baseUrl: string; projectName: string; canCreateToken: boolean; csrf: string; token?: string; settingsUrl: string;
  health?: ProjectHealth; failures?: { reported_at: Date; message: string; cli_version: string | null }[]; now?: Date; provider?: ConnectProvider }): Raw {
  const token = ctx.token ?? 'kbk_...';
  const now = ctx.now ?? new Date();
  const h = ctx.health;
  const id: ConnectProvider = ctx.provider ?? 'stripe';
  const p = CONNECT_PROVIDERS[id];
  const status = !h ? '' : h.state === 'failing' ? html`<p class="status-line fail" role="status"><b>A source is failing.</b> ${h.failures.latest ? html`The last reconciliation stopped ${ago(h.failures.latest.at, now)}: <span class="mono">${h.failures.latest.message}</span>` : h.scan?.lastError ? html`The last Stripe scan failed: ${h.scan.lastError}` : ''} Fix the cause where the job runs (a key, a permission, an export), then run it again; the next successful upload clears this.</p>`
    : h.state === 'overdue' ? html`<p class="status-line warn" role="status"><b>The scheduled reconciliation is overdue.</b> Nothing has arrived since ${when(h.lastUploadAt)}, against every ${h.expectedEveryHours} hours. Check that the job still runs (a disabled schedule, an expired secret).</p>`
    : h.state === 'healthy' ? html`<p class="status-line ok" role="status"><b>Data is arriving.</b> The latest reconciliation was uploaded ${ago(h.lastUploadAt, now)}.</p>`
    : h.state === 'awaiting_first_run' ? html`<p class="status-line info" role="status"><b>Connected, waiting for the first reconciliation.</b> Run the job (step 4) or the command in step 3.</p>`
    : html`<p class="status-line info" role="status"><b>Nothing is connected yet.</b> Follow the four steps below.</p>`;
  const config = `version: 1
meter: { eventName: api_requests${p.profile ? `, profile: ${id}` : ''} }   # your meter's event name
plans:
  standard:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.002" }   # your price
${p.link}assure:
  ledger: usage.csv                          # your export: customer, quantity, timestamp, id
  period: last-month
${`  usage: ${id}`.padEnd(45)}# what ${p.label} counted (read-only)
  invoices: ${id}
${p.customers}  allowLiveRead: true                        # consent to read live data, read-only\n  failOn: ${readerTried(id) === true ? 'confirmed' : `potential                           # nothing read from ${p.label} is confirmed yet`}
  upload: true
  hubUrl: ${ctx.baseUrl}`;
  const localEnv = p.env.map(([name, , example]) => `${name}=${example}`).join(' ');
  const secrets = p.env.map(([, secret]) => secret);
  const workflowEnv = p.env.map(([name, secret]) => `          ${name}: \${{ secrets.${secret} }}`).join('\n');
  const tabs = (Object.keys(CONNECT_PROVIDERS) as ConnectProvider[]).map((k) => html`<li><a href="${ctx.base}/connect?provider=${k}#setup-h"${k === id ? raw` aria-current="page"` : ''}>${CONNECT_PROVIDERS[k].label}</a></li>`);
  return html`<header class="page-head"><h1>Integrations</h1><p class="sub">Where ${ctx.projectName}'s data comes from, whether it is arriving, and how to connect it. Your provider keys and usage data stay where the job runs; only the finished report comes here.</p></header>
${status}
${h && (h.lastRun || h.failures.count || h.scan) ? html`<section aria-labelledby="ih-h"><div class="section-head"><h2 id="ih-h">Health</h2>${h.scan ? html`<a href="${ctx.settingsUrl}/scan">Stripe scan settings</a>` : ''}</div>${healthSection(ctx.base, h, now, false)}</section>` : ''}
${ctx.failures?.length ? html`<section aria-labelledby="fail-h"><h2 id="fail-h">Failed reconciliations</h2>
<p class="muted">Reconciliations that stopped before they could upload, as the CLI reported them. The message is the provider's or the command's own.</p>
<div class="scroll"><table><thead><tr><th>When</th><th>Error</th><th>CLI</th></tr></thead><tbody>${ctx.failures.map((f) => html`<tr><td class="nowrap">${when(f.reported_at)}</td><td class="mono">${f.message}</td><td class="nowrap">${f.cli_version ?? '—'}</td></tr>`)}</tbody></table></div></section>` : ''}
<section aria-labelledby="setup-h"><h2 id="setup-h">${h?.lastRun ? 'Connection set-up' : 'Connect your billing'}</h2>
<p class="muted">Four steps: describe your billing, check your usage export, create a token, run it every day. Pick your billing provider and the steps below are written for it.</p>
<nav class="tabs" aria-label="Billing provider"><ul>${tabs}</ul></nav>

<h3>1. Describe your billing</h3>
<p>Save as <code>kirbege.yml</code> in a <b>private</b> repository. ${p.plans} Or run <code>npx kirbege init --provider ${id}</code> to answer a few questions instead.</p>
<pre class="code">${config}</pre>

<h3>2. Check your usage export</h3>
<pre class="code">npx kirbege ledger check</pre>
<p class="muted">It says which columns it reads, whether rows have the identifiers you send, and what to fix before the first run.</p>

<h3>3. Create a token for this project</h3>
${ctx.token ? html`<div class="flash"><p><b>Copy this token now. It will not be shown again.</b> Store it as the CI secret <code>KIRBEGE_HUB_TOKEN</code>.</p><pre class="code">${ctx.token}</pre></div>`
    : ctx.canCreateToken ? html`<form method="post" action="${ctx.base}/connect/token" class="inline"><input type="hidden" name="csrf" value="${ctx.csrf}"><input type="hidden" name="provider" value="${id}"><input name="name" value="GitHub Actions" maxlength="80" aria-label="Token name"><button>Create token</button></form>`
    : html`<p class="muted">Ask an admin of this organization to create one.</p>`}
<p>Test it from your machine:</p>
<pre class="code">KIRBEGE_HUB_TOKEN=${token} ${localEnv} npx kirbege assure</pre>

<h3>4. Run it every day</h3>
<p>Save as <code>.github/workflows/revenue-assurance.yml</code>. Add the secrets <code>KIRBEGE_HUB_TOKEN</code> and ${secrets.map((x, i) => html`${i ? (i === secrets.length - 1 ? ' and ' : ', ') : ''}<code>${x}</code>`)} (${p.keyNote}).</p>
<pre class="code">name: Revenue assurance
on:
  schedule: [{ cron: '0 6 * * *' }]
  workflow_dispatch: {}
permissions: { contents: read }
jobs:
  assure:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with: { node-version: 24 }
      - run: ./scripts/export-usage.sh last-month > usage.csv   # your export
      - run: npx --yes kirbege assure
        env:
          KIRBEGE_HUB_TOKEN: ${'${{ secrets.KIRBEGE_HUB_TOKEN }}'}
${workflowEnv}</pre>
<p>No token to store: trust this repository under <a href="${ctx.settingsUrl}/access#ci-rules">CI without a stored token</a>, add <code>permissions: { contents: read, id-token: write }</code> to the job, and in place of <code>KIRBEGE_HUB_TOKEN</code> set <code>KIRBEGE_HUB_PROJECT</code> to the project's id, shown with the rule. The job then gets a token that lasts 30 minutes.</p>
<p>Then set the <a href="${ctx.settingsUrl}/alerts#schedule-h">reconciliation schedule</a> to 24 hours, so you hear about it if the job stops running. New confirmed issues and failed reconciliations are emailed to members with alerts on, and sent to Slack if you connect it.</p></section>`;
}


/** Chain coverage across the organization's projects: the latest reconciliation's links, and how often recent ones checked each. */
export function coveragePage(orgId: string, rows: ProjectCoverage[], days: number): Raw {
  const withRuns = rows.filter((r) => r.latest?.coverage);
  const total = withRuns.reduce((t, r) => ({ checked: t.checked + r.latest!.coverage!.checked, partial: t.partial + r.latest!.coverage!.partial, of: t.of + r.latest!.coverage!.of }), { checked: 0, partial: 0, of: 0 });
  const cell = (r: ProjectCoverage, k: CoverageKey) => {
    const c = r.latest?.coverage?.checks.find((x) => x.key === k);
    const m = c ? COVERAGE_MARK[c.state] : undefined;
    const recent = r.recent.runs ? html`<br><small class="muted">${r.recent.checked[k]} of ${r.recent.runs} reconciliation${r.recent.runs === 1 ? '' : 's'}${r.recent.partial[k] ? `, ${r.recent.partial[k]} in part` : ''}</small>` : '';
    return html`<td class="cov-${c?.state ?? 'none'}" title="${c?.detail ?? ''}">${m ? html`<span class="cov-mark" aria-hidden="true">${m.mark}</span> ${m.word}` : html`<span class="muted">—</span>`}${recent}</td>`;
  };
  return html`<header class="page-head"><h1>Chain coverage</h1><p class="sub">The billing chain runs from the usage your application recorded to the invoice: recorded, sent to the provider, counted by it, invoiced. A reconciliation checks a link when it has both sides to compare, so a clean result means only as much as the links it checked.</p></header>
<p>For each project: what its latest reconciliation checked, and how many of its reconciliations in the last ${days} days checked each link.</p>
${withRuns.length ? html`<p class="flash banner"><span>Latest reconciliations, all projects: <b>${total.checked} of ${total.of}</b> links checked${total.partial ? `, ${total.partial} in part` : ''}.</span></p>` : ''}
<div class="scroll"><table class="coverage-table"><thead><tr><th>Project</th><th>Provider</th>${COVERAGE_KEYS.map((k) => html`<th>${COVERAGE_LABEL[k]}</th>`)}<th>Latest reconciliation</th></tr></thead>
<tbody>${rows.map((r) => html`<tr><td><a href="/o/${orgId}/p/${r.slug}">${r.name}</a>${r.latest?.sample ? html`<br><small class="muted">sample data</small>` : ''}</td>
  <td>${r.latest?.provider ? (PROVIDER[r.latest.provider] ?? r.latest.provider) : html`<span class="muted">—</span>`}${r.latest?.unit ? html`<br><small class="muted">${r.latest.unit}</small>` : ''}</td>
  ${r.latest?.coverage ? COVERAGE_KEYS.map((k) => cell(r, k)) : html`<td colspan="${COVERAGE_KEYS.length}" class="muted">${r.latest ? 'This reconciliation was uploaded before Kirbege recorded coverage (an older CLI). The next one shows it.' : 'No reconciliations yet.'}</td>`}
  <td>${r.latest ? html`<a href="/o/${orgId}/p/${r.slug}/runs/${r.latest.runId}">${when(r.latest.uploadedAt)}</a>` : ''}</td></tr>`)}</tbody></table></div>
<h2>What each link catches</h2>
<dl class="facts">
  <dt>${COVERAGE_LABEL.sent}</dt><dd>Usage your app recorded but never sent: an outage, a crashed worker, a stopped queue. Needs a send log.</dd>
  <dt>${COVERAGE_LABEL.counted}</dt><dd>Usage the provider received but did not count: rejected, too old, sent to the wrong customer. Needs the provider's own totals; a model of the provider only makes these potential.</dd>
  <dt>${COVERAGE_LABEL.invoiced}</dt><dd>Usage counted but billed at the wrong price, quantity, discount or base fee. Needs the invoices.</dd>
  <dt>${COVERAGE_LABEL.close}</dt><dd>Real deadlines for fixing usage before the invoice is final. Needs the invoice's close time.</dd>
</dl>`;
}


/** The plan, its band of usage revenue watched, and what was measured. Never a limit on what is read or alerted. */
function planSection(plan: string, usage?: UsageRevenue): Raw {
  const p = limitsFor(plan);
  const usd = (n: number) => `$${n.toLocaleString('en-US')}`;
  const price = p.priceUsd === null ? (plan === 'trial' ? 'free while you try it' : 'quoted') : `${usd(p.priceUsd)} a month`;
  const band = p.usageRevenueUsd === null ? 'no band' : `up to ${usd(p.usageRevenueUsd)} of usage revenue watched a month`;
  const next = usage?.upgradeTo ? limitsFor(usage.upgradeTo) : null;
  return html`<p>${p.label}: ${price}, ${band}. ${p.projects} project${p.projects === 1 ? '' : 's'}, ${p.members} members. <span class="muted">Paid plans are not on sale yet.</span></p>
${next ? html`<div class="flash banner warn"><p><strong>Usage revenue watched has been above the ${p.label} band for ${usage!.monthsAbove} months in a row.</strong> Please move to ${next.label}${next.priceUsd === null ? ' (quoted)' : ` (${usd(next.priceUsd)} a month${next.usageRevenueUsd ? `, up to ${usd(next.usageRevenueUsd)}` : ''})`}. Nothing stops: monitoring and alerts carry on as before.</p></div>` : ''}
${usage?.months.length ? html`<p class="muted">Usage revenue watched: the expected charges for the usage in your records, from the latest reconciliation of each billing period (sample data left out). ${usage.averageUsdMinor !== null ? html`Average of the last three complete months: <b>${money(usage.averageUsdMinor, 2, 'usd')}</b>.` : ''}${usage.otherCurrencies.length ? ` Bands are in USD; ${usage.otherCurrencies.map((c) => c.toUpperCase()).join(', ')} ${usage.otherCurrencies.length === 1 ? 'is' : 'are'} shown as measured and compared by hand, not converted.` : ''}</p>
<div class="scroll"><table><thead><tr><th>Month</th><th>Currency</th><th class="num">Usage revenue watched</th></tr></thead>
<tbody>${usage.months.map((m) => html`<tr><td>${m.month}</td><td>${m.currency.toUpperCase()}</td><td class="num">${money(m.expectedMinor, m.minorUnitDigits, m.currency)}</td></tr>`)}</tbody></table></div>`
    : html`<p class="muted">Usage revenue watched is measured from uploaded reconciliations: none in the last three complete months yet.</p>`}`;
}
