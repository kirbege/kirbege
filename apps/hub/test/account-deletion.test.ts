/**
 * Account deletion and the privacy of what stays (docs/security/ACCOUNT_DELETION_MATRIX.md), through the
 * real hub: routes, row-level security and the database's own foreign keys. The matrix is checked against the
 * schema, so a new table that names a person cannot be added without deciding what deletion does to it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { AccountGoneError, deleteAccount, REMOVED_BY_AUTHOR, SoleOwnerError } from '../src/account.js';
import type { Db } from '../src/db.js';
import { audit, checkAuditChain, transferOwnership, updateMember } from '../src/orgs.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
type B = InstanceType<typeof hub.Browser>;
let owner: B;
let A: { orgId: string; base: string; token: string };
let findingId: string;
let projectId: string;

const userId = async (email: string) => (await hub.db.system((tx) => tx.query<{ id: string }>('select id from users where email = $1', [email])))[0]?.id;

/** Every table and column that references users(id), from the database itself. */
async function userReferences(db: Db): Promise<{ table: string; column: string; rule: string }[]> {
  return db.system((tx) => tx.query(`
    select tc.table_name as "table", kcu.column_name as "column", rc.delete_rule as rule
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name
      join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name
      join information_schema.referential_constraints rc on rc.constraint_name = tc.constraint_name
     where tc.constraint_type = 'FOREIGN KEY' and ccu.table_name = 'users' order by 1, 2`));
}

