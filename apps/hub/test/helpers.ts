import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { createHubApp, type HubConfig } from '../src/app.js';
import { randomBytes } from 'node:crypto';
import { createPgliteDb, createPostgresDb, migrate, type Db } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import { main } from '../../../packages/cli/src/cli.js';

export const BASE = 'http://hub.test';
export const EX = join(__dirname, '../../../examples/revenue-assurance');

/**
 * The database for one test hub: an embedded Postgres (PGlite) by default; with HUB_TEST_DATABASE_URL (a server
 * the tests may create databases on), a fresh database on a real Postgres, so CI also runs everything there.
 */
export async function testDb(): Promise<Db> {
  const url = await testDatabaseUrl();
  return url ? createPostgresDb(url) : createPgliteDb();
}

/** A new, empty database on HUB_TEST_DATABASE_URL's server, or undefined without one. */
export async function testDatabaseUrl(): Promise<string | undefined> {
  const admin = process.env.HUB_TEST_DATABASE_URL;
  if (!admin) return undefined;
  const { default: pg } = await import('pg');
  const name = `mt_test_${randomBytes(6).toString('hex')}`;
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  await client.query(`create database ${name}`);
  await client.end();
  const url = new URL(admin);
  url.pathname = `/${name}`;
  return url.toString();
}

/** A test hub; `opts.db` runs it on a database the test opened itself (the backup drill). */
export async function startHub(extra: Partial<HubConfig> = {}, opts: { db?: Db } = {}) {
  const db: Db = opts.db ?? await testDb();
  // A hub started inside a test closes its own database when the test ends: each in-memory Postgres holds well over
  // 100 MB, and a file starting one per test would otherwise keep them all until the file ends (2.7 GB for
  // account-security.test.ts, past a CI runner's memory limit). Hubs started in beforeAll, and databases passed in,
  // are left to their owner. A test that starts several hubs closes each one itself when it is done with it
  // (`hub.db.close()`): they would otherwise all be open until the test ends.
  if (!opts.db) {
    try {
      onTestFinished(async () => { await db.close().catch(() => undefined); });
    } catch {
      // Not inside a test (beforeAll): the hub lives for the whole file.
    }
  }
  await migrate(db);
  const mailer = new MemoryMailer();
  // As server.ts does: the Enterprise Edition is loaded only when WorkOS is configured.
  const ee = extra.workos ? { enterprise: (await import('../src/ee/index.js')).enterprise } : {};
  const app = createHubApp({ db, mailer, log: silentLogger, baseUrl: BASE, secure: false, ...ee, ...extra });

  class Browser {
    cookie = '';
    async get(path: string) {
      const res = await app.request(`${BASE}${path}`, { headers: this.cookie ? { Cookie: this.cookie } : {} });
      return { res, text: await res.text() };
    }
    async csrf() { return /name="csrf" value="([0-9a-f]{32})"/.exec((await this.get('/onboarding')).text)![1]!; }
    async post(path: string, form: Record<string, string>) {
      const body = new URLSearchParams(form);
      if (this.cookie) body.set('csrf', await this.csrf());
      const res = await app.request(`${BASE}${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, ...(this.cookie ? { Cookie: this.cookie } : {}) } });
      return { res, text: await res.text() };
    }
    async signIn(email: string) {
      await this.post('/login', { email });
      const link = /http:\/\/hub\.test(\/auth\/verify\?token=\S+)/.exec(mailer.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
      // The link opens a page with a button; signing in is the POST (a mail scanner's GET signs nobody in).
      const token = new URL(`${BASE}${link}`).searchParams.get('token')!;
      const res = await app.request(`${BASE}/auth/verify`, { method: 'POST', body: new URLSearchParams({ token }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
      this.cookie = /kb_session=[^;]+/.exec(res.headers.get('set-cookie')!)![0];
      return this;
    }
    async setUp(org: string) {
      const { res } = await this.post('/onboarding', { org, project: 'Production billing' });
      const loc = res.headers.get('location')!;
      const orgId = /\/o\/([0-9a-f-]+)\//.exec(loc)![1]!;
      const created = await this.post(`${loc}/connect/token`, { name: 'CI' });
      return { orgId, base: loc, token: /(kbk_[0-9A-Za-z]{43})/.exec(created.text)![1]! };
    }
  }

  /** Runs `kirbege assure` against the example, uploading to this hub. */
  async function assure(token: string, args: string[] = []) {
    let out = '';
    let err = '';
    const code = await main(['assure', '-c', join(EX, 'kirbege.yml'), '--upload', '--hub-url', 'http://localhost', '--fail-on', 'never', ...args], {
      stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, env: { KIRBEGE_HUB_TOKEN: token },
      hubFetch: async (url, init) => {
        const res = await app.request(url.replace('http://localhost', BASE), { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
        return { status: res.status, text: () => res.text() };
      },
    });
    return { code, out, err };
  }
  const api = (token: string, path: string) => app.request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { db, mailer, app, Browser, assure, api };
}
