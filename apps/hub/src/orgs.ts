/**
 * Organizations, members, projects and API tokens. Creating an organization and adding a user by email are
 * system operations (the user row is shared across organizations); everything else runs inside withTenant.
 */
import type { EncryptionKey } from './secrets.js';
import { lockFindings, recount, settledBeside } from './counted-once.js';
import { SLOW_STATEMENT_TIMEOUT_MS, type Db, type Tx } from './db.js';
import { digitsOf, mainCurrency, NO_THRESHOLD, thresholdInDigits } from './totals.js';
import { hashSecret, newSecret, sha256, uuid } from './crypto.js';
import { SESSION_IDLE_MS, type Role } from './auth.js';

export class HubError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 = 400) {
    super(message);
    this.name = 'HubError';
  }
}

/** Limits per plan. Paid plans are not on sale yet; trial limits keep one tenant from crowding others. */
/** evidenceBytes: evidence packs kept at once (Markdown and CSV together), across the organization. */
/**
 * The hosted plans. Priced by usage revenue watched, in bands: the average of the last three
 * months of expected usage charges (usage-revenue.ts). Nothing here limits how many invoices or events are read.
 * Going over a band never stops monitoring or alerts: after two months in a row, the hub asks for an upgrade.
 */
export interface PlanLimits {
  label: string;
  /** USD a month; null: quoted (Enterprise) or free (trial). */
  priceUsd: number | null;
  /** The band's top, in USD of usage revenue watched a month; null: no band. */
  usageRevenueUsd: number | null;
  projects: number;
  uploadsPer30Days: number;
  members: number;
  evidenceBytes: number;
}
export const PLAN_LIMITS: Record<string, PlanLimits> = {
  trial: { label: 'Trial', priceUsd: null, usageRevenueUsd: null, projects: 1, uploadsPer30Days: 100, members: 3, evidenceBytes: 100 * 1024 ** 2 },
  starter: { label: 'Starter', priceUsd: 99, usageRevenueUsd: 100_000, projects: 1, uploadsPer30Days: 1000, members: 3, evidenceBytes: 1024 ** 3 },
  growth: { label: 'Growth', priceUsd: 399, usageRevenueUsd: 1_000_000, projects: 5, uploadsPer30Days: 5000, members: 20, evidenceBytes: 10 * 1024 ** 3 },
  business: { label: 'Business', priceUsd: 999, usageRevenueUsd: 5_000_000, projects: 20, uploadsPer30Days: 20000, members: 100, evidenceBytes: 100 * 1024 ** 3 },
  enterprise: { label: 'Enterprise', priceUsd: null, usageRevenueUsd: null, projects: 200, uploadsPer30Days: 200000, members: 1000, evidenceBytes: 1024 ** 4 },
};
/** The next plan up, for an upgrade notice. */
export const NEXT_PLAN: Record<string, string> = { trial: 'starter', starter: 'growth', growth: 'business', business: 'enterprise' };
export const limitsFor = (plan: string) => PLAN_LIMITS[plan] ?? PLAN_LIMITS.trial!;

export type Actor = { type: 'user'; id: string } | { type: 'token'; id: string } | { type: 'system'; id?: string };

/** JSON with object keys sorted at every level, so Postgres jsonb's own key order cannot change a hash. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

export interface AuditEntryFields { orgId: string; actorType: string; actorId: string | null; action: string; target: string | null; detail: unknown; at: string }

/** SHA-256 over the previous entry's hash and this entry's fields: the audit log's hash chain. */
export function auditHash(prevHash: string | null, e: AuditEntryFields): string {
  return sha256(canonicalJson([prevHash ?? '', e.orgId, e.actorType, e.actorId, e.action, e.target, e.detail, e.at]));
}

/**
 * Appends an audit entry, chained to the organization's previous one. A per-organization transaction lock keeps
 * the chain a single line when two requests write at once.
 */
export async function audit(tx: Tx, orgId: string, actor: Actor, action: string, target?: string, detail: Record<string, unknown> = {}): Promise<void> {
  await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`audit:${orgId}`]);
  const [last] = await tx.query<{ hash: string | null }>('select hash from audit_log where org_id = $1 order by id desc limit 1', [orgId]);
  const entry: AuditEntryFields = {
    orgId, actorType: actor.type, actorId: actor.id ?? null, action, target: target ?? null,
    // The transaction's clock (the hub's): an entry carries the time of the request that wrote it.
    detail: JSON.parse(JSON.stringify(detail)) as unknown, at: tx.now().toISOString(),
  };
  const prev = last?.hash ?? null;
  await tx.query('insert into audit_log (org_id, actor_type, actor_id, action, target, detail, at, prev_hash, hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
    orgId, entry.actorType, entry.actorId, action, entry.target, JSON.stringify(entry.detail), entry.at, prev, auditHash(prev, entry),
  ]);
}

