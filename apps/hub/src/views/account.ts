/** Account security pages: the Account page, confirming it is you, an organization's sign-in rules, and their settings. */
import { html, raw, type Raw } from './html.js';
import { csrfField, when } from './parts.js';
import { METHOD_LABEL, describeAgent, type IdentityRow, type SessionRow } from '../account.js';
import type { PasskeyRow, PendingPasskey } from '../passkeys.js';
import type { SignInPolicy } from '../auth.js';

/** Sign-in methods this hub offers besides the email link (passkeys are always offered). */
export interface Methods { google: boolean; microsoft: boolean; sso: boolean }

const passkeyForm = (purpose: 'signin' | 'register' | 'confirm', inner: Raw, csrf?: string, next?: string | null) => html`<form data-passkey="${purpose}" class="stack" hidden>
  ${csrf ? csrfField(csrf) : ''}${next ? html`<input type="hidden" name="next" value="${next}">` : ''}
  ${inner}
  <p class="error" data-passkey-error role="alert"></p>
</form>`;

/** The other ways to sign in, under the email form on the sign-in page. */
export function otherSignInMethods(m: Methods, next: string | null, csrf?: string): Raw {
  const q = next ? `?next=${encodeURIComponent(next)}` : '';
  return html`<div class="stack signin-others">
  ${passkeyForm('signin', html`<button class="secondary">Sign in with a passkey</button>`, csrf, next)}
  ${m.google ? html`<a class="btn secondary" href="/auth/google${q}">Continue with Google</a>` : ''}
  ${m.microsoft ? html`<a class="btn secondary" href="/auth/microsoft${q}">Continue with Microsoft</a>` : ''}
  ${m.sso ? html`<form method="post" action="/sso/start" class="stack">${csrf ? csrfField(csrf) : ''}
    ${next ? html`<input type="hidden" name="next" value="${next}">` : ''}
    <label for="sso-email">Single sign-on: your work email</label>
    <input id="sso-email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required maxlength="254">
    <button class="secondary">Continue with single sign-on</button>
  </form>` : ''}
</div>`;
}

export function confirmPage(o: { email: string; csrf: string; next: string | null; hasPasskey: boolean; sent?: boolean; error?: string }): Raw {
  return html`<section class="narrow">
  <h1>Confirm it is you</h1>
  <p>This changes something sensitive (API tokens, members, credentials or security settings), so Kirbege checks it is
  still you. It asks again after 10 minutes.</p>
  ${o.error ? html`<p class="error">${o.error}</p>` : ''}
  ${o.sent ? html`<p class="flash" role="status">A confirmation link is on its way to ${o.email}. Open it in this browser. It works once, for 15 minutes.</p>` : ''}
  ${o.hasPasskey ? passkeyForm('confirm', html`<button>Confirm with your passkey</button>`, o.csrf, o.next) : ''}
  <form method="post" action="/confirm/email" class="stack">${csrfField(o.csrf)}
    ${o.next ? html`<input type="hidden" name="next" value="${o.next}">` : ''}
    <button class="${o.hasPasskey ? 'secondary' : ''}">Email me a confirmation link</button>
  </form>
</section>`;
}

