/**
 * `npm run verify-restore -w @kirbege/hub` (docs/security/BACKUP_AND_RECOVERY.md):
 *   --manifest FILE   write the manifest of the database at DATABASE_URL (next to each backup);
 *   --expect FILE     check the database at DATABASE_URL (a restore) against a manifest, and the hub's invariants.
 * With HUB_ENCRYPTION_KEY (and HUB_ENCRYPTION_KEYS_PREVIOUS) set, also checks that every stored credential decrypts.
 * Prints counts and problems only. Exit 0: verified; 1: a problem; 2: usage.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createPostgresDb } from './db.js';
import { snapshotManifest, verifyRestore, type Manifest } from './backup-verify.js';
import { parseKeyring } from './secrets.js';

const args = process.argv.slice(2);
const at = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const url = process.env.DATABASE_URL;
if (!url || (!at('--manifest') && !at('--expect'))) {
  console.error('Usage: DATABASE_URL=... verify-restore (--manifest out.json | --expect manifest.json)');
  process.exit(2);
}
const db = await createPostgresDb(url);
try {
  const out = at('--manifest');
  if (out) {
    const m = await snapshotManifest(db);
    writeFileSync(out, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
    console.log(`Manifest written: ${Object.keys(m.tables).length} tables, ${Object.keys(m.auditHeads).length} organizations, ${m.migrations.length} migrations.`);
  } else {
    const manifest = JSON.parse(readFileSync(at('--expect')!, 'utf8')) as Manifest;
    const key = parseKeyring(process.env.HUB_ENCRYPTION_KEY, process.env.HUB_ENCRYPTION_KEYS_PREVIOUS);
    const r = await verifyRestore(db, { manifest, ...(key ? { key } : {}) });
    console.log(JSON.stringify({ ok: r.ok, problems: r.problems, pendingMigrations: r.pendingMigrations, auditChains: r.auditChains, secrets: r.secrets ?? 'not checked (no HUB_ENCRYPTION_KEY)' }, null, 2));
    process.exitCode = r.ok ? 0 : 1;
  }
} finally {
  await db.close();
}