export interface ChainReport {
  entries: number;
  /** The latest entry's hash: record it outside the hub to detect a rewrite of the whole chain after it. */
  headHash: string | null;
  headAt: Date | null;
  broken: { id: string; at: Date; reason: string } | null;
  /** When the whole chain was last checked from its first entry; entries after that check were checked now. */
  fullCheckAt?: Date | null;
}

/** Where a check may start instead of the first entry: the end of a chain already found intact. */
export interface ChainStart { afterId: string; prevHash: string; entries: number }

/** Recomputes every hash in the organization's audit log, oldest first, and reports the first entry that does not fit. */
export async function verifyAuditChain(tx: Tx, orgId: string, from?: ChainStart): Promise<ChainReport> {
  type Row = { id: string; actor_type: string; actor_id: string | null; action: string; target: string | null; detail: unknown; at: Date; prev_hash: string | null; hash: string | null };
  let after = from?.afterId ?? '0';
  let entries = from?.entries ?? 0;
  let started = Boolean(from);
  let prev: string | null = from?.prevHash ?? null;
  let head: { hash: string | null; at: Date | null } = { hash: from?.prevHash ?? null, at: null };
  for (;;) {
    const rows = await tx.query<Row>('select a.id::text as id, a.actor_type, a.actor_id, a.action, a.target, a.detail, a.at, a.prev_hash, a.hash from audit_log a where a.org_id = $1 and a.id > $2::bigint order by a.id limit 5000', [orgId, after]);
    if (rows.length === 0) break;
    // Numeric order: the selected id is text, and must not be sorted as text.
    for (const r of rows) {
      entries++;
      after = r.id;
      const broken = (reason: string): ChainReport => ({ entries, headHash: head.hash, headAt: head.at, broken: { id: r.id, at: r.at, reason } });
      // Every entry is written with its hash (audit()): one without was put there, or had its hash taken away.
      if (r.hash === null) return broken('this entry has no hash');
      if (!started) {
        started = true;
        if (r.prev_hash !== null) return broken('the first entry points to an earlier entry that is not there');
      } else if (r.prev_hash !== prev) {
        return broken('this entry does not follow the one before it: an entry was removed, inserted or reordered');
      }
      const expected = auditHash(r.prev_hash, { orgId, actorType: r.actor_type, actorId: r.actor_id, action: r.action, target: r.target, detail: r.detail, at: new Date(r.at).toISOString() });
      if (expected !== r.hash) return broken('this entry was changed after it was written');
      prev = r.hash;
      head = { hash: r.hash, at: r.at };
    }
  }
  return { entries, headHash: head.hash, headAt: head.at, broken: null };
}

/**
 * The chain check a page view runs: from the latest checkpoint when the entry it ends on still carries its hash,
 * else from the start. `full` checks from the start, and records a checkpoint when the chain is intact.
 */
export async function checkAuditChain(tx: Tx, orgId: string, full = false): Promise<ChainReport> {
  const [cp] = full ? [] : await tx.query<{ last_id: string; last_hash: string; entries: number; verified_at: Date }>(
    'select last_id::text as last_id, last_hash, entries, verified_at from audit_checkpoints where org_id = $1 order by id desc limit 1', [orgId]);
  if (cp) {
    // The entry the checkpoint ends on must still be what was checked: its stored hash, recomputed from its contents.
    const [end] = await tx.query<{ actor_type: string; actor_id: string | null; action: string; target: string | null; detail: unknown; at: Date; prev_hash: string | null; hash: string | null }>(
      'select actor_type, actor_id, action, target, detail, at, prev_hash, hash from audit_log where org_id = $1 and id = $2::bigint', [orgId, cp.last_id]);
    const intact = end && end.hash === cp.last_hash
      && auditHash(end.prev_hash, { orgId, actorType: end.actor_type, actorId: end.actor_id, action: end.action, target: end.target, detail: end.detail, at: new Date(end.at).toISOString() }) === end.hash;
    if (end && intact) {
      const r = await verifyAuditChain(tx, orgId, { afterId: cp.last_id, prevHash: cp.last_hash, entries: cp.entries });
      return { ...r, headAt: r.headAt ?? end.at, fullCheckAt: cp.verified_at };
    }
  }
  const r = await verifyAuditChain(tx, orgId);
  const [last] = r.broken || !r.headHash ? [] : await tx.query<{ id: string }>('select id::text as id from audit_log where org_id = $1 and hash = $2 order by id desc limit 1', [orgId, r.headHash]);
  if (last) {
    const [row] = await tx.query<{ verified_at: Date }>('insert into audit_checkpoints (org_id, last_id, last_hash, entries) values ($1, $2::bigint, $3, $4) returning verified_at', [orgId, last.id, r.headHash, r.entries]);
    return { ...r, fullCheckAt: row!.verified_at };
  }
  return { ...r, fullCheckAt: null };
}