/** Every table whose rows mention a value (a user id, an email), by dumping it. */
async function tablesMentioning(db: Db, value: string): Promise<string[]> {
  const tables = await db.system((tx) => tx.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' order by 1"));
  const found: string[] = [];
  for (const { name } of tables) {
    const dump = JSON.stringify(await db.system((tx) => tx.query(`select * from "${name}"`)));
    if (dump.toLowerCase().includes(value.toLowerCase())) found.push(name);
  }
  return found;
}

/** A member with a mark on everything that can name a person. */
async function busyMember(email: string, role = 'member') {
  expect((await owner.post(`/o/${A.orgId}/settings/members`, { email, role })).res.status).toBe(303);
  const b = await new hub.Browser().signIn(email);
  const second = await new hub.Browser().signIn(email);
  const id = (await userId(email))!;
  expect((await b.post(`${A.base}/discrepancies/${findingId}/comments`, { body: `Checked with the customer (${email}).` })).res.status).toBe(303);
  expect((await b.post(`${A.base}/discrepancies/${findingId}/status`, { status: 'investigating', note: 'Looking into it' })).res.status).toBe(303);
  expect((await b.post(`${A.base}/discrepancies/${findingId}/assign`, { assignee: id })).res.status).toBe(303);
  await hub.db.system(async (tx) => {
    await tx.query("insert into passkeys (id, user_id, credential_id, public_key, name) values (gen_random_uuid(), $1, $2, '\\x00', 'Laptop')", [id, `cred-${id}`]);
    await tx.query('insert into passkey_requests (org_id, user_id, passkey_id) select $2, user_id, id from passkeys where user_id = $1', [id, A.orgId]);
    await tx.query("insert into user_identities (provider, subject, user_id, email, created_at) values ('google', $2, $1, $3, now())", [id, `google-${id}`, email]);
    await tx.query("insert into auth_flows (key_hash, kind, purpose, user_id, expires_at) values ($2, 'passkey', 'register', $1, now() + interval '10 minutes')", [id, id.replace(/-/g, '').padEnd(64, '0')]);
    await tx.query("insert into login_tokens (token_hash, email, expires_at) values ($2, $1, now() + interval '15 minutes')", [email, id.replace(/-/g, '').padEnd(64, 'f')]);
    await tx.query("insert into period_signoffs (id, org_id, project_id, period_start, period_end, currency, signed_by, note, snapshot) values (gen_random_uuid(), $1, $2, '2026-01-01', '2026-02-01', 'usd', $3, 'Signed', '{}')", [A.orgId, projectId, id]);
  });
  return { b, second, id };
}

beforeAll(async () => {
  hub = await startHub();
  owner = await new hub.Browser().signIn('owner@deletion.test');
  A = await owner.setUp('Deletion Co');
  await hub.assure(A.token);
  const found = await (await hub.api(A.token, '/api/v1/discrepancies')).json() as { data: { id: string }[] };
  findingId = found.data[0]!.id;
  [{ id: projectId }] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  // Room for the members these tests add (the trial plan allows 3).
  await hub.db.system((tx) => tx.query("update organizations set plan = 'business'"));
}, 120_000);

describe('the deletion matrix covers the schema', () => {
  it('every reference to a user in the database is listed in docs/security/ACCOUNT_DELETION_MATRIX.md, with the rule the database applies', async () => {
    const matrix = readFileSync(join(__dirname, '../../../docs/security/ACCOUNT_DELETION_MATRIX.md'), 'utf8');
    for (const r of await userReferences(hub.db)) {
      const rule = r.rule === 'CASCADE' ? 'deleted' : r.rule === 'SET NULL' ? 'cleared' : 'BLOCKS DELETION';
      expect(matrix, `${r.table}.${r.column}`).toContain(`| \`${r.table}.${r.column}\` | ${rule} |`);
    }
    // And the tables that name a person by email or hold what they wrote, which no foreign key points out.
    for (const t of ['`users.email`', '`login_tokens.email`', '`user_identities.email`', '`audit_log.actor_id`', '`finding_comments.body`', '`rate_limit_hits.key_hash`']) expect(matrix).toContain(t);
  });

  it('no reference to a user blocks deletion', async () => {
    expect((await userReferences(hub.db)).filter((r) => r.rule !== 'CASCADE' && r.rule !== 'SET NULL')).toEqual([]);
  });
});

describe('deleting an account', () => {
  it('removes the person everywhere but the audit log, which keeps only their random id', async () => {
    const email = 'leaver@deletion.test';
    const { b, second, id } = await busyMember(email);
    expect((await tablesMentioning(hub.db, email)).length).toBeGreaterThan(2);

    const { res } = await b.post('/account/delete', { confirm: email });
    expect([res.status, res.headers.get('location')]).toEqual([303, '/login?deleted=1']);

    // The email address is gone from every table but one: the comment whose text they wrote it in, which stays
    // because they did not ask for their comments' text to go (the next test does).
    expect(await tablesMentioning(hub.db, email)).toEqual(['finding_comments']);
    // The id remains only in the audit log.
    expect(await tablesMentioning(hub.db, id)).toEqual(['audit_log']);
    // Every column that referenced them was deleted with them or cleared.
    for (const r of await userReferences(hub.db)) {
      const [{ n }] = await hub.db.system((tx) => tx.query<{ n: number }>(`select count(*)::int as n from "${r.table}" where "${r.column}" = $1`, [id])) as [{ n: number }];
      expect(n, `${r.table}.${r.column}`).toBe(0);
    }
    // Both browsers are signed out.
    expect((await b.get('/account')).res.status).toBe(303);
    expect((await second.get('/account')).res.status).toBe(303);
    // What the organization keeps: the comment's text (they did not ask for it to go), the status note, the sign-off.
    const kept = await hub.db.tenant(A.orgId, async (tx) => ({
      comment: (await tx.query<{ user_id: string | null; body: string }>("select user_id, body from finding_comments where body like 'Checked with the customer (leaver%'"))[0],
      finding: (await tx.query<{ status_note: string; status_by: string | null; assignee_id: string | null }>('select status_note, status_by, assignee_id from discrepancies where id = $1', [findingId]))[0],
    }));
    expect(kept.comment).toEqual({ user_id: null, body: `Checked with the customer (${email}).` });
    expect(kept.finding).toEqual({ status_note: 'Looking into it', status_by: null, assignee_id: null });
  }, 120_000);

  it('keeps the audit history: the deletion is recorded, and the chain still checks', async () => {
    const entries = await hub.db.tenant(A.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where action = 'member.account_deleted'"));
    expect(entries.length).toBeGreaterThan(0);
    const report = await hub.db.tenant(A.orgId, (tx) => checkAuditChain(tx, A.orgId, true));
    expect(report.broken).toBeNull();
  });

  it('removes the text of their comments when they ask, and says so in the audit log', async () => {
    const email = 'private@deletion.test';
    const { b } = await busyMember(email);
    const { res } = await b.post('/account/delete', { confirm: email, remove_comments: '1' });
    expect(res.status).toBe(303);
    const rows = await hub.db.tenant(A.orgId, (tx) => tx.query<{ body: string; redacted_at: Date | null; user_id: string | null }>("select body, redacted_at, user_id from finding_comments where body = $1", [REMOVED_BY_AUTHOR]));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.redacted_at).not.toBeNull();
    expect(await tablesMentioning(hub.db, email)).toEqual([]);
    const [entry] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ detail: { commentsRemoved?: boolean } }>("select detail from audit_log where action = 'member.account_deleted' order by id desc limit 1"));
    expect(entry!.detail.commentsRemoved).toBe(true);
    // The finding's page shows the comment as removed.
    expect((await owner.get(`${A.base}/discrepancies/${findingId}`)).text).toContain('Comment removed: its author deleted their account.');
  }, 120_000);

  it('rolls back completely when any step fails: no audit entry, nothing deleted, still signed in', async () => {
    const email = 'rollback@deletion.test';
    const { b, id } = await busyMember(email);
    const links = await hub.db.system((tx) => tx.query('select token_hash from login_tokens where email = $1 order by 1', [email]));
    expect(links.length).toBeGreaterThan(0);
    const failing: Db = {
      ...hub.db,
      system: (fn) => hub.db.system((tx) => fn({ ...tx, query: async (sql, params) => {
        if (/^delete from users/.test(sql)) throw new Error('disk full');
        return tx.query(sql, params);
      } })),
    };
    await expect(deleteAccount(failing, id, { removeComments: true })).rejects.toThrow('disk full');
    expect(await userId(email)).toBe(id);
    const audited = await hub.db.tenant(A.orgId, (tx) => tx.query('select 1 from audit_log where action = $1 and actor_id = $2', ['member.account_deleted', id]));
    expect(audited).toEqual([]);
    expect(await hub.db.system((tx) => tx.query('select token_hash from login_tokens where email = $1 order by 1', [email]))).toEqual(links);
    expect(await hub.db.tenant(A.orgId, (tx) => tx.query('select 1 from finding_comments where user_id = $1 and redacted_at is null', [id]))).toHaveLength(1);
    expect((await b.get('/account')).res.status).toBe(200);
  }, 120_000);

  it('touches only the organizations they were in', async () => {
    const email = 'two-orgs@deletion.test';
    const other = await new hub.Browser().signIn('owner@other.test');
    const B = await other.setUp('Other Co');
    const third = await new hub.Browser().signIn('owner@third.test');
    const C = await third.setUp('Third Co');
    expect((await owner.post(`/o/${A.orgId}/settings/members`, { email, role: 'viewer' })).res.status).toBe(303);
    expect((await other.post(`/o/${B.orgId}/settings/members`, { email, role: 'member' })).res.status).toBe(303);
    expect((await other.post(`/o/${B.orgId}/settings/members`, { email: 'stays@other.test', role: 'member' })).res.status).toBe(303);
    const leaver = await new hub.Browser().signIn(email);
    const id = (await userId(email))!;
    const auditOf = (org: string) => hub.db.tenant(org, (tx) => tx.query<{ target: string }>("select target from audit_log where action = 'member.account_deleted'"));
    const cBefore = await hub.db.tenant(C.orgId, (tx) => tx.query('select * from audit_log order by id'));

    expect((await leaver.post('/account/delete', { confirm: email })).res.status).toBe(303);
    expect((await auditOf(A.orgId)).map((r) => r.target)).toContain(id);
    expect((await auditOf(B.orgId)).map((r) => r.target)).toEqual([id]);
    expect(await hub.db.tenant(C.orgId, (tx) => tx.query('select * from audit_log order by id'))).toEqual(cBefore);
    // B's other members are untouched.
    const members = await hub.db.tenant(B.orgId, (tx) => tx.query<{ email: string }>('select u.email from memberships m join users u on u.id = m.user_id order by u.email'));
    expect(members.map((m) => m.email)).toEqual(['owner@other.test', 'stays@other.test']);
  }, 120_000);

  it('a second request for an account already deleted is refused, not repeated', async () => {
    const email = 'twice@deletion.test';
    await new hub.Browser().signIn(email);
    const id = (await userId(email))!;
    await deleteAccount(hub.db, id);
    await expect(deleteAccount(hub.db, id)).rejects.toBeInstanceOf(AccountGoneError);
  }, 60_000);
});

