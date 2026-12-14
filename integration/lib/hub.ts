/**
 * A person using a running hub through its real HTTP interface: a cookie jar, the CSRF token each form carries,
 * and sign-in by the emailed link (read from the stubbed Resend). Redirects are not followed, so tests see them.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import pg from 'pg';
import { dbUrl, env, ROOT } from './env.js';
import { emailsTo, waitForEmail } from './stubs.js';

export interface Page { status: number; text: string; location: string | null; headers: Headers }

export class HubBrowser {
  cookie = '';
  email = '';
  private csrfToken = '';
  constructor(readonly base: string = env.main) {}

  get origin() { return new URL(this.base).origin; }

  async request(path: string, init: { method?: string; body?: URLSearchParams | string; headers?: Record<string, string> } = {}): Promise<Page> {
    const res = await fetch(`${this.base}${path}`, {
      method: init.method ?? 'GET', redirect: 'manual',
      headers: { ...(this.cookie ? { Cookie: this.cookie } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    for (const c of res.headers.getSetCookie()) {
      const m = /^kb_session=([^;]*)/.exec(c);
      if (m) { this.cookie = m[1] ? `kb_session=${m[1]}` : ''; this.csrfToken = ''; }
    }
    return { status: res.status, text: await res.text(), location: res.headers.get('location'), headers: res.headers };
  }

  get(path: string) { return this.request(path); }

  /** The session's CSRF token, as every signed-in page's forms carry it. */
  async csrf(): Promise<string> {
    if (!this.csrfToken) {
      const m = /name="csrf" value="([0-9a-f]{32})"/.exec((await this.get('/onboarding')).text);
      if (!m) throw new Error('no CSRF token on /onboarding: not signed in?');
      this.csrfToken = m[1]!;
    }
    return this.csrfToken;
  }

  /** A form post from this site, with the CSRF token when signed in (opts change either, to test the checks). */
  async post(path: string, form: Record<string, string | string[]> = {}, opts: { csrf?: boolean; origin?: string | null } = {}): Promise<Page> {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
    if (this.cookie && opts.csrf !== false) body.set('csrf', await this.csrf());
    const origin = opts.origin === undefined ? this.origin : opts.origin;
    return this.request(path, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(origin ? { Origin: origin } : {}) } });
  }

  /** The newest link in an email to this person, as a path on this hub. */
  static linkIn(text: string): URL {
    const m = /(http:\/\/localhost:\d+\/auth\/verify\?token=\S+)/.exec(text);
    if (!m) throw new Error(`no sign-in link in: ${text.slice(0, 200)}`);
    return new URL(m[1]!);
  }

  /** Signs in by email link: asks for one, reads it from the stubbed Resend, opens it and presses the button. */
  async signIn(email: string): Promise<this> {
    const before = (await emailsTo(email)).length;
    const asked = await this.post('/login', { email });
    if (asked.status !== 200) throw new Error(`POST /login answered ${asked.status}`);
    const mail = await waitForEmail(email, (m) => m.subject === 'Your Kirbege sign-in link', before);
    const link = HubBrowser.linkIn(mail.text);
    const done = await this.post('/auth/verify', { token: link.searchParams.get('token')! });
    if (done.status !== 303 || !this.cookie) throw new Error(`signing in ${email} failed: ${done.status}`);
    this.email = email;
    return this;
  }

  /** Confirms the session by email link (sensitive actions need one in the last 10 minutes). */
  async confirmByEmail(): Promise<void> {
    const before = (await emailsTo(this.email)).length;
    await this.post('/confirm/email', {});
    const mail = await waitForEmail(this.email, (m) => m.subject === 'Confirm it is you on Kirbege', before);
    const r = await this.post('/auth/verify', { token: HubBrowser.linkIn(mail.text).searchParams.get('token')! });
    if (r.status !== 303) throw new Error(`confirming failed: ${r.status}`);
  }

  /** A new organization with its first project and a write token for it, as onboarding makes them. */
  async setUp(orgName: string, projectName = 'Production billing'): Promise<Org> {
    const made = await this.post('/onboarding', { org: orgName, project: projectName });
    if (made.status !== 303) throw new Error(`onboarding answered ${made.status}: ${made.text.slice(0, 300)}`);
    const projectPath = made.location!;
    const m = /^\/o\/([0-9a-f-]+)\/p\/([^/]+)/.exec(projectPath);
    if (!m) throw new Error(`unexpected onboarding redirect ${projectPath}`);
    const created = await this.post(`${projectPath}/connect/token`, { name: 'CI' });
    const token = /(kbk_[0-9A-Za-z]{43})/.exec(created.text)?.[1];
    if (!token) throw new Error('no token on the connect page');
    return { orgId: m[1]!, slug: m[2]!, projectPath, settings: `/o/${m[1]}/settings`, token, name: orgName };
  }
}

export interface Org { orgId: string; slug: string; projectPath: string; settings: string; token: string; name: string }

/** A call to the hub's API with a project token. */
export async function api(token: string, path: string, init: { method?: string; body?: string; base?: string } = {}) {
  const res = await fetch(`${init.base ?? env.main}${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    ...(init.body ? { body: init.body } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json: json as Record<string, unknown> & { data?: unknown }, text, headers: res.headers };
}

export interface Finding { id: string; customer: string; category: string; confidence: string; status: string; workflow: string; impactMinor: string | number | null; awaitingApproval: string | null }

export async function findings(token: string, base = env.main): Promise<Finding[]> {
  const r = await api(token, '/api/v1/discrepancies', { base });
  if (r.status !== 200) throw new Error(`discrepancies answered ${r.status}`);
  return r.json.data as Finding[];
}

// ------------------------------------------------------------------ the CLI, as a separate process

export const EXAMPLE = join(ROOT, 'examples/revenue-assurance');

export interface CliResult { code: number; stdout: string; stderr: string }

/** Runs the built CLI (packages/cli/dist/bin.js) with a clean environment plus `extraEnv`. */
export function cli(args: string[], extraEnv: Record<string, string> = {}, cwd = ROOT): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'packages/cli/dist/bin.js'), ...args], {
      cwd, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '/tmp', NO_COLOR: '1', ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** `kirbege assure` on the revenue-assurance example, uploaded to a hub with this token. */
export function assureUpload(token: string, args: string[] = [], base = env.main) {
  return cli(['assure', '-c', join(EXAMPLE, 'kirbege.yml'), '--upload', '--hub-url', base, '--fail-on', 'never', ...args], { KIRBEGE_HUB_TOKEN: token });
}

// ------------------------------------------------------------------ the database, for checks the HTTP interface cannot show

/** One query as the database owner: for checks like "stored encrypted" or to age a row for the retention purge. */
export async function sql<T = Record<string, unknown>>(database: string, text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: dbUrl(database) });
  await c.connect();
  try { return (await c.query(text, params)).rows as T[]; } finally { await c.end(); }
}

/** An organization's plan, which billing sets outside the hub (there is no page for it): trial allows 3 members and 1 project. */
export async function setPlan(orgId: string, plan: 'trial' | 'starter' | 'growth' | 'business' | 'enterprise', database = 'hub_main') {
  await sql(database, 'update organizations set plan = $2 where id = $1', [orgId, plan]);
}

// ------------------------------------------------------------------ the stack itself

export function compose(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', '-p', env.project, '-f', env.composeFile, ...args], { env: { ...process.env, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}