export function slugify(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'project';
}

/**
 * The most organizations one person may own. Each new organization is a trial with its own allowance of uploads,
 * members and invitation emails: without a limit, one account multiplies every other limit by creating more.
 */
export const MAX_OWNED_ORGANIZATIONS = 10;

/** A new organization with its first project; the creator is its owner. */
export async function createOrganization(db: Db, userId: string, orgName: string, projectName: string): Promise<{ orgId: string; projectSlug: string }> {
  const name = orgName.trim();
  const project = projectName.trim();
  if (!name || name.length > 120) throw new HubError('Organization name must be 1 to 120 characters');
  // The name is written into emails to people the owner invites, who have not heard of the hub: a link or a line
  // break in it would make the hub's own mail carry someone's message. (Markup needs no rule: every page and email
  // writes the name as text.)
  if (/[\u0000-\u001f\u007f]|:\/\/|\bwww\./i.test(name)) throw new HubError('An organization name cannot hold a link or a line break');
  if (!project || project.length > 80) throw new HubError('Project name must be 1 to 80 characters');
  const orgId = uuid();
  const slug = slugify(project);
  await db.system(async (tx) => {
    // One at a time per person, so two requests at once cannot both pass the count.
    await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`org-create:${userId}`]);
    const [{ n }] = await tx.query<{ n: number }>("select count(*)::int as n from memberships where user_id = $1 and role = 'owner'", [userId]) as [{ n: number }];
    if (n >= MAX_OWNED_ORGANIZATIONS) throw new HubError(`You own ${n} organizations, the most one person can. Delete one you no longer use, or have a colleague create this one.`, 403);
    await tx.query('insert into organizations (id, name) values ($1, $2)', [orgId, name]);
    await tx.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'owner')", [orgId, userId]);
    await tx.query('insert into projects (id, org_id, name, slug) values ($1, $2, $3, $4)', [uuid(), orgId, project, slug]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'organization.created', orgId, { name });
  });
  return { orgId, projectSlug: slug };
}

export interface Project { id: string; name: string; slug: string; /** Findings below it fold into one line in the dashboard (minor units of materiality_currency); 0 folds nothing. */ materiality_minor?: string | number; materiality_currency?: string | null; materiality_digits?: number | null }

export async function listProjects(tx: Tx): Promise<Project[]> {
  return tx.query<Project>('select id, name, slug from projects order by created_at');
}

export async function projectBySlug(tx: Tx, slug: string): Promise<Project | null> {
  return (await tx.query<Project>(`select id, name, slug, materiality_minor, materiality_currency,
    (select r.minor_unit_digits from runs r where r.project_id = projects.id and lower(r.currency) = materiality_currency order by r.uploaded_at desc limit 1) as materiality_digits
    from projects where slug = $1`, [slug]))[0] ?? null;
}

export async function createProject(db: Db, orgId: string, userId: string, name: string): Promise<Project> {
  return db.tenant(orgId, async (tx) => {
    const [org] = await tx.query<{ plan: string }>('select plan from organizations');
    const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from projects') as [{ n: number }];
    if (n >= limitsFor(org!.plan).projects) throw new HubError(`Your plan allows ${limitsFor(org!.plan).projects} project(s)`, 403);
    const n2 = name.trim();
    if (!n2 || n2.length > 80) throw new HubError('Project name must be 1 to 80 characters');
    let slug = slugify(n2);
    if (await projectBySlug(tx, slug)) slug = `${slug.slice(0, 33)}-${uuid().slice(0, 6)}`;
    const p = { id: uuid(), name: n2, slug };
    await tx.query('insert into projects (id, org_id, name, slug) values ($1, $2, $3, $4)', [p.id, orgId, p.name, p.slug]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'project.created', p.id, { name: p.name });
    return p;
  }, userId);
}

export interface TokenRow { id: string; name: string; prefix: string; project: string; scope: 'read' | 'write'; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }

export async function listTokens(tx: Tx): Promise<TokenRow[]> {
  return tx.query<TokenRow>('select t.id, t.name, t.prefix, p.name as project, t.scope, t.created_at, t.last_used_at, t.revoked_at from api_tokens t join projects p on p.id = t.project_id where t.ci_rule_id is null order by t.created_at desc');
}

