/**
 * Backup and restore verification (docs/security/BACKUP_AND_RECOVERY.md). A backup is not "tested" because pg_dump
 * exited 0: this module takes a manifest of the live database when the backup is made, and after a restore checks
 * the restored database against it and against the hub's own invariants:
 *   - the migrations recorded (a restore of an older backup is fine: the hub applies the rest when it starts);
 *   - every table's row count, against the manifest;
 *   - every organization's audit hash chain, checked from its first entry, and its head against the manifest;
 *   - row-level security on every table with an org_id, and the hub_app role, so tenant isolation survived;
 *   - with the encryption keys given, that every stored credential still decrypts.
 * Counts and hashes only: no row content leaves the database through this.
 */
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';
import { verifyAuditChain } from './orgs.js';
import { checkStoredSecrets, type StoredSecretsCheck } from './rotate.js';
import type { Keyring } from './secrets.js';

export interface Manifest {
  takenAt: string;
  migrations: string[];
  tables: Record<string, number>;
  /** Each organization's latest audit hash. */
  auditHeads: Record<string, string | null>;
}

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function tableCounts(db: Db): Promise<Record<string, number>> {
  const tables = await db.system((tx) => tx.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' order by 1"));
  const out: Record<string, number> = {};
  for (const { name } of tables) {
    out[name] = Number((await db.system((tx) => tx.query<{ n: string }>(`select count(*) as n from "${name.replace(/"/g, '""')}"`)))[0]!.n);
  }
  return out;
}

async function auditHeads(db: Db): Promise<Record<string, string | null>> {
  const rows = await db.system((tx) => tx.query<{ id: string; hash: string | null }>(
    'select o.id, (select hash from audit_log a where a.org_id = o.id order by a.id desc limit 1) as hash from organizations o order by o.id'));
  return Object.fromEntries(rows.map((r) => [r.id, r.hash]));
}

/** The manifest of the database as it is now: taken next to each backup. */
export async function snapshotManifest(db: Db, now = new Date()): Promise<Manifest> {
  const migrations = (await db.system((tx) => tx.query<{ name: string }>('select name from schema_migrations order by name'))).map((r) => r.name);
  return { takenAt: now.toISOString(), migrations, tables: await tableCounts(db), auditHeads: await auditHeads(db) };
}

export interface RestoreReport {
  ok: boolean;
  problems: string[];
  /** Migrations in this code that the restored database has not had yet (applied when the hub starts). */
  pendingMigrations: string[];
  tables: Record<string, number>;
  auditChains: { organizations: number; broken: number };
  tenantTablesWithoutRls: string[];
  secrets?: StoredSecretsCheck;
}

export async function verifyRestore(db: Db, opts: { manifest?: Manifest; key?: Keyring; migrationsDir?: string } = {}): Promise<RestoreReport> {
  const problems: string[] = [];
  let recorded: string[] = [];
  try {
    recorded = (await db.system((tx) => tx.query<{ name: string }>('select name from schema_migrations order by name'))).map((r) => r.name);
  } catch {
    problems.push('no schema_migrations table: this is not a restored hub database');
    return { ok: false, problems, pendingMigrations: [], tables: {}, auditChains: { organizations: 0, broken: 0 }, tenantTablesWithoutRls: [] };
  }
  const files = readdirSync(opts.migrationsDir ?? MIGRATIONS).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const pendingMigrations = files.filter((f) => !recorded.includes(f));
  const unknown = recorded.filter((m) => !files.includes(m));
  if (unknown.length) problems.push(`the database has migrations this code does not know (restored into older code?): ${unknown.join(', ')}`);

  const tables = await tableCounts(db);
  if (opts.manifest) {
    for (const [t, n] of Object.entries(opts.manifest.tables)) {
      if (tables[t] === undefined) problems.push(`table ${t} is missing`);
      else if (tables[t] !== n) problems.push(`table ${t} has ${tables[t]} rows, the manifest says ${n}`);
    }
    const missing = opts.manifest.migrations.filter((m) => !recorded.includes(m));
    if (missing.length) problems.push(`migrations in the manifest but not in the restored database: ${missing.join(', ')}`);
  }

  const orgs = await db.system((tx) => tx.query<{ id: string }>('select id from organizations order by id'));
  let broken = 0;
  for (const o of orgs) {
    const r = await db.system((tx) => verifyAuditChain(tx, o.id)); // read-only: no checkpoint written
    if (r.broken) { broken++; problems.push(`organization ${o.id}: audit chain broken at entry ${r.broken.id}`); }
  }
  if (opts.manifest) {
    const heads = await auditHeads(db);
    for (const [org, head] of Object.entries(opts.manifest.auditHeads)) {
      if (!(org in heads)) problems.push(`organization ${org} is missing`);
      else if (heads[org] !== head) problems.push(`organization ${org}: audit log head differs from the manifest`);
    }
  }

  // Tenant tables are those hub_app may touch (hub.test.ts uses the same rule): each needs RLS and a policy, and a
  // restore that lost them (pg_restore run without privileges, say) would show every organization's rows to every other.
  const [role] = await db.system((tx) => tx.query<{ n: number }>("select count(*)::int as n from pg_roles where rolname = 'hub_app'"));
  const tenantTablesWithoutRls = !role?.n ? [] : (await db.system((tx) => tx.query<{ name: string }>(
    `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and (has_table_privilege('hub_app', c.oid, 'select,insert,update,delete') or has_any_column_privilege('hub_app', c.oid, 'select,insert,update'))
        and (not c.relrowsecurity or not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname))
      order by 1`))).map((r) => r.name);
  const tenantTables = !role?.n ? 0 : Number((await db.system((tx) => tx.query<{ n: string }>(
    "select count(*) as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege('hub_app', c.oid, 'select')")))[0]!.n);
  if (role?.n && tenantTables < 10) problems.push(`hub_app can read only ${tenantTables} tables: its privileges were not restored`);
  if (tenantTablesWithoutRls.length) problems.push(`row-level security is off on: ${tenantTablesWithoutRls.join(', ')}`);
  if (!role?.n) problems.push('the hub_app role is missing: tenant queries would fail');

  let secrets: StoredSecretsCheck | undefined;
  if (opts.key) {
    secrets = await checkStoredSecrets(db, opts.key);
    if (secrets.undecryptable) problems.push(`${secrets.undecryptable} stored credentials do not decrypt with the keys given`);
  }
  return { ok: problems.length === 0, problems, pendingMigrations, tables, auditChains: { organizations: orgs.length, broken }, tenantTablesWithoutRls, ...(secrets ? { secrets } : {}) };
}