describe('ownership', () => {
  it('the owner cannot delete their account: refused, and nothing changes', async () => {
    const { text } = await owner.post('/account/delete', { confirm: 'owner@deletion.test' });
    expect(text).toContain('You are the owner of Deletion Co. Transfer ownership to another member');
    expect(await userId('owner@deletion.test')).toBeDefined();
    await expect(deleteAccount(hub.db, (await userId('owner@deletion.test'))!)).rejects.toBeInstanceOf(SoleOwnerError);
  });

  it('one owner per organization, in the database too', async () => {
    const outsider = await new hub.Browser().signIn('second-owner@deletion.test');
    void outsider;
    const id = (await userId('second-owner@deletion.test'))!;
    await expect(hub.db.system((tx) => tx.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'owner')", [A.orgId, id]))).rejects.toThrow(/memberships_one_owner/);
  }, 60_000);

  it('transfers to an admin or a member only, with the organization\'s name typed out; the owner becomes an admin', async () => {
    expect((await owner.post(`/o/${A.orgId}/settings/members`, { email: 'heir@deletion.test', role: 'admin' })).res.status).toBe(303);
    expect((await owner.post(`/o/${A.orgId}/settings/members`, { email: 'viewer@deletion.test', role: 'viewer' })).res.status).toBe(303);
    const heir = await new hub.Browser().signIn('heir@deletion.test');
    const heirId = (await userId('heir@deletion.test'))!;
    const viewerId = (await userId('viewer@deletion.test'))!;
    const settings = (await owner.get(`/o/${A.orgId}/settings/members`)).text;
    expect(settings).toContain('Transfer ownership');

    expect((await owner.post(`/o/${A.orgId}/settings/transfer-ownership`, { user: heirId, confirm: 'Wrong name' })).text).toContain('Type the organization');
    expect((await owner.post(`/o/${A.orgId}/settings/transfer-ownership`, { user: viewerId, confirm: 'Deletion Co' })).text).toContain('Ownership goes to an admin or a member');
    // Only the owner may transfer: the admin is refused.
    expect((await heir.post(`/o/${A.orgId}/settings/transfer-ownership`, { user: heirId, confirm: 'Deletion Co' })).res.status).toBe(403);

    expect((await owner.post(`/o/${A.orgId}/settings/transfer-ownership`, { user: heirId, confirm: 'Deletion Co' })).res.status).toBe(303);
    const roles = await hub.db.tenant(A.orgId, (tx) => tx.query<{ email: string; role: string }>("select u.email, m.role from memberships m join users u on u.id = m.user_id where m.role in ('owner', 'admin') order by u.email"));
    expect(roles).toEqual([{ email: 'heir@deletion.test', role: 'owner' }, { email: 'owner@deletion.test', role: 'admin' }]);
    const [entry] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ target: string }>("select target from audit_log where action = 'organization.ownership_transferred'"));
    expect(entry!.target).toBe(heirId);

    // Now the former owner can delete their account; the organization keeps its owner.
    expect((await owner.post('/account/delete', { confirm: 'owner@deletion.test' })).res.status).toBe(303);
    expect(await userId('owner@deletion.test')).toBeUndefined();
    owner = heir;
  }, 120_000);

  it('a transfer racing the new owner\'s account deletion leaves exactly one owner', async () => {
    const boss = await new hub.Browser().signIn('race-owner@deletion.test');
    const R = await boss.setUp('Race Co');
    expect((await boss.post(`/o/${R.orgId}/settings/members`, { email: 'racer@deletion.test', role: 'member' })).res.status).toBe(303);
    await new hub.Browser().signIn('racer@deletion.test');
    const [bossId, racerId] = [(await userId('race-owner@deletion.test'))!, (await userId('racer@deletion.test'))!];
    const results = await Promise.allSettled([transferOwnership(hub.db, R.orgId, bossId, racerId), deleteAccount(hub.db, racerId)]);
    const owners = await hub.db.system((tx) => tx.query<{ user_id: string }>("select user_id from memberships where org_id = $1 and role = 'owner'", [R.orgId]));
    expect(owners).toHaveLength(1);
    // Exactly one of the two went through.
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  }, 120_000);

  // The two below need transactions that run at the same time: a Postgres server (HUB_TEST_DATABASE_URL, as in CI's
  // hub-postgres job). The embedded database runs one transaction at a time, so it cannot show either.
  const onPostgres = Boolean(process.env.HUB_TEST_DATABASE_URL);
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A gate a transaction waits at, and a signal that it got there. */
  const gate = () => {
    let open!: () => void;
    let reached!: () => void;
    const opened = new Promise<void>((r) => { open = r; });
    const there = new Promise<void>((r) => { reached = r; });
    return { open, reached, opened, there };
  };

  it.skipIf(!onPostgres)('removing a member while ownership moves to them is refused: the organization keeps its owner', async () => {
    const boss = await new hub.Browser().signIn('swap-owner@deletion.test');
    const S = await boss.setUp('Swap Co');
    expect((await boss.post(`/o/${S.orgId}/settings/members`, { email: 'swap-heir@deletion.test', role: 'member' })).res.status).toBe(303);
    expect((await boss.post(`/o/${S.orgId}/settings/members`, { email: 'swap-admin@deletion.test', role: 'admin' })).res.status).toBe(303);
    const [bossId, heirId, adminId] = [(await userId('swap-owner@deletion.test'))!, (await userId('swap-heir@deletion.test'))!, (await userId('swap-admin@deletion.test'))!];
    // A transfer to the heir, held open just before it commits: it has the heir's membership locked.
    const g = gate();
    const transfer = hub.db.system(async (tx) => {
      await tx.query('select 1 from memberships where org_id = $1 and user_id = $2 for update', [S.orgId, heirId]);
      g.reached();
      await g.opened;
      await tx.query("update memberships set role = 'admin' where org_id = $1 and user_id = $2", [S.orgId, bossId]);
      await tx.query("update memberships set role = 'owner' where org_id = $1 and user_id = $2", [S.orgId, heirId]);
    });
    await g.there;
    // Meanwhile an admin removes the heir, who is still a member as far as anyone can see.
    const removal = updateMember(hub.db, S.orgId, adminId, heirId, { remove: true });
    removal.catch(() => undefined);
    await pause(400);
    g.open();
    await transfer;
    await expect(removal).rejects.toThrow('The owner cannot be removed or changed');
    const owners = await hub.db.system((tx) => tx.query<{ user_id: string }>("select user_id from memberships where org_id = $1 and role = 'owner'", [S.orgId]));
    expect(owners).toEqual([{ user_id: heirId }]);
  }, 120_000);

  it.skipIf(!onPostgres)('a transfer or an account deletion does not deadlock with another audited action in the organization', async () => {
    const boss = await new hub.Browser().signIn('lock-owner@deletion.test');
    const L = await boss.setUp('Lock Co');
    for (const who of ['lock-heir', 'lock-leaver']) expect((await boss.post(`/o/${L.orgId}/settings/members`, { email: `${who}@deletion.test`, role: 'member' })).res.status).toBe(303);
    await new hub.Browser().signIn('lock-leaver@deletion.test');
    const [bossId, heirId, leaverId] = [(await userId('lock-owner@deletion.test'))!, (await userId('lock-heir@deletion.test'))!, (await userId('lock-leaver@deletion.test'))!];
    for (const action of [() => transferOwnership(hub.db, L.orgId, bossId, heirId), () => deleteAccount(hub.db, leaverId)]) {
      // Another audited action (a status change, say) that has taken the audit lock and is about to write its entry.
      const g = gate();
      const other = hub.db.tenant(L.orgId, async (tx) => {
        await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`audit:${L.orgId}`]);
        g.reached();
        await g.opened;
        await audit(tx, L.orgId, { type: 'user', id: bossId }, 'test.other_action');
      }, bossId);
      await g.there;
      // The transfer (or deletion) locks the organization, then waits for the audit lock.
      const running = action();
      running.catch(() => undefined);
      await pause(400);
      g.open();
      // Both finish: with the organization row locked "for update", the audit entry above would wait for it, and
      // Postgres would end one of the two with "deadlock detected".
      expect((await Promise.allSettled([other, running])).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    }
    expect((await hub.db.tenant(L.orgId, (tx) => checkAuditChain(tx, L.orgId, true))).broken).toBeNull();
  }, 120_000);
});