/** Returns the token secret once; only its hash is kept. */
export async function createToken(db: Db, orgId: string, userId: string, projectId: string, name: string, scope: 'read' | 'write' = 'write'): Promise<string> {
  const n = name.trim();
  if (scope !== 'read' && scope !== 'write') throw new HubError('A token reads, or reads and uploads');
  if (!n || n.length > 80) throw new HubError('Token name must be 1 to 80 characters');
  // Checked here, not by Postgres: a missing or malformed id there is an "invalid input syntax for type uuid" 500.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId)) throw new HubError('Choose a project for the token');
  const secret = newSecret('kbk_');
  await db.tenant(orgId, async (tx) => {
    if ((await tx.query('select 1 from projects where id = $1', [projectId])).length === 0) throw new HubError('Unknown project', 404);
    const id = uuid();
    await tx.query('insert into api_tokens (id, org_id, project_id, name, token_hash, prefix, created_by, scope) values ($1, $2, $3, $4, $5, $6, $7, $8)', [
      id, orgId, projectId, n, hashSecret(secret), secret.slice(0, 8), userId, scope,
    ]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'token.created', id, { name: n, scope });
  }, userId);
  return secret;
}

export async function revokeToken(db: Db, orgId: string, userId: string, tokenId: string): Promise<void> {
  await db.tenant(orgId, async (tx) => {
    const rows = await tx.query('update api_tokens set revoked_at = now() where id = $1 and revoked_at is null returning id', [tokenId]);
    if (rows.length === 0) throw new HubError('Unknown or already revoked token', 404);
    await audit(tx, orgId, { type: 'user', id: userId }, 'token.revoked', tokenId);
  }, userId);
}

export interface MemberRow { user_id: string; email: string; role: Role; alerts: boolean; digest: boolean; alert_min_amount: string; alert_min_confidence: string; access_until: Date | null }

export async function listMembers(tx: Tx): Promise<MemberRow[]> {
  return tx.query<MemberRow>('select m.user_id, u.email, m.role, m.alerts, m.digest, m.alert_min_amount::text as alert_min_amount, m.alert_min_confidence, m.access_until from memberships m join users u on u.id = m.user_id order by u.email');
}

/** Adds a member by email, creating the user if needed. The caller has checked the actor is an admin. */
/** An auditor's access end date from a form (YYYY-MM-DD, end of that day UTC), or null. Only auditors have one. */
export function parseAccessUntil(text: string | undefined, role: Role, now: Date): Date | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  if (role !== 'auditor') throw new HubError('Only auditor access has an end date');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || Number.isNaN(Date.parse(`${t}T23:59:59Z`))) throw new HubError('Enter the end date as YYYY-MM-DD');
  const d = new Date(`${t}T23:59:59Z`);
  if (d <= now) throw new HubError('The end date must be in the future');
  return d;
}

export async function addMember(db: Db, orgId: string, actorId: string, email: string, role: Role, accessUntil: Date | null = null): Promise<{ userId: string }> {
  if (role === 'owner') throw new HubError('There is one owner per organization');
  return db.system(async (tx) => {
    const [org] = await tx.query<{ plan: string }>('select plan from organizations where id = $1', [orgId]);
    const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from memberships where org_id = $1', [orgId]) as [{ n: number }];
    if (n >= limitsFor(org!.plan).members) throw new HubError(`Your plan allows ${limitsFor(org!.plan).members} members`, 403);
    const existing = await tx.query<{ id: string }>('select id from users where email = $1', [email]);
    const userId = existing[0]?.id ?? uuid();
    if (!existing[0]) await tx.query('insert into users (id, email) values ($1, $2)', [userId, email]);
    // Auditors read; they are not sent alerts or the digest unless they turn them on.
    const added = await tx.query('insert into memberships (org_id, user_id, role, access_until, alerts, digest) values ($1, $2, $3, $4, $5, $5) on conflict do nothing returning user_id', [orgId, userId, role, accessUntil, role !== 'auditor']);
    if (added.length === 0) throw new HubError('Already a member', 409);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'member.added', userId, { role, ...(accessUntil ? { accessUntil: accessUntil.toISOString() } : {}) });
    return { userId };
  });
}

