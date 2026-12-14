/**
 * Server-rendered HTML with escaping by default. Report contents (customer IDs, titles, evidence) come from
 * uploaded files, so every interpolated value is escaped unless it is a Raw built by this module.
 * The rules for templates, with safe and unsafe examples: docs/security/HTML_RENDERING.md.
 *
 * What html`` guarantees (tested in test/auth-pages.test.ts and test/html-hardening.test.ts):
 *   - Every interpolated string, number or boolean has & < > " ' replaced by entities, so it can neither close the
 *     element or the quoted attribute it sits in nor open a new tag. Arrays are rendered item by item, the same way.
 *   - null, undefined and false render as nothing.
 *   - Only a Raw passes through unescaped, and only this module can make one: html`` itself (its own literal text,
 *     with every value escaped) or the raw`` tag, which takes a template literal with no ${} in it. So unescaped
 *     markup is always text written in this codebase, never a value: the type checker refuses raw`<b>${x}</b>`, and
 *     raw() refuses a plain string at run time.
 *
 * What it does not do, so templates must:
 *   - Quote every attribute that takes a value (href="${x}", never href=${x}): escaping cannot protect an unquoted one.
 *   - Validate URLs. Escaping keeps a value inside href="..." but does not stop javascript: or another site; links
 *     and redirects built from input go through safeNext() (routes/shared.ts) or are built from known parts, and a
 *     meta refresh goes through safeRefresh() below.
 *   - Never interpolate into <script>, <style> or an on*= handler. There is none today, and the CSP refuses inline
 *     script anyway.
 */
import { CSS_VERSION } from '../assets.js';

/** Held only by this module: a Raw cannot be made anywhere else, so markup cannot be smuggled past escaping. */
const MINT = Symbol('Raw');

export class Raw {
  readonly value: string;
  constructor(mint: typeof MINT, value: string) {
    if (mint !== MINT) throw new TypeError('A Raw is made only by html`` or raw``');
    this.value = value;
  }
  toString(): string { return this.value; }
}

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

type Part = Raw | string | number | boolean | null | undefined | Part[];

