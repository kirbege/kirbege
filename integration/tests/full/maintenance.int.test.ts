/**
 * Maintenance on the quiet hub (hub-aux): the scheduled retention purge, run by the hub's own scheduler after a
 * restart, and a backup with scripts/backup/backup.sh restored with restore.sh into a new database, verified, and
 * served by a hub that answers the old API token with the same findings. Sequential: the purge restarts the hub,
 * and the backup needs nothing writing while it runs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { dbUrl, env, ROOT, uid } from '../../lib/env.js';
import { api, assureUpload, compose, findings, HubBrowser, sql, type Org } from '../../lib/hub.js';
import { waitFor } from '../../lib/stubs.js';

const id = uid();
const owner = new HubBrowser(env.aux);
let old: Org;
let fresh: Org;

beforeAll(async () => {
  await owner.signIn(`owner-${id}@maint.it.test`);
  old = await owner.setUp(`Old ${id}`);
  fresh = await owner.setUp(`Fresh ${id}`);
  for (const o of [old, fresh]) expect((await assureUpload(o.token, [], env.aux)).code).toBe(0);
  await owner.post(`${fresh.settings}/channels`, { name: 'Billing', url: `https://hooks.slack.com/services/T${id}/B${id}/backup${id}` });
});

describe('maintenance', () => {
  it('the retention purge, run by the scheduler, removes data past the retention period and nothing else', async () => {
    expect((await owner.post(`${old.settings}/retention`, { days: '30' })).status).toBe(303);
    await sql('hub_aux', "update runs set uploaded_at = now() - interval '400 days' where org_id = $1", [old.orgId]);
    await sql('hub_aux', "update discrepancies set last_seen_at = now() - interval '400 days' where org_id = $1", [old.orgId]);
    await sql('hub_aux', "update scheduled_jobs set next_run_at = now() - interval '1 minute' where name = 'retention-purge'");
    const restarted = await compose(['restart', '-t', '2', 'hub-aux']);
    expect(restarted.code, restarted.stderr).toBe(0);
    await waitFor('hub-aux healthy', async () => (await fetch(`${env.aux}/healthz`).catch(() => null))?.ok, 60_000);
    await waitFor('the purge', async () => (await sql<{ n: number }>('hub_aux', 'select count(*)::int as n from runs where org_id = $1', [old.orgId]))[0]!.n === 0, 30_000);
    expect((await sql<{ n: number }>('hub_aux', 'select count(*)::int as n from discrepancies where org_id = $1', [old.orgId]))[0]!.n).toBe(0);
    expect((await findings(fresh.token, env.aux)).length).toBe(4);
    const logs = await compose(['logs', '--no-color', 'hub-aux']);
    expect(logs.stdout).toContain('retention purge');
    expect(logs.stdout).toContain('audit chains checked');
    expect(logs.stdout).not.toContain(`owner-${id}`);
  });

  it('backs up encrypted, restores into a new database, verifies it, and a hub on it serves the same findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-it-backup-'));
    const pass = join(dir, 'pass');
    writeFileSync(pass, `integration-${id}-${id}-passphrase`, { mode: 0o600 });
    const out = join(dir, 'backups');
    const tools = { PG_TOOLS_IMAGE: 'docker.io/library/postgres:17-alpine', PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    const b = spawnSync('bash', [join(ROOT, 'scripts/backup/backup.sh'), out], { env: { ...tools, DATABASE_URL: dbUrl('hub_aux'), BACKUP_PASSPHRASE_FILE: pass }, encoding: 'utf8' });
    expect(b.status, b.stderr).toBe(0);
    const file = join(out, readdirSync(out).find((f) => f.endsWith('.dump.gpg'))!);
    const bytes = readFileSync(file);
    for (const plain of ['discrepancies', `owner-${id}`, `backup${id}`]) expect(bytes.includes(plain), plain).toBe(false);

    const target = `restore_${id}`;
    await sql('postgres', `create database ${target}`);
    const r = spawnSync('bash', [join(ROOT, 'scripts/backup/restore.sh'), file], { env: { ...tools, RESTORE_DATABASE_URL: dbUrl(target), BACKUP_PASSPHRASE_FILE: pass, HUB_ENCRYPTION_KEY: env.encryptionKey }, encoding: 'utf8' });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const report = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as { ok: boolean; problems: string[]; secrets: { stored: number; undecryptable: number } };
    expect(report).toMatchObject({ ok: true, problems: [], secrets: { stored: 1, undecryptable: 0 } });

    // A wrong passphrase restores nothing.
    writeFileSync(pass, 'not-the-right-passphrase-at-all', { mode: 0o600 });
    await sql('postgres', `create database ${target}_b`);
    const wrong = spawnSync('bash', [join(ROOT, 'scripts/backup/restore.sh'), file], { env: { ...tools, RESTORE_DATABASE_URL: dbUrl(`${target}_b`), BACKUP_PASSPHRASE_FILE: pass }, encoding: 'utf8' });
    expect(wrong.status).not.toBe(0);

    // The built hub (the same code as the image) on the restored database: the old token reads the same findings.
    const port = await new Promise<number>((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
    const base = `http://localhost:${port}`;
    const hub = spawn(process.execPath, [join(ROOT, 'apps/hub/dist/server.js')], {
      env: { PATH: process.env.PATH ?? '', DATABASE_URL: dbUrl(target), PORT: String(port), HUB_BASE_URL: base, HUB_SCHEDULER: '0', HUB_ENCRYPTION_KEY: env.encryptionKey },
      stdio: 'ignore',
    });
    try {
      await waitFor('the restored hub', async () => (await fetch(`${base}/healthz`).catch(() => null))?.ok, 30_000);
      const restored = await api(fresh.token, '/api/v1/discrepancies', { base });
      expect(restored.status).toBe(200);
      expect((restored.json.data as { id: string }[]).map((d) => d.id).sort()).toEqual((await findings(fresh.token, env.aux)).map((d) => d.id).sort());
    } finally {
      hub.kill('SIGTERM');
    }
  }, 180_000);
});