export async function updateMember(db: Db, orgId: string, actorId: string, userId: string, change: { role?: Role; accessUntil?: Date | null; remove?: boolean; alerts?: boolean; digest?: boolean }): Promise<void> {
  await db.tenant(orgId, async (tx) => {
    // Locked: the role is read and acted on as one step. An ownership transfer to this member either finishes first
    // (this then sees the owner, and refuses) or waits; read without the lock, a role from before the transfer would
    // let the new owner be removed or demoted, leaving the organization with no owner.
    const [target] = await tx.query<{ role: Role }>('select role from memberships where user_id = $1 for update', [userId]);
    if (!target) throw new HubError('Unknown member', 404);
    if (target.role === 'owner' && (change.remove || change.role)) throw new HubError('The owner cannot be removed or changed');
    if (change.role === 'owner') throw new HubError('There is one owner per organization');
    if (change.remove) {
      await tx.query('delete from memberships where user_id = $1', [userId]);
      await audit(tx, orgId, { type: 'user', id: actorId }, 'member.removed', userId);
      return;
    }
    if (change.role) {
      // An end date belongs to auditor access only: changing to another role clears it.
      await tx.query('update memberships set role = $2, access_until = case when $2 = \'auditor\' then $3::timestamptz else null end where user_id = $1', [userId, change.role, change.accessUntil ?? null]);
      await audit(tx, orgId, { type: 'user', id: actorId }, 'member.role_changed', userId, { role: change.role, ...(change.accessUntil ? { accessUntil: change.accessUntil.toISOString() } : {}) });
    }
    if (change.alerts !== undefined) await tx.query('update memberships set alerts = $2 where user_id = $1', [userId, change.alerts]);
    if (change.digest !== undefined) await tx.query('update memberships set digest = $2 where user_id = $1', [userId, change.digest]);
  }, actorId);
}

/**
 * Makes another member the organization's owner; the current owner becomes an admin. One transaction, with the
 * organization row locked, so it cannot cross the new owner deleting their account. The new owner must be a member
 * (not a viewer or an auditor: an owner works on the organization) whose access has not ended.
 */
export async function transferOwnership(db: Db, orgId: string, ownerId: string, toUserId: string): Promise<void> {
  if (ownerId === toUserId) throw new HubError('You are already the owner');
  await db.system(async (tx) => {
    // "for no key update": transfers and account deletions in this organization wait for one another, but a foreign-key
    // check on the organization row does not. Every other audited action takes the audit lock first and then inserts
    // an audit row that references the organization; with "for update" here that insert would wait for this
    // transaction while this one waits for the audit lock: a deadlock, and one of the two requests fails.
    const [org] = await tx.query<{ id: string }>('select id from organizations where id = $1 for no key update', [orgId]);
    if (!org) throw new HubError('No such organization', 404);
    // Locked: a member deleting their account at the same time either finishes first (their row is then gone) or
    // waits for this transfer and sees they are the owner.
    const rows = await tx.query<{ user_id: string; role: Role; access_until: Date | null }>('select user_id, role, access_until from memberships where org_id = $1 and user_id in ($2, $3) order by user_id for update', [orgId, ownerId, toUserId]);
    if (rows.find((r) => r.user_id === ownerId)?.role !== 'owner') throw new HubError('Only the owner can transfer ownership', 403);
    const to = rows.find((r) => r.user_id === toUserId);
    if (!to) throw new HubError('Unknown member', 404);
    if (to.role !== 'admin' && to.role !== 'member') throw new HubError('Ownership goes to an admin or a member: change their role first');
    // Demote first: the database allows one owner per organization (migration 037).
    await tx.query("update memberships set role = 'admin', access_until = null where org_id = $1 and user_id = $2", [orgId, ownerId]);
    const promoted = await tx.query("update memberships set role = 'owner', access_until = null where org_id = $1 and user_id = $2 returning 1", [orgId, toUserId]);
    // Never leave the organization without an owner: if the new owner's row is gone, roll the demotion back too.
    if (promoted.length !== 1) throw new HubError('Unknown member', 404);
    await audit(tx, orgId, { type: 'user', id: ownerId }, 'organization.ownership_transferred', toUserId, { from: ownerId });
  });
}

/**
 * Takes a comment's text out (an admin, for personal information included by mistake). The comment stays, marked
 * as removed, so the finding's history still shows it was there; the audit log records who removed it, not the text.
 */
export async function redactComment(db: Db, orgId: string, actorId: string, projectId: string, findingId: string, commentId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(commentId)) throw new HubError('No such comment', 404);
  await db.tenant(orgId, async (tx) => {
    const rows = await tx.query("update finding_comments set body = '[Comment removed by an admin.]', redacted_at = now(), redacted_by = $4 where id = $1 and project_id = $2 and discrepancy_id = $3 and redacted_at is null returning id", [commentId, projectId, findingId, actorId]);
    if (rows.length === 0) throw new HubError('No such comment', 404);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'comment.redacted', commentId, { finding: findingId });
  }, actorId);
}

/** An alert rule from a form: a minimum amount in major units (empty = 0) and a minimum confidence. */
export function parseAlertRule(minAmount: string, minConfidence: string): { minAmount: string; minConfidence: string } {
  const amount = minAmount.trim() === '' ? '0' : minAmount.trim();
  if (!/^\d{1,14}(\.\d{1,6})?$/.test(amount)) throw new HubError('Enter the minimum amount as a number, such as 50 or 12.50');
  if (!['confirmed', 'potential', 'investigate'].includes(minConfidence)) throw new HubError('Unknown confidence');
  return { minAmount: amount, minConfidence };
}