export function signInRequiredPage(o: { orgName: string; orgId: string; policy: 'passkey' | 'sso'; owner: boolean; sso: boolean; approval?: 'needed' | 'requested' | null; csrf: string }): Raw {
  return html`<section class="narrow">
  <h1>${o.orgName} needs a stronger sign-in</h1>
  ${o.approval === 'requested' ? html`<p class="error">The passkey you used is waiting for an admin of ${o.orgName} to approve it (Settings → Security). Tell one, by a way other than email, that you added it, or use a passkey ${o.orgName} already accepts.</p>`
    : o.approval === 'needed' ? html`<p class="error">${o.orgName} has not approved the passkey you used. It was added with only an email confirmation, and anyone who can read your email could do that.</p>
  <form method="post" action="/o/${o.orgId}/passkey-request" class="stack">${o.csrf ? csrfField(o.csrf) : ''}<button>Ask for this passkey to be approved</button></form>
  <p class="muted">This shows the admins of ${o.orgName} this passkey's name and the day you added it, beside your email address. They see nothing about your passkeys unless you ask. If you do not know ${o.orgName}, do nothing.</p>` : ''}
  ${o.policy === 'passkey'
    ? html`<p>${o.orgName} asks members to sign in with a passkey${o.sso ? ' or its single sign-on' : ''}. Use your passkey below. No passkey yet? Add one on your Account page, then come back and use it.</p>
      ${passkeyForm('confirm', html`<button>Use my passkey</button>`, o.csrf, `/o/${o.orgId}`)}
      <p><a href="/account">Add a passkey on your Account page</a></p>`
    : html`<p>${o.orgName} asks members to sign in with its single sign-on (your company account).${o.owner ? ' As an owner you may also use a passkey, in case single sign-on is broken.' : ''}</p>
      ${o.sso ? html`<form method="post" action="/sso/start" class="stack">${o.csrf ? csrfField(o.csrf) : ''}<input type="hidden" name="org" value="${o.orgId}"><input type="hidden" name="next" value="/o/${o.orgId}"><button>Continue with single sign-on</button></form>` : html`<p class="error">Single sign-on is not set up on this hub. Ask the hub's operator.</p>`}
      ${o.owner ? passkeyForm('confirm', html`<button class="secondary">Use my passkey</button>`, o.csrf, `/o/${o.orgId}`) : ''}`}
  <p class="muted"><a href="/">Back to your organizations</a></p>
</section>`;
}

const EVENT_LABEL: Record<string, string> = {
  signed_in: 'Signed in', signed_out: 'Signed out', signed_out_everywhere: 'Signed out everywhere', session_ended: 'Ended a session',
  passkey_added: 'Added a passkey', passkey_removed: 'Removed a passkey', passkey_approved: 'An organization approved a passkey', identity_linked: 'Linked an account', identity_unlinked: 'Unlinked an account',
  confirmed: 'Confirmed it was you',
};

export function accountPage(o: {
  email: string; csrf: string; methods: Methods; sessions: SessionRow[]; passkeys: PasskeyRow[]; identities: IdentityRow[];
  history: { action: string; detail: Record<string, unknown>; at: Date }[]; notice?: string; error?: string;
  /** Confirmed in the last 10 minutes: adding a passkey is offered here; otherwise after confirming. */
  canAddPasskey: boolean;
}): Raw {
  const f = (action: string, inner: Raw, cls = 'inline') => html`<form method="post" action="/account/${action}" class="${cls}">${csrfField(o.csrf)}${inner}</form>`;
  const linked = (p: 'google' | 'microsoft') => o.identities.filter((i) => i.provider === p);
  const providerRow = (p: 'google' | 'microsoft', label: string, on: boolean) => {
    const rows = linked(p);
    if (!on && rows.length === 0) return '';
    return html`<tr><td>${label}</td><td>${rows.length ? rows.map((r) => html`<div>${r.email ?? 'linked'} <span class="muted">since ${when(r.created_at)}</span> ${f(`identities/${p}/unlink`, html`<input type="hidden" name="subject" value="${r.subject}"><button class="link danger">Unlink</button>`)}</div>`) : html`<span class="muted">Not linked</span>`}</td>
      <td>${on ? html`<a href="/auth/${p}?link=1">${rows.length ? 'Link another' : 'Link'}</a>` : ''}</td></tr>`;
  };
  return html`<h1>Your account</h1>
<p class="muted">${o.email}. These settings are yours, in every organization you belong to.</p>
${o.notice ? html`<p class="flash" role="status">${o.notice}</p>` : ''}
${o.error ? html`<p class="error">${o.error}</p>` : ''}

<h2>Passkeys</h2>
<p class="muted">A passkey signs you in with your device's fingerprint, face or PIN. It cannot be phished or reused on another site.</p>
<details class="how"><summary>Organizations that require a passkey</summary>
<ul>
  <li>Such an organization accepts a passkey once one of its admins approves it, because adding one needs only an email confirmation.</li>
  <li>To keep those approvals for a new passkey, tick "Carry over approvals" when you add it, and use a passkey they already accept in the same step.</li>
</ul></details>
${o.passkeys.length ? html`<div class="scroll"><table><thead><tr><th>Name</th><th>Added</th><th>Last used</th><th>Synced</th><th>Organizations that accept it</th><th></th></tr></thead><tbody>
${o.passkeys.map((p) => html`<tr><td>${p.name}</td><td>${when(p.created_at)}</td><td>${when(p.last_used_at)}</td><td>${p.backed_up ? 'yes' : 'this device only'}</td><td>${p.approved_for.length ? `approved by ${p.approved_for.length} organization${p.approved_for.length === 1 ? '' : 's'}` : 'none yet'}</td>
<td>${f(`passkeys/${p.id}/remove`, html`<button class="link danger">Remove</button>`)}</td></tr>`)}</tbody></table></div>` : html`<p>You have no passkeys yet.</p>`}
${o.canAddPasskey ? passkeyForm('register', html`<label for="pk-name">Name it (so you can tell them apart)</label><input id="pk-name" name="name" maxlength="60" placeholder="Work laptop" required>
  ${o.passkeys.some((p) => p.approved_for.length) ? html`<label><input type="checkbox" name="vouch" value="1" checked> Carry over approvals: first use a passkey your organizations already accept</label>` : ''}
  <button>Add a passkey</button>`, o.csrf) : html`<p><a class="btn" href="/confirm?next=/account">Add a passkey</a> <span class="muted">You confirm it is you first.</span></p>`}
<noscript><p class="muted">Adding a passkey needs JavaScript.</p></noscript>

<h2>Sign-in methods</h2>
<p class="muted">You can always sign in with a link sent to ${o.email}.</p>
<div class="scroll"><table><tbody>
${providerRow('google', 'Google', o.methods.google)}
${providerRow('microsoft', 'Microsoft', o.methods.microsoft)}
${o.identities.filter((i) => i.provider === 'sso').map((i) => html`<tr><td>Single sign-on</td><td>${i.email ?? ''} <span class="muted">last used ${when(i.last_used_at)}</span></td><td></td></tr>`)}
</tbody></table></div>

<h2>Sessions</h2>
<p class="muted">Every browser signed in as you. A session ends after 7 days without use, and 30 days after signing in at the latest.</p>
<div class="scroll"><table><thead><tr><th>Device</th><th>Signed in with</th><th>Signed in</th><th>Last active</th><th></th></tr></thead><tbody>
${o.sessions.map((s) => html`<tr><td>${describeAgent(s.user_agent)}${s.current ? html` <span class="chip ok">this browser</span>` : ''}</td><td>${METHOD_LABEL[s.method]}</td><td>${when(s.created_at)}</td><td>${when(s.last_seen_at)}</td>
<td>${s.current ? '' : f(`sessions/${s.id}/end`, html`<button class="link danger">Sign out</button>`)}</td></tr>`)}</tbody></table></div>
<form method="post" action="/logout-all" class="inline">${csrfField(o.csrf)}<button class="danger">Sign out everywhere</button></form>

<h2>Delete your account</h2>
<details><summary class="danger-text">Delete your account</summary>
<p><b>Deleted at once:</b> your email address and sign-in, every session (each browser signed in as you is signed out), your passkeys, linked Google, Microsoft and single sign-on accounts, known devices and security history, and any sign-in link still waiting for you. You leave every organization.</p>
<p><b>What stays with each organization, without your name:</b> the organizations' records of their work. Statuses, notes, sign-offs, reviews and assignments keep their text but no longer say who. API tokens and Slack channels you created keep working for the organization. Your comments stay too, unless you tick the box below: then their text is removed and only "comment removed" remains.</p>
<p><b>Audit history:</b> each organization's audit log keeps its entries, including that your account was deleted, under your account's random id, which no longer leads to your email address. It is kept as long as the organization exists, because the log is append-only and its entries are chained to each other.</p>
<p><b>Ownership:</b> an organization's owner cannot delete their account. Transfer ownership first (Settings, Members), or delete the organization.</p>
<p><b>Not deleted at once:</b> backups of the hub's database made before today still hold your account until they expire under the operator's backup schedule; emails already sent stay in your mailbox and with the email provider; data exports an owner already downloaded are theirs. Request logs hold no email address.</p>
${o.canAddPasskey ? html`<form method="post" action="/account/delete" class="stack">${csrfField(o.csrf)}<label><input type="checkbox" name="remove_comments" value="1"> Also remove the text of my comments</label><label for="confirm-delete">Type <b>${o.email}</b> to confirm</label><input id="confirm-delete" name="confirm" required autocomplete="off"><button class="danger">Delete my account</button></form>`
    : html`<p><a class="btn" href="/confirm?next=/account">Confirm it is you</a> <span class="muted">Deleting your account needs a confirmation first.</span></p>`}
</details>

<h2>Recent activity</h2>
<div class="scroll"><table><thead><tr><th>When</th><th>What</th><th>Details</th></tr></thead><tbody>
${o.history.map((e) => html`<tr><td>${when(e.at)}</td><td>${EVENT_LABEL[e.action] ?? e.action}</td><td class="muted">${[
    typeof e.detail.method === 'string' ? (METHOD_LABEL as Record<string, string>)[e.detail.method] ?? e.detail.method : '',
    typeof e.detail.device === 'string' ? e.detail.device : '', e.detail.newDevice ? 'new device' : '',
    typeof e.detail.name === 'string' ? e.detail.name : '', typeof e.detail.provider === 'string' ? e.detail.provider : '',
  ].filter(Boolean).join(' · ')}</td></tr>`)}</tbody></table></div>`;
}

export const POLICY_LABEL: Record<SignInPolicy, string> = { any: 'Any sign-in method', passkey: 'Passkey (or single sign-on)', sso: 'Single sign-on only' };

/** Settings → Security: sign-in policy, session lifetime, single sign-on and directory sync. Owners and admins change it. */
export function orgSecuritySection(o: {
  base: string; csrf: string; canEdit: boolean; owner: boolean; policy: SignInPolicy; sessionMaxHours: number | null;
  ssoAvailable: boolean; ssoIncluded: boolean; ssoUpsell: string; workosOrgId: string | null; ssoDomains: string[]; ssoDefaultRole: 'member' | 'viewer' | null;
  /** Passkeys whose owners asked this organization to approve them (shown to admins while a rule is on). */
  pendingPasskeys?: PendingPasskey[];
}): Raw {
  const f = (action: string, inner: Raw, cls = 'inline') => html`<form method="post" action="${o.base}/${action}" class="${cls}">${csrfField(o.csrf)}${inner}</form>`;
  const opt = (v: string, label: string, cur: string) => html`<option value="${v}"${v === cur ? raw` selected` : ''}>${label}</option>`;
  return html`<h2 id="security">Security</h2>
<p class="muted">How members sign in to this organization. API tokens are not affected.</p>
<dl class="facts"><dt>Sign-in required</dt><dd>${POLICY_LABEL[o.policy]}</dd>
<dt>Sessions</dt><dd>${o.sessionMaxHours ? `sign in again every ${o.sessionMaxHours} hours` : 'the hub default: 7 days idle, 30 days at most'}</dd>
${o.ssoAvailable ? html`<dt>Single sign-on</dt><dd>${!o.ssoIncluded ? 'not included in your plan' : o.workosOrgId ? html`set up for ${o.ssoDomains.join(', ') || 'no domains'}` : 'not set up'}</dd>` : ''}</dl>
${o.canEdit ? html`
${f('security/policy', html`<label for="policy">Members must sign in with</label><select id="policy" name="policy">${opt('any', POLICY_LABEL.any, o.policy)}${opt('passkey', POLICY_LABEL.passkey, o.policy)}${o.ssoAvailable && o.ssoIncluded && o.workosOrgId ? opt('sso', POLICY_LABEL.sso, o.policy) : ''}</select><button>Save</button>`)}
<p class="muted">With single sign-on only, owners may still use a passkey, so a broken identity provider cannot lock you out. Turning a rule on does not sign anyone out: members are asked to sign in that way when they next open the organization.</p>
<p class="muted">While a rule is on, a new passkey counts only once an admin approves it. An admin who loses their only approved passkey needs another admin to approve the replacement, so keep a second approved passkey (add it with "Carry over approvals", using the first) or a second admin: with neither, nobody in the organization can let you back in.</p>
${o.policy !== 'any' ? html`<h3>Passkeys waiting for approval</h3>
<p class="muted">A passkey added with only an email confirmation counts here once an admin approves it, because anyone who can read a member's email could add one. It is listed here after the member uses it to open this organization and asks for it to be approved.</p>
<ul class="muted">
  <li>Approve one only when the member tells you, by a way other than email, that they added it.</li>
  <li>A passkey added with "Carry over approvals", using one that already counts in the same step, needs no approval.</li>
</ul>
${o.pendingPasskeys?.length ? html`<div class="scroll"><table><thead><tr><th>Member</th><th>Passkey</th><th>Added</th><th>Asked</th><th></th></tr></thead><tbody>
${o.pendingPasskeys.map((p) => html`<tr><td>${p.email}</td><td>${p.name}</td><td>${when(p.created_at)}</td><td>${when(p.requested_at)}</td><td>${f(`security/passkeys/${p.id}/approve`, html`<button class="link">Approve</button>`)}</td></tr>`)}</tbody></table></div>` : html`<p>None.</p>`}` : ''}
${f('security/session', html`<label for="smax">Sign in again every (hours, empty for the default)</label><input id="smax" name="hours" inputmode="numeric" pattern="[0-9]*" maxlength="3" value="${o.sessionMaxHours ?? ''}"><button>Save</button>`)}
${o.ssoAvailable && !o.ssoIncluded ? html`
<h3>Single sign-on and directory sync</h3>
<p class="muted">${o.ssoUpsell}${o.workosOrgId ? ' Your settings are kept. Meanwhile a "single sign-on only" rule asks for a passkey instead, and people removed from your directory still lose access here.' : ''}</p>` : ''}
${o.ssoAvailable && o.ssoIncluded ? (o.owner ? html`
<h3>Single sign-on and directory sync</h3>
<p class="muted">Through WorkOS: SAML or OIDC with Okta, Microsoft Entra ID, Google Workspace and others, and SCIM directory sync so people
removed from your directory lose access here. Your IT admin sets up your side on a WorkOS page we link to; only email addresses at domains
verified there can sign in this way.</p>
${f('security/sso', html`<label for="sso-domains">Email domains</label><input id="sso-domains" name="domains" value="${o.ssoDomains.join(', ')}" placeholder="example.com" maxlength="500" required>
  <label for="sso-role">People who arrive without a membership</label><select id="sso-role" name="role">${opt('', 'are not added (admins add them)', o.ssoDefaultRole ?? '')}${opt('viewer', 'join as viewer', o.ssoDefaultRole ?? '')}${opt('member', 'join as member', o.ssoDefaultRole ?? '')}</select>
  <button>${o.workosOrgId ? 'Save' : 'Set up single sign-on'}</button>`, 'stack narrow')}
${o.workosOrgId ? html`<p class="inline"><a class="btn secondary" href="${o.base}/security/portal?intent=domain_verification">1. Verify your domains</a>
<a class="btn secondary" href="${o.base}/security/portal?intent=sso">2. Set up your identity provider</a>
<a class="btn secondary" href="${o.base}/security/portal?intent=dsync">3. Set up directory sync (optional)</a></p>
<p class="muted">Each opens a WorkOS page for your IT admin (the link works for 5 minutes). Then choose "Single sign-on only" above, if you want it required.</p>` : ''}` : html`<p class="muted">Owners set up single sign-on.</p>`) : ''}
` : ''}`;
}