describe('removing personal information from a comment', () => {
  it('an admin removes a comment\'s text; the comment stays, marked, and the audit log says who (not the text)', async () => {
    const member = await new hub.Browser().signIn('commenter@deletion.test');
    expect((await owner.post(`/o/${A.orgId}/settings/members`, { email: 'commenter@deletion.test', role: 'member' })).res.status).toBe(303);
    expect((await member.post(`${A.base}/discrepancies/${findingId}/comments`, { body: 'Customer contact: jane@customer.example, +1 555 0100' })).res.status).toBe(303);
    const [{ id }] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ id: string }>("select id from finding_comments where body like 'Customer contact%'")) as [{ id: string }];

    // A member cannot; the admin (now the owner) can.
    expect((await member.post(`${A.base}/discrepancies/${findingId}/comments/${id}/redact`, {})).res.status).toBe(403);
    expect((await owner.post(`${A.base}/discrepancies/${findingId}/comments/${id}/redact`, {})).res.status).toBe(303);
    expect(await tablesMentioning(hub.db, 'jane@customer.example')).toEqual([]);
    const page = (await owner.get(`${A.base}/discrepancies/${findingId}`)).text;
    expect(page).toContain('Comment removed by an admin.');
    const [entry] = await hub.db.tenant(A.orgId, (tx) => tx.query<{ target: string; detail: unknown }>("select target, detail from audit_log where action = 'comment.redacted'"));
    expect(entry!.target).toBe(id);
    expect(JSON.stringify(entry!.detail)).not.toContain('jane');
    // Twice is "not found", not a second entry.
    expect((await owner.post(`${A.base}/discrepancies/${findingId}/comments/${id}/redact`, {})).res.status).toBe(404);
  }, 120_000);
});