/** A member's own email alert rule. Anyone may set their own. */
export async function setMemberAlertRule(db: Db, orgId: string, userId: string, rule: { minAmount: string; minConfidence: string }): Promise<void> {
  await db.tenant(orgId, async (tx) => {
    await tx.query('update memberships set alert_min_amount = $2::numeric, alert_min_confidence = $3 where user_id = $1', [userId, rule.minAmount, rule.minConfidence]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'member.alert_rule_changed', userId, rule);
  }, userId);
}

/** A Slack channel's alert rule (admins). */
export async function setChannelRule(db: Db, orgId: string, actorId: string, channelId: string, rule: { minAmount: string; minConfidence: string }): Promise<void> {
  await db.tenant(orgId, async (tx) => {
    const rows = await tx.query('update notification_channels set min_amount = $2::numeric, min_confidence = $3 where id = $1 returning id', [channelId, rule.minAmount, rule.minConfidence]);
    if (rows.length === 0) throw new HubError('Unknown channel', 404);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'channel.rule_changed', channelId, rule);
  }, actorId);
}

export async function setRetention(db: Db, orgId: string, actorId: string, days: number): Promise<void> {
  if (!Number.isInteger(days) || days < 30 || days > 3650) throw new HubError('Retention must be 30 to 3650 days');
  await db.tenant(orgId, async (tx) => {
    await tx.query('update organizations set retention_days = $1', [days]);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'retention.changed', orgId, { days });
  }, actorId);
}

/** Rows deleted by one statement of the retention purge. */
const PURGE_BATCH = 5_000;

/**
 * One batch of findings past the retention, with no upload or decision in between. A settled finding that the amount of
 * one still found rests on (counted-once.ts) goes with that one; and what was counted in a deleted one is counted again.
 */
async function purgeFindings(tx: Tx, orgId: string, now: Date, days: number): Promise<unknown[]> {
  await lockFindings(tx, orgId);
  const kept = await settledBeside(tx, new Date(now.getTime() - days * 86_400_000));
  const gone = await tx.query<{ project_id: string }>(
    `delete from discrepancies where ctid in (select ctid from discrepancies where last_seen_at < $1::timestamptz - make_interval(days => $2)
       and (project_id, id) not in (select * from unnest($3::uuid[], $4::text[])) limit ${PURGE_BATCH}) returning project_id`,
    [now, days, kept.map((x) => x.projectId), kept.map((x) => x.id)]);
  for (const projectId of new Set(gone.map((r) => r.project_id))) await recount(tx, projectId);
  return gone;
}

/**
 * Deletes runs, findings, failed-run messages, unusual-usage rows and drill scorecards older than each organization's
 * retention. Run daily.
 *
 * Organization by organization, inside that organization (row-level security confines each delete to it; drill
 * scorecards excepted, see below), a batch of rows per transaction. It was one transaction for every organization: one large or failing organization held
 * the others' deletions, and its locks, for as long as it took, and a statement past the time limit undid them all.
 */