function render(v: Part): string {
  if (v instanceof Raw) return v.value;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Raw {
  let out = strings[0]!;
  values.forEach((v, i) => { out += render(v) + strings[i + 1]!; });
  return new Raw(MINT, out);
}

/**
 * Constant markup, passed through unescaped: raw`<svg ...>` or raw` selected`. A tag, not a function, so what it
 * passes is literal text in the source: `...values: never[]` makes raw`${x}` a type error, and a call with a plain
 * string (raw('<b>') or raw([s] as never)) fails at run time, since only the JavaScript engine makes the frozen
 * array, with its .raw, that a tagged template receives. To mark up a value, use html``.
 */
export function raw(strings: TemplateStringsArray, ...values: never[]): Raw {
  if (values.length || !Array.isArray(strings) || !Object.isFrozen(strings) || !Array.isArray((strings as { raw?: unknown }).raw) || strings.length !== 1) {
    throw new TypeError('raw`` takes a template literal with no ${}: use html`` to put a value in markup');
  }
  return new Raw(MINT, strings[0]!);
}

/** An email address Cloudflare must not rewrite: its "email obfuscation" needs a script our CSP refuses. */
export const email = (address: string) => html`${raw`<!--email_off-->`}${address}${raw`<!--/email_off-->`}`;

/** Scheme-less, host-less, and nothing a browser would read as one: no //, no backslash, no control characters or spaces. */
const LOCAL_PATH = /^\/(?![/\\])[^\\\s\u0000-\u001f\u007f]*$/;

/**
 * Where a meta refresh may send the browser, or null: a path on this hub (/..., never //... or /\...), or an http(s)
 * address whose origin is exactly one of `origins` (the single sign-on provider: see refreshOrigins in
 * routes/shared.ts). javascript:, data:, protocol-relative and other sites' addresses are refused.
 */
export function safeRefresh(url: string | null | undefined, origins: readonly string[] = []): string | null {
  if (!url || url.length > 2000) return null;
  if (LOCAL_PATH.test(url)) return url;
  // Anything else must parse as an absolute address on its own, character for character (no spaces or control
  // characters a browser would strip), at an allowed origin.
  if (/[\s\u0000-\u001f\u007f\\]/.test(url)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  // Written in its canonical form (https://host/...), so what was checked is what the browser reads: https:/host,
  // https:host and the like are refused, not repaired.
  if (url !== u.origin && !url.startsWith(`${u.origin}/`) && !url.startsWith(`${u.origin}?`)) return null;
  return origins.includes(u.origin) ? url : null;
}

export interface PageContext {
  title: string;
  user?: { email: string };
  orgs?: { orgId: string; orgName: string }[];
  org?: { id: string; name: string; role: string };
  project?: { slug: string; name: string };
  projects?: { slug: string; name: string }[];
  nav?: 'overview' | 'close' | 'discrepancies' | 'audit' | 'customers' | 'runs' | 'connect' | 'settings' | 'reports';
  /** Counts for the navigation (open issues, fixable before the invoice closes), and whether data is arriving. */
  counts?: { open: number; beforeClose: number };
  integrations?: 'not_connected' | 'awaiting_first_run' | 'failing' | 'overdue' | 'healthy';
  /** Where a deep page sits: links shown above its heading, the page itself last (not a link). */
  trail?: { href?: string; label: string }[];
  csrf?: string;
  flash?: string;
  /**
   * Move on to this address at once (meta refresh): used to leave a form post for another site; see /sso/start.
   * Rendered only if safeRefresh(refresh, refreshOrigins) accepts it; otherwise the page has no refresh.
   */
  refresh?: string;
  /** The origins a refresh may go to besides this hub's own paths (set by page() in routes/shared.ts). */
  refreshOrigins?: readonly string[];
  /** Load /static/passkey.js (the route must also set c.set('scripts', true), which opens the CSP for it). */
  scripts?: boolean;
}

/** The mark: a tile with the trace of a number that drops and is found again. */
const MARK = raw`<svg class="brand-mark" width="24" height="24" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7"/><path d="M6.5 18.5 11 12l3.2 4.2 3.2-7.4 4.1 9.7" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** A navigation icon: constant paths (raw``) in a constant frame. */
const icon = (paths: Raw) => html`<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS: Record<NonNullable<PageContext['nav']>, Raw> = {
  overview: icon(raw`<rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/>`),
  close: icon(raw`<rect x="2.5" y="2" width="11" height="12" rx="1.8"/><path d="m5.6 8.4 1.7 1.7 3.1-3.5"/>`),
  discrepancies: icon(raw`<path d="M8 2.4 14.2 13H1.8L8 2.4Z"/><path d="M8 6.6v2.8M8 11.3v.1"/>`),
  customers: icon(raw`<circle cx="6" cy="5.4" r="2.4"/><path d="M1.6 13.4c.4-2.3 2.1-3.7 4.4-3.7s4 1.4 4.4 3.7M10.6 3.2a2.4 2.4 0 0 1 0 4.4M12.3 9.9c1.2.6 1.9 1.8 2.2 3.5"/>`),
  runs: icon(raw`<circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.4 1.5"/>`),
  connect: icon(raw`<path d="M6.6 9.4a3 3 0 0 0 4.2 0l2.2-2.2A3 3 0 0 0 8.8 3l-.9.9"/><path d="M9.4 6.6a3 3 0 0 0-4.2 0L3 8.8A3 3 0 0 0 7.2 13l.9-.9"/>`),
  settings: icon(raw`<path d="M2 4.5h6.5M12 4.5h2M2 11.5h2M7.5 11.5H14"/><circle cx="10.2" cy="4.5" r="1.7"/><circle cx="5.8" cy="11.5" r="1.7"/>`),
  audit: icon(raw`<path d="M4 2h5.4l3.1 3.1V14H4z"/><path d="M9.2 2v3.3h3.3M6.3 8.4h3.9M6.3 10.9h3.9"/>`),
  reports: icon(raw`<path d="M2.5 13.5h11"/><path d="M4.5 11V7.5M8 11V4M11.5 11V9"/>`),
};

/** The first letter of a name, for its avatar: escaped like any value, and a dot when there is no letter. */
const initial = (name: string) => (/\p{L}|\p{N}/u.exec(name)?.[0] ?? '·').toUpperCase();

/** The navigation's word for each health state of the project's data sources (shown beside Integrations). */
const HEALTH_NOTE: Record<NonNullable<PageContext['integrations']>, { text: string; kind: string } | null> = {
  not_connected: { text: 'Not connected', kind: 'info' },
  awaiting_first_run: { text: 'Waiting for data', kind: 'info' },
  failing: { text: 'Failing', kind: 'fail' },
  overdue: { text: 'Overdue', kind: 'warn' },
  healthy: null,
};

/**
 * Every page. Inside a project the header is the sidebar: organization and project, the main navigation, the account.
 * On a narrow screen the navigation and the account are a menu: a popover the Menu button opens (no script), and the
 * old scrolling row where a browser has no popovers. Elsewhere (sign-in, set-up, the Account page, errors) the header
 * is a plain bar across the top.
 */
export function layout(ctx: PageContext, body: Raw): string {
  const org = ctx.org;
  const project = ctx.project;
  const base = org && project ? `/o/${org.id}/p/${project.slug}` : '';
  // The label stays the link's only content, so it reads the same to tests and assistive technology; the icon sits
  // beside it and the link's ::after makes the whole row the target.
  const link = (key: NonNullable<PageContext['nav']>, href: string, label: string, after: Raw | string = '') => html`<span class="nav-item${ctx.nav === key ? ' current' : ''}">${ICONS[key]}<a href="${href}"${ctx.nav === key ? raw` aria-current="page"` : ''}>${label}</a>${after}</span>`;
  const open = ctx.counts?.open ?? 0;
  const issuesBadge = open ? html`<span class="nav-count${ctx.counts?.beforeClose ? ' urgent' : ''}" title="${ctx.counts?.beforeClose ? `${open} open, ${ctx.counts.beforeClose} fixable before the invoice closes` : `${open} open`}"><span class="sr">: </span>${open}<span class="sr"> open${ctx.counts?.beforeClose ? `, ${ctx.counts.beforeClose} before the invoice closes` : ''}</span></span>` : '';
  const health = ctx.integrations ? HEALTH_NOTE[ctx.integrations] : null;
  const healthBadge = health ? html`<span class="nav-note ${health.kind}"><span class="sr">: </span>${health.text}</span>` : '';
  const projects = ctx.projects ?? [];
  const refresh = safeRefresh(ctx.refresh, ctx.refreshOrigins);
  // The account: at the foot of the sidebar inside a project (in the menu on a narrow screen), in the bar elsewhere.
  const who = ctx.user ? html`<form class="who" method="post" action="/logout"><input type="hidden" name="csrf" value="${ctx.csrf ?? ''}"><span class="avatar round" aria-hidden="true">${initial(ctx.user.email)}</span><a href="/account" title="Your account: sessions, passkeys, sign-in methods">${email(ctx.user.email)}</a><button class="link">Sign out</button> <button class="link" formaction="/logout-all" title="Ends every session of yours, on every device">Sign out everywhere</button></form>` : '';
  return `<!doctype html>${html`<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${ctx.title} · Kirbege</title>
<link rel="preload" href="/static/fonts/ibm-plex-sans-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/hub.css?v=${CSS_VERSION}">
${ctx.scripts ? raw`<script src="/static/passkey.js" defer></script>` : ''}
${refresh ? html`<meta http-equiv="refresh" content="0;url=${refresh}">` : ''}
</head><body class="${org && project ? 'app' : 'plain'}${ctx.nav ? ` at-${ctx.nav}` : ''}">
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="/">${MARK}Kirbege</a>
  ${org && project ? html`<button type="button" class="menu-btn" popovertarget="menu"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/></svg>Menu</button>
  <div class="crumbs"><span class="avatar" aria-hidden="true">${initial(org.name)}</span><span class="org">${org.name}</span>${projects.length > 1 ? html`<span class="projects">${projects.map((p) => html`<a href="/o/${org.id}/p/${p.slug}"${p.slug === project.slug ? raw` aria-current="page"` : ''}>${p.name}</a>`)}</span>` : html`<span class="project">${project.name}</span>`}</div>
  <div class="menu" id="menu" popover>
  <div class="menu-head"><span aria-hidden="true">Menu</span><button type="button" class="btn ghost" popovertarget="menu" popovertargetaction="hide">Close</button></div>
  <nav class="main" aria-label="Main">
    <span class="nav-label" aria-hidden="true">Billing</span>
    ${link('overview', base, 'Overview')}${link('discrepancies', `${base}/discrepancies?active=1`, 'Issues', issuesBadge)}${link('customers', `${base}/customers`, 'Customers')}
    ${link('runs', `${base}/runs`, 'Reconciliations')}${link('close', `${base}/close`, 'Month-end close')}${link('reports', `${base}/reports`, 'Reports')}
    <span class="nav-rule" aria-hidden="true"></span><span class="nav-label" aria-hidden="true">Workspace</span>
    ${link('connect', `${base}/connect`, 'Integrations', healthBadge)}${link('settings', `/o/${org.id}/settings`, 'Settings')}${['owner', 'admin', 'auditor'].includes(org.role) ? link('audit', `/o/${org.id}/audit`, 'Audit log') : ''}
  </nav>
  ${who}
  </div>` : who}
</header>
<main class="wrap" id="main">
${ctx.trail?.length ? html`<nav class="trail" aria-label="Breadcrumb"><ol>${ctx.trail.map((t, i) => html`<li>${t.href && i < ctx.trail!.length - 1 ? html`<a href="${t.href}">${t.label}</a>` : html`<span aria-current="page">${t.label}</span>`}</li>`)}</ol></nav>` : ''}
${ctx.flash ? html`<p class="flash" role="status">${ctx.flash}</p>` : ''}
${body}
</main>
</body></html>`}`;
}