export async function purgeExpired(db: Db, now = new Date()): Promise<{ runs: number; discrepancies: number; sessions: number }> {
  const orgs = await db.system((tx) => tx.query<{ id: string; retention_days: number }>('select id, retention_days from organizations order by created_at'));
  let runs = 0;
  let discrepancies = 0;
  for (const o of orgs) {
    /** Deletes this organization's rows of `table` older than its retention by `column`; returns how many. */
    const purge = async (table: 'runs' | 'discrepancies' | 'run_failures' | 'usage_anomalies' | 'drill_runs', column: string): Promise<number> => {
      let total = 0;
      for (;;) {
        // Drill scorecards are append-only for the request role (migration 040): it may not delete one, so retention
        // removes them as the owner, with the organization named in the statement instead of by row-level security.
        const gone = table === 'drill_runs'
          ? await db.system((tx) => tx.query(
            `delete from drill_runs where ctid in (select ctid from drill_runs where org_id = $3 and ${column} < $1::timestamptz - make_interval(days => $2) limit ${PURGE_BATCH}) returning 1`,
            [now, o.retention_days, o.id]))
          : await db.tenant(o.id, (tx) => (table === 'discrepancies' ? purgeFindings(tx, o.id, now, o.retention_days) : tx.query(
            `delete from ${table} where ctid in (select ctid from ${table} where ${column} < $1::timestamptz - make_interval(days => $2) limit ${PURGE_BATCH}) returning 1`,
            [now, o.retention_days])));
        total += gone.length;
        if (gone.length < PURGE_BATCH) return total;
      }
    };
    runs += await purge('runs', 'uploaded_at');
    discrepancies += await purge('discrepancies', 'last_seen_at');
    // Failed-run messages and unusual-usage rows name customers too: they follow the same retention as runs.
    await purge('run_failures', 'reported_at');
    await purge('usage_anomalies', 'detected_at');
    // Drill scorecards name no customer; they are still the organization's history, kept as long as its runs.
    await purge('drill_runs', 'uploaded_at');
  }
  // What belongs to no organization (sign-in state), as the system role.
  const sessions = await db.system(async (tx) => {
    // Sessions past their end or a week idle can no longer sign anyone in (auth.ts): remove them.
    const s = await tx.query('delete from sessions where expires_at <= $1 or last_seen_at <= $2 returning 1', [now, new Date(now.getTime() - SESSION_IDLE_MS)]);
    // Sign-ins in progress past their 10 minutes; a person's security history after 400 days; webhook ids after 30.
    await tx.query('delete from auth_flows where expires_at <= $1', [now]);
    // Sign-in links name an email address: gone once they can no longer be used, even if nobody signs in again
    // (creating a link also clears old ones, auth.ts). The same for Stripe connections started and not finished.
    await tx.query('delete from login_tokens where expires_at <= $1', [now]);
    await tx.query('delete from stripe_oauth_states where expires_at <= $1', [now]);
    // Tokens a CI job was given (ci-identity.ts) once they expired: they can no longer be used.
    await tx.query('delete from api_tokens where expires_at <= $1', [now]);
    // CI ID tokens already exchanged, once they expired: past that they are refused anyway.
    await tx.query('delete from ci_token_uses where expires_at <= $1', [now]);
    await tx.query("delete from security_events where at < $1::timestamptz - interval '400 days'", [now]);
    await tx.query("delete from webhook_events where received_at < $1::timestamptz - interval '30 days'", [now]);
    return s.length;
  });
  return { runs, discrepancies, sessions };
}

// ---------------------------------------------------------------- monitoring settings

export interface ChannelRow { id: string; name: string; target_hint: string; created_at: Date; last_error: string | null; last_sent_at: Date | null; min_amount: string; min_confidence: string }

export async function listChannels(tx: Tx): Promise<ChannelRow[]> {
  return tx.query<ChannelRow>("select id, name, target_hint, created_at, last_error, last_sent_at, min_amount::text as min_amount, min_confidence from notification_channels where kind = 'slack' order by created_at");
}

/** Stores a Slack incoming webhook, encrypted. Refuses when the hub has no encryption key. */
export async function addSlackChannel(db: Db, orgId: string, actorId: string, name: string, url: string, key: EncryptionKey | undefined): Promise<void> {
  const { SLACK_WEBHOOK } = await import('./notify.js');
  const { encrypt } = await import('./secrets.js');
  if (!key) throw new HubError('Slack is not available: this hub has no HUB_ENCRYPTION_KEY to store the webhook with', 400);
  const n = name.trim() || 'Slack';
  if (n.length > 80) throw new HubError('Name must be at most 80 characters');
  const u = url.trim();
  if (!SLACK_WEBHOOK.test(u)) throw new HubError('Enter a Slack incoming webhook URL (https://hooks.slack.com/services/...)');
  await db.tenant(orgId, async (tx) => {
    const [{ n: count }] = await tx.query<{ n: number }>('select count(*)::int as n from notification_channels') as [{ n: number }];
    if (count >= 10) throw new HubError('At most 10 Slack channels per organization', 403);
    const id = uuid();
    await tx.query('insert into notification_channels (id, org_id, kind, name, target_encrypted, target_hint, created_by) values ($1, $2, $3, $4, $5, $6, $7)', [
      id, orgId, 'slack', n, encrypt(key, u, channelAad(id)), `…${u.slice(-4)}`, actorId,
    ]);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'channel.added', id, { kind: 'slack', name: n });
  }, actorId);
}

/** A Slack webhook's ciphertext is bound to its channel row: copied onto another channel, it does not decrypt. */
export const channelAad = (channelId: string) => `channel:${channelId}:slack`;

export async function removeChannel(db: Db, orgId: string, actorId: string, id: string): Promise<void> {
  await db.tenant(orgId, async (tx) => {
    const rows = await tx.query('delete from notification_channels where id = $1 returning id', [id]);
    if (rows.length === 0) throw new HubError('Unknown channel', 404);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'channel.removed', id);
  }, actorId);
}

export interface ProjectMonitorRow { id: string; name: string; slug: string; expected_every_hours: number | null; last_upload_at: Date | null; last_failure_at: Date | null; stripe_key_hint: string | null; stripe_account: string | null; stripe_livemode: boolean | null; stripe_connected: boolean; scan_every_hours: number | null; last_scan_at: Date | null; last_scan_error: string | null; last_scan_note: string | null; auto_accept_small: boolean; anomaly_drop_below: string | number; anomaly_spike_above: string | number;
  /** The threshold, and the currency it is in (or would be, when none is set) with its decimals. */
  materiality_minor: string | number; currency: string | null; minor_unit_digits: number;
  /** The currency of the project's totals now, where the threshold is in another one. */
  totals_currency: string | null }

export async function listProjectMonitoring(tx: Tx): Promise<ProjectMonitorRow[]> {
  const rows = await tx.query<ProjectMonitorRow & { materiality_currency: string | null }>(`select id, name, slug, expected_every_hours, last_upload_at, last_failure_at, stripe_key_hint, stripe_account, stripe_livemode, (stripe_refresh_encrypted is not null) as stripe_connected, scan_every_hours, last_scan_at, last_scan_error, last_scan_note, materiality_minor, materiality_currency, auto_accept_small, anomaly_drop_below, anomaly_spike_above
    from projects order by created_at`);
  const out: ProjectMonitorRow[] = [];
  for (const { materiality_currency: set, ...p } of rows) {
    const main = await mainCurrency(tx, p.id);
    const currency = set ?? main?.currency ?? null;
    out.push({ ...p, currency, minor_unit_digits: currency ? (await digitsOf(tx, p.id, [currency])).get(currency)! : 2, totals_currency: set && main && set !== main.currency ? main.currency : null });
  }
  return out;
}

/**
 * The project's materiality threshold, in minor units: open findings below it fold into one line in the dashboard.
 * Nothing is hidden from exports, resolved or deleted. It keeps the currency it was first set in (the project's, then);
 * set to nothing, it forgets it. `typed` is written with `digits` decimals: before the first run there is no currency to
 * take them from, and a run can arrive between the two.
 */
export async function setMateriality(db: Db, orgId: string, actorId: string, projectId: string, typed: bigint, digits: number): Promise<void> {
  if (typed < 0n || typed > 1_000_000_000n * 10n ** BigInt(digits)) throw new HubError('The threshold must be between 0 and 1,000,000,000');
  await db.tenant(orgId, async (tx) => {
    const main = await mainCurrency(tx, projectId);
    const [set] = await tx.query<{ currency: string | null }>('select materiality_currency as currency from projects where id = $1 for update', [projectId]);
    const currency = set?.currency ?? main?.currency ?? null;
    const minor = thresholdInDigits(typed, digits, currency ? (await digitsOf(tx, projectId, [currency])).get(currency)! : NO_THRESHOLD.digits);
    const [row] = await tx.query<{ currency: string | null }>(
      'update projects set materiality_minor = $2, materiality_currency = case when $2::bigint = 0 then null else coalesce(materiality_currency, $3) end where id = $1 returning materiality_currency as currency',
      [projectId, minor.toString(), main?.currency ?? null]);
    if (!row) throw new HubError('Unknown project', 404);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'project.materiality_changed', projectId, { minor: minor.toString(), ...(row.currency ? { currency: row.currency } : {}) });
  }, actorId);
}

/** How often a project expects an upload; null turns missing-run alerts off. */
export async function setExpectedInterval(db: Db, orgId: string, actorId: string, projectId: string, hours: number | null): Promise<void> {
  if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 744)) throw new HubError('The interval must be 1 to 744 hours, or empty to turn it off');
  await db.tenant(orgId, async (tx) => {
    // Restarting the clock: a new expectation must not alert on a gap that happened before it was set.
    const rows = await tx.query('update projects set expected_every_hours = $2, missed_alerted_at = null, schedule_set_at = now() where id = $1 returning id', [projectId, hours]);
    if (rows.length === 0) throw new HubError('Unknown project', 404);
    await audit(tx, orgId, { type: 'user', id: actorId }, 'project.schedule_changed', projectId, { hours });
  }, actorId);
}

/**
 * Deletes an organization and everything it owns (projects, tokens, runs, findings, alerts, audit log), at once
 * and for good. Users stay: they may belong to other organizations.
 */
export async function deleteOrganization(db: Db, orgId: string): Promise<void> {
  // One statement deletes everything the organization has, through the foreign keys: years of findings take longer
  // than a page's statement may.
  await db.system(async (tx) => {
    const rows = await tx.query('delete from organizations where id = $1 returning id', [orgId]);
    if (rows.length === 0) throw new HubError('No such organization', 404);
  }, { statementTimeoutMs: SLOW_STATEMENT_TIMEOUT_MS });
}
